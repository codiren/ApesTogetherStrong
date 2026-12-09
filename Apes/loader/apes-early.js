// Apes Mod Launcher - runs before the game's own scripts (classic script, injected ahead of scripts/main.js).
// DinoSystem.exe sends the page a "directory-handles" message with real folder handles (File System Access API) for
// <app> (the DinoSystem folder), <documents>, ... in that order. The game keeps its copy private, so we keep one too:
// the loader uses <app> to read Apes\mods\ from disk on every launch (no rebuild needed when mods change).
(() => {
	const webview = self.chrome && self.chrome.webview;
	if (!webview) return;
	webview.addEventListener("message", e => {
		let data = e.data;
		if (typeof data === "string") { try { data = JSON.parse(data); } catch { return; } }
		if (!data || data.type !== "directory-handles") return;
		self.__apesDirectoryHandles = Array.from(e.additionalObjects || []);
		self.dispatchEvent(new Event("apes-directory-handles"));
	});
})();
