// src-tauri/src/lib.rs
use std::path::PathBuf;
use serde::{Deserialize, Serialize};
use scraper::{Html, Selector};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncBufReadExt;
use std::io::{Read, Write};

#[tauri::command]
fn move_to_trash(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.exists() {
        return Err(format!("Path does not exist: {}", path));
    }
    trash::delete(&p).map_err(|e| format!("Failed to move to trash: {}", e))
}

/// Recursively create a directory. Uses std::fs directly (not the fs plugin),
/// so it cannot fail silently the way the JS-side plugin wrapper apparently
/// does. Returns Ok(()) if the directory already exists or was created.
#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    std::fs::create_dir_all(&p)
        .map_err(|e| format!("create_dir_all({}) failed: {}", path, e))?;
    if !p.is_dir() {
        return Err(format!("Path exists but is not a directory: {}", path));
    }
    Ok(())
}

/// Read the clipboard's text content as a raw string.
///
/// Linux file managers (Nemo, Nautilus, Dolphin, Thunar, …) put a
/// `text/uri-list` payload on the clipboard when you copy a file. The
/// WebKitGTK webview advertises that MIME type on the paste event but then
/// hands the page empty strings for every getter — there is no JS-side
/// workaround. `arboard` talks to the OS clipboard directly, so we can
/// read the URI list here and hand it back to the frontend.
///
/// Returns the raw text. The caller parses it (one `file:///…` URI per
/// line, CRLF-separated, `#` for comments).
#[tauri::command]
async fn read_clipboard_uri_list() -> Result<String, String> {
    // arboard can block briefly on some platforms (X11 selection
    // negotiation, Wayland protocol round-trips). Hop to a blocking thread
    // so we don't stall the async runtime.
    tokio::task::spawn_blocking(|| -> Result<String, String> {
        let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;
        cb.get_text().map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("clipboard task panicked: {}", e))?
}


/// Read an image off the system clipboard and return it as PNG bytes.
///
/// Returns `Ok(None)` when the clipboard has no image (so the JS side can
/// fall through to its normal text/URL handling without treating it as an
/// error).
///
/// Why this exists: the WebView's `ClipboardEvent.clipboardData` only
/// exposes a `File` for image pastes on some platforms. WebKitGTK on Linux,
/// and occasionally WebView2 on Windows, hand us a `paste` event with a
/// `text/html` payload and no file bytes at all. `arboard` talks to the OS
/// clipboard directly, bypassing the webview entirely.
#[tauri::command]
async fn read_clipboard_image_png() -> Result<Option<Vec<u8>>, String> {
    // arboard can block briefly on some platforms (X11 selection
    // negotiation, Wayland protocol round-trips). Hop to a blocking thread
    // so we don't stall the async runtime.
    let result = tokio::task::spawn_blocking(|| -> Result<Option<Vec<u8>>, String> {
        let mut cb = arboard::Clipboard::new().map_err(|e| e.to_string())?;

        let img = match cb.get_image() {
            Ok(i) => i,
            // No image on the clipboard — not an error, just "nothing to do".
            Err(_) => return Ok(None),
        };

        let w = img.width as u32;
        let h = img.height as u32;
        let expected = (w as usize) * (h as usize) * 4;
        let bytes = img.bytes.into_owned();

        if bytes.len() != expected {
            return Err(format!(
                "clipboard image buffer size mismatch: got {}, expected {} for {}x{}",
                bytes.len(),
                expected,
                w,
                h
            ));
        }

        let rgba = image::RgbaImage::from_raw(w, h, bytes)
            .ok_or_else(|| "clipboard image has invalid dimensions".to_string())?;

        let mut png: Vec<u8> = Vec::new();
        rgba.write_to(
            &mut std::io::Cursor::new(&mut png),
            image::ImageFormat::Png,
        )
        .map_err(|e| format!("PNG encode failed: {}", e))?;

        Ok(Some(png))
    })
    .await
    .map_err(|e| format!("clipboard task panicked: {}", e))?;

    result
}

/// IMDb-specific metadata fetch via IMDb's private GraphQL API.
///
/// IMDb's own frontend talks to `caching.graphql.imdb.com` with a raw
/// GraphQL POST. The endpoint needs no API key — it only checks that
/// the `origin`/`referer` headers point at imdb.com and that
/// `x-imdb-client-name` is set. This returns plot, runtime, rating,
/// release year, poster, and cast in a single call.
///
/// Returns `Ok(None)` if the URL isn't an IMDb title page, the ID can't
/// be parsed, or the API returns no data — the caller then falls back
/// to the generic og-scrape.
async fn fetch_imdb_metadata(
    client: &reqwest::Client,
    url: &str,
) -> Result<Option<LinkMetadata>, String> {
    // Pull the tt ID out of /title/ttNNNNNNN/...
    let id = url
    .split("/title/")
    .nth(1)
    .and_then(|s| s.split(['/', '?', '#']).next())
    .map(str::to_string);
    let Some(id) = id else { return Ok(None) };
    if !id.starts_with("tt") {
        return Ok(None);
    }

    let query = r#"
    query TitleDetail($id: ID!) {
    title(id: $id) {
    id
    titleText { text }
    releaseYear { year endYear }
    runtime { seconds }
    ratingsSummary { aggregateRating voteCount }
    plot { plotText { plainText } }
    genres { genres { text } }
    primaryImage { url width height }
    principalCredits {
    category { id text }
    credits {
    name { id nameText { text } }
    ... on Cast { characters { name } }
}
}
}
}
"#;

let payload = serde_json::json!({
    "query": query,
    "variables": { "id": id }
});
let body_string = serde_json::to_string(&payload)
.map_err(|e| format!("serialize GraphQL body failed: {}", e))?;

let res = client
.post("https://caching.graphql.imdb.com/")
.header("accept", "application/graphql+json, application/json")
.header("content-type", "application/json")
.header("origin", "https://www.imdb.com")
.header("referer", "https://www.imdb.com/")
.header("x-imdb-client-name", "imdb-web-next")
.header("x-imdb-user-language", "en-US")
.header("x-imdb-user-country", "US")
.body(body_string)
.send()
.await
.map_err(|e| e.to_string())?;

if !res.status().is_success() {
    return Ok(None);
}

let body = res.text().await.map_err(|e| e.to_string())?;
let json: serde_json::Value = serde_json::from_str(&body)
.map_err(|e| format!("IMDb GraphQL returned bad JSON: {}", e))?;

let title_node = &json["data"]["title"];
if title_node.is_null() {
    return Ok(None);
}

let raw_title = title_node["titleText"]["text"]
.as_str()
.unwrap_or("")
.trim();
if raw_title.is_empty() {
    return Ok(None);
}

let year = title_node["releaseYear"]["year"].as_i64();
let runtime_secs = title_node["runtime"]["seconds"].as_i64();
let rating = title_node["ratingsSummary"]["aggregateRating"].as_f64();
let plot = title_node["plot"]["plotText"]["plainText"]
.as_str()
.unwrap_or("")
.trim();
let image = title_node["primaryImage"]["url"]
.as_str()
.map(|s| s.to_string());

// ── Format runtime: 5400s → "1h 30m" ──────────────────────────
let runtime_fmt = runtime_secs.and_then(|s| {
    if s <= 0 { return None; }
    let total_min = (s / 60) as u32;
    let h = total_min / 60;
    let m = total_min % 60;
    Some(if h == 0 {
        format!("{}m", m)
    } else if m == 0 {
        format!("{}h", h)
    } else {
        format!("{}h {}m", h, m)
    })
});

// ── Compact meta line: "2025 · 1h 30m · ★ 4.1" ────────────────
let mut meta_parts: Vec<String> = Vec::new();
if let Some(y) = year {
    meta_parts.push(y.to_string());
}
if let Some(rt) = runtime_fmt {
    meta_parts.push(rt);
}
if let Some(r) = rating {
    meta_parts.push(format!("★ {:.1}", r));
}
let meta_line = meta_parts.join(" · ");

// ── Description: plot, or fallback to top cast ────────────────
let description = if !plot.is_empty() {
    Some(plot.to_string())
} else {
    let mut names: Vec<String> = Vec::new();
    if let Some(groups) = title_node["principalCredits"].as_array() {
        for group in groups {
            if group["category"]["id"].as_str() != Some("cast") {
                continue;
            }
            if let Some(credits) = group["credits"].as_array() {
                for c in credits {
                    if let Some(n) = c["name"]["nameText"]["text"].as_str() {
                        if !n.is_empty() {
                            names.push(n.to_string());
                        }
                    }
                }
            }
        }
    }
    if names.is_empty() {
        None
    } else {
        Some(format!("Starring {}", names.join(", ")))
    }
};

// Cap the description so the card stays a card, not a wall of text.
let description = description.map(|d| {
    let trimmed = d.trim();
    if trimmed.len() <= 300 {
        return trimmed.to_string();
    }
    let head = &trimmed[..300.min(trimmed.len())];
    if let Some(pos) = head.rfind(". ") {
        return trimmed[..pos + 1].to_string();
    }
    format!("{}…", &trimmed[..280.min(trimmed.len())])
});

Ok(Some(LinkMetadata {
    title: Some(raw_title.to_string()),
        description,
        image,
        favicon: Some("https://www.imdb.com/favicon.ico".to_string()),
        meta: if meta_line.is_empty() { None } else { Some(meta_line) },
}))
}

#[derive(Serialize, Deserialize)]
pub struct LinkMetadata {
    pub title: Option<String>,
    pub description: Option<String>,
    pub image: Option<String>,
    pub favicon: Option<String>,
    /// Compact metadata line — e.g. "2025 · 1h 30m · ★ 4.1".
    /// Only IMDb (via GraphQL) populates this; other sites leave it None.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
}

#[tauri::command]
async fn fetch_link_metadata(url: String) -> Result<LinkMetadata, String> {
    // A real browser UA + Accept-Language. Cloudflare-protected sites
    // (IMDb, and increasingly others) reject obvious bot UAs with a JS
    // challenge page that has no og: tags at all. Looking like a normal
    // Chrome request gets us the real HTML. `en-US` on Accept-Language
    // also forces the English IMDb page instead of a regional variant.
    let client = reqwest::Client::builder()
        .user_agent(
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
             (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        )
        .timeout(std::time::Duration::from_secs(15))
        .default_headers({
            let mut h = reqwest::header::HeaderMap::new();
            h.insert(
                reqwest::header::ACCEPT,
                "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
                    .parse()
                    .unwrap(),
            );
            h.insert(
                reqwest::header::ACCEPT_LANGUAGE,
                "en-US,en;q=0.9".parse().unwrap(),
            );
            h
        })
        .build()
        .map_err(|e| e.to_string())?;

        // IMDb is behind Cloudflare — its HTML has no og: tags for us, but
        // its JSON suggestions API does. Try that first.
        if url.contains("imdb.com/title/") {
            if let Ok(Some(meta)) = fetch_imdb_metadata(&client, &url).await {
                return Ok(meta);
            }
        }


    let html = client
        .get(&url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;

        // ── Cloudflare challenge detection ───────────────────────────────
        // Sites behind Cloudflare (TMDB, IMDb HTML, and others) serve a
        // JavaScript challenge page to non-browser clients. Its <title> is
        // literally "Just a moment..." and it has no og: tags at all, so the
        // generic scraper below would return garbage. Bail out early and
        // return an empty metadata object — the Bookmark component falls
        // back to displaying the raw URL, which is honest and clean.
        //
        // We check a few signatures because Cloudflare has changed the exact
        // wording over the years. If any match, we treat the page as a
        // challenge and return nothing.
        let lower = html.to_lowercase();
        let looks_like_challenge = lower.contains("<title>just a moment")
        || lower.contains("cf-browser-verification")
        || lower.contains("cf_chl_opt")
        || lower.contains("challenge-platform")
        || lower.contains("__cf_chl_");

        if looks_like_challenge {
            return Ok(LinkMetadata {
                title: None,
                description: None,
                image: None,
                favicon: Some("https://www.themoviedb.org/favicon.ico".to_string()),
                      meta: None,
            });
        }

    let document = Html::parse_document(&html);
    let base = url::Url::parse(&url).ok();

    let resolve = |s: Option<String>| -> Option<String> {
        s.and_then(|v| {
            base.as_ref()
                .and_then(|b| b.join(&v).ok())
                .map(|u| u.to_string())
        })
    };

    let meta_prop = |prop: &str| -> Option<String> {
        let sel = Selector::parse(&format!("meta[property='{}']", prop)).ok()?;
        document
            .select(&sel)
            .next()
            .and_then(|e| e.value().attr("content"))
            .map(str::to_string)
    };
    let meta_name = |name: &str| -> Option<String> {
        let sel = Selector::parse(&format!("meta[name='{}']", name)).ok()?;
        document
            .select(&sel)
            .next()
            .and_then(|e| e.value().attr("content"))
            .map(str::to_string)
    };

    let title = meta_prop("og:title")
        .or_else(|| meta_name("twitter:title"))
        .or_else(|| {
            let sel = Selector::parse("title").ok()?;
            document
                .select(&sel)
                .next()
                .map(|e| e.text().collect::<String>().trim().to_string())
                .filter(|s| !s.is_empty())
        });

    let description = meta_prop("og:description")
        .or_else(|| meta_name("description"))
        .or_else(|| meta_name("twitter:description"));

    let image = resolve(
        meta_prop("og:image").or_else(|| meta_name("twitter:image")),
    );

    let favicon = {
        let mut found: Option<String> = None;
        for s in [
            "link[rel='icon']",
            "link[rel='shortcut icon']",
            "link[rel='apple-touch-icon']",
            "link[rel='apple-touch-icon-precomposed']",
        ] {
            if let Ok(sel) = Selector::parse(s) {
                if let Some(el) = document.select(&sel).next() {
                    if let Some(href) = el.value().attr("href") {
                        found = Some(href.to_string());
                        break;
                    }
                }
            }
        }
        resolve(found.or_else(|| Some("/favicon.ico".to_string())))
    };

    // ── Light per-site cleanup ────────────────────────────────────────
    // og:title for IMDb often ends with " - IMDb". Strip it. Same for
    // any other site that adds a redundant suffix.
    let title = title.map(|t| {
        let t = t.trim();
        let stripped = t
            .strip_suffix(" - IMDb")
            .or_else(|| t.strip_suffix(" | IMDb"))
            .unwrap_or(t);
        stripped.to_string()
    });

    // og:description for IMDb is often a cast-list dump. Trim it down
    // to the first clause if it's huge, so the card stays readable.
    let description = description.map(|d| {
        let trimmed = d.trim();
        if trimmed.len() <= 300 {
            return trimmed.to_string();
        }
        // Prefer a sentence boundary if one exists in the first 300
        // chars; otherwise hard-cut at 280 and add an ellipsis.
        let head = &trimmed[..300.min(trimmed.len())];
        if let Some(pos) = head.rfind(". ") {
            return trimmed[..pos + 1].to_string();
        }
        format!("{}…", &trimmed[..280.min(trimmed.len())])
    });

    Ok(LinkMetadata {
        title,
        description,
        image,
        favicon,
        meta: None,
    })
}

/// Best-effort MIME guess from a URL's file extension. Used as a fallback
/// when a remote server doesn't send a usable Content-Type header.
fn guess_mime_from_url(url: &str) -> &'static str {
    let path = url
        .split(|c| c == '?' || c == '#')
        .next()
        .unwrap_or(url)
        .to_lowercase();
    if path.ends_with(".jpg") || path.ends_with(".jpeg") {
        "image/jpeg"
    } else if path.ends_with(".webp") {
        "image/webp"
    } else if path.ends_with(".gif") {
        "image/gif"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".avif") {
        "image/avif"
    } else if path.ends_with(".bmp") {
        "image/bmp"
    } else {
        "image/png"
    }
}

#[tauri::command]
async fn fetch_image_data_url(url: String) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (compatible; NoteWorkspace/1.0)")
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;

    let status = res.status();
    if !status.is_success() {
        return Err(format!("HTTP {} for {}", status.as_u16(), url));
    }

    let header_ct = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_lowercase());

    let content_type = match header_ct {
        Some(c) if c.starts_with("image/") => c,
        Some(c) if c == "application/octet-stream" => {
            guess_mime_from_url(&url).to_string()
        }
        Some(c) => {
            return Err(format!(
                "Non-image content-type '{}' for {}",
                c, url
            ));
        }
        None => guess_mime_from_url(&url).to_string(),
    };

    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    let b64 = B64.encode(&bytes);
    Ok(format!("data:{};base64,{}", content_type, b64))
}

