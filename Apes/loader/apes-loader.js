// Apes Mod Launcher - in-game mod loader for DinoSystem.
// The launcher injects this as a module right after the game's scripts/main.js and writes
// apes/mods.json (enabled mods) into the game's asset bundle next to it.
//
// A mod is an ES module whose default export is called once, before the first layout starts:
//     export default function (apes, mod) { mod.log("hi"); apes.on("layoutchange", name => ...); }
// The loader itself lists every mod (name, version, game version it was made for) on the main menu.
//
// NOTE: DinoSystem is exported with Construct's "advanced minification", which mangles most of
// Construct's public scripting API. What still works: runtime.layout.name, runtime.addEventListener,
// runtime.framesPerSecond. Prefer the helpers here so fixes for future game versions live in one place.

const MENU_LAYOUT = "1LayMenu";
const GAME_H = 460; // game viewport height; the game scales its UI with window height

const listeners = new Map(); // event name -> Set<fn>

function emit(event, ...args) {
	const set = listeners.get(event);
	if (!set) return;
	for (const fn of set) {
		try { fn(...args); }
		catch (err) {
			// A broken handler would otherwise spam the console every frame.
			set.delete(fn);
			console.error(`[Apes] "${event}" handler from ${fn.__apesMod || "?"} threw and was disabled:`, err);
		}
	}
}

function canvasRect() {
	const c = document.querySelector("canvas");
	return c ? c.getBoundingClientRect() : null;
}

// ---- menu lines: small text stacked above the version text, bottom-left of the main menu ----
const menuBox = document.createElement("div");
Object.assign(menuBox.style, {
	position: "fixed", zIndex: "10", pointerEvents: "none", display: "none",
	flexDirection: "column", alignItems: "flex-start", lineHeight: "1.25",
	fontFamily: "ArialRoundedMTBold, Arial, sans-serif", whiteSpace: "nowrap",
	textShadow: "0 0 3px #000, 1px 1px 0 #000", letterSpacing: "0.04em",
});

// ---- menu buttons: real Buttnew buttons in the game's own main-menu list ----
// The main menu (layout 1LayMenu, layer MainTab > MainPanel in data.json) is a 9-patch panel holding Buttnew sprites
// 15 px apart, told apart by their BID instance variable (0.01 New Game ... 0.06 Exit). We spawn real Buttnew instances
// (with their shadow + label children) through the engine, so the game itself draws them, hovers them and shows their
// tooltip. Mod buttons go right under Continue; the rows below move down and the panel grows.
// Values are from DinoSystem v0.99.1.2's data.json.
const MENU = {
	layer: "MainPanel", tab: "MainTab",
	x: 360, pitch: 15,
	rows: new Map([[0.01, 195.5], [0.02, 210.5], [0.03, 225.5], [0.04, 240.5], [0.05, 255.5], [0.06, 270.5]]), // BID -> y
	insertAfter: 0.02,                                   // Continue
	panel: { uid: 1307, type: "9p_PanelGENERAL", y: 233, height: 95.1 },
	tooltip: { uid: 817, type: "tx_TextTOOLTIP" },
	firstModBid: 100,                                    // BIDs no game event reacts to
};
// Buttnew instance variables, in declaration order (their names are minified).
const VAR = { BID: 0, BAttivo: 1, BText: 3, BTooltipStr: 5 }; // BAttivo: 0 disabled, 1 normal, 2 hovered
const HOVERED = 2;
const menuButtons = [];  // handles from addMenuButton

/** Stop pointer/keyboard events on `el` from reaching the game (so clicks don't hit canvas buttons underneath). */
function shieldFromGame(el) {
	for (const type of ["pointerdown", "pointerup", "pointermove", "mousedown", "mouseup", "click", "dblclick", "wheel", "touchstart", "touchend", "keydown", "keyup", "contextmenu"])
		el.addEventListener(type, e => e.stopPropagation());
	return el;
}

