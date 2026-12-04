import { WebviewWindow } from "@tauri-apps/api/webviewWindow";

export async function openNoteInNewWindow(
    notePath: string,
    vaultPath: string,
    title: string
) {
    const label = `note-${Date.now()}`;
    const url =
    `index.html?note=${encodeURIComponent(notePath)}` +
    `&vault=${encodeURIComponent(vaultPath)}`;
    const win = new WebviewWindow(label, {
        url,
        title: title || "Selah",
        width: 900,
        height: 800,
    });
    win.once("tauri://error", (e) =>
    console.error("[window] could not open note window:", e)
    );
}
