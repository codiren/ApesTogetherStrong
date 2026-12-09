// Apes Together Strong - multiplayer for DinoSystem.
// Called once by the Apes loader before the first layout starts.
//   apes: shared API (apes.runtime, apes.on("tick"|"layoutchange"), apes.ui.*) - see Apes/loader/apes-loader.js
//   mod:  this mod's mod.json info + mod.log / mod.warn / mod.error / mod.fileUrl
//
// How it works (details in server/server.js):
//   - The server keeps the world (a DinoSystem save state) and every player's character. Play = download the world,
//     put your own character into it, load it. No world yet = you make it with the normal New Game screen.
//     New players make their character with the game's own character creator.
//   - The world runs on the server, in its own hidden copy of the game (server/sim.js) - this same mod in "simulator"
//     mode (?ats-sim=<port>). It streams the animals near each player, checks + applies everyone's edits and saves
//     the world. Players reload its world every few minutes so plants, weather, time etc. never drift apart.
//   - Other players are real bodies in your world (the game's own body-part sprites), animated exactly like theirs.
//     Hit them with your attack (E) or projectiles - damage goes to their health.
// Servers: Apes/mods/apes-together-strong/Start Server.bat (runs the bundled server/node/node.exe).

const PROTOCOL = 3;          // must match server.js VERSION
const SIM = (() => { const q = new URLSearchParams(location.search); return q.has("ats-sim") ? { port: +q.get("ats-sim"), token: q.get("token") } : null; })();
const SIM_PARK = { x: 40, y: 40 }; // the simulator's own (invisible, frozen) character waits in the island's corner
const DEFAULT_PORT = 7777;
const STORE = "apes-together-strong:";
const MASTER_SERVER = { address: `185.5.53.213:${DEFAULT_PORT}`, name: "Public lobby" }; // always in everyone's list
const DEFAULT_SERVERS = [MASTER_SERVER, { address: `localhost:${DEFAULT_PORT}` }];
const SERVER_LAUNCHER = String.raw`Apes\mods\apes-together-strong\Start Server.bat`; // relative to the game folder
const SERVER_LAUNCHER_NOSIM = String.raw`Apes\mods\apes-together-strong\Start Server (no sim).bat`;
const GAME_LAYOUT = "2LayGame", MENU_LAYOUT = "1LayMenu";
const STATE_HZ = 15;           // body updates per second
const ANIMAL_HZ = 6;           // animal updates per second
const INTERP_MS = 120;         // remote bodies/animals are drawn this far in the past, for smooth movement
const ANIMAL_RANGE = 1400;     // stream animals this close to another player
const PLAYER_SAVE_S = 30;      // upload your character this often (world host: also the world, at the server's pace)
const PARK = -5000; const REMOTE_LAYER = "Animali2"; const PLAYER_LAYERS = new Set(["Player1", "Player2", "Player3", "OmbraPlayer", "PlayerFX"]);
           // other players' bodies sit here while the game's events run (so they never touch your player)

// The player's visible body parts and their layers (data.json: layout 2LayGame, layers Player1/2/3 + OmbraPlayer).
const BODY = [
	["PlayerShadow", "OmbraPlayer"],
	["PlayerGAMBA1", "Player1"], ["PlayerGAMBA2", "Player1"],
	["PlayerBRACCINO1", "Player2"], ["PlayerBRACCINO2", "Player2"], ["PlayerSPRITE", "Player2"], ["PlayerPANZA", "Player2"],
	["PlayerBRACCIO1", "Player2"], ["PlayerBRACCIO1p", "Player2"], ["PlayerBRACCIO2", "Player2"],
	["PlayerPUGNO1", "Player2"], ["PlayerPUGNO2", "Player2"], ["PlayerTestaHAIRlato", "Player2"],
	["PlayerTESTA", "Player3"], ["PlayerTestaHAIR", "Player3"],
];

const load = (key, def) => { try { return JSON.parse(localStorage.getItem(STORE + key)) ?? def; } catch { return def; } };
const save = (key, val) => localStorage.setItem(STORE + key, JSON.stringify(val));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r1 = v => Math.round(v * 10) / 10, r3 = v => Math.round(v * 1000) / 1000;
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => { let d = (b - a) % (2 * Math.PI); if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };

// The game runs at https://app.localhost, so the WebView blocks ws:// and http:// to other PCs ("mixed content").
// Chromium's --allow-running-insecure-content turns that off; the exe passes package.json "chromium-args" to the
// WebView at startup, so the mod adds the switch there (through the game folder handle) and asks for one restart.
const LAN_FLAG = "--allow-running-insecure-content";
const LAN_RESTART_MSG = "Multiplayer was just set up to reach other PCs - restart DinoSystem once, then connect.";
async function ensureLanFlag(apes, mod) {
	if (!apes.inWrapper) return "ok"; // dev server / browser: plain http page, nothing blocked
	try {
		const app = self.__apesDirectoryHandles?.[0];
		if (!app) return "unknown";
		const fh = await app.getFileHandle("package.json");
		const text = await (await fh.getFile()).text();
		const pkg = JSON.parse(text.replace(/^﻿/, ""));
		const args = String(pkg["chromium-args"] || "");
		if (args.split(/\s+/).includes(LAN_FLAG)) return "ok";
		pkg["chromium-args"] = (args + " " + LAN_FLAG).trim();
		const w = await fh.createWritable();
		await w.write(JSON.stringify(pkg, null, "\t"));
		await w.close();
		mod.log(`added ${LAN_FLAG} to package.json - takes effect after a restart`);
		return "restart";
	} catch (err) {
		mod.warn(`couldn't add ${LAN_FLAG} to package.json`, err);
		return "failed";
	}
}
const lanError = msg => /insecure|mixed content/i.test(msg)
	? `This game can't reach other PCs yet: close it, run "Apes Mod Launcher.bat" and press P (it adds ${LAN_FLAG} to DinoSystem's package.json).`
	: msg;