// Minified engine methods, found by behaviour/shape (names change every game build).
const engine = {
	getLayer: null,       // layout.getLayer(name)
	getByUid: null,       // runtime.getInstanceByUid(uid)
	create: null,         // objectType.createInstance(layer, x, y, createHierarchy)
	find() {
		const rt = Apes.runtime, layout = rt.layout;
		if (!this.getLayer) {
			const proto = Object.getPrototypeOf(layout);
			for (const k of Object.getOwnPropertyNames(proto)) {
				const d = Object.getOwnPropertyDescriptor(proto, k);
				if (d.get || typeof d.value !== "function" || d.value.length !== 1 || k === "constructor") continue;
				try { if (layout[k](MENU.tab)?.name === MENU.tab) { this.getLayer = k; break; } } catch {}
			}
		}
		if (!this.getByUid) {
			// Only call methods shaped like getInstanceByUid: (t){check(t);const e=lookup(t);return e?e.wrap():null}
			const shape = /^[\w$]+\(t\)\{[\w$]+\.[\w$]+\(t\);const e=[\w$]+\.[\w$]+\(t\);return e\?e\.[\w$]+\(\):null\}$/;
			const proto = Object.getPrototypeOf(rt);
			for (const k of Object.getOwnPropertyNames(proto)) {
				const d = Object.getOwnPropertyDescriptor(proto, k);
				if (d.get || typeof d.value !== "function" || !shape.test(String(d.value))) continue;
				try { if (rt[k](MENU.panel.uid)?.objectType?.name === MENU.panel.type) { this.getByUid = k; break; } } catch {}
			}
		}
		return !!(this.getLayer && this.getByUid);
	},
	findCreate(objectType) {
		if (this.create) return this.create;
		for (let o = Object.getPrototypeOf(objectType); o && o !== Object.prototype; o = Object.getPrototypeOf(o))
			for (const k of Object.getOwnPropertyNames(o)) {
				const d = Object.getOwnPropertyDescriptor(o, k);
				if (k !== "constructor" && !d.get && typeof d.value === "function" && String(d.value).includes("invalid layer parameter")) return this.create = k;
			}
		return null;
	},
	layer(name) { try { return Apes.runtime.layout[this.getLayer](name); } catch { return null; } },
	inst(uid) { try { return Apes.runtime[this.getByUid](uid); } catch { return null; } },
	alive(inst) { return !!inst && this.inst(inst.uid) === inst; },
};

function varsOf(inst) {
	for (const k of Object.getOwnPropertyNames(inst)) { const v = inst[k]; if (v && typeof v === "object" && "Highlight" in v) return v; }
	return null;
}
const getVar = (inst, i) => { const v = varsOf(inst); return v ? v[Object.keys(v)[i]] : undefined; };
const setVar = (inst, i, value) => { const v = varsOf(inst); if (v) v[Object.keys(v)[i]] = value; };
const labelOf = inst => { try { return [...inst.children()].find(c => c.objectType.name === "tx_Buttnew"); } catch { return null; } };

let gameButtons = null; // Map BID -> the game's own main-menu Buttnew (respawned with new UIDs every time the menu starts)
function findGameButtons() {
	if (gameButtons && [...gameButtons.values()].every(i => engine.alive(i))) return gameButtons;
	gameButtons = null;
	const found = new Map();
	for (let uid = 0, misses = 0; misses < 2000 && found.size < MENU.rows.size; uid++) {
		const i = engine.inst(uid);
		if (!i) { misses++; continue; }
		misses = 0;
		if (i.objectType?.name === "Buttnew" && i.x === MENU.x && MENU.rows.has(getVar(i, VAR.BID))) found.set(getVar(i, VAR.BID), i);
	}
	return found.size === MENU.rows.size ? (gameButtons = found) : null;
}