// ═══════════════════════════════════════════════════════════════════════════
//  BIBLE VERSE LOOKUP (KJV)
//
//  Uses bible-api.com — free, no API key, no auth, KJV is public domain.
//  Accepts references like "John 3:16", "Psalm 23", "Rom 8:28-30".
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Serialize)]
pub struct BibleVerse {
    pub reference: String,
    pub text: String,
    pub translation_name: String,
}

#[tauri::command]
async fn fetch_bible_verse(reference: String) -> Result<BibleVerse, String> {
    let trimmed = reference.trim();
    if trimmed.is_empty() {
        return Err("Empty reference".to_string());
    }

    let client = reqwest::Client::builder()
        .user_agent("Selah/1.0 (tauri)")
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    // bible-api.com wants spaces as '+'. It handles abbreviations
    // ("Rom 8:28", "Jn 3:16") on its own.
    let encoded = trimmed.replace(' ', "+");
    let url = format!("https://bible-api.com/{}?translation=kjv", encoded);

    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;

    let status = res.status();
    let body = res.text().await.map_err(|e| e.to_string())?;

    if !status.is_success() {
        // The service returns a JSON `{ "error": "..." }` for bad refs.
        // Surface that message rather than a bare HTTP code.
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&body) {
            if let Some(msg) = json.get("error").and_then(|v| v.as_str()) {
                return Err(msg.to_string());
            }
        }
        return Err(format!("Lookup failed (HTTP {})", status.as_u16()));
    }

    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("Bad response: {}", e))?;

    if let Some(err) = json.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }

    // Build a verse-numbered text block from the `verses` array.
    //
    // Why not just use the top-level `text` field? Because the upstream KJV
    // source stores each verse with the *printed* line breaks baked in, so a
    // single verse like Matthew 6:10 comes back as
    //     "Thy kingdom come. Thy will be done in earth, as\nit is\n\nin heaven."
    // — which then renders as four separate lines. We collapse every run of
    // whitespace inside each verse to a single space so each verse renders
    // as one clean wrapped paragraph. The verse number is prepended so the
    // UI can style it separately.
    let formatted = if let Some(verses) = json["verses"].as_array() {
        if verses.is_empty() {
            String::new()
        } else {
            verses
                .iter()
                .map(|v| {
                    let num = v["verse"].as_i64().unwrap_or(0);
                    let raw = v["text"].as_str().unwrap_or("");
                    let normalized = raw
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ");
                    format!("{} {}", num, normalized)
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
    } else {
        // Fallback for odd responses — collapse the whole thing and hope the
        // caller didn't need verse numbers.
        json["text"]
            .as_str()
            .unwrap_or("")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };

    if formatted.trim().is_empty() {
        return Err(format!("No text returned for '{}'", trimmed));
    }

    Ok(BibleVerse {
        reference: json["reference"]
            .as_str()
            .unwrap_or(trimmed)
            .to_string(),
        text: formatted,
        translation_name: json["translation_name"]
            .as_str()
            .unwrap_or("King James Version")
            .to_string(),
    })
}

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tokio::sync::oneshot;

/// Map of in-flight ffmpeg conversions, keyed by the proxy output path.
/// When `cancel_video_transcode` is called, we look up the matching
/// oneshot sender, fire it, and the conversion loop in `convert_to_webm`
/// selects on the receiving end — kills the child, deletes the .tmp,
/// and returns an error the frontend can show.
static CANCEL_MAP: OnceLock<Mutex<HashMap<String, oneshot::Sender<()>>>> =
OnceLock::new();

fn cancel_map() -> &'static Mutex<HashMap<String, oneshot::Sender<()>>> {
    CANCEL_MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Open another Selah window. If `vault` is given, the new window opens
/// straight into that vault (read by App.tsx from window.__SELAH_INITIAL_VAULT__).
/// Must be async: creating windows from a sync command can deadlock on Windows.
#[tauri::command]
async fn open_new_window(app: AppHandle, vault: Option<String>) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let label = format!("win-{}", stamp);

    let init = format!(
        "window.__SELAH_INITIAL_VAULT__ = {};",
        serde_json::to_string(&vault.unwrap_or_default()).map_err(|e| e.to_string())?
    );

    WebviewWindowBuilder::new(&app, label, WebviewUrl::App("index.html".into()))
        .title("Selah")
        .inner_size(1200.0, 800.0)
        .initialization_script(&init)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}
/// Safe to call
/// when no transcode is running — returns Ok(false) to tell the caller
/// nothing was cancelled.
#[tauri::command]
fn cancel_video_transcode(output: String) -> Result<bool, String> {
    let mut map = cancel_map().lock().map_err(|e| e.to_string())?;
    if let Some(tx) = map.remove(&output) {
        let _ = tx.send(());
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Payload emitted on the `proxy-progress` event during transcoding.
#[derive(Clone, Serialize)]
struct ProxyProgress {
    output: String,
    percent: f64,
    eta_sec: i64,
}



/// Run ffprobe and return the duration of `input` in milliseconds.
/// Returns None if ffprobe isn't available or can't parse the file.
async fn probe_duration_ms(input: &str) -> Option<i64> {
    let out = tokio::process::Command::new("ffprobe")
        .args([
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            input,
        ])
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout);
    let secs: f64 = s.trim().parse().ok()?;
    Some((secs * 1000.0) as i64)
}

/// Transcode a video to WebM (VP9 + Opus) for in-app playback on systems
/// whose webview can't decode the original format.
///
/// Writes to `<output>.tmp` and renames on success, so a partial file never
/// appears at the final path. Emits `proxy-progress` events throughout.
#[tauri::command]
async fn convert_to_webm(
    app: AppHandle,
    input: String,
    output: String,
) -> Result<(), String> {
    if let Some(parent) = std::path::Path::new(&output).parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create_dir_all({:?}) failed: {}", parent, e))?;
    }

    let tmp_output = format!("{}.tmp", output);

    let total_ms = probe_duration_ms(&input).await.unwrap_or(0);

    let mut child = tokio::process::Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel", "error",
            "-progress", "pipe:1",
            "-i", &input,
            "-map", "0:v:0",
            "-map", "0:a:0?",
            // Force the universal pixel format
            "-pix_fmt", "yuv420p",
            "-c:v", "libvpx",
            "-b:v", "2M",
            "-deadline", "realtime",
            "-cpu-used", "8",
            "-threads", "4",
            "-c:a", "libvorbis",
            "-q:a", "4",
            "-shortest",
            "-f", "webm",
            // Write the WebM seek index (Cues) at the START of the file so
            // browsers can seek instantly. ffmpeg's streaming default puts
            // Cues at the end, which forces a linear scan from the top on
            // every scrub — the seek bar "sticks" and snaps back.
            "-cues_to_front", "1",
            "-y",
            &tmp_output,
        ])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("ffmpeg failed to start: {}", e))?;

    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    // Register a cancellation channel for this conversion. The frontend
    // hits `cancel_video_transcode` with the output path, which fires the
    // sender. The loop below selects on the receiver and bails out.
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = cancel_map().lock().map_err(|e| e.to_string())?;
        map.insert(output.clone(), cancel_tx);
    }

    // Collect stderr in the background so we can surface it if ffmpeg fails.
    let stderr_handle = tokio::spawn(async move {
        let mut buf = Vec::new();
        let mut reader = tokio::io::BufReader::new(stderr);
        use tokio::io::AsyncReadExt;
        let _ = reader.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });

    let mut reader = tokio::io::BufReader::new(stdout).lines();
    let start = std::time::Instant::now();
    let mut current_ms = 0i64;
    let mut current_speed = 0.0f64;

    loop {
        let line_opt = tokio::select! {
            next = reader.next_line() => {
                match next {
                    Ok(Some(l)) => Some(l),
                    _ => None,
                }
            }
            _ = &mut cancel_rx => {
                let _ = child.kill().await;
                let _ = std::fs::remove_file(&tmp_output);
                return Err("Cancelled by user".to_string());
            }
            _ = tokio::time::sleep(tokio::time::Duration::from_secs(30)) => {
                // If FFmpeg doesn't send a progress line for 30 seconds, it's deadlocked.
                let _ = child.kill().await;
                let _ = std::fs::remove_file(&tmp_output);
                return Err("Video conversion hung (no progress for 30s). The file may be corrupt or unsupported.".to_string());
            }
        };

        let Some(line) = line_opt else { break };

        // ffmpeg's `-progress` output has a long-standing naming quirk:
        // `out_time_ms` (and `out_time_us`) both carry **microseconds**,
        // despite the "ms" in the name. `total_ms` comes from
        // `probe_duration_ms`, which is in real milliseconds, so we
        // convert here before storing. Without this the ratio is 1000×
        // too large from the first progress line and the bar sticks at
        // the 99% clamp.
        if let Some(v) = line.strip_prefix("out_time_us=")
            .or_else(|| line.strip_prefix("out_time_ms="))
        {
            if let Ok(us) = v.trim().parse::<i64>() {
                current_ms = us / 1000;
            }
        } else if let Some(v) = line.strip_prefix("speed=") {
            let s = v.trim().trim_end_matches('x');
            if let Ok(s) = s.parse::<f64>() {
                current_speed = s;
            }
        } else if line.starts_with("progress=") {

            // Cap at 99% so the UI doesn't say 100% before the file is written
            let percent = if total_ms > 0 {
                (current_ms as f64 / total_ms as f64 * 99.0).min(99.0)
            } else {
                0.0
            };

            let elapsed = start.elapsed().as_secs_f64();

            let eta_sec = if current_speed > 0.0 && total_ms > 0 && current_ms < total_ms {
                let remaining_video_secs = (total_ms - current_ms) as f64 / 1000.0;
                (remaining_video_secs / current_speed) as i64
            } else if percent > 5.0 && elapsed > 3.0 {
                // Fallback estimate based on how long it's taken so far
                let total_est = elapsed / (percent / 100.0);
                ((total_est - elapsed).max(0.0)) as i64
            } else {
                -1
            };

            let _ = app.emit(
                "proxy-progress",
                ProxyProgress {
                    output: output.clone(),
                             percent,
                             eta_sec,
                },
            );
        }
    }

    // Natural completion — remove ourselves from the cancel map so
    // future invocations of cancel_video_transcode don't fire a stale
    // channel.
    {
        let mut map = cancel_map().lock().map_err(|e| e.to_string())?;
        map.remove(&output);
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    let stderr_text = stderr_handle.await.unwrap_or_default();

    if !status.success() {
        let _ = std::fs::remove_file(&tmp_output);
        let trimmed = stderr_text.trim();
        return Err(if trimmed.is_empty() {
            format!("ffmpeg exited with status {:?}", status.code())
        } else {
            // Keep it short — ffmpeg can be extremely verbose.
            let snippet = if trimmed.len() > 500 {
                &trimmed[trimmed.len() - 500..]
            } else {
                trimmed
            };
            format!("ffmpeg: {}", snippet)
        });
    }

    if let Ok(meta) = std::fs::metadata(&tmp_output) {
        if meta.len() == 0 {
            let _ = std::fs::remove_file(&tmp_output);
            return Err("FFmpeg generated an empty file. The video codec may be unsupported.".to_string());
        }
    }

    std::fs::rename(&tmp_output, &output)
    .map_err(|e| format!("rename failed: {}", e))?;



    let _ = app.emit(
        "proxy-progress",
        ProxyProgress {
            output: output.clone(),
            percent: 100.0,
            eta_sec: 0,
        },
    );

    Ok(())
}