/** "host", "host:port" or "ws://host:port" -> { host, port, key } */
function parseAddress(text) {
	const m = String(text).trim().replace(/^(wss?|https?):\/\//i, "").replace(/\/.*$/, "").match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
	if (!m) return null;
	const host = m[1].toLowerCase(), port = +(m[2] || DEFAULT_PORT);
	return port > 0 && port < 65536 ? { host, port, key: `${host}:${port}` } : null;
}

const el = (tag, props = {}, ...children) => {
	const e = Object.assign(document.createElement(tag), props);
	e.append(...children.filter(c => c != null));
	return e;
};

const STATUS_TEXT = { lobby: "in lobby", joining: "joining...", creating: "creating the world", game: "in game" };

const CSS = `
.ats-backdrop { position: fixed; inset: 0; z-index: 20; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,.55); }
.ats-panel { width: 28em; max-height: 85vh; overflow: auto; box-sizing: border-box; padding: 1em 1.2em;
	font-family: ArialRoundedMTBold, Arial, sans-serif; color: #f3e6a0; letter-spacing: .03em;
	background: linear-gradient(#262a17f2, #15170df2); border: .15em solid #cdbf93; border-radius: .4em; box-shadow: 0 0 2em #000; }
.ats-panel h1 { margin: 0 0 .6em; font-size: 1.6em; color: #ffd54a; text-shadow: 0 0 3px #000, 1px 1px 0 #000; display: flex; justify-content: space-between; align-items: center; }
.ats-panel h2 { margin: .9em 0 .4em; font-size: 1em; color: #cdbf93; text-transform: uppercase; letter-spacing: .1em; }
.ats-panel button { font: inherit; font-size: .95em; cursor: pointer; color: #1b1a12; padding: .25em .7em;
	background: linear-gradient(#f3ecd2, #cdbf93); border: .1em solid #1b1a12; border-radius: .2em; }
.ats-panel button:hover { background: linear-gradient(#fffbe6, #e2d6ac); }
.ats-panel button:disabled { opacity: .45; cursor: default; }
.ats-panel button.ats-x { background: none; border: none; color: #cdbf93; font-size: 1em; padding: 0 .3em; }
.ats-panel button.ats-x:hover { color: #ff7a7a; }
.ats-panel button.ats-play { font-size: 1.2em; padding: .3em 1.6em; background: linear-gradient(#d9ffb0, #8fcf5a); }
.ats-panel button.ats-play:hover { background: linear-gradient(#efffd9, #a8e070); }
.ats-panel input { font: inherit; font-size: .95em; color: #f3e6a0; background: #0b0c06; border: .1em solid #6b6448; border-radius: .2em; padding: .25em .4em; min-width: 0; }
.ats-row { display: flex; gap: .5em; align-items: center; }
.ats-check { display: flex; gap: .3em; align-items: center; cursor: pointer; white-space: nowrap; font-size: .9em; }
.ats-check input { margin: 0; accent-color: #8fbf5a; }
.ats-grow { flex: 1; }
.ats-server { padding: .45em .5em; margin-bottom: .3em; background: #0006; border: .08em solid #6b644880; border-radius: .25em; }
.ats-server .ats-name { color: #fff3c0; }
.ats-sub { font-size: .8em; color: #a49c78; }
.ats-ok { color: #9dff7a; } .ats-bad { color: #ff7a7a; } .ats-warn { color: #ffd54a; }
.ats-players { list-style: none; margin: 0; padding: 0; }
.ats-players li { padding: .25em .5em; border-bottom: .08em solid #6b644840; display: flex; justify-content: space-between; }
.ats-players li .ats-st { font-size: .8em; }
.ats-dot::before { content: "\\25CF  "; }
.ats-st-game { color: #9dff7a; } .ats-st-lobby { color: #a49c78; } .ats-st-joining, .ats-st-creating { color: #ffd54a; }
.ats-status { min-height: 1.2em; margin-top: .6em; font-size: .85em; }
.ats-tag { position: fixed; z-index: 9; pointer-events: none; transform: translate(-50%, -100%); text-align: center; white-space: nowrap;
	font-family: ArialRoundedMTBold, Arial, sans-serif; color: #fff3c0; text-shadow: 0 0 3px #000, 1px 1px 0 #000; }
.ats-tag .ats-hp { height: .25em; margin: .15em auto 0; width: 3.2em; background: #0009; border: .06em solid #000; }
.ats-tag .ats-hp div { height: 100%; background: #d33; }
.ats-hud { position: fixed; z-index: 9; pointer-events: none; font-family: ArialRoundedMTBold, Arial, sans-serif; color: #f3e6a0;
	text-shadow: 0 0 3px #000, 1px 1px 0 #000; white-space: nowrap; }
.ats-chat { position: fixed; z-index: 11; font-family: ArialRoundedMTBold, Arial, sans-serif; color: #fff; text-shadow: 0 0 3px #000, 1px 1px 0 #000; }
.ats-chat .ats-line { transition: opacity 1s; }
.ats-chat-btn { font: inherit; font-size: .9em; margin-left: .3em; padding: 0 .5em; color: #1b2a12; background: #cfe3a0; border: .08em solid #6b8f4e; border-radius: .2em; cursor: pointer; text-shadow: none; }
.ats-chat-btn:hover { background: #e4f5b8; }
.ats-chat input { font: inherit; width: 22em; color: #fff; background: #000a; border: .08em solid #cdbf93; padding: .15em .3em; }
.ats-float { position: fixed; z-index: 9; pointer-events: none; font: bold 1em ArialRoundedMTBold, Arial, sans-serif; color: #ff5040;
	text-shadow: 0 0 3px #000; transform: translate(-50%, -50%); transition: transform .9s ease-out, opacity .9s ease-in; }
.ats-inspect { padding: .4em .7em; background: #0d1a0bee; border: .1em solid #6b8f4e; border-radius: .2em; text-align: left; line-height: 1.4; }
.ats-inspect-title { color: #ffd54a; font-size: 1.15em; padding-right: 1.2em; }
.ats-inspect-x { position: absolute; top: .15em; right: .3em; pointer-events: auto; cursor: pointer; color: #cdbf93; font-size: 1.2em; line-height: 1; }
.ats-inspect-x:hover { color: #ff5040; }
.ats-flash { position: fixed; inset: 0; z-index: 8; pointer-events: none; box-shadow: inset 0 0 12vh #c00; opacity: 0; transition: opacity .5s; }
`;

export default async function (apes, mod) {
	mod.log(`ready on DinoSystem ${apes.gameVersion}`);
	document.head.appendChild(el("style", { textContent: CSS }));
	const { createGame } = await import(await mod.fileUrl("game.js"));
	const W = await import(await mod.fileUrl("world.js"));
	const G = createGame(apes);
	G.loadData().catch(err => mod.error("couldn't read the game's data.json", err));
	if (!G.patchEngine()) mod.warn("couldn't apply the load fix - joining a world from the main menu may fail on this game version");
	let lanState = "unknown";
	ensureLanFlag(apes, mod).then(s => { lanState = s; if (s === "restart") apes.ui.addMenuLine?.("Multiplayer: restart the game once to play with other PCs"); });

	// ---------------- state ----------------
	let servers = load("servers", DEFAULT_SERVERS);     // [{ address, name? }]
	// players with a saved list from an older version get the official server too (at the top)
	if (!servers.some(s => parseAddress(s.address)?.key === parseAddress(MASTER_SERVER.address).key)) servers = [MASTER_SERVER, ...servers];
	let playerName = load("name", "");
	const admin = { pending: null }; // the key typed in /admin, saved once the server accepts it
	const infos = new Map();                            // address key -> { ok, info?, error?, ms? }
	const net = { ws: null, state: "offline", address: null, server: null, myId: null, players: [], hostId: null, error: null };
	const mp = {
		status: "lobby",      // my status on the server: lobby | joining | creating | game
		lastSave: 0, lastWorldSave: 0, lastResync: 0, saving: false, dead: false,
		sawCreator: false,    // creating: saw the character-creation screen
		creatorHidden: 0,
	};
	const remotes = new Map(); // player id -> { id, name, snaps: [], parts: [{name, layer, inst}], fx, tag }
	// Animal UIDs on the wire are the world host's (the simulator's). Each game maps them to its own instance
	// (local: host uid -> instance, toHost: instance -> host uid) - the same dinosaur has another UID here when this
	// game got it from another save, or not at all when it was born after this game loaded the world.
	const animals = { claims: new Map(), incoming: new Map(), lastHp: new Map(), owned: new Map(), lastSend: 0,
		local: new Map(), toHost: new WeakMap(), lastMsg: 0, unseen: new Map(),
		gone: new Map(), pets: new Set(), lastTamed: new Map() }; // host uid -> when it died here (never re-created from a stream that hasn't caught up yet)
	// ---- keep the server's world out of the single-player save slots ----
	// The game keeps saving while you play online (autosave1 at every dawn, key H, Ironman saves/deletes), into its
	// IndexedDB "c3-savegames-*" store - so the server world landed in the player's own slots. While a server world is
	// loaded (from joining/creating until the page reloads - "Main Menu" reloads it - or the menu comes back), writes to
	// that store go to "apes-mp:<slot>" instead: the game's save still succeeds, the player's slots stay untouched.
	const MP_SLOT = "apes-mp:";
	let mpWorld = false;
	(() => {
		const P = IDBObjectStore.prototype;
		const ours = store => { try { return mpWorld && /^c3-savegames-/.test(store.transaction.db.name); } catch { return false; } };
		const slot = k => typeof k === "string" && !k.startsWith(MP_SLOT) ? MP_SLOT + k : k;
		const put = P.put, add = P.add, del = P.delete;
		P.put = function (value, key) { return arguments.length > 1 && ours(this) ? put.call(this, value, slot(key)) : put.apply(this, arguments); };
		P.add = function (value, key) { return arguments.length > 1 && ours(this) ? add.call(this, value, slot(key)) : add.apply(this, arguments); };
		P.delete = function (key) { return ours(this) ? del.call(this, slot(key)) : del.apply(this, arguments); };
	})();

	const isHost = () => net.state === "online" && net.hostId === net.myId;
	const inWorld = () => mp.status === "game" && apes.layoutName === GAME_LAYOUT && G.ready && G.alive(G.player);

	// ---------------- networking ----------------
	function send(msg, ws = net.ws) { if (ws?.readyState === 1) ws.send(typeof msg === "string" ? msg : JSON.stringify(msg)); }

	async function ping(address) {
		const a = parseAddress(address);
		if (!a) return;
		const t0 = performance.now();
		try {
			const ctl = new AbortController();
			const timer = setTimeout(() => ctl.abort(), 3000);
			const res = await fetch(`http://${a.key}/info`, { signal: ctl.signal, cache: "no-store" });
			clearTimeout(timer);
			const info = await res.json();
			infos.set(a.key, { ok: true, info, ms: Math.round(performance.now() - t0) });
			const saved = servers.find(s => parseAddress(s.address)?.key === a.key);
			if (saved && saved.name !== info.name) { saved.name = info.name; save("servers", servers); }
		} catch (err) {
			infos.set(a.key, { ok: false, error: "offline" });
		}
		render();
	}
	const pingAll = () => servers.forEach(s => ping(s.address));

	function connect(address) {
		const a = parseAddress(address);
		if (!a) return;
		const name = SIM ? "(world)" : playerName.trim();
		if (!name) { setStatus("Pick a player name first.", "ats-warn"); nameInput.focus(); return; }
		disconnect();
		Object.assign(net, { state: "connecting", address: a.key, server: null, players: [], error: null, refused: null, myId: null, hostId: null });
		render();
		let ws;
		try { ws = new WebSocket(`ws://${a.key}/`); }
		catch (err) {
			const m = String(err.message || err);
			Object.assign(net, { state: "offline", error: lanState === "restart" && /insecure/i.test(m) ? LAN_RESTART_MSG : lanError(m) });
			return render();
		}
		net.ws = ws;
		ws.onopen = () => ws.send(JSON.stringify(SIM ? { t: "hello", sim: SIM.token, version: PROTOCOL } : { t: "hello", name, version: PROTOCOL }));
		ws.onmessage = e => {
			let msg; try { msg = JSON.parse(e.data); } catch { return; }
			try { onMessage(msg); } catch (err) { mod.error(`handling "${msg.t}" failed`, err); }
		};
		ws.onclose = () => {
			if (net.ws !== ws) return; // replaced by a newer connection
			const wasOnline = net.state === "online";
			Object.assign(net, { ws: null, state: "offline", players: [], myId: null, hostId: null,
				error: net.refused || net.error || (wasOnline ? "Disconnected from server." : `Couldn't connect to ${a.key}.`), refused: null });
			leftServer();
			render();
			if (SIM) { // try again a few times; if the server is really gone, stop running the game (nobody will close this browser)
				const n = +(sessionStorage.getItem(STORE + "simfail") || 0) + 1;
				sessionStorage.setItem(STORE + "simfail", n);
				mod.warn(`simulator: lost the server (${n})`);
				setTimeout(() => { if (n > 8) location.href = "about:blank"; else location.reload(); }, 3000);
			}
		};
	}

	function disconnect() {
		sessionStorage.removeItem(STORE + "reconnect");
		const ws = net.ws;
		if (ws && mp.status === "game") snapshot({ final: true }).catch(() => {}); // last character save (best effort)
		Object.assign(net, { ws: null, state: "offline", server: null, players: [], myId: null, hostId: null, error: null });
		if (ws) setTimeout(() => ws.close(), mp.status === "game" ? 400 : 0);
		leftServer();
		render();
	}

	function leftServer() {
		if (mp.status === "game" && apes.layoutName === GAME_LAYOUT) {
			banner("Disconnected from the server - you're playing offline now, nothing here is saved to the server.");
			setTimeout(() => banner(null), 12000);
		}
		if (apes.layoutName !== GAME_LAYOUT) mpWorld = false; // still in the menu: no server world was loaded
		mp.status = "lobby";
		clearRemotes();
		animals.claims.clear(); animals.incoming.clear(); animals.owned.clear(); animals.local.clear(); animals.unseen.clear();
		hud.style.display = "none";
		chat.box.style.display = "none";
	}

	function setMyStatus(status) {
		if (mp.status === status) return;
		mp.status = status;
		send({ t: "status", status });
		render();
	}

	function onMessage(msg) {
		switch (msg.t) {
			case "welcome":
				Object.assign(net, { state: "online", myId: msg.id, server: msg.server, hostId: msg.host });
				mod.log(`connected to ${msg.server.name} as #${msg.id}`);
				if (SIM) { sessionStorage.removeItem(STORE + "simfail"); send({ t: "play" }); break; } // the simulator loads the world right away
				sessionStorage.setItem(STORE + "reconnect", net.address); // the game's "Main Menu" reloads the page: come back to this lobby
				{ const k = load("adminkeys", {})[net.address]; if (k) send({ t: "admin", key: k, auto: true }); } // saved by /admin
				break;
			case "adminres": { // the server's answer to /admin: keep a good key (per server), forget a bad saved one
				const keys = load("adminkeys", {});
				if (msg.ok && admin.pending) keys[net.address] = admin.pending;
				if (!msg.ok && msg.auto) delete keys[net.address];
				admin.pending = null;
				save("adminkeys", keys);
				break;
			}
			case "server": net.server = msg.server; break;
			case "pause": simPause(msg.on); break;
			case "env": applyEnv(msg.v); break;
			case "tpreq": onTpRequest(msg); break;
			case "tpgo": startTeleport(msg); break;
			case "tp": onTeleported(msg); break;
			case "tpinfo": chat.system(msg.text); break;
			case "correct": // the server refused our movement (too fast): back to the last accepted spot
				if (inWorld()) { G.player.x = msg.x; G.player.y = msg.y; setTimeout(restoreCanopies, 300); }
				break;
			case "players": {
				const before = new Map(net.players.map(p => [p.id, p]));
				net.players = msg.players;
				const st = infos.get(net.address);
				if (st?.ok) st.info.players = msg.players.length;
				if (mp.status === "game") for (const p of msg.players) {
					const old = before.get(p.id);
					if (p.id !== net.myId && p.status === "game" && old?.status !== "game") chat.system(`${p.name} joined the world`);
					if (p.id !== net.myId && old?.status === "game" && p.status !== "game") chat.system(`${p.name} left the world`);
				}
				if (mp.status === "game") for (const [id, old] of before) if (!msg.players.some(p => p.id === id) && old.status === "game") chat.system(`${old.name} left the world`);
				break;
			}
			case "host":
				net.hostId = msg.id;
				if (msg.autosave) net.server.autosave = msg.autosave;
				if (msg.sim) net.server.sim = msg.sim;
				if (msg.id === net.myId && mp.status === "game") { if (!SIM) chat.system("You are now the world host (your game runs the ecosystem)."); mp.lastWorldSave = 0; }
				break;
			case "error": net.error = net.refused = msg.error; break;
			case "wait": setStatus(msg.reason, "ats-warn"); break;
			case "lobby": toLobby(msg.reason); break;
			case "create": startCreating(); break;
			case "world": joinWorld(msg).catch(err => { mod.error("join failed", err); setStatus(`Couldn't load the world: ${err.message}`, "ats-bad"); setMyStatus("lobby"); }); break;
			case "saved": if (isHost()) mp.lastWorldSave = Date.now(); break;
			case "savenow": if (isHost()) snapshot({ world: true }).catch(err => mod.error("save for joiner failed", err)); break;
			case "state": onRemoteState(msg); break;
			case "gone": removeRemote(msg.id); break;
			case "hit": onHit(msg); break;
			case "animals": onAnimals(msg); break;
			case "edit": if (SIM) simEdit(msg); else onEdit(msg); break;
			case "area": onArea(msg); break;
			case "areaneed": if (SIM) simAreaNeed(msg); break;
			case "settime": if (SIM) simSetTime(msg.h); break;
			case "give": if (!SIM) giveItems(msg.item, msg.n); break;
			case "areafill": onAreaFill(msg); break;
			case "chat": chat.add(msg.name, msg.text, msg.id === net.myId); break;
		}
		render();
	}

	// ---------------- Play: create or join the server's world ----------------
	function play() {
		if (net.state !== "online") return;
		if (!G.data) return setStatus("Still reading the game data, try again in a second.", "ats-warn");
		if (apes.layoutName !== MENU_LAYOUT) return setStatus("Go back to the main menu first.", "ats-warn");
		send({ t: "play" });
		setStatus("Asking the server for the world...", "ats-warn");
	}

	// No world on the server yet: the player makes one with the game's own New Game screen, then we upload it.
	function startCreating() {
		mp.status = "creating"; mp.sawCreator = false; mp.creatorHidden = 0;
		mpWorld = true;
		close({ keepConnection: true });
		setStatus("");
		banner("No world on this server yet - set up the island and press Start. It becomes the server's world.");
		clickMenuButton(0.01); // New Game
	}

	/** Click one of the game's main-menu buttons (by BID) as if the player did. */
	function clickMenuButton(bid) {
		G.scan();
		const btn = G.all("Buttnew").find(b => G.get(b, "BID") === bid && b.isVisible);
		const canvas = document.querySelector("canvas");
		if (!btn || !canvas) return false;
		const p = { x: apes.ui.canvasRect().left + apes.ui.canvasRect().width / 2 + (btn.x - 360) * apes.ui.scale(), y: apes.ui.canvasRect().top + btn.y * apes.ui.scale() };
		const opts = { clientX: p.x, clientY: p.y, bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1 };
		canvas.dispatchEvent(new PointerEvent("pointermove", { ...opts, buttons: 0 }));
		setTimeout(() => {
			canvas.dispatchEvent(new PointerEvent("pointermove", { ...opts, buttons: 0 }));
			canvas.dispatchEvent(new PointerEvent("pointerdown", opts));
			setTimeout(() => canvas.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 })), 60);
		}, 120);
		return true;
	}

	/** Things every copy of the shared world gets before loading. */
	function prepWorld(world) {
		// The survival tutorial's progress is a global saved with the world - it would start over for everyone who joins.
		// (Paused is left alone: it goes with the saved time scale - noPause() undoes it properly after loading.)
		for (const name of ["TutorialSurv", "TutorialGod"]) {
			const sid = G.data.globals.get(name);
			if (sid && world.events?.vars) world.events.vars[sid] = 0;
		}
		// The game's attack gate: group "DurAttaccoDelay" is switched off by the "FineAtkDelay" signal and back on only when
		// the attack/charged action finishes (the "Attacco" function). A world saved in between (e.g. the world character
		// was mid-action when the host snapshotted) loads with it off and nobody can attack - click/E do nothing.
		// Idle = on, and no action is running right after a load.
		// Container sets (e.g. a fire's lights + particles) are matched up by position in each type's list when loading;
		// a save where one member is short (an older mod saved effect ghosts' siblings) won't load at all - "missing sibling
		// instance". Keep only complete sets: those whose members' UIDs sit together (they're created one after another).
		for (const names of G.data.containers || []) {
			const lists = names.map(n => world.types?.[G.data.typesByName.get(n)?.sid]?.instances);
			if (lists.some(l => !Array.isArray(l))) continue;
			if (lists.every(l => l.length === lists[0].length)) continue;
			const others = lists.slice(1).map(l => new Set(l.map(i => i.uid)));
			const keep = new Set(lists[0].filter(i => others.every(o => { for (let d = -names.length; d <= names.length; d++) if (o.has(i.uid + d)) return true; return false; })).map(i => i.uid));
			const near = (uid, set) => { for (let d = -names.length; d <= names.length; d++) if (set.has(uid + d)) return true; return false; };
			lists.forEach((l, n) => { const kept = l.filter(i => n === 0 ? keep.has(i.uid) : near(i.uid, keep)); mod.log(`world: ${l.length - kept.length} ${names[n]} without its container set removed`); l.length = 0; l.push(...kept); });
			const len = Math.min(...lists.map(l => l.length)); lists.forEach(l => l.length = len);
		}
		// Hierarchies (an instance with child instances, e.g. the survival HUD panel PanelSURVIVAL and its bars): a parent
		// saved with children that aren't in the save loads with null children, and the next draw crashes every player's
		// game ("Cannot read properties of null (reading 'vX')" -> black screen). The simulator got such a HUD panel whose
		// children weren't saved. Child links to instances that aren't in the save are dropped.
		const uids = new Set();
		for (const t of Object.values(world.types || {})) for (const i of t.instances || []) uids.add(i.uid);
		let cut = 0;
		for (const t of Object.values(world.types || {})) for (const i of t.instances || []) {
			const sg = i.w?.sgi;
			if (!sg) continue;
			if (Array.isArray(sg.c)) { const n = sg.c.length; sg.c = sg.c.filter(ch => uids.has(ch.uid)); cut += n - sg.c.length; }
			if (sg.p != null && typeof sg.p === "number" && !uids.has(sg.p)) { sg.p = null; cut++; }
		}
		if (cut) mod.log(`world: ${cut} hierarchy link(s) to unsaved instances removed`);
		const gate = G.data.groups?.get("DurAttaccoDelay");
		if (gate && world.events?.groups && world.events.groups[gate] === false) {
			world.events.groups[gate] = true;
			mod.log("world had the attack gate stuck off - re-enabled");
		}
		return world;
	}

	async function joinWorld(msg) {
		if (mp.status === "game" && !msg.resync) return;
		await G.loadData();
		// A brand-new player: loads in with a placeholder, then gets the game's own character creator (see openCreator).
		let rename;
		const isNew = !msg.resync && !msg.sim && !msg.me;
		if (isNew && msg.template) { mp.newChar = msg.template; rename = playerName.trim(); } // placeholder until they make theirs
		if (!msg.resync) { setMyStatus("joining"); close({ keepConnection: true }); banner("Joining the world..."); }
		const world = prepWorld(JSON.parse(msg.data));
		const shared = world.rt.next_uid; // everything below exists with the same UID in every player's copy of this world
		let pkg = null, what = "world character";
		if (msg.resync) { pkg = await currentPackage(); what = "own character"; }
		else if (msg.me) { pkg = msg.me; what = "own character"; }
		else if (mp.newChar) { pkg = mp.newChar; what = "new character"; }
		if (pkg) W.splicePackage(world, pkg, G.data, { rename });
		mp.newChar = null;
		mod.log("world ready, loading");
		mod.log(`${msg.resync ? "resyncing" : "joining"}: world saved ${msg.savedAt ? new Date(msg.savedAt).toLocaleTimeString() : "?"}, ${what}`);
		clearRemotes();
		animals.incoming.clear(); animals.owned.clear(); animals.claims.clear(); animals.local.clear(); animals.unseen.clear();
		mpWorld = true; // from here on the game's own saves must not land in the single-player slots
		edits.applying = true; // the load itself destroys/creates everything - none of that is an edit
		// every mod-drawn instance (other players, their items, mirrored animals/effects) goes first - see G.destroyGhosts
		G.destroyGhosts();
		try { prepWorld(world); } catch (err) { mod.warn("world prep:", err); } // (again here: a world saved by an older simulator)
		await new Promise(r => setTimeout(r, 50)); // let the engine finish destroying them before the load
		try { await G.loadState(JSON.stringify(world)); } finally { edits.applying = false; }
		// The simulator's world is the reference: any UID in it means the same object for players who loaded a save of it.
		Object.assign(edits, { shared: SIM ? Infinity : shared, pending: [], out: { c: [], d: [], u: [] } });
		edits.mine.clear(); edits.theirs.clear(); edits.ground.clear(); edits.seen.clear(); edits.thrown.clear();
		await afterLoad();
		// The world save can be up to a minute old (autosave): its clock is behind - about an in-game hour. Put the
		// latest time/weather/sky from the simulator back right away instead of showing the old hour until the next update.
		if (!SIM && mp.env) applyEnv(mp.env);
		const junk = clearViewTrunks();
		if (junk) mod.log(`removed ${junk} stray trunk(s) sitting on living trees`);
		if (!SIM) restoreCanopies();
		fitScreen();
		mp.lastResync = Date.now();
		if (SIM) return simStarted();
		if (isNew) return openCreator();
		if (!msg.resync) {
			mp.dead = false;
			setMyStatus("game");
			banner(null);
			chat.system(`Joined ${net.server.name}. ${net.players.filter(p => p.status === "game" && p.id !== net.myId).length} other player(s) in the world. Press T to chat.`);
		}
	}

	// New player: the game's own character creator, inside the server's world (nothing is generated). The game opens it
	// from God mode's "Survive!" button - and the way into God mode on Normal is dying. So: load the world with a
	// placeholder character, let the game's death -> God mode -> Survive! flow run behind a cover, and the creator
	// comes up in the real world. START = you're in. Other players don't see any of this (we're not "in game" yet).
	const cover = el("div", { style: "position:fixed;inset:0;z-index:19;display:none;align-items:center;justify-content:center;background:#000;color:#f3e6a0;font:1.4em ArialRoundedMTBold,Arial,sans-serif" }, "Opening the character creator...");
	document.body.appendChild(cover);
	const waitFor = async (test, ms) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { try { if (test()) return true; } catch {} } return false; };
	function clickInstance(inst) {
		const canvas = document.querySelector("canvas"), p = G.layerToCss(G.layerOf(inst), inst.x, inst.y);
		if (!canvas || !p) return false;
		const opts = { clientX: p[0], clientY: p[1], bubbles: true, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1 };
		canvas.dispatchEvent(new PointerEvent("pointermove", { ...opts, buttons: 0 }));
		setTimeout(() => {
			canvas.dispatchEvent(new PointerEvent("pointermove", { ...opts, buttons: 0 }));
			canvas.dispatchEvent(new PointerEvent("pointerdown", opts));
			setTimeout(() => canvas.dispatchEvent(new PointerEvent("pointerup", { ...opts, buttons: 0 })), 60);
		}, 120);
		return true;
	}
	async function openCreator() {
		mp.status = "character"; mp.sawCreator = false; mp.creatorHidden = 0; mp.lastCreator = Date.now();
		cover.style.display = "flex";
		try {
			// A world saved paused (older saves) loads frozen - the death below would never happen.
			for (let i = 0; i < 5 && G.isPaused(); i++) { G.togglePause(); await sleep(200); }
			G.set(G.player, "HealthP", -1); // (0 isn't dead yet - it's below 0)
			// "You have died..." -> Enter -> God mode. (Depending on the world's settings - and on a slow PC - the death
			// screen may be skipped or take a while, so: whichever comes first, for up to a minute.)
			const survive = () => G.all("Buttnew").find(b => G.get(b, "BID") === 6.06 && b.isVisible);
			const died = () => G.all("tx_MessageTITLE").some(t => t.isVisible && /died/i.test(t.text));
			const creatorUp = () => G.layer("NewPlayerMenu")?.isVisible;
			// Fast path: as soon as the game is dead (death screen or God mode), run what God mode's confirmed
			// "Survive!" runs - the event function StartSurvival - instead of pressing Enter and clicking the button
			// (synthetic input was what got stuck in the real game). Falls back to the clicks below if it doesn't open.
			if (await waitFor(() => died() || G.getGlobal("MODE") === 1, 15000)) {
				for (let i = 0; i < 3 && !creatorUp(); i++) {
					// What the confirmed Survive! button does (event 705261338176670): RicordaTS = 1, MODE = 2 (survival),
					// AggTimePanel, StartSurvival. Without MODE = 2 the HUD never comes back.
					try {
						G.setGlobal("RicordaTS", 1); G.setGlobal("MODE", 2);
						self.c3_callFunction("AggTimePanel", []);
						self.c3_callFunction("StartSurvival", []);
					} catch (err) { mod.warn("StartSurvival failed", err); }
					await waitFor(creatorUp, 2500);
				}
			}
			if (creatorUp()) { closeTutorial(); banner("Make your character and press START."); return; }
			mod.warn("creator didn't open from StartSurvival - falling back to God mode's button");
			for (const end = Date.now() + 60000; !survive(); await sleep(150)) {
				if (Date.now() > end) throw new Error("no God mode after dying");
				if (died()) { await sleep(400); await G.key("Enter", "Enter", 13, 80); await sleep(600); }
			}
			try { G.setGlobal("TutorialGod", 0); } catch {}
			// God mode: Survive! (BID 6.06), then again to confirm ("Sure?")
			await sleep(300);
			closeTutorial();
			clickInstance(survive()); await sleep(700);
			if (survive()) { clickInstance(survive()); }
			if (!await waitFor(() => G.layer("NewPlayerMenu")?.isVisible, 6000)) throw new Error("the creator didn't open");
			closeTutorial();
			banner("Make your character and press START.");
		} catch (err) {
			// Never leave a new player in God mode's free camera: back to the lobby, they can press Play again.
			mod.warn(`couldn't open the character creator (${err.message}) - back to the lobby`);
			setMyStatus("lobby");
			toLobby("Couldn't open the character creator - press Play to try again.");
		} finally { cover.style.display = "none"; }
	}
	// Runs every second while making a character (see the 1 s loop): START pressed -> in the world.
	async function watchCharacter() {
		if (apes.layoutName !== GAME_LAYOUT) return;
		if (!G.ready || !G.alive(G.player)) G.scan();
		if (G.layer("NewPlayerMenu")?.isVisible) { mp.sawCreator = true; mp.creatorHidden = 0; return; }
		if (!mp.sawCreator || !G.scan() || ++mp.creatorHidden !== 2) return;
		const pn = String(G.get(G.player, "PName") || "").trim();
		if (!pn || /^unnamed$/i.test(pn)) G.set(G.player, "PName", playerName.trim());
		closeTutorial();
		findLocalBody();
		mp.dead = false;
		mp.status = "joining"; setMyStatus("game");
		banner(null);
		snapshot().catch(() => {}); // save the new character right away
		chat.system(`Welcome to ${net.server.name}, ${playerName.trim()}! Press T to chat.`);
	}

	// The server sent us back to the lobby (its world simulator isn't running): never keep playing a world nobody hosts.
	// In the world: back to the main menu the way the game's own "Main Menu" does it (reload) - the lobby reopens after it.
	async function toLobby(reason) {
		if (SIM) return;
		// Save the character first (the server still takes it): else the last <30 s of play would be lost.
		if (mp.status === "game" && !mp.dead) { banner(reason || "Back to the lobby..."); await snapshot({ final: true }).catch(() => {}); }
		mp.status = "lobby";
		cover.style.display = "none";
		banner(null);
		if (apes.layoutName === GAME_LAYOUT) {
			sessionStorage.setItem(STORE + "kicked", reason || "");
			banner(reason || "Back to the lobby...");
			setTimeout(() => location.reload(), 1500);
			return;
		}
		open();
		setStatus(reason || "", "ats-bad");
	}

	/** No survival tutorial in multiplayer: switch it off and close its message box. */
	function closeTutorial() {
		try { G.setGlobal("TutorialSurv", 0); G.setGlobal("TutorialGod", 0); } catch {}
		for (const n of ["PanelMESSAGE", "tx_MessageTITLE", "tx_MessageTEXT", "tx_MessageOBJECTIVE", "MessageSkipDx", "MessageSkipSx"])
			for (const i of G.all(n)) i.isVisible = false;
	}
	async function afterLoad() {
		for (let i = 0; i < 100 && apes.layoutName !== GAME_LAYOUT; i++) await sleep(50);
		await sleep(300);
		G.scan();
		findLocalBody();
		closeTutorial();
		for (const l of ["Player1", "Player2", "Player3", "OmbraPlayer", "PlayerFX"]) { const L = G.layer(l); if (L) L.isVisible = true; }
		noPause(); // the game can come out of a load paused; multiplayer worlds never are (see noPause)
		// A character saved in the middle of a swing comes back stuck: AttackMode 2 = "swinging" (1 = combat stance ready),
		// but no swing is running any more, so E / R / click do nothing and combat mode can't be toggled. Back to ready.
		if (!SIM && G.alive(G.player)) {
			if (G.get(G.player, "AttackMode") === 2) { G.set(G.player, "AttackMode", 1); mod.log("character was saved mid-swing - back to combat stance"); }
			if (G.get(G.player, "AttackStage")) G.set(G.player, "AttackStage", 0);
		}
	}

	// ---------------- world simulator mode (the server's own hidden copy of the game) ----------------
	const statue = { vars: null };
	function simStarted() {
		// The world's player character stays frozen + invisible in a corner: the game needs one, nobody plays it.
		statue.vars = G.allVars(G.player);
		holdStatue();
		// A server without a GPU runs this hidden game at ~15-25 fps; the engine's 1/30 s per-frame cap would make the
		// world's clock (and everything else) run slower than real time. Allow up to 0.25 s per frame here.
		const old = G.setMaxDt(0.25);
		mod.log(old == null ? "simulator: couldn't lift the frame-time cap" : `simulator: frame-time cap ${old.toFixed(4)} -> 0.25 s`);
		mp.status = "game";
		send({ t: "status", status: "game" });
		mp.lastWorldSave = Date.now();
		mod.log("simulator: running the world");
	}
	function holdStatue() {
		const p = G.player;
		if (!SIM || !statue.vars || !G.alive(p)) return;
		p.x = SIM_PARK.x; p.y = SIM_PARK.y;
		const v = G.vars(p);
		if (v) for (const n in statue.vars) v.set(n, statue.vars[n]);
	}
	let wantPause = false;
	// ogg_FruitTree is every gatherable fruit; which one is its animation
	const GIVE_KINDS = { Berry: "Bacca", Coconut: "CoccoClose", PineCone: "PineCone", Mushroom: "Mushroom" };
	// admin /give: items dropped on the ground around me - the instancecreate hook shares them like any item I drop
	function giveItems(item, n) {
		const p = G.player, kind = GIVE_KINDS[item], type = kind ? "ogg_FruitTree" : "ogg_" + item;
		if (!G.alive(p) || !G.data.typesByName.has(type)) return chat.system(`Can't give ${item}.`);
		for (let k = 0; k < n; k++) {
			const a = Math.random() * Math.PI * 2, d = 40 + Math.random() * 60;
			const i = G.create(type, "Oggetti", p.x + Math.cos(a) * d, p.y + Math.sin(a) * d);
			if (kind) G.setAnim(i, kind, 0);
		}
		chat.system(`Gave ${n}× ${item} (on the ground next to you).`);
	}
	// ---------------- admin /time: set the time of day, instantly ----------------
	// How the game's day works (2EveGame, groups CONTATORI + GIORNO-NOTTE): HourCount goes up every TIMEHOUR s. When it
	// reaches 5, one event schedules the whole day with Waits: after W0 = (24 - DaySeasonN*4/3)*TIMEHOUR/8 the dawn sprite
	// Alba is created (fades: in TH/2, hold TH/4, out 1.25*TH; at its end -> day: Gamma 0.75, the sun SoleLuna starts at
	// x=720 moving left at 720/DayLength px/s); MidDayNight 1 -> 2 at W0+DayLength/2+TH; at W0+DayLength the night overlay
	// NotteSprite is created (fades in over 2*TH), which creates the sunset sprite Tramonto (same fades; at its end ->
	// night: Gamma 1.5, the moon from x=0 moving right at 720/(24*TH-DayLength)); MidDayNight 3 after 2*TH, then 4
	// after (24*TH-DayLength)/2-TH. At the next dawn Alba fades NotteSprite out (2*TH) and destroys it.
	// So "it is h:00" = a point t on that schedule. Setting the time puts every piece where it would be at t: the clock,
	// the pending Waits (the event sheets' own saved state), the sky sprites' fade stages, the sun/moon position and speed.
	// Nothing else in the world moves - it isn't fast-forwarded.
	// SIDs from data.json (DinoSystem 0.99.1). A saved Wait resumes AT the action after the Wait (its "act").
	const DAY = { hour5: 952957092358100, hour5Acts: { waitDawn: 579484825087571, waitNoon: 990585139717941, waitSunset: 853862247609683 },
		night: 778711875047219, nightActs: { wait3: 913108166617358, wait4: 367082624385517 },
		eco: 698798398232509, ecoWait1: 370945156958440, clock: 6243653200548188,
		fade: { Alba: 836015787351374, Tramonto: 3406657524489606, NotteSprite: 2318269303479279 },
		sunBullet: 3531361341720669, shadowBullet: 954196634945608 };
	function setFade(inst, type, d, fit, wt, fot) { // d seconds into a fade-in / hold / fade-out
		G.instJson(inst, j => {
			const f = j.behs?.[DAY.fade[type]];
			if (!f) return false;
			f.fit = fit; f.wt = wt; f.fot = fot;
			let s = 0, st = d;
			if (st >= fit) { st -= fit; s = 1; if (st >= f.wt) { st -= f.wt; s = 2; } }
			if (s === 2 && st >= fot) { st = fot; }
			f.s = s; f.st = st;
			// opacity = the colour's alpha (the fade only rewrites it while fading in/out, not while holding)
			const mo = f.mo || 1, op = s === 0 ? mo * d / fit : s === 1 ? mo : mo * (1 - st / fot);
			if (Array.isArray(j.w.c)) j.w.c[3] = op; else j.w.c = [1, 1, 1, op];
		});
	}
	function simSetTime(h) {
		if (!inWorld() || !(h >= 0 && h < 24)) return;
		const g = n => G.getGlobal(n);
		const TH = g("TIMEHOUR"), DL = g("DayLength"), N = 24 * TH, W0 = (24 - g("DaySeasonN") * 4 / 3) * TH / 8;
		const FADE = 2 * TH; // dawn/sunset: TH/2 + TH/4 + 1.25*TH, and the night overlay's 2*TH
		const D0 = W0, D1 = W0 + FADE, S0 = W0 + DL, S1 = S0 + FADE, M4 = S0 + FADE + (N - DL) / 2 - TH;
		const t = (((h - 5) % 24) + 24) % 24 * TH; // seconds since 5:00, when the day's schedule starts
		const now = G.gameTime();
		const layoutW = apes.runtime.layout.width, layoutH = apes.runtime.layout.height;

		// 1. the sky sprites: rebuild from nothing (creating them runs the game's own "on created" events)
		for (const n of ["Alba", "Tramonto", "NotteSprite"]) for (const i of G.all(n)) try { i.destroy(); } catch {}
		const make = (type, layer, x, y) => G.create(type, layer, x, y);
		let phase;
		if (t < D0 || t >= S1) phase = "night"; else if (t < D1) phase = "dawn"; else if (t < S0) phase = "day"; else phase = "sunset";
		const nightT = t >= S1 ? t - S1 : t + N - S1; // seconds into the night (after the sunset finished)
		if (phase !== "day") {
			const notte = make("NotteSprite", "Notte", layoutW / 2, layoutH / 2); // -> its event also creates Tramonto
			for (const i of G.all("Tramonto")) if (phase !== "sunset") try { i.destroy(); } catch {}
			if (phase === "sunset" && !G.all("Tramonto").length) make("Tramonto", "FixedScreen", 360, 230);
			if (notte) {
				if (phase === "night") setFade(notte, "NotteSprite", FADE + Math.min(nightT, 99000), FADE, 99999, FADE);
				if (phase === "sunset") setFade(notte, "NotteSprite", t - S0, FADE, 99999, FADE);
				if (phase === "dawn") setFade(notte, "NotteSprite", FADE + (t - D0), FADE, 0, FADE); // Alba set its hold to 0: fading out
			}
			if (phase === "sunset") for (const i of G.all("Tramonto")) setFade(i, "Tramonto", t - S0, TH / 2, TH / 4, 1.25 * TH);
			if (phase === "dawn") { const a = make("Alba", "FixedScreen", 360, 230); if (a) setFade(a, "Alba", t - D0, TH / 2, TH / 4, 1.25 * TH); }
		}
		G.setGlobal("DawnSunset", phase === "day" ? 0.5 : phase === "night" ? 0 : phase === "dawn" ? 1 : 2);
		G.setGlobal("MidDayNight", t < D0 ? (t + N < M4 ? 3 : 4) : t < W0 + DL / 2 + TH ? 1 : t < S0 + FADE ? 2 : t < M4 ? 3 : 4);
		// steady day/night lighting (during dawn/sunset the game's own AggFxFAST blends it from the overlay every tick)
		const gamma = G.layer("EFFETTI")?.effects?.find(e => e.name === "Gamma");
		if (phase === "day") { gamma?.setParameter(0, 0.75); const l = G.layer("Notte"); if (l) l.opacity = 0; }
		if (phase === "night") gamma?.setParameter(0, 1.5);

		// 2. the sun / moon: where it is at t, and its speed
		const sun = phase === "day" || phase === "sunset";
		const sl = G.all("SoleLuna")[0];
		if (sl) {
			const speed = sun ? 720 / DL : 720 / (N - DL);
			const x = sun ? Math.max(0, 720 - (t - D1) * speed) : Math.min(720, nightT * speed);
			const moonPhase = Object.values(G.instJson(sl)?.ivs || {})[0] || 0; // the moon's frame = its first instance var
			try { G.setAnim(sl, sun ? "Sole" : "Luna", sun ? 0 : moonPhase); } catch {}
			G.instJson(sl, j => {
				const b = j.behs?.[DAY.sunBullet];
				if (b) { b.dx = sun ? -speed : speed; b.dy = 0; b.lx = x; }
				j.w.x = x;
			});
		}
		// the sun's shadows (made at dawn, sliding all day)
		for (const o of G.all("OmbreSOLE")) G.instJson(o, j => {
			const b = j.behs?.[DAY.shadowBullet];
			if (!b || !b.dx) return false;
			const since = (((t - D0) % N) + N) % N, sinceNow = (((curT() - D0) % N) + N) % N;
			j.w.x += b.dx * (since - sinceNow); b.lx = j.w.x;
		});

		// 3. the clock + the event sheets' pending Waits for the day schedule
		const ev = G.eventsState();
		const keep = ev.waits.filter(w => w.ev !== DAY.hour5 && w.ev !== DAY.night && w.ev !== DAY.eco);
		const wait = (evSid, act, inS) => keep.push({ wt: "timer", t: now + inS, st: "", s: false, ev: evSid, sm: [], dsm: null, sols: {}, act });
		if (t < D0) wait(DAY.hour5, DAY.hour5Acts.waitDawn, D0 - t);
		else if (t < W0 + DL / 2 + TH) wait(DAY.hour5, DAY.hour5Acts.waitNoon, W0 + DL / 2 + TH - t);
		else if (t < S0) wait(DAY.hour5, DAY.hour5Acts.waitSunset, S0 - t);
		const nt = t >= S0 ? t - S0 : t + N - S0; // since the night overlay was made
		if (t >= S0 || t < D0) {
			if (nt < FADE) wait(DAY.night, DAY.nightActs.wait3, FADE - nt);
			else if (nt < FADE + (N - DL) / 2 - TH) wait(DAY.night, DAY.nightActs.wait4, FADE + (N - DL) / 2 - TH - nt);
		}
		wait(DAY.eco, DAY.ecoWait1, TH / 6); // the minutes (every TH/6) start again from :00
		ev.waits = keep;
		const every = ev.cnds[DAY.clock]?.ex;
		if (every) every.Every_lastTime = now; // next hour in TIMEHOUR s
		G.loadEventsState(ev);
		G.setGlobal("HourCount", h); G.setGlobal("Minuti", 0); G.setGlobal("MinutiStatic", 0);
		mod.log(`time set to ${h}:00 (${phase})`);
	}
	function curT() { const TH = G.getGlobal("TIMEHOUR"); return ((((G.getGlobal("HourCount") - 5) % 24) + 24) % 24) * TH + (G.getGlobal("Minuti") || 0) / 60 * TH; }
	async function simPause(on) {
		wantPause = on;
		if (!inWorld()) return;
		if (G.isPaused() !== on) G.togglePause();
	}
	// ---------------- never stuck ----------------
	// The game only lets you walk when nothing it is waiting for is still running. If something leaves one of those
	// states on for good (an older version of this mod did, and it's saved with the character), WASD stops working.
	// Every second: anything known to be stuck is reset; and if you hold a movement key and don't move or turn for a
	// few seconds, every blocker is checked and the player's state is logged.
	const held = new Set();
	window.addEventListener("keydown", e => held.add(e.keyCode), true);
	window.addEventListener("keyup", e => held.delete(e.keyCode), true);
	window.addEventListener("blur", () => held.clear());
	const stuck = { drop: 0, still: 0, aim: 0, pos: null };
	/** Stop the hands' action swings (SineArmAzione) - the game waits for them to end before you can move again. */
	function stopArmSwings() {
		for (const n of ["PlayerPUGNO1", "PlayerPUGNO2"]) for (const i of G.all(n))
			G.instJson(i, j => { let ch = false; for (const b of Object.values(j.behs || {})) if (b && "mag" in b && "p" in b && b.e) { b.e = false; ch = true; } return ch; });
	}
	function unstick() {
		if (!inWorld() || G.layer("NewPlayerMenu")?.isVisible) return;
		const pl = G.player, fixed = [];
		// exactly one of each body part (an older version could save other players' bodies into a character)
		for (const [name] of BODY) {
			const list = G.all(name);
			if (list.length > 1) for (const i of list) if (G.layerOf(i) === REMOTE_LAYER && !G.ghosts.has(i)) { try { i.destroy(); } catch {} fixed.push("extra " + name); }
		}
		if (fixed.length) findLocalBody();
		const crowns = fixCrowns();
		if (crowns) fixed.push(`${crowns} tree crown(s)`);
		// a grab/drop arm animation lasts well under a second
		if (G.get(pl, "DropAnim")) { if (++stuck.drop >= 4) { stopArmSwings(); G.set(pl, "DropAnim", 0); fixed.push("arm animation"); stuck.drop = 0; } } else stuck.drop = 0;
		// aim mode (hold the aim key - Alt - with a throwable: the camera follows the mouse far out) only lasts while the
		// key is held. A crash mid-aim saved Aiming = 1 with the character: the view then roamed the map edge for good.
		if (G.get(pl, "Aiming") && !held.has(G.getGlobal("KeyAimMode"))) {
			if (++stuck.aim >= 2) {
				try { self.c3_callFunction("FineAimMode", []); } catch {}
				if (G.get(pl, "Aiming")) G.set(pl, "Aiming", 0);
				fixed.push("aim mode"); stuck.aim = 0;
			}
		} else stuck.aim = 0;
		const keys = ["KeyForward", "KeyBackwards", "KeyTurnLeft", "KeyTurnRight"].map(n => G.getGlobal(n));
		const trying = keys.some(k => held.has(k)) && !G.layer("ExitMenu")?.isVisible;
		const pos = [Math.round(pl.x), Math.round(pl.y), Math.round(pl.angle * 100)].join();
		stuck.still = trying && pos === stuck.pos ? stuck.still + 1 : 0;
		stuck.pos = pos;
		if (stuck.still >= 3) {
			stuck.still = 0;
			const vars = Object.fromEntries(["Busy", "DropAnim", "DragPRE", "DraggingP", "Holding", "Wielding", "AttackStage", "Jumping", "BuildMode", "InBedroll", "HealthP"].map(n => [n, G.get(pl, n)]));
			mod.warn("can't move?", JSON.stringify({ vars, Paused: G.getGlobal("Paused"), timeScale: G.getTimeScale(), MODE: G.getGlobal("MODE") }));
			if (G.isPaused() || G.getTimeScale() === 0) { G.setGlobal("Paused", 1); G.togglePause(); if (G.getTimeScale() === 0) G.setTimeScale(G.getGlobal("RicordaTS") || 1); fixed.push("pause"); }
			if (vars.DropAnim) { stopArmSwings(); G.set(pl, "DropAnim", 0); fixed.push("arm animation"); }
			if (vars.DraggingP > 0 && !G.inst(vars.DraggingP)) { G.set(pl, "DraggingP", 0); fixed.push("drag"); }
		}
		if (fixed.length) mod.warn(`unstuck: ${fixed.join(", ")}`);
	}

	// Multiplayer has no paused state: whenever the game is paused (a paused save, the ESC menu, anything) it's
	// unpaused right away through the game's own "Pausa" function, so time, music and UI come back exactly as with P.
	function noPause() {
		if (SIM || !inWorld() || G.layer("NewPlayerMenu")?.isVisible) return;
		if (G.layer("ExitMenu")?.isVisible) {
			// The ESC menu stays usable, but the world keeps running behind it. Pausa won't run while it's open, so the
			// pause is lifted by hand (Paused flag, time scale, "PAUSED" title) - and redone properly when it closes.
			if (G.isPaused() || G.getTimeScale() === 0) {
				G.setGlobal("Paused", 0);
				G.setTimeScale(G.getGlobal("RicordaTS") || 1);
				mp.menuUnpaused = true;
			}
			for (const n of ["tx_PAUSEDtext", "SubPause"]) for (const t of G.all(n)) if (t.isVisible) t.isVisible = false;
			return;
		}
		if (mp.menuUnpaused) {
			// Menu closed: the game expects to still be paused, and only its real unpause gives you your controls back
			// (SetCombatMouse, sounds, UI time scales). So put the pause back and let Pausa undo it.
			mp.menuUnpaused = false;
			if (!G.isPaused()) G.setGlobal("Paused", 1);
		}
		if (G.isPaused()) G.togglePause();
	}
	// Time of day, weather, season, temperature: the simulator's world is the truth - everyone gets its values.
	const ENV_GLOBALS = ["TIMEHOUR", "Minuti", "MinutiStatic", "HourCount", "MidDayNight", "DawnSunset", "DayCount", "DayRelative", "YearCount",
		"Season", "DaySeasonN", "DayLength", "LightFactor", "Drought", "isRaining", "RainStage", "MaxGoccia", "GoccRain", "GoccSnow", "GoccDiv",
		"Rain", "isLightning", "isWindy", "WindPower", "WindPowerMAX", "WindFolata", "SnowTrend", "TempBASE", "Temp1Season", "Temp2HumidityWind",
		"Temp3RainSnow", "Temp4Sun1", "Temp4Sun2", "Temp5Trend", "Temp5Night", "TempAMBIENT", "HumidityTrend", "Humidity", "HumidityTrendBASE",
		"AsteStage", "AsteLevel"];
	// The sky isn't the clock: day/night on screen is drawn by sprites the game spawns and fades on its own timers
	// (Alba = dawn, Tramonto = sunset, NotteSprite = the night overlay, SoleLuna = sun/moon). Copying only the clock left
	// each screen's fades running on their own - sleeping (time x10 for you only) raced yours into night, then the
	// server's clock pulled the hour back to daytime: night in the middle of the day. So the simulator sends the sprites'
	// whole state (opacity, fade timers, animation) and every player's sky is set to it.
	const SKY = { Alba: "FixedScreen", Tramonto: "FixedScreen", NotteSprite: "Notte", SoleLuna: "RiflessoSole" };
	const skyMissing = {};
	function envNow() {
		const v = {};
		for (const n of ENV_GLOBALS) { const x = G.getGlobal(n); if (typeof x === "number") v[n] = x; }
		v.fps = apes.runtime.framesPerSecond; // shown in players' HUD
		v.sky = {};
		for (const t in SKY) v.sky[t] = G.all(t).map(i => G.instJson(i)).filter(Boolean);
		// the lighting the sky events set (day/night gamma, the night layer) - set once at dawn/sunset, so players who
		// joined or had the time changed in between would keep the wrong one
		try { v.gamma = G.layer("EFFETTI").effects.find(e => e.name === "Gamma").getParameter(0); } catch {}
		try { v.notte = G.layer("Notte").opacity; } catch {}
		return v;
	}
	function applySky(sky) {
		for (const t in SKY) {
			const want = sky[t];
			if (!Array.isArray(want)) continue;
			const have = G.all(t);
			for (let n = have.length - 1; n >= want.length; n--) try { have[n].destroy(); have.pop(); } catch {}
			// missing here: wait one more second first (this game's own day/night may be about to spawn it)
			if (have.length < want.length) {
				if ((skyMissing[t] = (skyMissing[t] || 0) + 1) >= 2) for (let n = have.length; n < want.length; n++) {
					const w = want[n].w || {};
					const inst = G.create(t, SKY[t], w.x || 0, w.y || 0);
					if (inst) have.push(inst);
				}
			} else skyMissing[t] = 0;
			for (let n = 0; n < Math.min(have.length, want.length); n++) {
				const src = want[n];
				G.instJson(have[n], j => { for (const k in src) if (k !== "uid") j[k] = src[k]; });
			}
		}
	}
	function applyEnv(v) {
		if (!SIM && v) { mp.env = v; mp.serverFps = v.fps; }
		if (SIM || !inWorld() || !v) return;
		const hm = G.getGlobal("HourCount") + ":" + G.getGlobal("Minuti");
		for (const n of ENV_GLOBALS) if (typeof v[n] === "number" && G.getGlobal(n) !== v[n]) try { G.setGlobal(n, v[n]); } catch {}
		// the HUD clock is only redrawn by the game's own hour/minute ticks - redraw it when the server's time differs
		// (the HUD's "Day N | hh:mm" text is written by the game's AggTestiECO(minutes), every TIMEHOUR/6)
		if (hm !== G.getGlobal("HourCount") + ":" + G.getGlobal("Minuti")) try { self.c3_callFunction("AggTestiECO", [G.getGlobal("Minuti") || 0]); } catch {}
		if (v.sky) try { applySky(v.sky); } catch (err) { if (!applySky.failed) mod.warn("sky sync:", err); applySky.failed = true; }
		unscaleNight(); // (the brightness slider's change is put back first, so it's never taken for the real value)
		if (typeof v.gamma === "number") try { G.layer("EFFETTI").effects.find(e => e.name === "Gamma").setParameter(0, v.gamma); } catch {}
		if (typeof v.notte === "number") try { G.layer("Notte").opacity = v.notte; } catch {}
	}
	/** A player's edit, checked here (it has to make sense in the real world, near that player) before anyone gets it. */
	function simEdit(msg) {
		if (!inWorld() || !Array.isArray(msg.at)) return;
		const [ax, ay] = msg.at;
		const near = (x, y, r) => Math.hypot(x - ax, y - ay) < r; // players only break/take what they touch (TOUCH) - this allows for lag
		const ok = { c: [], d: [], u: [] };
		const target = e => e.k ? edits.theirs.get(e.k) : G.inst(e.uid);
		for (const c of msg.c || []) {
			if (typeof c.type !== "string" || !(BREAKABLE.test(c.type) || BUILD.test(c.type))) continue;
			// what a chopped tree leaves (trunk, old tree) that the world already has right there: don't make a second one
			if (CHOP_LEFTOVER.test(c.type) && G.all(c.type).some(t => Math.abs(t.x - c.x) + Math.abs(t.y - c.y) < 40)) continue;
			if (near(c.x, c.y, /^ogg_/.test(c.type) ? 1100 : 600)) ok.c.push(c); // thrown items land far away
		}
		for (const d of msg.d || []) {
			const i = target(d);
			if (i && G.alive(i) && (d.k || i.objectType.name === d.type) && near(i.x, i.y, 250)) ok.d.push(d);
		}
		for (const u of msg.u || []) {
			const i = target(u);
			if (!i || !G.alive(i) || !(u.k || i.objectType.name === u.type) || !near(i.x, i.y, 400)) continue;
			if (u.nx !== undefined && !(typeof u.nx === "number" && typeof u.ny === "number" && near(u.nx, u.ny, 400))) { delete u.nx; delete u.ny; } // moves only within reach
			ok.u.push(u);
		}
		if (!ok.c.length && !ok.d.length && !ok.u.length) return;
		onEdit(ok);
		send({ t: "edit", from: msg.id, ...ok });
	}

	// Resync (not the host): reload the host's latest world with your current character, so nothing drifts.
	function resyncDue() {
		const m = net.server?.resync;
		return m > 0 && !isHost() && mp.status === "game" && Date.now() - mp.lastResync > m * 60000;
	}

	// ---------------- saving (your character; the world if you're the host) ----------------
	async function currentPackage() {
		const save = JSON.parse(await G.saveState());
		W.stripUids(save, remoteUids());
		return W.extractPackage(save, G.data);
	}
	async function snapshot({ final = false, world: wantWorld = false, template = false } = {}) {
		if (mp.saving || !inWorld() || (mp.dead && !wantWorld)) return;
		mp.saving = true;
		const ws = net.ws; // a final save on disconnect still goes out on the closing socket
		const send = msg => ws?.readyState === 1 && ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
		try {
			const t0 = performance.now();
			// the simulator idles paused when nobody's in the world - the saved world never is
			const unpaused = SIM && G.isPaused() && G.togglePause();
			let json;
			try { json = await G.saveState(); } finally { if (unpaused && wantPause) G.togglePause(); }
			const saveObj = JSON.parse(json);
			W.stripUids(saveObj, remoteUids());
			if (W.playerCount(saveObj, G.data) !== 1) { mod.warn("skipping save: unexpected player count"); return; }
			if (!mp.dead && !SIM) { // a dead character isn't saved (the server already reset it); the world still is
				const pkg = W.extractPackage(saveObj, G.data);
				send({ t: "playersave", data: pkg });
				if (template) edits.shared = saveObj.rt.next_uid;
				flushEdits();
				if (template) send({ t: "template", data: pkg });
			}
			if (wantWorld) { prepWorld(saveObj); send(`{"t":"worldsave","data":${JSON.stringify(JSON.stringify(saveObj))}}`); mp.lastWorldSave = Date.now(); }
			mp.lastSave = Date.now();
			if (!final) mod.log(`saved ${wantWorld ? "world + " : ""}character (${Math.round(performance.now() - t0)} ms)`);
		} finally { mp.saving = false; }
	}

	// ---------------- other players' bodies ----------------
	const local = { parts: [] }; // the local player's body part instances (in BODY order)
	function findLocalBody() {
		const avatar = remoteUids();
		local.parts = BODY.map(([name]) => G.all(name).find(i => !avatar.has(i.uid)) || null);
	}
	function remoteUids() {
		const s = new Set();
		for (const r of remotes.values()) for (const p of [...r.parts, ...r.held]) if (p.inst) s.add(p.inst.uid);
		return s;
	}
	function clearRemotes() { for (const id of [...remotes.keys()]) removeRemote(id); }
	function removeRemote(id) {
		const r = remotes.get(id);
		if (!r) return;
		for (const p of [...r.parts, ...r.held, ...r.fxs.values()]) if (p.inst && G.alive(p.inst)) try { p.inst.destroy(); } catch {}
		remotes.delete(id);
	}
	function onRemoteState(msg) {
		if (!inWorld() || msg.id === net.myId) return;
		let r = remotes.get(msg.id);
		if (!r) {
			r = { id: msg.id, name: "", snaps: [], parts: [], held: [], look: null, pose: null, objs: new Map(), fxs: new Map() };
			remotes.set(msg.id, r);
		}
		r.name = msg.n;
		if (msg.look) r.look = msg.look;
		if ((msg.o || msg.f || msg.fg) && !SIM) onMirror(r, msg); // nobody watches the simulator's screen
		if (msg.snd) playRemoteSounds(msg.snd, msg.x, msg.y);
		r.hp = msg.hp; r.hpMax = msg.hm;
		r.snaps.push({ t: performance.now(), x: msg.x, y: msg.y, a: msg.a, js: +msg.js || 1, p: msg.p, h: msg.h || [] });
		if (r.snaps.length > 30) r.snaps.splice(0, r.snaps.length - 30);
	}
	function ensureParts(r) {
		if (r.parts.length && r.parts.every(p => !p.inst || G.alive(p.inst))) return;
		for (const p of r.parts) if (p.inst && G.alive(p.inst)) try { p.inst.destroy(); } catch {}
		// Other players live on the animals' layer, not the player layers: the game zooms those around *your* character
		// when you jump, which would make everyone else jump with you. Created in the local body's draw order.
		const rank = { Player1: 0, OmbraPlayer: 1, Player2: 2, Player3: 3 };
		const order = BODY.map((b, i) => ({ b, i, z: rank[b[1]] * 1e6 + (local.parts[i]?.zIndex ?? i) })).sort((a, b) => a.z - b.z);
		r.parts = BODY.map(([name, layer]) => ({ name, layer, inst: null }));
		// ghosts: drawn, but invisible to the game's events (they'd act on the copy as if it were your own body - see game.js)
		for (const { b: [name], i } of order) r.parts[i].inst = G.createGhost(name, REMOTE_LAYER, PARK, PARK);
	}
	// Interpolated remote pose at render time.
	function poseAt(r, t) {
		const s = r.snaps;
		if (!s.length) return null;
		if (t <= s[0].t || s.length === 1) return s[0];
		for (let i = s.length - 1; i > 0; i--) {
			if (s[i - 1].t <= t) {
				const a = s[i - 1], b = s[i];
				if (t >= b.t) return b;
				const k = (t - a.t) / (b.t - a.t);
				return { x: lerp(a.x, b.x, k), y: lerp(a.y, b.y, k), a: lerpAngle(a.a, b.a, k), js: lerp(a.js, b.js, k),
					p: b.p.map((pb, j) => { const pa = a.p[j]; if (!pa || !pb) return pb; return [lerp(pa[0], pb[0], k), lerp(pa[1], pb[1], k), lerpAngle(pa[2], pb[2], k), lerp(pa[3], pb[3], k), lerp(pa[4], pb[4], k), pb[5], pb[6], pb[7], pb[8]]; }) };
			}
		}
		return s[s.length - 1];
	}
	// Items in your hands / on your body: item sprites right at the player that aren't lying on an item layer.
	const GROUND_LAYERS = new Set(["Oggetti", "OggFlow", "OggTop", "Proiettili"]);
	let itemTypes = null;
	function heldItems() {
		itemTypes ||= [...G.data.typesByName.keys()].filter(n => /^ogg_/.test(n));
		const pl = G.player, mine = remoteUids(), out = [];
		for (const n of itemTypes) for (const i of G.all(n))
			if (i.isVisible && Math.abs(i.x - pl.x) < 40 && Math.abs(i.y - pl.y) < 40 && !mine.has(i.uid) && !GROUND_LAYERS.has(G.layerOf(i))) out.push(i);
		return out.slice(0, 6);
	}
	function drawHeld(r, pose) {
		const want = (r.snaps[r.snaps.length - 1].h || []);
		// (re)create when the set of item types changes
		const sig = want.map(h => h[0] + "@" + h[1]).join(",");
		if (r.heldSig !== sig || r.held.some(h => !h.inst || !G.alive(h.inst))) {
			for (const h of r.held) if (h.inst && G.alive(h.inst)) try { h.inst.destroy(); } catch {}
			r.held = want.map(h => ({ inst: G.createGhost(h[0],PLAYER_LAYERS.has(h[1]) ? REMOTE_LAYER : h[1], PARK, PARK) }));
			r.heldSig = sig;
		}
		// held items move with the body: offset from the latest snapshot, applied to the interpolated pose
		const last = r.snaps[r.snaps.length - 1];
		want.forEach((h, k) => {
			const inst = r.held[k]?.inst;
			if (!inst) return;
			const js = PLAYER_LAYERS.has(h[1]) ? pose.js || 1 : 1;
			inst.x = pose.x + (h[2] - last.x) * js; inst.y = pose.y + (h[3] - last.y) * js; inst.angle = h[4]; inst.width = h[5] * js; inst.height = h[6] * js;
			inst.opacity = h[9]; inst.isVisible = true;
			G.setAnim(inst, h[7], h[8]);
		});
	}
	function parkRemotes() {
		for (const r of remotes.values()) for (const p of [...r.parts, ...r.held]) if (p.inst) { p.inst.x = PARK; p.inst.y = PARK; }
	}
	function drawRemotes() {
		const now = performance.now() - INTERP_MS;
		for (const r of remotes.values()) {
			const pose = poseAt(r, now);
			if (!pose || performance.now() - r.snaps[r.snaps.length - 1].t > 5000) { r.pose = null; for (const p of [...r.parts, ...r.held]) if (p.inst) p.inst.isVisible = false; continue; }
			r.pose = pose;
			ensureParts(r);
			const js = pose.js || 1; // their jump: the game zooms their body layers on their screen
			r.parts.forEach((p, i) => {
				const s = pose.p[i], inst = p.inst;
				if (!inst || !s) return;
				const k = p.layer === "Player1" ? 1 : js;
				inst.x = pose.x + (s[0] - pose.x) * k; inst.y = pose.y + (s[1] - pose.y) * k; inst.angle = s[2]; inst.width = s[3] * k; inst.height = s[4] * k;
				inst.isVisible = !!s[5]; inst.opacity = s[8];
				G.setAnim(inst, s[6], s[7]);
				applyLook(inst, r.look?.[i]);
			});
			drawHeld(r, pose);
		}
		drawMirror();
		hoverRemotes();
	}

	// Players collide: other bodies are ghosts the game's own collisions never see, so each game pushes *its own*
	// player out of the others (both sides do it, so two players stop against each other instead of overlapping).
	// Body size = the game's own player collider.
	function collidePlayers() {
		const p = G.player;
		if (!p || mp.dead || G.layer("NewPlayerMenu")?.isVisible) return;
		const col = G.all("PlayerCollider")[0];
		const minD = 0.3 * (col ? Math.max(24, Math.min(80, Math.max(col.width, col.height))) : 32); // 30% of the body size
		for (const r of remotes.values()) {
			const q = r.pose;
			if (!q || r.dead) continue;
			let dx = p.x - q.x, dy = p.y - q.y;
			const d = Math.hypot(dx, dy);
			if (d >= minD) continue;
			if (d < 0.01) { dx = 1; dy = 0; } else { dx /= d; dy /= d; } // exactly on top: step aside
			const push = minD - Math.max(d, 0.01);
			p.x += dx * push; p.y += dy * push; // (the collider is pinned to the player - it follows)
		}
	}

	// ---------------- native mirroring: what the game draws around a player, on everyone's screen ----------------
	// Bodies: every part's effects (skin tone, hair tint, lighting) + tint. Around a player: the world objects next to
	// them (a tree shaking / falling as it's chopped, a fire being fed) are drawn exactly as on their screen, and what
	// the game spawns there (damage numbers, chips, blood, splashes, sparks) is reproduced and follows the original.
	const mirror = { creating: false, mine: new WeakSet(), sentObj: new Map(), fxOut: new Map(), fxGone: [] };
	const MIRROR_LAYERS = new Set(["Tronchi", "Carcasse", "Oggetti", "OggFlow", "Grass1", "Funghi", "Pulling", "Player1", "Animali1", "Grass2",
		"Fuoco1", "Boulders", "Walls", "OggTop", "Animali2", "OmbraPlayer", "Player2", "PlayerFX", "Player3", "Dragging", "Proiettili",
		"Animali3", "OmbreA", "OmbreD", "OmbreF", "Bloom", "TreeCAPs", "Fuoco2", "Uccelli", "Tags"]);
	// not: bodies/animals/items/buildings (synced on their own), invisible helpers, rain, the cursor tag
	const MIRROR_SKIP = /^(Player|an_|ogg_|Tag|Lago|Cam|Screen|ter_|Goccia|Splash|SubCursor|tx_TextCURSOR)/;
	const MIRROR_RANGE = 140, FX_TRACK_MS = 20000;
	let colorKey;
	/** The instance tint getter/setter (minified): the one whose value is an [r, g, b] array. */
	function tintKey(inst) {
		if (colorKey !== undefined) return colorKey;
		for (let o = Object.getPrototypeOf(inst); o && o !== Object.prototype; o = Object.getPrototypeOf(o))
			for (const k of Object.getOwnPropertyNames(o)) {
				const d = Object.getOwnPropertyDescriptor(o, k);
				if (!d.get || !d.set || k === "animation") continue;
				let v; try { v = inst[k]; } catch { continue; }
				if (v && v.length === 3 && typeof v[0] === "number") return colorKey = k;
			}
		return colorKey = null;
	}
	function lookOf(i) {
		const k = tintKey(i);
		return { c: k ? Array.from(i[k]).map(r3) : null, e: [...i.effects].map(e => {
			const ps = [];
			for (let j = 0; j < 6; j++) { let v; try { v = e.getParameter(j); } catch { break; } if (v === undefined || v === null) break; ps.push(typeof v === "number" ? r3(v) : Array.from(v).map(r3)); }
			return [e.isActive ? 1 : 0, ...ps];
		}) };
	}
	function applyLook(inst, look) {
		if (!look) return;
		const k = tintKey(inst);
		if (k && look.c) try { inst[k] = look.c; } catch {}
		look.e.forEach(([on, ...ps], n) => {
			const e = inst.effects[n];
			if (!e) return;
			try { if (e.isActive !== !!on) e.isActive = !!on; } catch {}
			ps.forEach((v, j) => { try { e.setParameter(j, v); } catch {} });
		});
	}
	// sender: world objects right around me whose look changed since I last sent them
	let mirrorTypes;
	function touchedObjects() {
		mirrorTypes ||= [...G.data.typesByName.keys()].filter(n => BREAKABLE.test(n) && !/^ogg_/.test(n));
		const pl = G.player, out = [], seen = new Set();
		for (const n of mirrorTypes) for (const i of G.all(n)) {
			if (Math.abs(i.x - pl.x) > MIRROR_RANGE || Math.abs(i.y - pl.y) > MIRROR_RANGE || mirror.mine.has(i)) continue;
			seen.add(i.uid);
			const e = [i.uid, n, r1(i.x), r1(i.y), r3(i.angle), r1(i.width), r1(i.height), r3(i.opacity), i.isVisible ? 1 : 0, G.anim(i), G.frame(i)];
			const sig = e.join();
			if (mirror.sentObj.get(i.uid) === sig) continue;
			mirror.sentObj.set(i.uid, sig);
			out.push(e);
		}
		for (const uid of mirror.sentObj.keys()) if (!seen.has(uid)) mirror.sentObj.delete(uid);
		return out.slice(0, 48);
	}
	// sender: things the game spawned around me (tracked from instancecreate, see below)
	function fxEntries() {
		const out = [], now = performance.now();
		for (const [uid, m] of mirror.fxOut) {
			const i = m.inst;
			if (!G.alive(i)) { mirror.fxOut.delete(uid); mirror.fxGone.push(uid); continue; }
			if (now - m.t > FX_TRACK_MS) { mirror.fxOut.delete(uid); continue; } // long-lived: others keep their copy as it is
			out.push([uid, i.objectType.name, G.layerOf(i), r1(i.x), r1(i.y), r3(i.angle), r1(i.width), r1(i.height), r3(i.opacity), i.isVisible ? 1 : 0, G.anim(i), G.frame(i), typeof i.text === "string" ? i.text : null]);
		}
		return out.slice(-40);
	}
	function trackFx(i) {
		if (mirror.creating || mirror.mine.has(i) || !inWorld()) return;
		const n = i.objectType.name, layer = G.layerOf(i);
		if (!MIRROR_LAYERS.has(layer) || MIRROR_SKIP.test(n) || BREAKABLE.test(n) || BUILD.test(n) || !nearMe(i, 300)) return;
		mirror.fxOut.set(i.uid, { inst: i, t: performance.now() });
	}
	// receiver
	function nearestOf(type, x, y, max) {
		let best = null, bd = max;
		for (const i of G.all(type)) { const d = Math.abs(i.x - x) + Math.abs(i.y - y); if (d < bd && !mirror.mine.has(i)) { bd = d; best = i; } }
		return best;
	}
	function onMirror(r, msg) {
		const now = performance.now();
		for (const e of msg.o || []) {
			let m = r.objs.get(e[0]);
			if (!m || !G.alive(m.inst)) {
				// the same object: same UID in the shared world, else the same kind of object right there
				const same = G.inst(e[0]);
				const inst = same && same.objectType.name === e[1] && Math.abs(same.x - e[2]) + Math.abs(same.y - e[3]) < 30 ? same : nearestOf(e[1], e[2], e[3], 20);
				if (!inst) continue;
				m = { inst, orig: { a: inst.angle } };
				r.objs.set(e[0], m);
			}
			m.e = e; m.t = now; m.on = true;
		}
		for (const e of msg.f || []) {
			let m = r.fxs.get(e[0]);
			if (!m) {
				let inst = null;
				mirror.creating = true;
				try { inst = G.createGhost(e[1], PLAYER_LAYERS.has(e[2]) ? REMOTE_LAYER : e[2], e[3], e[4]); } finally { mirror.creating = false; }
				if (!inst) continue;
				mirror.mine.add(inst);
				m = { inst }; r.fxs.set(e[0], m);
			}
			m.e = e; m.t = now;
		}
		for (const uid of msg.fg || []) {
			const m = r.fxs.get(uid);
			if (m && G.alive(m.inst)) try { m.inst.destroy(); } catch {}
			r.fxs.delete(uid);
		}
	}
	// Sounds: what my actions sound like (swings, chops, hits, steps, pain, eating, splashes, a tree falling...) is
	// played for the players around me - quieter with distance, panned to my side. Music, UI and ambience stay local.
	const MY_SOUNDS = /^(AxeChop|BowTende|Burp|Chewing|Cloth|CorpoCade|CritHit|Drink|Drowning|EggCrack|Equipping|Fart|Fiato|FootP|Freccia|Frying|Gore|Blood|Hiccup|Impact|Jump|MoveGrass|MoveTree|NomNom|Pain|Pietruzze|Shovel|SpegneFuoco|Splash|Stone|Swing|Thatch|Throw|TreeFall|Trascina|WoodDrag|WoodHit|Wilhelm|Yawn|Bleah|Ahhh|Russare|Soft)/;
	const SOUND_RANGE = 900;
	const sound = { out: [], playing: false, play: null };
	(function hookAudio(tries = 0) {
		if (SIM) return;
		const iface = self.C3Audio_DOMInterface;
		if (!iface) { if (tries < 60) setTimeout(() => hookAudio(tries + 1), 1000); return; }
		let key = null;
		for (let o = Object.getPrototypeOf(iface); o && o !== Object.prototype && !key; o = Object.getPrototypeOf(o))
			for (const k of Object.getOwnPropertyNames(o)) {
				if (k === "constructor") continue;
				const f = o[k], src = typeof f === "function" ? String(f) : "";
				if (src.includes("originalUrl") && src.includes("isMusic") && src.includes(".Play(")) { key = k; break; }
			}
		if (!key) return mod.warn("sound sharing: the game's audio play method wasn't found");
		const orig = iface[key].bind(iface);
		sound.play = orig;
		iface[key] = t => { if (!sound.playing) try { noteSound(t); } catch {} return orig(t); };
	})();
	function noteSound(t) {
		if (!inWorld() || !t || t.isMusic || t.isLooping) return;
		const name = String(t.originalUrl || "").split("/").pop().replace(/[.]\w+$/, "");
		if (!MY_SOUNDS.test(name)) return;
		const pl = G.player;
		if (t.panning && Math.hypot(t.panning.x - pl.x, t.panning.y - pl.y) > 200) return; // something else, somewhere else
		if (sound.out.length < 8) sound.out.push([t.originalUrl, t.url, t.type, r3(+t.vol || 0)]);
	}
	function playRemoteSounds(list, x, y) {
		if (!sound.play || !inWorld() || !Array.isArray(list)) return;
		const pl = G.player, d = Math.hypot(x - pl.x, y - pl.y);
		if (d > SOUND_RANGE) return;
		const gain = Math.max(0, 1 - d / SOUND_RANGE), pan = Math.max(-1, Math.min(1, (x - pl.x) / 400));
		for (const [originalUrl, url, type, vol] of list.slice(0, 8)) {
			if (!MY_SOUNDS.test(String(originalUrl))) continue;
			sound.playing = true;
			try {
				sound.play({ originalUrl, url, type, isMusic: false, tags: ["ats-remote"], isLooping: false, vol: Math.min(1, +vol || 0) * gain,
					pos: 0, panning: null, stereoPan: pan || 0.0001, off: 0, trueClock: false }).catch?.(() => {});
			} catch {} finally { sound.playing = false; }
		}
	}
	function drawMirror() {
		const now = performance.now(), pl = G.player;
		for (const r of remotes.values()) {
			for (const [k, m] of r.objs) {
				const i = m.inst;
				if (!G.alive(i)) { r.objs.delete(k); continue; }
				// Only the shake/tilt - never fading (a crown fades for whoever stands under it, on their screen only), where it is or how big: that's
				// world state (edits sync it), and moving a solid object could trap someone. When they stop changing it,
				// it goes back to how it looks here.
				const quiet = now - m.t > 400 || (Math.abs(i.x - pl.x) < TOUCH && Math.abs(i.y - pl.y) < TOUCH); // what I'm touching myself is mine
				if (quiet) {
					if (m.on) { m.on = false; i.angle = m.orig.a; }
					if (now - m.t > 5000) r.objs.delete(k);
					continue;
				}
				i.angle = m.e[4]; // only the shake: fading (a crown you stand under), animation and chop stages are not mirrored
			}
			for (const [k, m] of r.fxs) {
				const i = m.inst;
				if (!G.alive(i)) { if (now - m.t > 2000) r.fxs.delete(k); continue; }
				if (now - m.t > 60000) { try { i.destroy(); } catch {} r.fxs.delete(k); continue; }
				const e = m.e;
				i.x = e[3]; i.y = e[4]; i.angle = e[5]; i.width = e[6]; i.height = e[7]; i.opacity = e[8]; i.isVisible = !!e[9];
				G.setAnim(i, e[10], e[11]);
				if (e[12] != null && i.text !== e[12]) try { i.text = e[12]; } catch {}
			}
		}
	}

	// Pointing at another player shows the game's own cursor tag (like an animal's: name + "X-Inspect"); X inspects them.
	const mouse = { x: -1, y: -1 };
	window.addEventListener("pointermove", e => { mouse.x = e.clientX; mouse.y = e.clientY; }, true);
	let hovered = null, cursorTag = null;
	function hoverRemotes() {
		hovered = null;
		const m = mouse.x >= 0 && G.cssToLayer(REMOTE_LAYER, mouse.x, mouse.y);
		if (m) for (const r of remotes.values()) if (r.pose && Math.hypot(r.pose.x - m[0], r.pose.y - m[1]) < 11) { hovered = r; break; }
		if (!hovered) { if (cursorTag) { for (const i of cursorTag) if (G.alive(i)) try { i.destroy(); } catch {} cursorTag = null; } return; }
		// the game's tag objects if it's showing one right now, else our own pair of the same objects
		let name = G.all("tx_TextCURSOR").find(i => i.isVisible), hint = G.all("tx_TextCURSORHint").find(i => i.isVisible);
		if (!name || !hint) {
			if (!cursorTag || cursorTag.some(i => !G.alive(i))) cursorTag = [G.createGhost("tx_TextCURSOR", "UI Condivisa", 0, 0), G.createGhost("tx_TextCURSORHint", "UI Condivisa", 0, 0)];
			[name, hint] = cursorTag;
		}
		if (!name || !hint) return;
		const css = G.layerToCss(REMOTE_LAYER, hovered.pose.x, hovered.pose.y);
		const ui = css && G.cssToLayer("UI Condivisa", css[0], css[1]);
		if (!ui) return;
		const hp = Math.max(0, Math.round(100 * hovered.hp / (hovered.hpMax || 1)));
		name.text = hovered.name;
		hint.text = `[color=${hp > 60 ? "rgb(153,255,0)" : hp > 25 ? "rgb(255,204,0)" : "rgb(255,51,0)"}]${hp}%[/color]  [b][color=rgb(255,51,255)]X[/color][/b]-Inspect`;
		name.x = ui[0]; name.y = ui[1] - 6; hint.x = ui[0]; hint.y = ui[1] + 4;
		name.isVisible = hint.isVisible = true;
	}
	const inspectBox = el("div", { className: "ats-hud ats-inspect", style: "display:none" });
	document.body.appendChild(inspectBox);
	const closeInspect = () => { inspectBox.style.display = "none"; };
	// the close button takes the whole click, so it never reaches the game (no swing/grab under it)
	const inspectX = el("div", { className: "ats-inspect-x", textContent: "×", title: "Close (Esc)" });
	for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
		inspectX.addEventListener(t, e => { e.stopImmediatePropagation(); e.preventDefault(); if (t === "click" || t === "pointerup") closeInspect(); }, true);
	window.addEventListener("keydown", e => {
		if (e.key === "Escape" && inspectBox.style.display !== "none") { e.stopImmediatePropagation(); e.preventDefault(); closeInspect(); }
	}, true);
	window.addEventListener("keydown", e => {
		if (e.key.toLowerCase() !== "x" || !hovered || mp.status !== "game") return;
		e.stopImmediatePropagation(); e.preventDefault();
		const r = hovered, held = (r.snaps[r.snaps.length - 1].h || []).map(h => h[0].replace(/^ogg_/, "")).filter((v, i, a) => a.indexOf(v) === i);
		inspectBox.replaceChildren(inspectX,
			el("div", { className: "ats-inspect-title", textContent: r.name }),
			el("div", { textContent: `Health: ${Math.round(r.hp)} / ${Math.round(r.hpMax)}` }),
			el("div", { textContent: held.length ? `Holding: ${held.join(", ")}` : "Empty-handed" }),
			el("div", { className: "ats-sub", textContent: net.players.find(p => p.id === r.id)?.host ? "World host" : "Player" }));
		const css = G.layerToCss(REMOTE_LAYER, r.pose.x, r.pose.y - 30), s = apes.ui.scale();
		Object.assign(inspectBox.style, { display: "", left: `${css[0]}px`, top: `${css[1]}px`, transform: "translate(-50%,-100%)", fontSize: `${7 * s}px` });
	}, true);
	let lastFx = 0;
	function sendState() {
		if (!inWorld() || SIM) return;
		if (local.parts.some(p => p && !G.alive(p)) || !local.parts.length) findLocalBody();
		const pl = G.player;
		const msg = { t: "state", n: playerName.trim(), x: r1(pl.x), y: r1(pl.y), a: r3(pl.angle), js: r3(G.layer("Player2")?.scale || 1),
			hp: Math.round(G.get(pl, "HealthP") || 0), hm: Math.round(G.get(pl, "HealthPMAX") || 100),
			p: local.parts.map(i => i ? [r1(i.x), r1(i.y), r3(i.angle), r1(i.width), r1(i.height), i.isVisible ? 1 : 0, G.anim(i), G.frame(i), r3(i.opacity)] : null),
			h: [...heldItems(), ...[...edits.thrown.values()].map(t => t.inst).filter(i => G.alive(i) && G.layerOf(i) === "Proiettili").slice(0, 4)].map(i => [i.objectType.name, G.layerOf(i), r1(i.x), r1(i.y), r3(i.angle), r1(i.width), r1(i.height), G.anim(i), G.frame(i), r3(i.opacity)]) };
		if (performance.now() - lastFx > 1000) { // skin tone, hair colour, ... are effect parameters + tint on each part
			lastFx = performance.now();
			msg.look = local.parts.map(i => i ? lookOf(i) : null);
		}
		// what the game is drawing around me because of what I do (see "native mirroring")
		const o = touchedObjects(), f = fxEntries();
		if (o.length) msg.o = o;
		if (f.length) msg.f = f;
		if (mirror.fxGone.length) msg.fg = mirror.fxGone.splice(0);
		if (sound.out.length) msg.snd = sound.out.splice(0);
		send(msg);
	}

	// ---------------- PvP ----------------
	let lastStage = 0;
	function checkAttack() {
		if (!inWorld() || net.server?.pvp === false) return;
		const pl = G.player, stage = G.get(pl, "AttackStage");
		const struck = stage >= 2.5 && lastStage < 2.5 && lastStage > 0;
		lastStage = stage;
		if (!struck) return;
		const armed = (G.get(pl, "Wielding") || 0) > 0;
		const reach = armed ? 34 : 22;
		const tip = { x: pl.x + Math.cos(pl.angle) * reach * 0.7, y: pl.y + Math.sin(pl.angle) * reach * 0.7 };
		const strength = G.get(pl, "Strength") || 50;
		for (const r of remotes.values()) {
			const pose = r.snaps[r.snaps.length - 1];
			if (!pose) continue;
			const d = Math.hypot(pose.x - tip.x, pose.y - tip.y);
			if (d > reach * 0.75 + 10) continue;
			const dmg = r1((armed ? 9 : 3) + strength * (armed ? 0.12 : 0.05) * (0.85 + Math.random() * 0.3));
			send({ t: "hit", target: r.id, dmg, bleed: armed ? r1(dmg * 0.15) : 0, ax: r1(pl.x), ay: r1(pl.y) });
			floatText(pose.x, pose.y - 10, `-${Math.round(dmg)}`, "#ffd54a"); mp.lastCombat = Date.now();
		}
	}
	function onHit(msg) {
		if (!inWorld()) return;
		const pl = G.player;
		const hp = G.get(pl, "HealthP");
		G.set(pl, "HealthP", hp - msg.dmg); // the game kills at HealthP < 0 (exactly 0 doesn't)
		// Asleep (Busy 7.5) or falling asleep (Busy 7): wake up, the way the game does when an animal hits you
		// (its own functions: Risveglio = wake up, NoSleep = stop falling asleep - time x10 ends with them).
		const busy = G.get(pl, "Busy");
		if (busy === 7.5 || busy === 7) try { self.c3_callFunction(busy === 7.5 ? "Risveglio" : "NoSleep", []); } catch (err) { mod.warn("wake up:", err); }
		if (msg.bleed) G.set(pl, "BleedingP", (G.get(pl, "BleedingP") || 0) + msg.bleed);
		// knock back a little, away from the attacker
		const d = Math.hypot(pl.x - msg.ax, pl.y - msg.ay) || 1;
		pl.x += (pl.x - msg.ax) / d * 3; pl.y += (pl.y - msg.ay) / d * 3;
		floatText(pl.x, pl.y - 10, `-${Math.round(msg.dmg)}`, "#ff5040");
		mp.lastCombat = Date.now();
		flash.style.transition = "none"; flash.style.opacity = "0.8";
		requestAnimationFrame(() => { flash.style.transition = "opacity .6s"; flash.style.opacity = "0"; });
		const from = net.players.find(p => p.id === msg.from);
		if (G.get(pl, "HealthP") < 0) chat.system(`You were killed by ${from?.name || "someone"}.`);
	}
	function floatText(x, y, text, color) {
		const sp = G.toScreen(x, y);
		if (!sp) return;
		const f = el("div", { className: "ats-float", textContent: text });
		f.style.left = `${sp.x}px`; f.style.top = `${sp.y}px`; f.style.color = color; f.style.fontSize = `${Math.max(10, 5 * sp.s)}px`;
		document.body.appendChild(f);
		requestAnimationFrame(() => { f.style.transform = "translate(-50%, -250%)"; f.style.opacity = "0"; });
		setTimeout(() => f.remove(), 1000);
	}

	// ---------------- animals ----------------
	// The world host streams the animals near other players. Whoever an animal is fighting (it targets them, or they hurt it)
	// takes it over and streams it instead, so fights happen in that player's game, with real damage both ways.
	let animalTypes = null;
	const animalList = () => {
		animalTypes ||= [...G.data.typesByName.keys()].filter(n => /^an_/.test(n) && !/Carcass|Skel/.test(n));
		return animalTypes.flatMap(n => G.all(n));
	};
	const hostUid = i => animals.toHost.get(i) ?? i.uid;
	function animalEntry(i) {
		return [hostUid(i), r1(i.x), r1(i.y), r3(i.angle), G.anim(i), G.frame(i), r1(G.get(i, "HealthA") || 0), i.objectType.name, G.layerOf(i), G.get(i, "Tamed") || 0];
	}
	/** This game's instance of the host's animal: by UID, else the same kind right there, else a new one (the host has it). */
	function animalFor(uid, e) {
		let i = animals.local.get(uid);
		if (i && G.alive(i)) return i;
		animals.local.delete(uid);
		const type = e?.[7], ok = c => c && G.alive(c) && /^an_/.test(c.objectType.name) && (!type || c.objectType.name === type)
			&& (animals.toHost.get(c) ?? uid) === uid;
		i = G.inst(uid);
		if (!ok(i)) {
			i = null;
			if (type && !SIM && !isHost()) {
				let bd = 60;
				for (const c of G.all(type)) { if (animals.toHost.has(c) || animals.owned.has(c.uid)) continue; const d = Math.abs(c.x - e[1]) + Math.abs(c.y - e[2]); if (d < bd) { bd = d; i = c; } }
				const died = animals.gone.get(uid);
				if (!i && (e[6] ?? 1) > 0 && !(died && Date.now() - died < 15000)) { edits.applying = true; try { i = G.create(type, e[8] || "Animali1", e[1], e[2]); } finally { edits.applying = false; } }
			}
		}
		if (!i) return null;
		animals.local.set(uid, i); animals.toHost.set(i, uid);
		return i;
	}
	// An animal killed in my game (my hit, my spear - it can die on the same frame it's hit, before it ever counted as
	// "mine"): tell everyone right away, or the host's stream (still "alive") would bring it back here, over and over.
	apes.runtime.addEventListener("instancedestroy", e => {
		if (SIM || edits.applying || !inSharedWorld() || isHost()) return;
		const i = G.eventInstance(e);
		if (!i || !/^an_/.test(i.objectType.name) || /Carcass|Skel/.test(i.objectType.name)) return;
		if ((G.get(i, "HealthA") ?? 1) > 0 || !nearMe(i, 1000)) return;
		const uid = hostUid(i);
		if (animals.gone.has(uid)) return;
		animals.gone.set(uid, Date.now());
		animals.incoming.delete(uid); animals.local.delete(uid); animals.owned.delete(i.uid);
		send({ t: "animals", l: [], d: [uid] });
	});
	/** Animals only this game has (the host's stream doesn't have them for a few seconds, right around me): gone. */
	function dropLocalAnimals() {
		if (SIM || isHost() || !net.hostId || Date.now() - animals.lastMsg > 2000) return;
		const p = myPos(); if (!p) return;
		const streamed = new Set();
		for (const [uid, a] of animals.incoming) if (performance.now() - a.last < 1500) { const i = animals.local.get(uid); if (i) streamed.add(i); }
		const now = Date.now();
		for (const i of animalList()) {
			if (Math.abs(i.x - p.x) > ANIMAL_RANGE - 100 || Math.abs(i.y - p.y) > ANIMAL_RANGE - 100 || streamed.has(i) || animals.owned.has(i.uid)) { animals.unseen.delete(i.uid); continue; }
			const since = animals.unseen.get(i.uid) ?? now; animals.unseen.set(i.uid, since);
			if (now - since > 3000) { animals.unseen.delete(i.uid); edits.applying = true; try { i.destroy(); } catch {} finally { edits.applying = false; } }
		}
	}
	function sendAnimals() {
		if (!inWorld() || !G.data) return;
		const now = Date.now(), pl = G.player, myUid = pl.uid;
		const others = [...remotes.values()].map(r => r.snaps[r.snaps.length - 1]).filter(Boolean);
		if (!others.length) return;
		const list = [], dead = [];
		// claims: animals fighting me
		if (!SIM) for (const i of animalList()) {
			// fighting me, or my pet (tamed in my game): my game runs it, everyone else follows
			const fighting = (G.get(i, "TargetUID") === myUid || animals.pets.has(hostUid(i))) && Math.hypot(i.x - pl.x, i.y - pl.y) < 900;
			if (fighting && !animals.owned.has(i.uid)) { animals.owned.set(i.uid, now); animals.incoming.delete(i.uid); }
			else if (fighting) animals.owned.set(i.uid, now);
		}
		for (const [uid, t] of animals.owned) {
			const i = G.inst(uid);
			if (!i || !/^an_/.test(i.objectType.name) || /Carcass|Skel/.test(i.objectType.name)) { dead.push(animals.deadHost?.get(uid) ?? (i ? hostUid(i) : uid)); animals.owned.delete(uid); continue; }
			(animals.deadHost ||= new Map()).set(uid, hostUid(i));
			if (now - t > 4000) { animals.owned.delete(uid); continue; }
			list.push(animalEntry(i));
		}
		if (isHost()) {
			const claimed = uid => { const c = animals.claims.get(uid); return c && now - c.t < 1500; };
			for (const i of animalList()) {
				if (animals.owned.has(i.uid) || claimed(i.uid)) continue;
				if (others.some(o => Math.abs(o.x - i.x) < ANIMAL_RANGE && Math.abs(o.y - i.y) < ANIMAL_RANGE)) list.push(animalEntry(i));
			}
		}
		if (list.length || dead.length) send({ t: "animals", l: list, d: dead });
	}
	function onAnimals(msg) {
		if (!inWorld()) return;
		const now = Date.now(), t = performance.now();
		animals.lastMsg = now;
		for (const e of msg.l) {
			const uid = e[0];
			const mine = animalFor(uid, e);
			if (mine && animals.owned.has(mine.uid)) {
				// two players fighting the same animal: the lower id keeps it
				if (msg.id < net.myId && net.hostId !== msg.id) animals.owned.delete(mine.uid); else continue;
			}
			if (msg.id !== net.hostId) animals.claims.set(uid, { id: msg.id, t: now });
			let a = animals.incoming.get(uid);
			if (!a) animals.incoming.set(uid, a = { snaps: [] });
			a.snaps.push({ t, x: e[1], y: e[2], a: e[3], anim: e[4], frame: e[5], hp: e[6], tamed: e[9] });
			if (a.snaps.length > 12) a.snaps.splice(0, a.snaps.length - 12);
			a.last = t;
		}
		for (const uid of msg.d || []) {
			const i = animalFor(uid);
			animals.gone.set(uid, Date.now()); // dying from this message isn't my kill to report
			// killed in someone else's game: their carcass arrives as a world edit, so this one just goes (HealthA 0 alone
			// doesn't run the game's death here - it left a live 0-HP animal behind)
			if (i && /^an_/.test(i.objectType.name) && !/Carcass|Skel/.test(i.objectType.name)) { edits.applying = true; try { i.destroy(); } catch {} finally { edits.applying = false; } }
			animals.incoming.delete(uid); animals.local.delete(uid);
		}
	}
	function drawAnimals() {
		const t = performance.now() - INTERP_MS;
		for (const [uid, a] of animals.incoming) {
			const i = animalFor(uid);
			if (performance.now() - a.last > 1500 || (i && animals.owned.has(i.uid))) { animals.incoming.delete(uid); continue; }
			if (!i || !/^an_/.test(i.objectType.name)) continue;
			// I hurt it this frame: it's my fight now - stop following the stream, start sending it
			const hpNow = G.get(i, "HealthA") || 0;
			if (!SIM && animals.lastHp.has(uid) && hpNow < animals.lastHp.get(uid) - 0.5) { animals.owned.set(i.uid, Date.now()); animals.incoming.delete(uid); animals.lastHp.delete(uid); continue; }
			// I tamed it this frame (the stream still says wild): it's my pet now
			const tamedNow = G.get(i, "Tamed") || 0;
			if (!SIM && animals.lastTamed.has(uid) && tamedNow && !animals.lastTamed.get(uid)) { animals.pets.add(uid); animals.owned.set(i.uid, Date.now()); animals.incoming.delete(uid); continue; }
			const s = a.snaps;
			let p = s[s.length - 1];
			for (let k = s.length - 1; k > 0; k--) if (s[k - 1].t <= t && t < s[k].t) {
				const A = s[k - 1], B = s[k], f = (t - A.t) / (B.t - A.t);
				p = { ...B, x: lerp(A.x, B.x, f), y: lerp(A.y, B.y, f), a: lerpAngle(A.a, B.a, f) };
				break;
			}
			i.x = p.x; i.y = p.y; i.angle = p.a;
			G.setAnim(i, p.anim, null);
			G.set(i, "HealthA", p.hp);
			animals.lastHp.set(uid, p.hp);
			if (p.tamed !== undefined) { G.set(i, "Tamed", p.tamed); animals.lastTamed.set(uid, p.tamed); }
		}
	}

	// ---------------- world edits ----------------
	// Everyone forwards what *they* change in the world - builds, fires, things they destroy (chop, uproot, eat, butcher),
	// damage/progress on things right next to them (a half-chopped tree, a half-built wall), items they pick up, drop or
	// throw. The world simulator checks each one against its world and applies it, then everyone else gets it.
	const BUILD = /^(Structure|FirePit|Path|PlantHold|Tetto|TettoCAP|Fire)$/;
	const BREAKABLE = /^(TreeBIG|TreeSMALL|TreeOLD|TreeTOP|TreeCAP|OldCAP|Tronco|GrassBIG|GrassSMALL|Flowers|Fungo|Boulder|Nido|Structure|FirePit|Path|PlantHold|Tetto|TettoCAP|Fire|ogg_\w+|an_\w+(Carcass|Skel))$/;
	const CHOP_LEFTOVER = /^(Tronco|TreeOLD)$/;
	// When a tree comes into *your* view the game's canopy refresh (DinamiCAP -> CreaTronco) also spawns a Tronco right on
	// it as its visible trunk - a per-screen object like the crowns. Shared as "a stump appeared", it was saved into the
	// world and showed up for everyone as a real stump (183 of the world's 202 stumps sat exactly on living trees).
	// A Tronco on a standing tree is never shared, synced or created from the network; a real one (a felled tree) has
	// no tree under it any more.
	const LIVE_TREES = ["TreeBIG", "TreeSMALL", "TreeOLD"];
	const onLiveTree = (x, y) => LIVE_TREES.some(n => G.all(n).some(t => Math.abs(t.x - x) < 4 && Math.abs(t.y - y) < 4));
	const viewTrunk = i => i.objectType.name === "Tronco" && onLiveTree(i.x, i.y);
	/** Junk trunks on living trees (from older versions, saved into the world): gone. Each screen respawns its own. */
	function clearViewTrunks() {
		let n = 0;
		edits.applying = true;
		try { for (const i of G.all("Tronco")) if (onLiveTree(i.x, i.y) && !edits.mine.has(i.uid)) { try { i.destroy(); n++; } catch {} } }
		finally { edits.applying = false; }
		return n;
	}
	// HUD size/placement: the game sets every layer's scale (AggLayerScale) and places the HUD panels for the window it
	// runs in, and the panels' places end up in a save (the panels themselves + TagPosiPannelli, which remembers where
	// each panel was dragged). A world from the server carries the simulator's hidden window's values - a Windows
	// host's simulator window is a different shape, so players got a HUD half off-screen (bars at x = -19).
	// After loading the world, on window resize, and whenever the HUD is off-screen or missing: the layer scales for *this*
	// window, then exactly what the ESC menu's "Reset UI" button does (event 930085361229257): the remembered panel
	// places (TagPosiPannelli) back to their defaults, the HUD panels destroyed, and - one frame later - the game's own
	// crea_SurvUI (MODE 2, survival) or crea_GodUI + crea_GodTools (MODE 1, God mode) to build them again for this window.
	// (Without that last step the panels were just gone.)
	const HUD_PANELS = ["PanelSURVIVAL", "PanelBARRE", "PanelGOD1", "PanelGOD2"];
	// TagPosiPannelli's values as placed in 2LayGame (data.json, UID 258) = what "Reset UI" leaves
	const PANEL_PLACES = { MessageX: 360, MessageY: 100, PAnimalX: 172, PAnimalY: 277, BarreGodX: 0, BarreGodY: 0, TestiGod1X: 0,
		TestiGod1Y: 0, TestiGod2X: 0, TestiGod2Y: 0, SurvGeneralX: 0, SurvGeneralY: 0, SurvCraftX: 360, SurvCraftY: 102 };
	let lastFit = 0;
	function fitScreen() {
		if (SIM || apes.layoutName !== GAME_LAYOUT || !G.ready) return;
		const mode = G.getGlobal("MODE");
		if (mode !== 1 && mode !== 2) return; // menus / creator: no HUD to rebuild
		lastFit = Date.now();
		const call = f => { try { self.c3_callFunction(f, []); } catch (err) { mod.warn(`${f} failed`, err); } };
		call("AggLayerScale");
		// like the button: the panels *and* TagPosiPannelli destroyed, a fresh TagPosiPannelli created on "UI Condivisa"
		// at 0,0 (only resetting its values didn't stick - the game writes the panels' current places back into it
		// before they're actually gone, so they were rebuilt in the same wrong place)
		for (const n of [...HUD_PANELS, "TagPosiPannelli"]) for (const i of G.all(n)) try { i.destroy(); } catch {}
		const tag = G.create("TagPosiPannelli", "UI Condivisa", 0, 0);
		if (tag) for (const k in PANEL_PLACES) try { G.set(tag, k, PANEL_PLACES[k]); } catch {}
		else mod.warn("HUD reset: couldn't create TagPosiPannelli");
		setTimeout(() => {
			if (apes.layoutName !== GAME_LAYOUT) return;
			for (const t of G.all("TagPosiPannelli")) for (const k in PANEL_PLACES) try { G.set(t, k, PANEL_PLACES[k]); } catch {}
			const m = G.getGlobal("MODE");
			if (m === 1) { call("crea_GodUI"); call("crea_GodTools"); }
			else if (m === 2) call("crea_SurvUI");
		}, 100);
	}
	let fitTimer = 0;
	if (!SIM) window.addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitScreen, 300); });
	// The game places the HUD on its own a moment after a load (after the reset above), so every second: if the HUD
	// panel is missing or sticks out of the visible screen, reset it (at most every 3 s).
	function hudBroken() {
		const mode = G.getGlobal("MODE"), main = mode === 2 ? "PanelSURVIVAL" : mode === 1 ? "PanelGOD1" : null;
		if (!main) return false;
		if (!G.all(main).length) return "missing";
		const r = apes.ui.canvasRect();
		if (!r) return false;
		for (const n of HUD_PANELS) for (const i of G.all(n)) {
			if (!i.isVisible) continue;
			const L = G.layerOf(i), a = G.layerToCss(L, i.x - i.width / 2, i.y - i.height / 2), b = G.layerToCss(L, i.x + i.width / 2, i.y + i.height / 2);
			if (!a || !b) continue;
			if (a[0] < r.left - 2 || a[1] < r.top - 2 || b[0] > r.right + 2 || b[1] > r.bottom + 2) return "off-screen";
		}
		return false;
	}
	if (!SIM) setInterval(() => {
		try {
			if (!inWorld() || Date.now() - lastFit < 3000 || G.layer("NewPlayerMenu")?.isVisible) return;
			const why = hudBroken();
			if (!why) return;
			mod.log(`HUD was ${why} - resetting it (like ESC -> Reset UI)`);
			fitScreen();
		} catch {}
	}, 1000);
	const TOUCH = 70;         // things this close to you: their changes (damage, progress, fuel) are yours to share
	const edits = {
		applying: false,
		shared: 0,                 // UIDs below this came from the server's world, so they mean the same object for everyone
		out: { c: [], d: [], u: [] },
		pending: [],               // just-created things near me (their variables get set by the game's events right after)
		mine: new Map(),           // things I made/dropped: local uid -> { key, inst, sent: json of state }
		theirs: new Map(),         // key -> instance created from someone else's edit
		ground: new Map(),         // items near me: uid -> on the ground?
		groundAt: new Map(),       // ... and where (uid -> [x, y]) for the ones on the ground
		seen: new Map(),           // shared things I'm touching: uid -> json of their state last sent/received
		thrown: new Map(),         // my items in flight: uid -> { inst, hit: Set(player ids) }
	};
	// Where I am - or, once dead (the game destroys the body), where I died: what drops there is still mine to share.
	const me = { x: null, y: null };
	const myPos = () => { const p = G.player; if (G.alive(p)) { me.x = p.x; me.y = p.y; return p; } return me.x === null ? null : me; };
	const nearMe = (i, r) => { const p = myPos(); return !!p && Math.abs(i.x - p.x) < r && Math.abs(i.y - p.y) < r; };
	// In the shared world (alive or just died): edits still go out. inWorld() needs a living body.
	const inSharedWorld = () => mp.status === "game" && apes.layoutName === GAME_LAYOUT && G.ready;
	const onGround = i => GROUND_LAYERS.has(G.layerOf(i)) && G.layerOf(i) !== "Proiettili";
	function describe(i) {
		return { type: i.objectType.name, layer: G.layerOf(i), x: r1(i.x), y: r1(i.y), a: r3(i.angle), w: r1(i.width), h: r1(i.height),
			anim: G.anim(i), frame: G.frame(i), vars: syncVars(i) };
	}
	// What each game draws for *its own camera* is never shared: a tree's crown (TreeCAP/OldCAP/TreeTOP) is spawned
	// when the tree comes into your view and the tree's HasCAP says "I have my crown" - sending that to another player
	// told their game the crown was there when it wasn't (a tree with no crown on one screen only).
	const VIEW_TYPES = /^(TreeTOP|TreeCAP|OldCAP)$/, VIEW_VARS = new Set(["HasCAP"]);
	const syncVars = i => { const v = G.allVars(i); for (const n of VIEW_VARS) delete v[n]; return v; };
	// (position last: a trunk you drag moves - before, only its vars were sent and the area sync snapped it back)
	const stateOf = i => JSON.stringify([syncVars(i), G.anim(i), G.frame(i), r1(i.width), r1(i.height), r1(i.x), r1(i.y)]);
	/** Where a state string says the object was (null if it didn't have a position yet). */
	const posOf = s => { try { const a = JSON.parse(s); return typeof a[5] === "number" ? [a[5], a[6]] : null; } catch { return null; } };
	/** The update for an object whose state changed: + its new position (nx, ny) when it moved. */
	function updateOf(r, i, before) {
		const u = { ...r, vars: G.allVars(i), anim: G.anim(i), frame: G.frame(i), w: r1(i.width), h: r1(i.height) };
		const was = posOf(before);
		// only what players drag (the game's DragTRUNK): a tree shaking as it's chopped isn't a move
		if (was && i.objectType.name === "Tronco" && (Math.abs(was[0] - i.x) > 1 || Math.abs(was[1] - i.y) > 1)) {
			if (u.uid !== undefined) { u.x = was[0]; u.y = was[1]; } // others find it where it *was*
			u.nx = r1(i.x); u.ny = r1(i.y);
		}
		return u;
	}
	/** Trees around me that think they have their crown (HasCAP) but are missing it - or its trunk: let the game spawn them.
	 * The game gives every tree with HasCAP a crown *and* a Tronco on it (its visible trunk, DinamiCAP -> CreaTronco).
	 * Older versions shared HasCAP; and a freshly created world reloaded from the simulator kept the creator's crowns +
	 * flags while the trunks on living trees were cleared (clearViewTrunks) - the creator saw trees without trunks. */
	const TREES = ["TreeBIG", "TreeSMALL", "TreeOLD"];
	function fixCrowns() {
		if (SIM || !inWorld()) return 0;
		const pl = G.player, R = 1400, crowns = new Map(), trunks = new Set();
		const near = i => Math.abs(i.x - pl.x) < R + 50 && Math.abs(i.y - pl.y) < R + 50, at = i => Math.round(i.x) + "," + Math.round(i.y);
		for (const n of ["TreeTOP", "TreeCAP", "OldCAP"]) for (const c of G.all(n)) if (near(c)) { const k = at(c); if (!crowns.has(k)) crowns.set(k, []); crowns.get(k).push(c); }
		for (const c of G.all("Tronco")) if (near(c)) trunks.add(at(c));
		let fixed = 0;
		for (const n of TREES) for (const t of G.all(n)) {
			if (Math.abs(t.x - pl.x) > R || Math.abs(t.y - pl.y) > R || !G.get(t, "HasCAP")) continue;
			if (crowns.has(at(t)) && trunks.has(at(t))) continue;
			// crown without its trunk: the game respawns both, so the old crown goes (no doubled crown)
			for (const c of crowns.get(at(t)) || []) try { c.destroy(); } catch {}
			G.set(t, "HasCAP", 0); fixed++;
		}
		return fixed;
	}
	/** In survival (MODE 2) the game only refreshes canopies on *your* movement (legs moving / stopping, landing a
	 * jump - the "TriggerDC" signal -> function DinamiCAP). In a shared world trees change while you stand still (a
	 * teleport, the area sync, someone else's edit), so a tree could stay without its canopy - nearly invisible from
	 * above - on one screen only. Run the game's own refresh regularly, under the same conditions the signal uses. */
	function refreshCanopies() {
		if (SIM || !inWorld() || G.getGlobal("MODE") !== 2) return;
		const p = G.player;
		if (G.get(p, "Busy") === 99 || G.get(p, "Aiming") !== 0 || G.get(p, "CollidingP")) return;
		try { self.c3_callFunction("DinamiCAP", []); } catch (err) { mod.warn("canopy refresh:", err); }
	}
	/** Right after a world load/resync every tree is a bare trunk until the game spawns crowns again, which it only did
	 * ~13 s later ("all trees turned into stumps" every resync). Run its canopy refresh until they're back (max 4 s). */
	// Runs for a fixed 2.5 s: the loaded save can already hold crowns (around the simulator's own camera, elsewhere),
	// so "any crown exists" says nothing about the trees around *you*. Each round first clears "has its crown" on
	// trees near you that don't have one (fixCrowns), then lets the game spawn them.
	let restoring = 0;
	async function restoreCanopies() {
		const run = ++restoring;
		for (let i = 0; i < 25 && run === restoring; i++) {
			try {
				if (!G.ready || !G.alive(G.player)) G.scan();
				if (inWorld()) { fixCrowns(); self.c3_callFunction("DinamiCAP", []); }
			} catch {}
			await sleep(100);
		}
	}
	const keyOf = i => { const m = edits.mine.get(i.uid); if (m) return m.key; for (const [k, x] of edits.theirs) if (x === i) return k; return null; };
	// how everyone else knows this object: an edit key, its UID in the shared world, or (re-created from the area sync)
	// the simulator's UID for it
	// + where it is: the same object can have another UID in another player's game (they got it from a live edit, I got
	// it inside a later world save) - then they find it by type + position (see onEdit's find).
	const ref = i => { const k = keyOf(i); if (k) return { k }; const at = { x: r1(i.x), y: r1(i.y) }; if (i.uid < edits.shared) return { uid: i.uid, type: i.objectType.name, ...at }; const s = area.toSim.get(i); return s !== undefined ? { uid: s, type: i.objectType.name, ...at } : null; };
	function shareNew(i) { // something of mine appeared in the world: everyone gets a copy
		const key = `${net.myId}:${i.uid}:${Date.now() % 1e6}`;
		edits.mine.set(i.uid, { key, inst: i, sent: stateOf(i), t: Date.now() });
		edits.out.c.push({ k: key, ...describe(i) });
	}
	apes.runtime.addEventListener("instancecreate", e => {
		if (SIM || edits.applying || mp.status !== "game" || !G.ready) return;
		const i = G.eventInstance(e);
		if (!i) return;
		trackFx(i);
		if (BUILD.test(i.objectType.name) && nearMe(i, 400)) edits.pending.push(i);
		// Items my game spawns right here (what drops when I die, meat from butchering, ...): before, only an item I put
		// down from my hands was shared, so these existed on my screen only. (Area-sync / others' edits run with
		// edits.applying set, so they never get here.)
		else if (/^ogg_/.test(i.objectType.name) && nearMe(i, 250)) edits.pending.push(i);
		// the body of an animal killed in my game: everyone else gets it as a world edit
		else if (/^an_\w+(Carcass|Skel)$/.test(i.objectType.name) && nearMe(i, 1000)) edits.pending.push(i);
		// a tree I chopped falls into a trunk / old tree (Tronco / TreeOLD, spawned from the tree by the game's "Funzioni
		// Vegetazione"): the simulator only hears "tree gone", so without this the area sync deleted them seconds later
		else if (CHOP_LEFTOVER.test(i.objectType.name) && nearMe(i, 400)) edits.pending.push(i); // checked again in flushEdits
	});
	apes.runtime.addEventListener("instancedestroy", e => {
		if (SIM || edits.applying || mp.status !== "game" || !G.ready) return;
		const i = G.eventInstance(e);
		if (i && mirror.fxOut.delete(i.uid)) mirror.fxGone.push(i.uid);
		if (!i || !BREAKABLE.test(i.objectType.name) || VIEW_TYPES.test(i.objectType.name)) return; // a crown going out of *my* view isn't an edit
		edits.thrown.delete(i.uid);
		const m = edits.mine.get(i.uid);
		if (m) { edits.out.d.push({ k: m.key }); edits.mine.delete(i.uid); return; }
		const t = [...edits.theirs].find(([, inst]) => inst === i);
		if (t) { edits.out.d.push({ k: t[0] }); edits.theirs.delete(t[0]); return; }
		if (i.uid < edits.shared && nearMe(i, 150)) edits.out.d.push({ uid: i.uid, type: i.objectType.name });
	});
	// Items near me: picked up (left the ground) / dropped (landed on the ground) / thrown (on the projectile layer).
	function scanItems() {
		const pl = G.player, now = new Map(), at = new Map();
		itemTypes ||= [...G.data.typesByName.keys()].filter(n => /^ogg_/.test(n));
		for (const n of itemTypes) for (const i of G.all(n)) {
			if (!nearMe(i, 200) && !edits.ground.has(i.uid)) continue;
			const layer = G.layerOf(i);
			if (layer === "Proiettili") { if (!edits.thrown.has(i.uid) && nearMe(i, 80)) edits.thrown.set(i.uid, { inst: i, hit: new Set() }); continue; }
			const ground = GROUND_LAYERS.has(layer);
			const was = edits.ground.get(i.uid);
			if (was === true && !ground && nearMe(i, 60)) { // picked up (ref: where it lay, it's in my hand now)
				const r = ref(i), at = edits.groundAt.get(i.uid);
				if (r) { if (at && r.uid !== undefined) { r.x = at[0]; r.y = at[1]; } edits.out.d.push(r); }
				edits.mine.delete(i.uid);
			}
			if (was === false && ground && !edits.mine.has(i.uid)) shareNew(i); // dropped
			if (nearMe(i, 200)) { now.set(i.uid, ground); if (ground) at.set(i.uid, [r1(i.x), r1(i.y)]); }
		}
		// thrown items that landed (anywhere): they're on everyone's ground now
		for (const [uid, t] of edits.thrown) if (!G.alive(t.inst) || onGround(t.inst)) {
			edits.thrown.delete(uid);
			if (G.alive(t.inst)) { const r = ref(t.inst); if (r) edits.out.d.push(r); edits.mine.delete(uid); shareNew(t.inst); }
		}
		edits.ground = now; edits.groundAt = at;
		void pl;
	}
	// Shared things I'm touching: their changes (chopping, building progress, adding fuel...) go to everyone.
	let breakTypes = null;
	function scanTouched() {
		breakTypes ||= [...G.data.typesByName.keys()].filter(n => BREAKABLE.test(n) && !/^ogg_/.test(n) && !VIEW_TYPES.test(n));
		const touching = new Set();
		for (const n of breakTypes) for (const i of G.all(n)) {
			if (!nearMe(i, TOUCH) || edits.mine.has(i.uid)) continue;
			const r = ref(i);
			if (!r) continue;
			touching.add(i.uid);
			const s = stateOf(i), before = edits.seen.get(i.uid);
			if (before !== undefined && before !== s) edits.out.u.push(updateOf(r, i, before));
			edits.seen.set(i.uid, s);
		}
		for (const uid of edits.seen.keys()) if (!touching.has(uid)) edits.seen.delete(uid);
	}
	function flushEdits() {
		if (!inSharedWorld() || SIM) { edits.pending.length = 0; return; }
		for (const i of edits.pending.splice(0)) {
			if (!G.alive(i) || edits.mine.has(i.uid)) continue;
			if (/^ogg_/.test(i.objectType.name) && (carried(i) || !onGround(i))) continue; // made in a hand: shared when dropped
			if (viewTrunk(i)) continue; // a tree's on-screen trunk, not a stump (by now a felled tree is gone from under it)
			shareNew(i);
		}
		scanItems();
		scanTouched();
		for (const [uid, m] of edits.mine) { // my builds: progress, fire fuel, ...
			if (!G.alive(m.inst)) { edits.mine.delete(uid); continue; }
			const s = stateOf(m.inst);
			if (s !== m.sent) { edits.out.u.push(updateOf({ k: m.key }, m.inst, m.sent)); m.sent = s; }
		}
		const o = edits.out;
		if (o.c.length || o.d.length || o.u.length) { send({ t: "edit", c: o.c, d: o.d, u: o.u }); edits.out = { c: [], d: [], u: [] }; }
	}
	function applyVars(i, vars) { const v = G.vars(i); if (v && vars) for (const n in vars) if (v.has(n) && !VIEW_VARS.has(n)) v.set(n, vars[n]); }
	/** A world object from a description (describe()) - edits from others, things the area sync finds missing. */
	function createFrom(c) {
		if (!BREAKABLE.test(c.type) && !BUILD.test(c.type)) return null;
		if (c.type === "Tronco" && onLiveTree(c.x, c.y)) return null; // someone's on-screen trunk, not a stump
		// Same layer as that kind of object already uses here (an object on a layer its type never uses can't be loaded back from a save).
		const same = G.all(c.type).find(x => !edits.mine.has(x.uid) && G.layerOf(x) !== "Proiettili");
		const layer = (same && G.layerOf(same)) || (c.layer !== "Proiettili" ? c.layer : "Oggetti");
		if (!layer) return null;
		const i = G.create(c.type, layer, c.x, c.y);
		if (!i) return null;
		i.angle = c.a; i.width = c.w; i.height = c.h;
		G.setAnim(i, c.anim, c.frame);
		applyVars(i, c.vars);
		return i;
	}

	// ---------------- area sync: the simulator's world around you is the truth ----------------
	// Edits carry what players do, but each game also runs its own world (plants grow, die and spread, trees fall,
	// fires burn out, items drift down rivers, an edit can get lost or refused). So every couple of seconds the simulator
	// sends each player the list of world objects around them; the player's game matches it object by object, removes
	// what the server's world doesn't have, asks for what it's missing (and creates it), and takes the server's
	// position/animation where they differ. A difference has to show up twice in a row (an edit in flight isn't one).
	const AREA_W = 950, AREA_H = 700, AREA_MS = 2000, AREA_MATCH = 12;
	const area = { bySim: new Map(), toSim: new WeakMap(), extra: new Map(), missing: new Map(), asked: new Map(), off: new Map(), last: 0, fixed: 0, log: [] };
	let areaTypes = null;
	/** What the area sync changed (last 50, Apes.multiplayer.area.log) - every change means this game had drifted. */
	function areaLog(what, i, more = "") {
		area.fixed++;
		area.log.push(`${new Date().toLocaleTimeString()} ${what} ${i.objectType.name}#${i.uid} @${r1(i.x)},${r1(i.y)} ${more}`.trim());
		if (area.log.length > 50) area.log.shift();
	}
	const carried = i => G.layerOf(i) === "Proiettili" || (/^ogg_/.test(i.objectType.name) && (!i.isVisible || !onGround(i)));
	/** World objects of the synced kinds in a box (groundOnly: not held, carried, flying or packed in a bag). */
	function areaObjects(cx, cy, groundOnly) {
		areaTypes ||= [...G.data.typesByName.keys()].filter(n => BREAKABLE.test(n) && !VIEW_TYPES.test(n));
		const out = [];
		for (const n of areaTypes) for (const i of G.all(n)) {
			if (Math.abs(i.x - cx) > AREA_W || Math.abs(i.y - cy) > AREA_H) continue;
			if (groundOnly && carried(i)) continue;
			if (viewTrunk(i)) continue; // per-screen trunk: never compared, never removed
			out.push(i);
		}
		return out;
	}
	function simArea() {
		if (!SIM || !inWorld() || Date.now() - area.last < AREA_MS) return;
		area.last = Date.now();
		for (const r of remotes.values()) {
			const p = r.snaps[r.snaps.length - 1];
			if (!p || performance.now() - p.t > 5000) continue;
			const l = areaObjects(p.x, p.y, true).map(i => [i.uid, i.objectType.name, r1(i.x), r1(i.y), G.anim(i)]);
			send({ t: "area", to: r.id, cx: r1(p.x), cy: r1(p.y), l });
		}
	}
	function simAreaNeed(msg) {
		if (!inWorld() || !Array.isArray(msg.l)) return;
		const c = [];
		for (const uid of msg.l) { const i = G.inst(uid); if (i && BREAKABLE.test(i.objectType.name) && !carried(i)) c.push({ s: uid, ...describe(i) }); }
		if (c.length) send({ t: "areafill", to: msg.id, c });
	}
	function onArea(msg) {
		if (SIM || !inWorld() || !Array.isArray(msg.l)) return;
		const now = Date.now();
		// match against everything here (an item I'm holding or dragging still counts as existing), remove only ground things
		const all = areaObjects(msg.cx, msg.cy, false), free = new Set(all), byType = new Map();
		for (const i of all) { const n = i.objectType.name; if (!byType.has(n)) byType.set(n, []); byType.get(n).push(i); }
		const missing = new Set(), off = new Set();
		for (const [uid, type, x, y, anim] of msg.l) {
			let inst = area.bySim.get(uid);
			if (inst && !G.alive(inst)) { area.bySim.delete(uid); inst = null; }
			if (!inst && uid < edits.shared) { const i = G.inst(uid); if (i && i.objectType.name === type) inst = i; }
			if (!inst || !free.has(inst)) { // the same kind of object right there (things made from edits have other UIDs here)
				let best = null, bd = AREA_MATCH;
				for (const i of byType.get(type) || []) { if (!free.has(i)) continue; const d = Math.abs(i.x - x) + Math.abs(i.y - y); if (d < bd) { bd = d; best = i; } }
				if (best) inst = best;
			}
			if (!inst) { missing.add(uid); continue; }
			free.delete(inst);
			if (nearMe(inst, TOUCH) || carried(inst)) continue; // what I'm touching/holding is mine right now
			if (Math.abs(inst.x - x) > 2 || Math.abs(inst.y - y) > 2 || (anim && G.anim(inst) !== anim)) off.add(inst.uid);
			if (off.has(inst.uid) && area.off.has(inst.uid)) {
				edits.applying = true;
				areaLog("fix", inst, `${r1(inst.x)},${r1(inst.y)} ${G.anim(inst)} -> ${x},${y} ${anim}`);
				try { inst.x = x; inst.y = y; if (anim && G.anim(inst) !== anim) G.setAnim(inst, anim, null); } finally { edits.applying = false; }
				if (edits.seen.has(inst.uid)) edits.seen.set(inst.uid, stateOf(inst));
			}
		}
		area.off = new Map([...off].map(u => [u, now]));
		// here but not in the server's world: gone (second time in a row, not right next to me, not something of mine in flight)
		const extra = new Map();
		for (const i of free) {
			if (carried(i)) continue;
			const m = edits.mine.get(i.uid);
			if (m && now - (m.t || 0) < 6000) continue;
			// right next to me (something I just put down may not have reached the server yet): only once it's been
			// missing from the server's world for a while - else a duplicate at my feet never goes away
			const since = area.extra.get(i.uid);
			if (nearMe(i, TOUCH * 2) && !(since && now - since > 6000)) { extra.set(i.uid, since ?? now); continue; }
			if (area.extra.has(i.uid)) {
				edits.applying = true;
				areaLog("remove", i);
				try { i.destroy(); } catch {} finally { edits.applying = false; }
				edits.mine.delete(i.uid);
				for (const [k, x] of edits.theirs) if (x === i) edits.theirs.delete(k);
			} else extra.set(i.uid, now);
		}
		area.extra = extra;
		// in the server's world but not here: ask for it (second time in a row)
		const ask = [];
		for (const uid of missing) if (area.missing.has(uid) && now - (area.asked.get(uid) || 0) > 10000) { ask.push(uid); area.asked.set(uid, now); }
		area.missing = new Map([...missing].map(u => [u, now]));
		if (ask.length) send({ t: "areaneed", l: ask.slice(0, 60) });
		for (const [u, t] of area.asked) if (now - t > 60000) area.asked.delete(u);
	}
	function onAreaFill(msg) {
		if (SIM || !inWorld() || !Array.isArray(msg.c)) return;
		edits.applying = true;
		try {
			for (const c of msg.c) {
				if (area.bySim.has(c.s) && G.alive(area.bySim.get(c.s))) continue;
				const i = createFrom(c);
				if (!i) continue;
				area.bySim.set(c.s, i); area.toSim.set(i, c.s);
				areaLog("add", i);
			}
		} finally { edits.applying = false; }
	}

	const mineByKey = k => { for (const m of edits.mine.values()) if (m.key === k) return m.inst; return null; };
	function onEdit(msg) {
		if (!inWorld()) return;
		edits.applying = true;
		const find = e => {
			const i = e.k ? (edits.theirs.get(e.k) || mineByKey(e.k)) : area.bySim.get(e.uid) || (e.uid < edits.shared ? G.inst(e.uid) : null);
			if (i && G.alive(i) && (e.k || i.objectType.name === e.type)) return i;
			// not by UID: the same kind of thing at that spot (its UID here differs from the sender's)
			if (e.k || typeof e.type !== "string" || typeof e.x !== "number") return null;
			let best = null, bd = AREA_MATCH;
			for (const c of G.all(e.type)) { const d = Math.abs(c.x - e.x) + Math.abs(c.y - e.y); if (d < bd && !carried(c)) { bd = d; best = c; } }
			if (best && e.uid !== undefined) { area.bySim.set(e.uid, best); area.toSim.set(best, e.uid); }
			return best;
		};
		try {
			for (const c of msg.c || []) {
				if (c.k && edits.theirs.has(c.k)) continue;
				const i = createFrom(c);
				if (i && c.k) edits.theirs.set(c.k, i);
			}
			for (const u of msg.u || []) {
				const i = find(u);
				if (!i || !G.alive(i) || (u.uid !== undefined && i.objectType.name !== u.type)) continue;
				applyVars(i, u.vars); G.setAnim(i, u.anim, u.frame);
				if (u.w) { i.width = u.w; i.height = u.h; }
				if (typeof u.nx === "number" && typeof u.ny === "number") { i.x = u.nx; i.y = u.ny; } // moved (a dragged trunk)
				if (edits.seen.has(i.uid)) edits.seen.set(i.uid, stateOf(i)); // not my change - don't send it back
				const m = edits.mine.get(i.uid); if (m) m.sent = stateOf(i); // someone worked on my build: take it, don't echo it
			}
			for (const d of msg.d || []) {
				const i = find(d);
				if (d.k) { edits.theirs.delete(d.k); if (i) edits.mine.delete(i.uid); }
				if (i && G.alive(i) && (d.k || i.objectType.name === d.type)) try { i.destroy(); } catch {}
			}
		} finally { edits.applying = false; }
	}

	// ---------------- teleport: /tp name -> they accept -> you hold still, out of combat, for 3 s -> you're there ----------------
	// (The server checks it too: it saw you stand still, and nobody hit you / you hit nobody in the last 10 s.)
	const tp = { incoming: new Map(), going: null };
	const TP_COMBAT_MS = 10000;
	function inCombat() {
		const pl = G.player;
		if (Date.now() - (mp.lastCombat || 0) < TP_COMBAT_MS) return "you're in a fight";
		if ((G.get(pl, "AttackStage") || 0) > 0 || G.get(pl, "Aiming")) return "you're attacking";
		for (const i of animalList()) if (G.get(i, "TargetUID") === pl.uid && Math.hypot(i.x - pl.x, i.y - pl.y) < 900) return `a ${i.objectType.name.replace(/^an_/, "").replace(/(MA|FE|CU)$/, "")} is after you`;
		return null;
	}
	function startTeleport(msg) {
		cancelTeleport(null, true);
		if (!inWorld()) return send({ t: "tpcancel", reason: "not in the world" });
		const pl = G.player;
		const g = tp.going = { name: msg.name, x: pl.x, y: pl.y, hp: G.get(pl, "HealthP"), end: performance.now() + (+msg.ms || 3000) };
		chat.system(`${msg.name} accepted - hold still...`);
		g.timer = setInterval(() => {
			if (tp.going !== g) return clearInterval(g.timer);
			if (!inWorld()) return cancelTeleport("you left the world");
			const p = G.player, hp = G.get(p, "HealthP");
			if (Math.hypot(p.x - g.x, p.y - g.y) > 3) return cancelTeleport("you moved");
			if (hp < g.hp - 2) return cancelTeleport("you got hurt");
			g.hp = hp;
			const why = inCombat();
			if (why) return cancelTeleport(why);
			const left = g.end - performance.now();
			if (left > 0) return banner(`Teleporting to ${g.name} in ${Math.ceil(left / 1000)}... hold still`);
			clearInterval(g.timer); tp.going = null; banner(null);
			send({ t: "tpdo" });
		}, 100);
	}
	function cancelTeleport(reason, quiet) {
		const g = tp.going;
		if (!g) return;
		clearInterval(g.timer); tp.going = null; banner(null);
		if (!quiet) { send({ t: "tpcancel", reason }); chat.system(`Teleport cancelled - ${reason}.`); }
	}
	function onTeleported(msg) {
		if (!inWorld()) return;
		G.player.x = msg.x; G.player.y = msg.y;
		setTimeout(restoreCanopies, 300); // once the camera has caught up
		chat.system(`Teleported to ${msg.name}.`);
	}
	function onTpRequest(msg) {
		tp.incoming.set(msg.from, { name: msg.name, t: Date.now() });
		chat.prompt(`${msg.name} wants to teleport to you.`, [["Accept", () => answerTp(msg.from, true)], ["Decline", () => answerTp(msg.from, false)]]);
	}
	function answerTp(from, ok) {
		const r = tp.incoming.get(from);
		tp.incoming.delete(from);
		if (!r || Date.now() - r.t > 60000) return chat.system("That teleport request has expired.");
		send({ t: "tpanswer", from, ok });
	}
	/** Chat commands (anything starting with "/"). */
	function chatCommand(text) {
		const [cmd = "", ...rest] = text.slice(1).trim().split(/\s+/), arg = rest.join(" ");
		switch (cmd.toLowerCase()) {
			case "tp":
				if (!arg) return chat.system("Usage: /tp <player name>");
				if (tp.going) return chat.system("You're already teleporting (/tpcancel to stop).");
				return send({ t: "tpreq", name: arg });
			case "tpaccept": case "tpyes": case "tpdeny": case "tpno": {
				const list = [...tp.incoming].filter(([, r]) => !arg || r.name.toLowerCase().startsWith(arg.toLowerCase()));
				if (!list.length) return chat.system("No teleport request to answer.");
				return answerTp(list[list.length - 1][0], /accept|yes/i.test(cmd));
			}
			case "tpcancel":
				if (tp.going) return cancelTeleport("you cancelled it");
				return send({ t: "tpcancel" });
			case "time": {
				const h = parseInt(arg, 10);
				if (!(h >= 0 && h < 24)) return chat.system("Usage: /time <hour 0-23> (admins)");
				return send({ t: "settime", h });
			}
			case "admin":
				if (!arg) return chat.system("Usage: /admin <key> - remembered for this server once it's accepted");
				admin.pending = arg;
				return send({ t: "admin", key: arg });
			case "give": case "item": {
				const names = [...Object.keys(GIVE_KINDS), ...[...G.data.typesByName.keys()].filter(n => /^ogg_/.test(n) && n !== "ogg_FruitTree").map(n => n.slice(4))];
				const [what = "", cnt = "1"] = rest, n = Math.min(50, Math.max(1, parseInt(cnt, 10) || 1));
				const item = names.find(x => x.toLowerCase() === what.toLowerCase()) || names.find(x => x.toLowerCase().startsWith(what.toLowerCase()));
				if (!what || !item) return chat.system(`Usage: /give <item> [count] (admins). Items: ${names.join(", ")}`);
				return send({ t: "give", item, n });
			}
			case "help": case "?":
				return chat.system("Commands: /tp <name> - ask to teleport to someone · /tpaccept, /tpdeny [name] · /tpcancel · /time <hour> · /give <item> [count] (admins) · /admin <key>");
			default:
				return chat.system(`Unknown command /${cmd} - try /help`);
		}
	}

	// ---------------- ranged PvP: my thrown spears / arrows / stones hitting other players ----------------
	const RANGED = { ogg_Arrow: 16, ogg_Spear: 24, ogg_Stone: 7 };
	function trackThrown() {
		if (!edits.thrown.size || net.server?.pvp === false) return;
		const now = performance.now() - INTERP_MS;
		const skill = G.get(G.player, "SkillRanged") || 0;
		for (const [, t] of edits.thrown) {
			const i = t.inst;
			if (!G.alive(i) || G.layerOf(i) !== "Proiettili") continue;
			for (const r of remotes.values()) {
				if (t.hit.has(r.id)) continue;
				const pose = poseAt(r, now);
				if (!pose || Math.hypot(pose.x - i.x, pose.y - i.y) > 16) continue;
				t.hit.add(r.id);
				const base = RANGED[i.objectType.name] ?? 5;
				const dmg = r1(base * (1 + skill / 100) * (0.85 + Math.random() * 0.3));
				send({ t: "hit", target: r.id, ranged: true, dmg, bleed: i.objectType.name === "ogg_Stone" ? 0 : r1(dmg * 0.2), px: r1(i.x), py: r1(i.y) });
				floatText(pose.x, pose.y - 10, `-${Math.round(dmg)}`, "#ffd54a"); mp.lastCombat = Date.now();
			}
		}
	}

	// ---------------- per-frame hooks ----------------
	// "tick" runs before the game's events, "tick2" after them (right before drawing).
	// Night brightness (this screen only): the night overlay is drawn lighter. Scaled right before drawing (tick2) and put
	// back before the game's events run (tick), so the game's own fades and the server's sky sync never see the change.
	let nightBright = load("nightBright", 0);
	const nightScaled = new Map(); // instance -> [real opacity, what we drew]
	// Most of the night's darkness is the EFFETTI layer's Gamma effect (0.75 by day, up to ~1.5 at night); the rest is the
	// Notte layer (NotteSprite). Both are eased toward their daytime look.
	const DAY_GAMMA = 0.75;
	function unscaleNight() {
		for (const [i, [real, drawn]] of nightScaled) try {
			if (i.setParameter) { if (i.getParameter(0) === drawn) i.setParameter(0, real); }
			else if (i.opacity === drawn) i.opacity = real;
		} catch {}
		nightScaled.clear();
	}
	function scaleNight() {
		if (SIM || nightBright <= 0) return;
		const notte = G.layer("Notte");
		if (notte) try { const real = notte.opacity, drawn = real * (1 - nightBright); notte.opacity = drawn; nightScaled.set(notte, [real, drawn]); } catch {}
		const gamma = G.layer("EFFETTI")?.effects?.find(e => e.name === "Gamma");
		if (gamma) try {
			const real = gamma.getParameter(0);
			if (real > DAY_GAMMA) { const drawn = real - (real - DAY_GAMMA) * nightBright; gamma.setParameter(0, drawn); nightScaled.set(gamma, [real, drawn]); }
		} catch {}
	}
	// Camera guard: after a crash during a world reload, a player's view was left stuck at the map's edge (over the sea)
	// with their character far off-screen, and nothing in the game brought it back. Every frame: remember the view
	// while it's on the player; if it has been far from them for 2 s (and Alt look-around isn't held), put it back.
	const cam = { good: null, away: 0 };
	function keepCamera() {
		const L = apes.runtime.layout, p = G.player;
		const d = Math.hypot(L.scrollX - p.x, L.scrollY - p.y);
		if (d < 600 && L.scale > 0.2) { cam.good = { scale: L.scale }; cam.away = 0; return; }
		if (held.has(18)) { cam.away = 0; return; } // Alt: looking around on purpose
		if (!cam.away) cam.away = performance.now();
		if (performance.now() - cam.away < 2000) return;
		// the view follows CamScroll (the only type with the ScrollTo behaviour): put it - and the view - on the player
		const cs = G.all("CamScroll");
		try { if (cam.good && !(L.scale > 0.2)) L.scale = cam.good.scale; for (const c of cs) { c.x = p.x; c.y = p.y; } L.scrollTo(p.x, p.y); } catch {}
		if (!keepCamera.told) { keepCamera.told = true; mod.warn(`camera was stuck ${Math.round(d)} px from the player - put back (CamScroll: ${cs.map(c => `${Math.round(c.x)},${Math.round(c.y)}`).join(" ")})`); }
		cam.away = 0;
	}
	const brightBox = el("div", { style: "position:fixed;left:50%;bottom:6%;transform:translateX(-50%);z-index:15;display:none;padding:.4em .8em;"
		+ "font-family:ArialRoundedMTBold,Arial,sans-serif;color:#f3e6a0;background:#15170de0;border:.12em solid #cdbf93;border-radius:.3em;text-align:center" });
	const brightLabel = el("div");
	const brightSlider = el("input", { type: "range", min: 0, max: 100, value: Math.round(nightBright * 100), style: "width:16em" });
	const brightText = () => { brightLabel.textContent = `Night brightness: ${Math.round(nightBright * 100)}%`; };
	brightSlider.oninput = () => { nightBright = brightSlider.value / 100; save("nightBright", nightBright); brightText(); };
	brightText(); brightBox.append(brightLabel, brightSlider); document.body.append(brightBox);
	setInterval(() => { try { brightBox.style.display = !SIM && inWorld() && G.layer("ExitMenu")?.isVisible ? "block" : "none"; } catch {} }, 250);

	apes.on("tick", () => { unscaleNight(); try { G.flushGhosts(); } catch {} if (remotes.size) parkRemotes(); if (SIM && inWorld()) holdStatue(); try { noPause(); } catch {} });
	apes.runtime.addEventListener("tick2", () => {
		try {
			if (!inWorld()) return;
			drawAnimals();
			if (SIM) { holdStatue(); parkRemotes(); return; } // the simulator only needs to know where players are
			drawRemotes();
			collidePlayers();
			scaleNight();
			keepCamera();
			checkAttack();
			trackThrown();
			const hp = G.get(G.player, "HealthP");
			if (hp <= 0 && !mp.dead) {
				mp.dead = true; send({ t: "playerdead" });
				// No God mode / editor in a shared world: back to the lobby. Wait a moment so what dropped here
				// (flushed every 0.5 s) reaches everyone first.
				setTimeout(() => { flushEdits(); setMyStatus("lobby"); toLobby("You died. Your character on this server is gone - join again to start fresh."); }, 2500);
			}
		} catch (err) { if (!drawRemotes.failed) mod.error("frame update failed", err); drawRemotes.failed = true; }
	});
	setInterval(() => { try { sendState(); } catch (err) { mod.error("state", err); } }, 1000 / STATE_HZ);
	setInterval(() => { try { sendAnimals(); } catch (err) { mod.error("animals", err); } }, 1000 / ANIMAL_HZ);
	setInterval(() => { try { if (inSharedWorld()) dropLocalAnimals(); } catch (err) { mod.error("animals", err); } }, 1000);
	setInterval(() => { try { flushEdits(); } catch (err) { mod.error("edits", err); } }, 500);
	setInterval(() => {
		try {
			if (net.state !== "online") return;
			if (SIM) {
				if (!inWorld()) return;
				if (G.isPaused() !== wantPause) simPause(wantPause);
				if (isHost() && Date.now() - mp.lastWorldSave > (net.server?.autosave || 60) * 1000) snapshot({ world: true }).catch(err => mod.error("world save failed", err));
				if (Date.now() - (mp.lastEnv || 0) > 900) { mp.lastEnv = Date.now(); send({ t: "env", v: envNow() }); }
				simArea();
				return;
			}
			renderHud();
			if (mp.status === "creating") return watchCreation();
			// died, then the game's God mode -> "Survive!" -> a new character in the same world
			if (mp.status === "game" && mp.dead && apes.layoutName === GAME_LAYOUT && G.layer("NewPlayerMenu")?.isVisible) { mp.status = "character"; mp.sawCreator = false; mp.creatorHidden = 0; }
			// Sitting in God mode (died, or the creator flow didn't finish): nobody plays God in a shared world -> creator.
			// Only when it lasts (the game is still switching modes for a moment after START) and not over and over.
			const god = mp.status === "game" && apes.layoutName === GAME_LAYOUT && G.getGlobal("MODE") === 1 && !G.layer("NewPlayerMenu")?.isVisible;
			mp.godFor = god ? (mp.godFor || 0) + 1 : 0;
			if (god && mp.godFor >= 6 && Date.now() - (mp.lastCreator || 0) > 30000) { mp.godFor = 0; return openCreator(); }
			if (mp.status === "game") unstick();
			if (mp.status === "character") return watchCharacter().catch(err => mod.error("character", err));
			if (!inWorld()) return;
			refreshCanopies();
			const now = Date.now();
			// Shared world: no tutorial (pausing is handled every tick by noPause).
			if (G.getGlobal("TutorialSurv")) closeTutorial();
			const worldDue = isHost() && now - mp.lastWorldSave > (net.server?.autosave || 60) * 1000;
			if (worldDue || now - mp.lastSave > PLAYER_SAVE_S * 1000) snapshot({ world: worldDue }).catch(err => mod.error("save failed", err));
			if (resyncDue()) { mp.lastResync = now; snapshot().catch(() => {}).finally(() => send({ t: "resync" })); }
			// Opening the game's exit menu: save right away, the player is probably about to quit.
			const exitMenu = G.layer("ExitMenu");
			if (exitMenu?.isVisible && !mp.exitSaved) { mp.exitSaved = true; snapshot({ world: isHost() }).catch(() => {}); }
			if (!exitMenu?.isVisible) mp.exitSaved = false;
		} catch (err) { mod.error("tick", err); }
	}, 1000);

	// Creating a new world: wait for the island to generate and the character to be made (START), then upload.
	function watchCreation() {
		if (apes.layoutName === MENU_LAYOUT) {
			// Backed out of the New Game screen: not creating any more.
			if (G.layer("MainTab")?.isVisible && !G.layer("NewGameTab")?.isVisible) {
				if (++mp.creatorHidden >= 2) { setMyStatus("lobby"); banner(null); open(); }
			} else mp.creatorHidden = 0;
			return;
		}
		if (apes.layoutName !== GAME_LAYOUT) return;
		if (!G.ready || !G.alive(G.player)) G.scan();
		const creator = G.layer("NewPlayerMenu");
		if (creator?.isVisible) { mp.sawCreator = true; mp.creatorHidden = 0; return; }
		if (!mp.sawCreator) return banner("Make your character and press START - then the world is saved on the server.");
		if (!G.ready) return;
		if (++mp.creatorHidden !== 3) return; // once
		mp.status = "game"; // snapshot() needs it; tell the server after the upload
		findLocalBody();
		snapshot({ world: true, template: true }).then(() => {
			mp.status = "creating"; setMyStatus("game"); mp.lastResync = Date.now();
			banner(null);
			chat.system("World created and saved on the server. Others can join now. Press T to chat.");
			closeTutorial();
			send({ t: "resync" }); // reload it as everyone gets it (no tutorial, same world as the server's)
		}).catch(err => { mp.status = "creating"; mp.creatorHidden = 0; mod.error("world upload failed", err); });
	}

	apes.on("layoutchange", (name, prev) => {
		if (name !== MENU_LAYOUT) close({ keepConnection: true });
		if (name === GAME_LAYOUT) { G.ready = false; G.scan(); findLocalBody(); }
		if (name === MENU_LAYOUT && prev === GAME_LAYOUT) mpWorld = false; // left the world: single-player saves are theirs again
		if (name === MENU_LAYOUT && prev === GAME_LAYOUT && (mp.status === "game" || mp.status === "creating")) {
			// Quit to the main menu: back to the lobby (the character was saved when the exit menu opened).
			clearRemotes();
			setMyStatus("lobby");
			banner(null);
			hud.style.display = "none";
			if (net.state === "online") open();
		}
	});

	// ---------------- UI: lobby panel ----------------
	const nameInput = el("input", { className: "ats-grow", maxLength: 20, placeholder: "Your name", value: playerName });
	nameInput.addEventListener("input", () => { playerName = nameInput.value; save("name", playerName); });

	const addInput = el("input", { className: "ats-grow", placeholder: "Server address, e.g. 192.168.1.20:7777" });
	const addButton = el("button", { textContent: "Add" });
	function addServer() {
		const a = parseAddress(addInput.value);
		if (!a) return setStatus("That doesn't look like an address (host or host:port).", "ats-bad");
		if (!servers.some(s => parseAddress(s.address)?.key === a.key)) { servers.push({ address: a.key }); save("servers", servers); }
		addInput.value = "";
		ping(a.key);
		render();
	}
	addButton.onclick = addServer;
	addInput.addEventListener("keydown", e => { if (e.key === "Enter") addServer(); });

	// Host: start the dedicated server in its own terminal window, wait for it, then join it.
	let hosting = false;
	async function host() {
		const localAddr = `localhost:${DEFAULT_PORT}`;
		if (net.state !== "offline" && net.address === localAddr) return setStatus("You're already on your own server.", "ats-ok");
		if (!servers.some(s => parseAddress(s.address)?.key === localAddr)) { servers.unshift({ address: localAddr }); save("servers", servers); }
		await ping(localAddr);
		if (infos.get(localAddr)?.ok) { setStatus("A server is already running on this PC - joining it.", "ats-ok"); return connect(localAddr); }
		const launcher = simBox.checked ? SERVER_LAUNCHER : SERVER_LAUNCHER_NOSIM;
		if (!apes.inWrapper) return setStatus(`Browsers can't start programs - run ${launcher} yourself.`, "ats-warn");
		try {
			if (!await apes.shellOpen(launcher))
				return setStatus(`Windows couldn't open ${launcher} - is it in your DinoSystem folder?`, "ats-bad");
		} catch (err) {
			mod.error("host: shell-open failed", err);
			return setStatus(`Couldn't start the server (${err.message}). Run ${launcher} yourself.`, "ats-bad");
		}
		hosting = true; render();
		setStatus("Starting server (a terminal window will open)...", "ats-warn");
		for (let i = 0; i < 20 && hosting; i++) {
			await sleep(750);
			await ping(localAddr);
			if (infos.get(localAddr)?.ok) { hosting = false; setStatus("Server started - others can join with this PC's IP address.", "ats-ok"); return connect(localAddr); }
		}
		if (hosting) setStatus("The server window opened but the server never answered - check that window for errors.", "ats-bad");
		hosting = false; render();
	}

	const hostButton = el("button", { textContent: "Host", onclick: () => host() });
	// World simulator: the server runs its own hidden copy of the game that owns the dinosaurs/time/weather, so the
	// world keeps going no matter who's playing (or paused, or lagging). Off = the first player in the world runs it.
	const simBox = el("input", { type: "checkbox", checked: load("hostSim", true), onchange: () => save("hostSim", simBox.checked) });
	const simLabel = el("label", { className: "ats-check", title: "The server runs the world itself (dinosaurs, time, weather) in a hidden copy of the game. Needs Microsoft Edge (comes with Windows). Off: the first player in the world runs it." }, simBox, el("span", { textContent: "World simulator" }));
	const listBox = el("div");
	const onlineBox = el("div");
	const statusLine = el("div", { className: "ats-status" });
	let statusTimer;
	function setStatus(text, cls = "") {
		statusLine.textContent = text;
		statusLine.className = `ats-status ${cls}`;
		clearTimeout(statusTimer);
		if (text) statusTimer = setTimeout(() => { statusLine.textContent = ""; }, 6000);
	}

	const panel = el("div", { className: "ats-panel" },
		el("h1", {}, el("span", { textContent: "Multiplayer" }), el("button", { className: "ats-x", textContent: "✕", title: "Close (disconnects unless you're joining the world)", onclick: () => close() })),
		el("div", { className: "ats-row" }, el("span", { textContent: "Name" }), nameInput),
		onlineBox,
		el("div", { className: "ats-row", style: "margin-top:.6em" },
			el("span", { className: "ats-grow ats-sub", textContent: "Host a server on this PC (opens a terminal window)" }), simLabel, hostButton),
		el("h2", {}, el("span", { textContent: "Servers " }),
			el("button", { className: "ats-x", textContent: "↻", title: "Refresh", onclick: pingAll })),
		listBox,
		el("div", { className: "ats-row" }, addInput, addButton),
		statusLine,
	);
	const backdrop = apes.ui.shieldFromGame(el("div", { className: "ats-backdrop" }, panel));
	backdrop.addEventListener("keydown", e => { if (e.key === "Escape") close(); });
	document.body.appendChild(backdrop);

	function worldText(w) {
		if (!w) return "";
		if (!w.exists) return "no world yet";
		const ago = w.savedAt ? Math.max(0, Math.round((Date.now() - w.savedAt) / 60000)) : null;
		return `world saved ${ago == null ? "?" : ago < 1 ? "just now" : ago < 60 ? `${ago} min ago` : `${Math.round(ago / 60)} h ago`}`;
	}

	function render() {
		onlineBox.replaceChildren();
		if (net.state !== "offline") {
			const online = net.state === "online";
			const title = online ? `Online - ${net.server.name}` : `Connecting to ${net.address}...`;
			const busy = mp.status === "joining" || mp.status === "creating" || mp.status === "character";
			onlineBox.append(
				el("h2", {}, el("span", { textContent: title })),
				el("ul", { className: "ats-players" }, ...net.players.map(p =>
					el("li", {},
						el("span", { className: `ats-dot ats-st-${p.status}`, textContent: `${p.name}${p.id === net.myId ? " (you)" : ""}` }),
						el("span", { className: `ats-st ats-st-${p.status}`, textContent: `${STATUS_TEXT[p.status] || p.status}${p.host ? " · world host" : ""}` })))),
				el("div", { className: "ats-row", style: "margin-top:.6em" },
					el("span", { className: "ats-grow ats-sub", textContent: online ? `${net.players.length}/${net.server.maxPlayers} players · ${worldText(net.server.world)}${net.server.pvp === false ? " · PvP off" : ""}` : "" }),
					online ? el("button", { className: "ats-play", textContent: busy ? "Joining..." : net.server.world?.exists ? "Play" : "Create world", disabled: busy || mp.status === "game", onclick: play }) : null,
					el("button", { textContent: online ? "Disconnect" : "Cancel", onclick: disconnect })),
			);
		}
		if (net.error) setStatus(net.error, "ats-bad"), net.error = null;

		listBox.replaceChildren(...servers.map((s, i) => {
			const a = parseAddress(s.address);
			const st = infos.get(a?.key);
			const here = net.state !== "offline" && net.address === a?.key;
			const sub = !st ? "pinging..." : st.ok ? `${st.info.players}/${st.info.maxPlayers} players${st.info.playing != null ? ` (${st.info.playing} in game)` : ""} · ${worldText(st.info.world)} · ${st.ms} ms` : "offline";
			return el("div", { className: "ats-server ats-row" },
				el("div", { className: "ats-grow" },
					el("div", { className: "ats-name", textContent: s.name || s.address }),
					el("div", { className: "ats-sub" }, el("span", { textContent: `${s.address} · ` }),
						el("span", { className: !st ? "" : st.ok ? "ats-ok" : "ats-bad", textContent: sub }))),
				el("button", { textContent: here ? (net.state === "online" ? "Connected" : "...") : "Connect", disabled: here, onclick: () => connect(s.address) }),
				el("button", { className: "ats-x", textContent: "✕", title: "Remove", onclick: () => {
					servers.splice(i, 1); save("servers", servers); render();
				} }),
			);
		}));
		if (!servers.length) listBox.append(el("div", { className: "ats-sub", textContent: "No servers yet - add one below." }));

		hostButton.disabled = hosting;
		hostButton.textContent = hosting ? "Starting..." : "Host";

		menuLine.textContent = net.state === "online" ? `Online: ${net.server.name} (${net.players.length} player${net.players.length === 1 ? "" : "s"})` : "";
		menuLine.style.display = menuLine.textContent ? "" : "none";
	}

	function layoutPanel() { panel.style.fontSize = `${9 * apes.ui.scale()}px`; }
	function open() { layoutPanel(); backdrop.style.display = "flex"; render(); pingAll(); (playerName ? addInput : nameInput).focus(); }
	/** Close the panel. Closing it yourself disconnects you - unless you're on your way into the server's world. */
	function close({ keepConnection = false } = {}) {
		const wasOpen = backdrop.style.display !== "none";
		backdrop.style.display = "none";
		if (!keepConnection && wasOpen && net.state !== "offline" && mp.status === "lobby") disconnect();
	}
	window.addEventListener("resize", layoutPanel);

	// ---------------- UI: in-game HUD, banner, chat ----------------
	const hud = el("div", { className: "ats-hud", style: "display:none" });
	const bannerEl = el("div", { className: "ats-hud", style: "display:none; text-align:center; color:#ffd54a" });
	const flash = el("div", { className: "ats-flash" });
	document.body.append(hud, bannerEl, flash);
	function banner(text) { bannerEl.textContent = text || ""; bannerEl.style.display = text ? "" : "none"; placeHud(); }
	function placeHud() {
		const r = apes.ui.canvasRect(), s = apes.ui.scale();
		if (!r) return;
		hud.style.right = `${window.innerWidth - r.right + 8 * s}px`; hud.style.top = `${r.top + 24 * s}px`; hud.style.fontSize = `${7 * s}px`; hud.style.textAlign = "right";
		bannerEl.style.left = `${r.left + r.width / 2}px`; bannerEl.style.top = `${r.top + 40 * s}px`; bannerEl.style.transform = "translateX(-50%)"; bannerEl.style.fontSize = `${9 * s}px`;
		// chat: bottom-left, just above the game's stats panel (PanelSURVIVAL / God's panel, wherever it is right now)
		let top = r.bottom - 140 * s;
		try {
			for (const n of ["PanelSURVIVAL", "PanelGOD", "tx_SurvivalInfo"]) for (const i of G.all(n)) {
				if (!i.isVisible) continue;
				const p = G.layerToCss(G.layerOf(i), i.x, i.y - i.height / 2);
				if (p && p[0] < r.left + r.width / 2 && p[1] > r.top + r.height / 2) top = Math.min(top, p[1] - 6 * s);
			}
		} catch {}
		chat.box.style.left = `${r.left + 8 * s}px`; chat.box.style.bottom = `${window.innerHeight - top}px`; chat.box.style.fontSize = `${7.5 * s}px`;
	}
	function renderHud() {
		placeHud();
		const show = net.state === "online" && apes.layoutName === GAME_LAYOUT && mp.status === "game";
		hud.style.display = show ? "" : "none";
		chat.box.style.display = show ? "" : "none";
		if (!show) return;
		const sim = net.server?.sim;
		hud.replaceChildren(
			el("div", { textContent: `${net.server.name}${sim === "running" ? " · world runs on the server" : sim === "starting" ? " · server world starting..." : isHost() ? " · you are the world host" : ""}` }),
			el("div", { className: "ats-sub", textContent: `FPS: you ${Math.round(apes.runtime.framesPerSecond || 0)}${mp.serverFps != null ? ` · server ${Math.round(mp.serverFps)}` : ""}` }),
			...net.players.map(p => el("div", { className: `ats-st-${p.status}`, textContent: `${p.name}${p.id === net.myId ? " (you)" : ""} - ${STATUS_TEXT[p.status] || p.status}${p.host ? " · host" : ""}` })));
	}

	const chat = (() => {
		const log = el("div");
		const input = el("input", { maxLength: 200, placeholder: "Say something (Enter to send, Esc to cancel)", style: "display:none" });
		const box = apes.ui.shieldFromGame(el("div", { className: "ats-chat", style: "display:none" }, log, input));
		document.body.appendChild(box);
		function line(nodes, color, ms = 12000) {
			const l = el("div", { className: "ats-line" }, ...nodes);
			if (color) l.style.color = color;
			log.append(l);
			while (log.childElementCount > 8) log.firstChild.remove();
			setTimeout(() => { l.style.opacity = "0"; setTimeout(() => l.remove(), 1000); }, ms);
			return l;
		}
		input.addEventListener("keydown", e => {
			e.stopPropagation();
			if (e.key === "Enter") { const text = input.value.trim(); if (text.startsWith("/")) chatCommand(text); else if (text) send({ t: "chat", text }); input.value = ""; hide(); }
			if (e.key === "Escape") hide();
		});
		function hide() { input.style.display = "none"; input.blur(); }
		// No pausing in a shared world: P does nothing (noPause also undoes any pause that gets through).
		window.addEventListener("keydown", e => {
			if (G.synthetic || mp.status !== "game" || apes.layoutName !== GAME_LAYOUT || e.key.toLowerCase() !== "p") return;
			if (document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
			e.preventDefault(); e.stopImmediatePropagation();
		}, true);
		// T opens chat while in the world (captured before the game sees it)
		window.addEventListener("keydown", e => {
			const slash = e.key === "/";
			if ((e.key.toLowerCase() !== "t" && !slash) || mp.status !== "game" || apes.layoutName !== GAME_LAYOUT || input.style.display !== "none") return;
			if (document.activeElement && /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;
			e.preventDefault(); e.stopImmediatePropagation();
			input.style.display = ""; input.focus();
			if (slash) input.value = "/"; // "/" = straight into a command (/tp, /help, ...)
		}, true);
		return {
			box,
			add(name, text, mine) { line([el("span", { textContent: `<${name}> `, style: `color:${mine ? "#9dff7a" : "#7ad7ff"}` }), el("span", { textContent: text })]); },
			system(text) { line([el("span", { textContent: text })], "#ffd54a"); },
			/** A line with clickable choices (stays up for a minute; any choice removes the buttons). */
			prompt(text, choices) {
				const buttons = choices.map(([label, fn]) => el("button", { className: "ats-chat-btn", textContent: label, onclick: () => { for (const b of buttons) b.remove(); fn(); } }));
				line([el("span", { textContent: `${text} ` }), ...buttons, el("span", { className: "ats-sub", textContent: " (or /tpaccept, /tpdeny)" })], "#ffd54a", 60000);
			},
		};
	})();

	const menuLine = apes.ui.addMenuLine("", { color: "#7ad7ff" });
	apes.ui.addMenuButton("Multiplayer", open, { tooltip: "Play with other people." });
	render();
	// Back from the world via the game's "Main Menu" (a page reload): reopen the lobby on the same server.
	// World simulator: join the server that started us as soon as the main menu is up.
	if (SIM) {
		const off = apes.on("layoutchange", name => {
			if (name !== MENU_LAYOUT) return;
			off();
			setTimeout(async () => { await G.key(" ", "Space", 32); await G.loadData(); connect(`localhost:${SIM.port}`); }, 1500);
		});
	}
	const reconnectTo = SIM ? null : sessionStorage.getItem(STORE + "reconnect");
	if (reconnectTo) {
		const off = apes.on("layoutchange", name => {
			if (name !== MENU_LAYOUT) return;
			off();
			setTimeout(() => {
				if (net.state === "offline") { open(); connect(reconnectTo); }
				const kicked = sessionStorage.getItem(STORE + "kicked");
				if (kicked !== null) { sessionStorage.removeItem(STORE + "kicked"); if (kicked) setTimeout(() => setStatus(kicked, "ats-bad"), 800); }
			}, 500);
		});
	}

	// For other code / debugging: Apes.multiplayer
	globalThis.Apes.multiplayer = { net, mp, remotes, animals, G, W, connect, disconnect, open, close, play, snapshot, currentPackage, mirror, sound, area, edits, prepWorld, restoreCanopies, fitScreen,
		get mpWorld() { return mpWorld; }, set mpWorld(v) { mpWorld = !!v; } }; // mpWorld: single-player save slots redirected (tests)
}