/** Every tick on the main menu: spawn/remove mod buttons, keep the list laid out, label + tooltip them. */
function syncMenu() {
	if (Apes.layoutName !== MENU_LAYOUT || !engine.find()) { gameButtons = null; return; }
	const game = findGameButtons();
	if (!game) return; // menu not built yet
	const type = game.get(0.01).objectType, create = engine.findCreate(type);
	const shown = menuButtons.filter(b => !b.hidden);
	for (const b of menuButtons) {
		if (b.inst && !engine.alive(b.inst)) b.inst = null;
		if (b.hidden && b.inst) { b.inst.destroy(); b.inst = null; }
	}
	const top = MENU.rows.get(MENU.insertAfter);
	shown.forEach((b, i) => {
		const y = top + (i + 1) * MENU.pitch;
		if (!b.inst && create) {
			b.inst = type[create](MENU.layer, MENU.x, y, true); // createHierarchy: adds the shadow + label children
			setVar(b.inst, VAR.BID, MENU.firstModBid + menuButtons.indexOf(b));
			setVar(b.inst, VAR.BAttivo, 1);
		}
		if (!b.inst) return;
		b.inst.y = y;
		if (getVar(b.inst, VAR.BText) !== b.label) setVar(b.inst, VAR.BText, b.label);
		setVar(b.inst, VAR.BTooltipStr, b.tooltip);
		const label = labelOf(b.inst);
		if (label && label.text !== b.label) label.text = b.label;
	});
	for (const [bid, inst] of game) inst.y = MENU.rows.get(bid) + (bid > MENU.insertAfter ? shown.length * MENU.pitch : 0);
	const panel = engine.inst(MENU.panel.uid);
	if (panel) { panel.height = MENU.panel.height + shown.length * MENU.pitch; panel.y = MENU.panel.y + shown.length * MENU.pitch / 2; }

	// Tooltips are picked per BID by the game's events; ours fall through to "Missing Tooltip Text", so fill it in.
	const hovered = shown.find(b => b.inst && getVar(b.inst, VAR.BAttivo) === HOVERED);
	const tip = engine.inst(MENU.tooltip.uid);
	if (hovered && tip?.objectType?.name === MENU.tooltip.type && tip.text !== hovered.tooltip) tip.text = hovered.tooltip;
}

// Click: the game marks the button under the mouse as hovered; no game event reacts to our BIDs, so we do.
// Bubble phase on window, so clicks on mod UI that is shielded from the game never count.
window.addEventListener("pointerup", e => {
	if (e.button !== 0 || Apes.layoutName !== MENU_LAYOUT || !engine.layer(MENU.tab)?.isVisible) return;
	const b = menuButtons.find(b => !b.hidden && engine.alive(b.inst) && getVar(b.inst, VAR.BAttivo) === HOVERED);
	if (b) b.onClick();
});

function layoutMenu() {
	const r = canvasRect();
	const s = r ? r.height / GAME_H : 1;
	if (Apes.layoutName !== MENU_LAYOUT || !r || !menuBox.childElementCount) { menuBox.style.display = "none"; return; }
	menuBox.style.display = "flex";
	menuBox.style.left = `${r.left + 11 * s}px`;
	menuBox.style.bottom = `${window.innerHeight - (r.bottom - 29 * s)}px`; // just above the version text
	menuBox.style.fontSize = `${8 * s}px`;
}

const Apes = {
	version: null,      // Apes Mod Launcher version
	gameVersion: null,  // installed DinoSystem version, e.g. "v0.99.1.2"
	runtime: null,      // Construct IRuntime (mostly minified - see note at top)
	mods: [],           // { id, name, version, gameVersion, author, description, status, error }

	/** Current layout name, or null while the game is still loading. */
	get layoutName() {
		try { return this.runtime ? this.runtime.layout.name : null; } catch { return null; } // getter throws before first layout
	},

	/** Subscribe to "tick" () or "layoutchange" (name, previousName). Returns an unsubscribe function. */
	on(event, fn) {
		if (!listeners.has(event)) listeners.set(event, new Set());
		listeners.get(event).add(fn);
		return () => listeners.get(event).delete(fn);
	},

	ui: {
		/** Canvas position/size in CSS px, or null. */
		canvasRect,
		/** CSS px per game px (the game scales with window height). */
		scale() { const r = canvasRect(); return r ? r.height / GAME_H : 1; },
		/** Add a line of text to the main-menu mod list. Returns the element (set .textContent to update, .remove() to delete). */
		addMenuLine(text, { color = "#9dff7a" } = {}) {
			const el = document.createElement("div");
			el.textContent = text;
			el.style.color = color;
			menuBox.prepend(el); // mod-added lines sit above the per-mod list and the loader line
			layoutMenu();
			return el;
		},
		/**
		 * Add a real game button to the main-menu list, under Continue (the game draws and hovers it).
		 * Returns a handle { label, tooltip, hidden, remove() } - change them any time.
		 */
		addMenuButton(label, onClick, { tooltip = "" } = {}) {
			const b = { label, tooltip, hidden: false, onClick, inst: null,
				remove() { menuButtons.splice(menuButtons.indexOf(b), 1); if (b.inst) b.inst.destroy(); b.inst = null; } };
			menuButtons.push(b);
			return b;
		},
		/** Stop pointer/keyboard events on an element of yours from reaching the game underneath. */
		shieldFromGame,
	},

	/** True in the real game (WebView2 wrapper), false on the dev server / in a browser. */
	get inWrapper() { return location.hostname === "app.localhost"; },

	/**
	 * Send a message to a wrapper extension (DLL next to DinoSystem.exe) and wait for its reply, the way the game's own
	 * plugins do (runtime.sdk.sendWrapperExtensionMessageAsync, minified). Resolves to the reply params, e.g. { isOk }.
	 */
	async wrapperSend(componentId, messageId, params = [], timeoutMs = 5000) {
		if (!this.inWrapper) throw new Error("not running in the game's wrapper (dev server/browser can't do this)");
		const send = findWrapperSend();
		if (!send) throw new Error("couldn't find the engine's wrapper-extension call");
		return Promise.race([
			send(componentId, messageId, params),
			new Promise((_, reject) => setTimeout(() => reject(new Error(`no reply from ${componentId} after ${timeoutMs} ms`)), timeoutMs)),
		]);
	},

	/**
	 * Open a file with Windows (like double-clicking it), via the game's scirra-file-system extension.
	 * `folder` is a Construct folder tag: "<app>" = the DinoSystem folder, also "<documents>", "<desktop>", ...
	 * Resolves to true/false (did Windows open it).
	 */
	async shellOpen(path, folder = "<app>") {
		const reply = await this.wrapperSend("scirra-file-system", "shell-open", [folder, path]);
		return !!reply?.isOk;
	},
};
globalThis.Apes = Apes;