use std::net::{TcpListener, TcpStream};
use std::thread;

struct VideoServer {
    port: u16,
    token: String,
}

static VIDEO_SERVER: OnceLock<VideoServer> = OnceLock::new();

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h = (bytes[i + 1] as char).to_digit(16);
            let l = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (h, l) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn guess_video_mime(path: &str) -> &'static str {
    let lower = path.to_lowercase();
    if lower.ends_with(".webm") { "video/webm" }
    else if lower.ends_with(".mp4") { "video/mp4" }
    else if lower.ends_with(".m4v") { "video/mp4" }
    else if lower.ends_with(".mov") { "video/quicktime" }
    else if lower.ends_with(".mkv") { "video/x-matroska" }
    else if lower.ends_with(".ogv") { "video/ogg" }
    else if lower.ends_with(".avi") { "video/x-msvideo" }
    else { "application/octet-stream" }
}

fn handle_video_request(mut stream: TcpStream, expected_token: &str) {
    use std::io::{Seek, SeekFrom};
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let mut buf = [0u8; 8192];
    let mut req = Vec::new();
    loop {
        match stream.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => {
                req.extend_from_slice(&buf[..n]);
                if req.windows(4).any(|w| w == b"\r\n\r\n") || req.len() > 16384 {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let text = String::from_utf8_lossy(&req);
    let mut lines = text.split("\r\n");
    let request_line = match lines.next() { Some(l) => l, None => return };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    if method != "GET" && method != "HEAD" {
        let _ = write!(stream, "HTTP/1.1 405 Method Not Allowed\r\n\r\n");
        return;
    }

    let mut range_header: Option<String> = None;
    for line in lines {
        if line.is_empty() { break; }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    let (_, query) = match target.split_once('?') {
        Some(x) => x,
        None => { let _ = write!(stream, "HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    };
    let mut token: Option<String> = None;
    let mut path: Option<String> = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "token" { token = Some(percent_decode(v)); }
            else if k == "path" { path = Some(percent_decode(v)); }
        }
    }
    if token.as_deref() != Some(expected_token) {
        let _ = write!(stream, "HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
    }
    let Some(path) = path else {
        let _ = write!(stream, "HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
    };
    let Ok(mut file) = std::fs::File::open(&path) else {
        let _ = write!(stream, "HTTP/1.1 404 Not Found\r\n\r\n");
        return;
    };
    let Ok(meta) = file.metadata() else {
        let _ = write!(stream, "HTTP/1.1 500 Internal Server Error\r\n\r\n");
        return;
    };
    let total = meta.len();
    let mime = guess_video_mime(&path);

    let (status_line, start, end) = if let Some(rh) = range_header {
        let spec = rh.trim().strip_prefix("bytes=").unwrap_or("");
        let (s, e) = spec.split_once('-').unwrap_or(("", ""));
        let start: u64 = s.trim().parse().unwrap_or(0);
        let end: u64 = if e.trim().is_empty() {
            total.saturating_sub(1)
        } else {
            e.trim().parse::<u64>().unwrap_or(total.saturating_sub(1)).min(total.saturating_sub(1))
        };
        if start > end || start >= total {
            let _ = write!(stream, "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\n\r\n", total);
            return;
        }
        ("HTTP/1.1 206 Partial Content", start, end)
    } else {
        ("HTTP/1.1 200 OK", 0, total.saturating_sub(1))
    };

    let len = end - start + 1;
    let mut headers = format!(
        "{}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n",
        status_line, mime, len
    );
    if status_line.contains("206") {
        headers.push_str(&format!("Content-Range: bytes {}-{}/{}\r\n", start, end, total));
    }
    headers.push_str("\r\n");
    if write!(stream, "{}", headers).is_err() { return; }
    if method == "HEAD" { return; }

    if file.seek(SeekFrom::Start(start)).is_err() { return; }
    let mut remaining = len;
    let mut chunk = vec![0u8; 64 * 1024];
    while remaining > 0 {
        let to_read = remaining.min(chunk.len() as u64) as usize;
        match file.read(&mut chunk[..to_read]) {
            Ok(0) => break,
            Ok(n) => {
                if stream.write_all(&chunk[..n]).is_err() { break; }
                remaining -= n as u64;
            }
            Err(_) => break,
        }
    }
}

fn ensure_video_server() -> &'static VideoServer {
    VIDEO_SERVER.get_or_init(|| {
        let listener = TcpListener::bind("127.0.0.1:0").expect("failed to bind video server");
        let port = listener.local_addr().unwrap().port();
        let token = format!(
            "{:x}{:x}",
            std::process::id(),
                            std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap()
                            .as_nanos()
        );
        let thread_token = token.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                if let Ok(s) = stream {
                    let tok = thread_token.clone();
                    thread::spawn(move || handle_video_request(s, &tok));
                }
            }
        });
        VideoServer { port, token }
    })
}

#[tauri::command]
fn serve_video_url(path: String) -> Result<String, String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(format!("Not a file: {}", path));
    }
    let srv = ensure_video_server();
    Ok(format!(
        "http://127.0.0.1:{}/video?token={}&path={}",
        srv.port,
        srv.token,
        percent_encode(&path)
    ))
}

#[cfg(target_os = "linux")]
fn setup_linux_webkit_env() {
    std::env::set_var("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "1");

    // Absolute fallback: force software rendering. This completely bypasses
    // the Nvidia GPU and Hyprland compositor, fixing all black screen issues.
    std::env::set_var("LIBGL_ALWAYS_SOFTWARE", "1");
    std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
    std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");

    // NixOS Fix: Pass the full GStreamer plugin path to WebKit.
    if let Ok(paths) = std::env::var("GST_PLUGIN_SYSTEM_PATH_1_0") {
        let existing = std::env::var("GST_PLUGIN_PATH_1_0").unwrap_or_default();
        std::env::set_var("GST_PLUGIN_PATH_1_0", format!("{}:{}", paths, existing));
        std::env::set_var("GST_PLUGIN_SYSTEM_PATH", paths);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    setup_linux_webkit_env();

    let mut builder = tauri::Builder::default()
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_opener::init());

    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.plugin(tauri_plugin_libmpv::init());
    }

    builder
    .invoke_handler(tauri::generate_handler![
        move_to_trash,
        fetch_link_metadata,
        fetch_image_data_url,
        ensure_dir,
        convert_to_webm,
        cancel_video_transcode,
        read_clipboard_image_png,
        read_clipboard_uri_list,
        open_new_window,
        fetch_bible_verse,
        serve_video_url
    ])
    .run(tauri::generate_context!())
    .expect("error while running tauri application");
}
