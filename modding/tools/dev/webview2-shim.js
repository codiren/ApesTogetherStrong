// Dev-server only: pretend to be the WebView2 wrapper so the game boots in a normal browser.
// Messages the game sends to the native host are logged instead.
(() => {
  if (self.chrome?.webview) return;
  const listeners = [];
  self.chrome = self.chrome || {};
  self.chrome.webview = {
    addEventListener: (type, fn) => type === 'message' && listeners.push(fn),
    removeEventListener() {},
    postMessage: msg => {
      console.debug('[webview2-shim] game -> host:', msg);
      const m = JSON.parse(msg);
      // No native extensions (e.g. scirra-filesystem) exist in the browser, so report none registered.
      if (m.type === 'wrapper-init') setTimeout(() => self.chrome.webview._emit({ type: 'wrapper-init-response', registeredComponentIds: [] }));
    },
    hostObjects: {},
    _emit: (data, additionalObjects = []) => listeners.forEach(fn => fn({ data, additionalObjects })),
  };

  // ?apes-disk: act like DinoSystem.exe, which sends real folder handles ([<app>, <web-resource>, ...]) to the page.
  // Copies package.json + Apes\config.json + Apes\mods\ into the browser's private file system (OPFS, same
  // FileSystemDirectoryHandle API) and sends that as <app>, so the loader's read-mods-from-disk path can be tested.
  if (new URLSearchParams(location.search).has('apes-disk')) (async () => {
    const files = await (await fetch('__dev/app-files.json')).json();
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('apes-test-app', { recursive: true }).catch(() => {});
    const app = await root.getDirectoryHandle('apes-test-app', { create: true });
    for (const f of files) {
      const parts = f.path.split('/'), name = parts.pop();
      let dir = app;
      for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(Uint8Array.from(atob(f.base64), c => c.charCodeAt(0)));
      await w.close();
    }
    console.debug(`[webview2-shim] sending directory-handles (<app> = OPFS copy of ${files.length} files)`);
    self.chrome.webview._emit({ type: 'directory-handles' }, [app]);
  })().catch(err => console.error('[webview2-shim] apes-disk setup failed', err));
})();