// runtime.sdk.sendWrapperExtensionMessageAsync: a method on one of the runtime's own objects shaped like
// (t,e,s){return check(t),check(e),check(s),impl.send(t,e,s)} - names are minified, so match the shape.
let wrapperSendFn = null;
function findWrapperSend() {
	if (wrapperSendFn) return wrapperSendFn;
	const shape = /^[\w$]+\(t,e,s\)\{return [\w$]+\.[\w$]+\(t\),[\w$]+\.[\w$]+\(e\),[\w$]+\.[\w$]+\(s\),[\w$]+\.[\w$]+\(t,e,s\)\}$/;
	const rt = Apes.runtime;
	for (const key of Object.getOwnPropertyNames(rt)) {
		const obj = rt[key];
		if (!obj || typeof obj !== "object") continue;
		for (let o = Object.getPrototypeOf(obj); o && o !== Object.prototype; o = Object.getPrototypeOf(o))
			for (const k of Object.getOwnPropertyNames(o)) {
				const d = Object.getOwnPropertyDescriptor(o, k);
				if (!d.get && typeof d.value === "function" && shape.test(String(d.value))) return wrapperSendFn = d.value.bind(obj);
			}
	}
	return null;
}


function modApi(record) {
	// Same API, but tags listeners and logs with the mod id for easier debugging.
	return Object.create(Apes, {
		on: { value(event, fn) { fn.__apesMod = record.id; return Apes.on(event, fn); } },
	});
}

// ---- finding mods ----
// In the real game (DinoSystem.exe) mods are read straight from disk - <DinoSystem>\Apes\mods\ and Apes\config.json -
// on every launch, like other moddable games: add/edit/toggle a mod, restart the game, done. The launcher only has to
// install this loader (once, and again after a game update).
// Fallbacks: the dev server serves live files as apes/mods.json; and the launcher bakes a snapshot of the enabled mods
// into assets.dat in case the disk can't be read.
const MOD_ID = /^[a-z0-9][a-z0-9._-]*$/;
const REQUIRED = ["id", "name", "version", "gameVersion", "entry"];
const readJsonText = text => JSON.parse(text.replace(/^\uFEFF/, "")); // tolerate BOM from Windows editors

function waitForDirectoryHandles(timeoutMs) {
	if (self.__apesDirectoryHandles) return Promise.resolve(self.__apesDirectoryHandles);
	return new Promise(resolve => {
		const done = () => resolve(self.__apesDirectoryHandles || null);
		self.addEventListener("apes-directory-handles", done, { once: true });
		setTimeout(done, timeoutMs);
	});
}

