// ─── Desktop app bridge ──────────────────────────────────────────────────────
// In the desktop app this page runs in the system web view, and the app adds a few
// things a browser tab cannot do: a native folder picker, phone access (which restarts
// the server on the network) and opening the data folder or the log. They are reached
// through window.pywebview.api, which only exists inside the app.

export const desktopApi = () => (window.pywebview && window.pywebview.api) || null;

/** Resolves with the bridge once the app has injected it, or null in a browser. */
export function whenDesktop(timeoutMs = 1500) {
  if (desktopApi()) return Promise.resolve(desktopApi());
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), timeoutMs);
    window.addEventListener('pywebviewready', () => { clearTimeout(t); resolve(desktopApi()); }, { once: true });
  });
}

/** A native folder chooser in the app; null in a browser (callers fall back). */
export async function pickFolderNative() {
  const api = desktopApi();
  if (!api) return undefined;
  try { return await api.pick_folder(); } catch (e) { return undefined; }
}