async function fileText(dir, path) {
	const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
	const name = parts.pop();
	for (const p of parts) dir = await dir.getDirectoryHandle(p);
	return (await (await dir.getFileHandle(name)).getFile()).text();
}
async function fileBlob(dir, path, type) {
	const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
	const name = parts.pop();
	for (const p of parts) dir = await dir.getDirectoryHandle(p);
	const file = await (await dir.getFileHandle(name)).getFile();
	return type ? new Blob([file], { type }) : file;
}

/** Mods from <app>\Apes\mods on disk, or null if the game didn't give us the folder. Throws with a readable reason. */
let diskDebug = "";
async function diskMods() {
	const handles = await waitForDirectoryHandles(4000);
	const app = handles && handles[0];
	if (!app || app.kind !== "directory") return null;
	if (app.queryPermission && await app.queryPermission({ mode: "read" }) === "prompt") await app.requestPermission({ mode: "read" });
	let apesDir, modsDir;
	try { apesDir = await app.getDirectoryHandle("Apes"); } catch { throw new Error(`no Apes folder in ${app.name}`); }
	try { modsDir = await apesDir.getDirectoryHandle("mods"); } catch { return { gameVersion: await gameVersionOnDisk(app), mods: [] }; }

	let disabled = [];
	try { disabled = readJsonText(await fileText(apesDir, "config.json")).disabled || []; } catch {}

	const dirs = [], seen = [];
	for await (const [name, h] of modsDir.entries()) { seen.push(`${name}:${h.kind}`); if (h.kind === "directory") dirs.push([name, h]); }
	diskDebug = `mods=[${seen.join(",")}] disabled=[${disabled}] app=${app.name} handles=${handles.slice(0, 2).map(h => `${h.name}:${h.kind}`).join("|")}`;
	console.log("[Apes] disk:", diskDebug);
	dirs.sort((x, y) => x[0].localeCompare(y[0]));

	const mods = []; let blocked = false;
	for (const [folder, dir] of dirs) {
		let m;
		try { m = readJsonText(await fileText(dir, "mod.json")); } catch (err) {
			if (err.name !== "NotFoundError") console.warn(`[Apes] skipping mods\\${folder}: mod.json is not valid JSON`);
			diskDebug += ` skip ${folder}: ${err.name} ${err.message}`;
			if (err.name === "SecurityError") blocked = true;
			continue;
		}
		const missing = REQUIRED.filter(k => !m[k]);
		if (missing.length) { console.warn(`[Apes] skipping mods\\${folder}: mod.json is missing ${missing.join(", ")}`); continue; }
		if (!MOD_ID.test(m.id)) { console.warn(`[Apes] skipping mods\\${folder}: bad id "${m.id}"`); continue; }
		if (disabled.includes(m.id)) continue;
		mods.push({
			id: m.id, name: m.name, version: m.version, gameVersion: m.gameVersion, author: m.author || "", description: m.description || "",
			async importEntry() {
				// Mods are single ES modules here (loaded from a blob, so relative imports don't resolve - use mod.fileUrl()).
				const url = URL.createObjectURL(await fileBlob(dir, m.entry, "text/javascript"));
				try { return await import(url); } finally { URL.revokeObjectURL(url); }
			},
			readText: path => fileText(dir, path),
			fileUrl: async path => URL.createObjectURL(await fileBlob(dir, path)),
		});
	}
	// WebView2 refuses to read files under C:\Program Files (x86) (a protected folder - e.g. a Steam install in the default library):
	// use the mods the launcher baked into assets.dat instead (the launcher refreshes that copy whenever a mod changes).
	if (blocked) return { blocked: true };
	return { gameVersion: await gameVersionOnDisk(app), mods };
}
async function gameVersionOnDisk(app) {
	try { return readJsonText(await fileText(app, "package.json"))["project-details"].version; } catch { return null; }
}

/** Mods listed in apes/mods.json (dev server: live files; real game: the launcher's snapshot). */
function bundledMods(manifest) {
	return (manifest.mods || []).map(m => {
		const base = new URL(m.entry, document.baseURI);
		return {
			...m,
			importEntry: () => import(base.href),
			readText: async path => (await fetch(new URL(path, base))).text(),
			fileUrl: async path => new URL(path, base).href,
		};
	});
}

runOnStartup(async runtime => {
	Apes.runtime = runtime;
	document.body.appendChild(menuBox);

	let manifest;
	try { manifest = await (await fetch("apes/mods.json")).json(); }
	catch (err) { console.error("[Apes] could not read apes/mods.json", err); manifest = { mods: [] }; }
	Apes.version = manifest.apesVersion;
	Apes.gameVersion = manifest.gameVersion;

	// Real game: read mods from disk. Dev server: live files, unless ?apes-disk (the dev shim then fakes the exe's folder).
	const readDisk = Apes.inWrapper || new URLSearchParams(location.search).has("apes-disk");
	let found = bundledMods(manifest), source = readDisk ? "snapshot" : "dev server", diskError = null;
	if (readDisk) {
		try {
			const disk = await diskMods();
			if (disk && disk.blocked) { source = "launcher copy"; console.log("[Apes] this game folder is protected by Windows (e.g. Program Files) - using the mods the launcher built in"); }
			else if (disk) { found = disk.mods; source = "disk"; if (disk.gameVersion) Apes.gameVersion = disk.gameVersion; }
			else diskError = "the game didn't share its folder";
		} catch (err) { diskError = err.message || String(err); }
		if (diskError) console.error(`[Apes] couldn't read Apes\\mods from disk (${diskError}) - using the mods from the last launcher build`);
	}
	Apes.modSource = source;
	console.log(`[Apes] Mod Launcher v${Apes.version} on DinoSystem ${Apes.gameVersion} - ${found.length} mod(s) enabled (${source})`);

	for (const m of found) {
		const { importEntry, readText, fileUrl, ...info } = m;
		const record = { ...info, status: "loading", error: null };
		Apes.mods.push(record);
		const mod = {
			...record,
			/** Read a text file from this mod's folder. */
			readText,
			/** URL for a file in this mod's folder (images, sounds, extra scripts to import()). */
			fileUrl,
			log: (...a) => console.log(`[${m.id}]`, ...a),
			warn: (...a) => console.warn(`[${m.id}]`, ...a),
			error: (...a) => console.error(`[${m.id}]`, ...a),
		};
		try {
			const module = await importEntry();
			if (typeof module.default === "function") await module.default(modApi(record), mod);
			record.status = "loaded";
			console.log(`[Apes] loaded ${m.name} v${m.version} (made for DinoSystem ${m.gameVersion})`);
		} catch (err) {
			record.status = "failed";
			record.error = err;
			console.error(`[Apes] ${m.name} failed to load:`, err);
		}
	}
	if (source === "disk" && !found.length) {
		const line = document.createElement("div");
		line.textContent = "No mods found in Apes\\mods";
		line.style.color = "#ff7a7a";
		menuBox.append(line);
	}
	if (diskError) {
		const line = document.createElement("div");
		line.textContent = `Couldn't read Apes\\mods (${diskError}) - using mods from the last launcher run`;
		line.style.color = "#ff7a7a";
		menuBox.append(line);
	}

	// One line per mod (loader adds these so every mod shows its version + target game version).
	const failed = Apes.mods.filter(m => m.status === "failed");
	for (const m of Apes.mods) {
		const mismatch = m.gameVersion !== Apes.gameVersion;
		const text = m.status === "failed"
			? `${m.name} v${m.version} - failed to load`
			: `${m.name} v${m.version} - made for ${m.gameVersion}${mismatch ? ", may not work" : ""}`;
		const line = document.createElement("div");
		line.textContent = text;
		line.style.color = m.status === "failed" ? "#ff7a7a" : mismatch ? "#ffd54a" : "#9dff7a";
		menuBox.append(line);
	}
	const loaderLine = document.createElement("div");
	loaderLine.textContent = `Apes Mod Launcher v${Apes.version} - ${Apes.mods.length - failed.length} mod(s) loaded`;
	loaderLine.style.color = "#f3e6a0";
	menuBox.append(loaderLine);

	let lastLayout = null;
	runtime.addEventListener("tick", () => {
		const name = Apes.layoutName;
		if (name !== lastLayout) { const prev = lastLayout; lastLayout = name; emit("layoutchange", name, prev); }
		try { syncMenu(); } catch (err) { if (!syncMenu.failed) console.error("[Apes] main-menu buttons failed:", err); syncMenu.failed = true; }
		emit("tick");
		layoutMenu();
	});
	window.addEventListener("resize", layoutMenu);
});
