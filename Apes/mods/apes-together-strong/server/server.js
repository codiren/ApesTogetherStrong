// Apes Together Strong - dedicated server (no dependencies, Node 18+).
//   node server.js [--port 7777] [--name "My Server"] [--max 16] [--world world] [--autosave 60] [--resync 5] [--pvp on|off]
//                  [--sim on|off] [--always-on] [--browser <path to msedge/chrome>] [--max-speed 400]
//
// The server owns the world:
//   - The world (DinoSystem's full save state: terrain, plants, animals, weather, time...) lives in
//     server/worlds/<world>/world.json. It is loaded every time the server starts - never regenerated.
//     If there is no world yet, the first player who presses Play creates it with the normal New Game screen.
//   - Every player's own character (body, stats, inventory, position) is kept in worlds/<world>/players/<name>.json,
//     so you come back as yourself, where you left.
//   - The ecosystem runs on the server: sim.js starts DinoSystem's own game code (from this PC's install) in a hidden
//     headless Edge, the "world simulator". It is the world host - it runs the dinosaurs, plants, weather and time,
//     streams the animals near each player, checks and applies what players build/break, and is the only thing that
//     saves the world. Players never simulate or upload the shared world. (--sim off: old mode, the first player in
//     the world hosts it.)
//   - The server also checks what players send: movement speed, PvP reach/damage/rate, which animals they may fight.
//
// Protocol (JSON text frames, `t` = type):
//   C->S hello {name, version}                S->C welcome {id, server, world}
//   S->C players {players:[{id,name,status,host}]}   status: "lobby" | "joining" | "creating" | "game"
//   C->S play                                 S->C world {data, me, host} | create {} | wait {reason}
//   C->S status {status}                      (lobby when you quit to the menu)
//   C->S worldsave {data}   (host only)       C->S playersave {data}
//   C->S state {...}  -> relayed to others in the game as {t:"state", id, ...}
//   C->S hit {target, ...} -> {t:"hit", from, ...} to target only
//   C->S animals {l, d} -> relayed to other players in the game (host: animals near others; anyone: animals they fight)
//   C->S resync -> S->C world {resync:true} (non-hosts reload the host's latest world every few minutes)
//   C->S template {data} (creator) / playerdead
//   C->S chat {text}  -> {t:"chat", id, name, text} to everyone
//   Simulator: C->S hello {sim: token} ... play -> world {sim:true}. S->C pause {on} (nobody in the world).
//     Player edits go to the simulator as {t:"edit", id, at, ...}; it applies the valid ones and sends them on {from}.
//     Area sync: simulator -> area {to, cx, cy, l:[[uid,type,x,y,anim]]} every few s (the world around that player);
//     the player answers areaneed {l:[uid]} for what it lacks -> simulator -> areafill {to, c:[{s:uid, ...object}]}.
//   S->C correct {x, y} (the server rejected your movement - snap back)
//   Teleport: C->S tpreq {name} -> target gets tpreq {from, name}; target C->S tpanswer {from, ok} -> requester gets
//     tpgo {id, name} (hold still, no combat for TP_WAIT_MS) -> C->S tpdo -> S->C tp {x, y}. C->S tpcancel. S->C tpinfo {text}.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VERSION = 3; // protocol version - bump when messages change (must match main.js PROTOCOL)
const arg = (flag, def) => { const i = process.argv.indexOf(flag); return i > 0 ? process.argv[i + 1] : def; };
const PORT = +arg('--port', 7777);
const NAME = String(arg('--name', 'Apes Server')).slice(0, 40);
const MAX = +arg('--max', 16);
const WORLD = String(arg('--world', 'world')).replace(/[^\w.-]/g, '_');
// Admins (by player name): teleport without asking, /time. Names aren't accounts - fine behind the web client's password.
const ADMINS = new Set(String(arg('--admins', process.env.ATS_ADMINS || '')).toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
// ...and, with ATS_ADMIN_KEY set (env - never in the repo), only after proving it with /admin <key> (the game remembers it).
const ADMIN_KEY = process.env.ATS_ADMIN_KEY || '';
const isAdmin = c => !!c?.name && ADMINS.has(c.name.toLowerCase()) && (!ADMIN_KEY || c.adminOk === true);
const AUTOSAVE_S =Math.max(15, +arg('--autosave', 60)); // how often the host uploads the world
const RESYNC_MIN = Math.max(0, +arg('--resync', 5));      // other players reload the host's world this often (0 = never)
const PVP = !/^(off|false|0|no)$/i.test(String(arg('--pvp', 'on')));
const SIM = !/^(off|false|0|no)$/i.test(String(arg('--sim', 'on')));
const ALWAYS_ON = process.argv.includes('--always-on'); // keep the world running with nobody in it
const BROWSER = arg('--browser', null);
const SIM_TOKEN = crypto.randomBytes(16).toString('hex');
const DIR = path.join(__dirname, 'worlds', WORLD);
const PLAYERS_DIR = path.join(DIR, 'players');
fs.mkdirSync(PLAYERS_DIR, { recursive: true });

const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);

// ---------------- world storage ----------------
const worldFile = path.join(DIR, 'world.json');
const metaFile = path.join(DIR, 'meta.json');
let world = null;  // save-state JSON string
let meta = {};     // { createdAt, savedAt, createdBy, saves }
function writeAtomic(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  if (fs.existsSync(file)) fs.copyFileSync(file, file.replace(/\.json$/, '.prev.json')); // one backup
  fs.renameSync(tmp, file);
}
function loadWorld() {
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { meta = {}; }
  for (const f of [worldFile, worldFile.replace(/\.json$/, '.prev.json')]) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      if (!JSON.parse(text).c3save) throw new Error('not a DinoSystem save');
      world = text;
      if (f !== worldFile) log(`world.json was unreadable - using the backup ${path.basename(f)}`);
      return;
    } catch (err) { if (err.code !== 'ENOENT') log(`couldn't read ${path.basename(f)}: ${err.message}`); }
  }
}
function saveWorld(text, by) {
  world = text;
  const now = Date.now();
  meta = { ...meta, createdAt: meta.createdAt || now, createdBy: meta.createdBy || by, savedAt: now, savedBy: by, saves: (meta.saves || 0) + 1 };
  try { writeAtomic(worldFile, text); writeAtomic(metaFile, JSON.stringify(meta, null, 2)); }
  catch (err) { log(`!! couldn't write the world to disk: ${err.message}`); }
}
const playerFile = name => path.join(PLAYERS_DIR, encodeURIComponent(name.toLowerCase()) + '.json');
function loadPlayer(name) { try { return fs.readFileSync(playerFile(name), 'utf8'); } catch { return null; } }
function savePlayer(name, text) { try { writeAtomic(playerFile(name), text); } catch (err) { log(`!! couldn't save ${name}: ${err.message}`); } }
const templateFile = path.join(DIR, 'template.json'); // the creator's brand-new character: new players start as a copy of it
const loadTemplate = () => { try { return fs.readFileSync(templateFile, 'utf8'); } catch { return null; } };
const worldInfo = () => world ? { exists: true, createdAt: meta.createdAt, savedAt: meta.savedAt, size: world.length } : { exists: false };

loadWorld();

// ---------------- players ----------------
const clients = new Map(); // id -> { id, name, socket, status }
let nextId = 1;
let hostId = null;      // the client whose game runs the ecosystem
let creatorId = null;   // the client making a brand new world
const waitingForSave = new Set(); // joiners waiting for the host's fresh save
const waitingForSim = new Set();  // joiners waiting for the world simulator to finish starting
const resyncWaiting = new Set();  // players in the world waiting to reload it

const cleanName = n => String(n || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 20) || 'Ape';
const named = () => [...clients.values()].filter(c => c.name);       // everyone connected (incl. the simulator)
const people = () => named().filter(c => !c.sim);                    // real players
const inGame = () => people().filter(c => c.status === 'game');
const simClient = () => named().find(c => c.sim);
const simReady = () => simClient()?.status === 'game';
const playerList = () => people().map(c => ({ id: c.id, name: c.name, status: c.status, host: c.id === hostId }));
const simState = () => !sim ? 'off' : simReady() ? 'running' : 'starting';
const info = () => ({ name: NAME, players: people().length, maxPlayers: MAX, version: VERSION, world: worldInfo(),
  playing: inGame().length, pvp: PVP, autosave: AUTOSAVE_S, resync: RESYNC_MIN, sim: simState() });

let sim = null; // the world simulator (sim.js), when it can run on this PC
// Ask the world host for a fresh save first, so you join the world as it is right now (not up to a minute ago).
// Send a player back to the lobby (their game returns to the main menu).
function toLobby(client, reason) {
  waitingForSim.delete(client); waitingForSave.delete(client);
  send(client, { t: 'lobby', reason });
  setStatus(client, 'lobby');
}
function joinFromHost(client) {
  const host = clients.get(hostId);
  if (!host || host === client) return sendWorld(client, false);
  waitingForSave.add(client);
  send(host, { t: 'savenow' });
  setTimeout(() => { if (waitingForSave.delete(client) && clients.has(client.id)) sendWorld(client, false); }, 8000);
}
function pickHost() {
  // The simulator hosts whenever it's running. Without one (--sim off, or no Edge/Chrome), the first player in the world does.
  const prev = hostId;
  if (sim) hostId = simReady() ? simClient().id : null;
  else if (!(hostId && clients.get(hostId)?.status === 'game')) hostId = inGame()[0]?.id ?? null;
  if (hostId !== prev) {
    const h = clients.get(hostId);
    if (h) log(`world host is now ${h.sim ? 'the world simulator' : `${h.name} (#${h.id})`}`);
    broadcast({ t: 'host', id: hostId, autosave: AUTOSAVE_S, sim: simState() });
  }
  updatePause();
  if (hostId && waitingForSim.size) { // the simulator is up: now they join the world it's running
    const waiting = [...waitingForSim]; waitingForSim.clear();
    for (const c of waiting) if (clients.has(c.id) && c.status === 'joining') joinFromHost(c);
  }
}
// Nobody in the world: the simulator pauses it (unless --always-on).
let paused = null;
function updatePause() {
  const s = simClient();
  if (!s || s.status !== 'game') { paused = null; return; }
  const want = !ALWAYS_ON && inGame().length === 0;
  if (want !== paused) { paused = want; send(s, { t: 'pause', on: want }); log(want ? '  nobody in the world - paused' : '  world running'); }
}
function ensureSim() {
  if (!SIM || sim || !world) return;
  sim = require('./sim').startSim({ wsPort: PORT, token: SIM_TOKEN, log, browser: BROWSER, debugPort: +arg('--sim-debug', 0) || null,
    onExit: () => simClient()?.socket.destroy() }); // its browser is gone: drop it now, not when the socket times out
  broadcast({ t: 'server', server: info() });
}

// ---------------- minimal WebSocket (RFC 6455) ----------------
function frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x80 | opcode, len])
    : len < 65536 ? Buffer.from([0x80 | opcode, 126, len >> 8, len & 255])
    : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | opcode; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
  return Buffer.concat([head, payload]);
}
function sendRaw(client, text) { if (!client.socket.destroyed) client.socket.write(frame(1, Buffer.from(text))); }
function send(client, msg) { sendRaw(client, JSON.stringify(msg)); }
function broadcast(msg, filter = () => true) { const text = JSON.stringify(msg); for (const c of named()) if (filter(c)) sendRaw(c, text); }
function broadcastPlayers() { broadcast({ t: 'players', players: playerList() }); }

function sendWorld(client, resync) {
  // Built by hand so the multi-MB world isn't parsed + re-stringified.
  client.pos = null; // the next position update is wherever they appear
  const me = resync || client.sim ? null : loadPlayer(client.name);
  const template = resync || me || client.sim ? null : loadTemplate();
  if (!resync && !client.sim) log(`  sending the world to ${client.name} (${(world.length / 1e6).toFixed(1)} MB, ${me ? 'their saved character' : 'new character'})`);
  sendRaw(client, `{"t":"world","resync":${resync},"sim":${!!client.sim},"host":${hostId ?? 'null'},"savedAt":${meta.savedAt || 0},"me":${me || 'null'},"template":${template || 'null'},"data":${JSON.stringify(world)}}`);
}

function setStatus(client, status) {
  if (client.status === status) return;
  client.status = status;
  if (status !== 'creating' && creatorId === client.id) creatorId = null;
  if (!client.sim) log(`  ${client.name} -> ${status}`);
  else if (status === 'game') log('  world simulator is running the world');
  pickHost();
  broadcastPlayers();
  if (status !== 'game') broadcast({ t: 'gone', id: client.id }, c => c !== client); // remove their body from others' games
}

function onMessage(client, text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!client.name) {
    if (msg.t !== 'hello') return;
    if (msg.version !== VERSION) { send(client, { t: 'error', error: `Version mismatch (server v${VERSION}, you v${msg.version}) - update the mod.` }); return client.socket.end(); }
    if (msg.sim !== undefined) { // the world simulator (only the copy this server started knows the token)
      if (msg.sim !== SIM_TOKEN || !client.local || simClient()) return client.socket.end();
      Object.assign(client, { sim: true, name: '(world)', status: 'lobby' });
      log('  world simulator connected');
      send(client, { t: 'welcome', id: client.id, server: info(), host: hostId, sim: true });
      return;
    }
    if (people().length >= MAX) { send(client, { t: 'error', error: 'Server is full' }); return client.socket.end(); }
    const name = cleanName(msg.name);
    if (people().some(c => c.name.toLowerCase() === name.toLowerCase())) { send(client, { t: 'error', error: `Someone called ${name} is already on this server.` }); return client.socket.end(); }
    client.name = name;
    client.status = 'lobby';
    log(`+ ${client.name} (#${client.id}) connected - ${people().length} online`);
    send(client, { t: 'welcome', id: client.id, server: info(), host: hostId });
    return broadcastPlayers();
  }
  switch (msg.t) {
    case 'play': {
      if (client.status === 'game' || client.status === 'joining') return;
      if (world) {
        if (client.sim) { setStatus(client, 'joining'); return sendWorld(client, false); } // the simulator loads the saved world as is
        setStatus(client, 'joining');
        // With the simulator on, nobody plays without it: no host = every player runs their own copy of the world
        // (weather, drops, plants all drift apart). Wait for it while it starts; if it doesn't come up, back to the lobby.
        if (SIM && !sim) return toLobby(client, 'The server world can\'t run on this server (no Chrome/Edge found) - ask the host to fix it.');
        if (SIM && !simReady()) {
          waitingForSim.add(client);
          send(client, { t: 'wait', reason: 'The server is starting its world - you will join in a few seconds.' });
          setTimeout(() => { if (waitingForSim.delete(client) && clients.has(client.id) && client.status === 'joining') toLobby(client, 'The server world didn\'t start - try again in a moment.'); }, 60000);
          return;
        }
        return joinFromHost(client);
      }
      if (client.sim) return;
      if (creatorId && creatorId !== client.id && clients.get(creatorId)?.status === 'creating')
        return send(client, { t: 'wait', reason: `${clients.get(creatorId).name} is creating the world - try again in a moment.` });
      creatorId = client.id;
      setStatus(client, 'creating');
      return send(client, { t: 'create' });
    }
    case 'resync': // a player reloading the host's latest world (keeps their own character)
      if (client.status === 'game' && world && client.id !== hostId) {
        const host = clients.get(hostId);
        if (!host) return sendWorld(client, true);
        resyncWaiting.add(client);
        send(host, { t: 'savenow' });
        setTimeout(() => { if (resyncWaiting.delete(client) && clients.has(client.id)) sendWorld(client, true); }, 8000);
      }
      return;
    case 'template':
      if (client.sim) return;
      if (msg.data && typeof msg.data === 'object' && !fs.existsSync(templateFile)) {
        try { writeAtomic(templateFile, JSON.stringify(msg.data)); log(`  new-character template saved (from ${client.name})`); } catch (err) { log(`!! couldn't save the template: ${err.message}`); }
      }
      return;
    case 'playerdead':
      if (client.sim) return;
      try { fs.unlinkSync(playerFile(client.name)); } catch {}
      log(`  ${client.name} died - their character was reset`);
      broadcast({ t: 'chat', id: 0, name: 'Server', text: `${client.name} died.` });
      return;
    case 'status':
      if (['lobby', 'game', 'joining', 'creating'].includes(msg.status)) {
        if (msg.status === 'creating' && world) return;
        setStatus(client, msg.status);
      }
      return;
    case 'worldsave': {
      // The host (or the creator of a new world) uploads the shared world.
      const allowed = client.id === hostId || (!world && client.id === creatorId);
      if (!allowed || typeof msg.data !== 'string') return;
      try { if (!JSON.parse(msg.data).c3save) return; } catch { return; }
      const first = !world;
      saveWorld(msg.data, client.name);
      for (const c of waitingForSave) if (clients.has(c.id)) sendWorld(c, false);
      for (const c of resyncWaiting) if (clients.has(c.id) && c.status === 'game') sendWorld(c, true);
      waitingForSave.clear(); resyncWaiting.clear();
      log(`${first ? '* world created' : '  world saved'} by ${client.sim ? 'the world simulator' : client.name} (${(msg.data.length / 1e6).toFixed(1)} MB)`);
      if (first) { broadcast({ t: 'server', server: info() }); ensureSim(); }
      return send(client, { t: 'saved', savedAt: meta.savedAt });
    }
    case 'playersave':
      if (client.sim) return;
      if (msg.data && typeof msg.data === 'object') savePlayer(client.name, JSON.stringify(msg.data));
      return;
    case 'state':
      if (client.status !== 'game' || client.sim) return;
      if (!checkMove(client, msg)) return;
      msg.id = client.id;
      return broadcast(msg, c => c !== client && c.status === 'game');
    case 'animals': // the host's animals near players, or the animals a player is fighting
      if (client.status !== 'game') return;
      if (client.id === hostId) trackAnimals(msg);
      else if (!checkAnimals(client, msg)) return;
      msg.id = client.id;
      return broadcast(msg, c => c !== client && c.status === 'game');
    case 'hit': {
      const target = clients.get(msg.target);
      if (!target || target.sim || target.status !== 'game' || client.status !== 'game' || !PVP) return;
      if (!checkHit(client, target, msg)) return;
      msg.from = client.id;
      return send(target, msg);
    }
    case 'edit': { // things a player built / destroyed / changed / picked up / dropped
      if (client.status !== 'game') return;
      if (client.sim) { // checked + applied by the simulator: pass on to the players (not back to the one who made it)
        if (!msg.from) return;
        msg.id = msg.from;
        return broadcast(msg, c => !c.sim && c.id !== msg.from && c.status === 'game');
      }
      if (!rate(client, 'edit', 40, 10000)) return warn(client, 'too many edits');
      msg.id = client.id;
      const s = simClient();
      if (sim && s?.status === 'game') { msg.at = client.pos ? [client.pos.x, client.pos.y] : null; return send(s, msg); }
      return broadcast(msg, c => c !== client && c.status === 'game');
    }
    case 'area': case 'areafill': { // the simulator's world around one player (main.js "area sync") - only to them
      if (!client.sim) return;
      const c = clients.get(msg.to);
      if (c && !c.sim && c.status === 'game') send(c, msg);
      return;
    }
    case 'areaneed': { // a player is missing some of the simulator's objects: ask it for the details
      if (client.sim || client.status !== 'game' || !Array.isArray(msg.l) || !rate(client, 'areaneed', 30, 10000)) return;
      const s = simClient();
      if (s?.status === 'game') send(s, { t: 'areaneed', id: client.id, l: msg.l.filter(Number.isInteger).slice(0, 60) });
      return;
    }
    case 'env': // the simulator's time of day + weather, for everyone in the world
      if (!client.sim || typeof msg.v !== 'object') return;
      return broadcast({ t: 'env', v: msg.v }, c => !c.sim && c.status === 'game');
    case 'fx': // short-lived effects other players should see (projectiles)
      if (client.status !== 'game' || client.sim || !rate(client, 'fx', 60, 10000)) return;
      msg.id = client.id;
      return broadcast(msg, c => c !== client && !c.sim && c.status === 'game');
    case 'tpreq': case 'tpanswer': case 'tpcancel': case 'tpdo':
      return onTeleport(client, msg);
    case 'settime': { // admin: /time <hour> - the simulator fast-forwards its world to that hour
      if (client.sim || client.status !== 'game') return;
      if (!isAdmin(client)) return tpInfo(client, 'Only admins can change the time.');
      const h = Math.floor(+msg.h);
      if (!(h >= 0 && h < 24)) return tpInfo(client, 'Usage: /time <hour 0-23>');
      const s = simClient();
      if (!s) return tpInfo(client, 'The world simulator is not running.');
      log(`  ${client.name} set the time to ${h}:00`);
      send(s, { t: 'settime', h });
      return broadcast({ t: 'tpinfo', text: `${client.name} set the time to ${h}:00` }, c => !c.sim && c.status === 'game');
    }
    case 'admin': { // /admin <key> (also sent automatically on join once saved)
      if (client.sim) return;
      const ok = !!ADMIN_KEY && typeof msg.key === 'string' && sameStr(msg.key, ADMIN_KEY);
      const silent = !!msg.auto;
      if (!ok) { client.adminOk = false; if (!silent) { log(`  ${client.name || '?'} tried a wrong admin key`); tpInfo(client, 'Wrong admin key.'); } return send(client, { t: 'adminres', ok: false, auto: silent }); }
      client.adminOk = true;
      if (!silent) tpInfo(client, ADMINS.has((client.name || '').toLowerCase()) ? 'Admin key accepted.' : 'Key accepted, but this name is not on the admin list.');
      return send(client, { t: 'adminres', ok: true, auto: silent });
    }
    case 'give': { // admin: /give <item> [count] - the asker's game drops them at their feet
      if (client.sim || client.status !== 'game') return;
      if (!isAdmin(client)) return tpInfo(client, 'Only admins can spawn items.');
      const item = String(msg.item || '').replace(/[^A-Za-z]/g, '').slice(0, 30), n = Math.min(50, Math.max(1, Math.floor(+msg.n) || 1));
      if (!item) return;
      log(`  ${client.name} gave themselves ${n}x ${item}`);
      return send(client, { t: 'give', item, n });
    }
    case 'chat': {
      const text = String(msg.text || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200);
      if (!text) return;
      log(`<${client.name}> ${text}`);
      return broadcast({ t: 'chat', id: client.id, name: client.name, text });
    }
  }
}

function attach(socket) {
  const client = { id: nextId++, name: null, status: 'lobby', socket, local: /^(::1|127\.|::ffff:127\.)/.test(socket.remoteAddress || '') };
  clients.set(client.id, client);
  let buf = Buffer.alloc(0);
  let fragments = [];
  socket.setNoDelay(true);
  socket.on('data', chunk => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, opcode = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 256 << 20) return socket.destroy(); // 256 MB cap (worlds are big)
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      const mask = masked ? buf.subarray(off, off + 4) : null;
      const data = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(need);
      if (opcode === 8) { socket.end(frame(8, Buffer.alloc(0))); return; }
      if (opcode === 9) { socket.write(frame(10, data)); continue; }
      if (opcode === 10) continue;
      fragments.push(data);
      if (fin) { client.lastMsg = Date.now(); const text = Buffer.concat(fragments).toString('utf8'); fragments = []; onMessage(client, text); }
    }
  });
  const drop = () => {
    if (!clients.delete(client.id)) return;
    if (creatorId === client.id) creatorId = null;
    if (client.sim) {
      log('  world simulator disconnected - everyone back to the lobby until it is running again');
      pickHost();
      for (const c of people()) if (c.status !== 'lobby') toLobby(c, 'The server world stopped - you are back in the lobby. Join again in a few seconds.');
      broadcast({ t: 'server', server: info() });
      return;
    }
    if (client.name) {
      log(`- ${client.name} (#${client.id}) left - ${people().length} online`);
      broadcast({ t: 'gone', id: client.id });
      pickHost();
      broadcastPlayers();
    }
  };
  socket.on('close', drop);
  socket.on('error', drop);
}

// ---------------- checks (a modified client can only cheat as far as these allow) ----------------
const MAX_SPEED = +arg('--max-speed', 400); // px/s - DinoSystem's fastest sprint is well below this
const MELEE_REACH = 70, RANGED_REACH = 900, MELEE_DMG = 40, RANGED_DMG = 60, HIT_GAP_MS = 250;
// a kill is believed when the animal was last seen this weak: one real blow (a thrown spear, an axe) can take that much
const ANIMAL_KILL_HP = 80;
const ANIMAL_REACH = 1000, ANIMAL_SPEED = 900, ANIMAL_DPS = 80;
function rate(client, kind, max, ms) {
  const r = (client.rates ||= {})[kind] ||= { n: 0, t: Date.now() };
  if (Date.now() - r.t > ms) { r.n = 0; r.t = Date.now(); }
  return ++r.n <= max;
}
function warn(client, what) {
  const now = Date.now();
  if (now - (client.lastWarn || 0) > 5000) { client.lastWarn = now; log(`  ! ${client.name}: ${what}`); }
}
// ---- teleport requests (/tp name): the other player accepts, then you hold still out of combat for 3 s ----
const TP_WAIT_MS = 3000, TP_EXPIRE_MS = 60000, TP_COMBAT_MS = 10000;
function findPlayer(name) {
  const n = String(name || '').trim().toLowerCase();
  const all = people().filter(c => c.status === 'game');
  const exact = all.filter(c => c.name.toLowerCase() === n);
  if (exact.length) return exact[0];
  const prefix = all.filter(c => c.name.toLowerCase().startsWith(n));
  return n && prefix.length === 1 ? prefix[0] : null;
}
const tpInfo = (c, text) => send(c, { t: 'tpinfo', text });
function onTeleport(client, msg) {
  const now = Date.now();
  if (client.sim || client.status !== 'game') return;
  switch (msg.t) {
    case 'tpreq': {
      if (!rate(client, 'tp', 4, 30000)) return tpInfo(client, 'Slow down - too many teleport requests.');
      const target = findPlayer(msg.name);
      if (!target) return tpInfo(client, `No player called "${String(msg.name || '').slice(0, 20)}" is in the world.`);
      if (target === client) return tpInfo(client, "You can't teleport to yourself.");
      if (isAdmin(client) && target.pos) { // admins: straight there, no asking or waiting
        const x = target.pos.x + 24, y = target.pos.y;
        client.pos = { x, y, t: now }; client.tpGrace = now + 1500; client.tpReq = null;
        log(`  ${client.name} (admin) teleported to ${target.name}`);
        send(client, { t: 'tp', x, y, name: target.name });
        return tpInfo(target, `${client.name} teleported to you.`);
      }
      client.tpReq = { to: target.id, t: now, accepted: 0 };
      send(target, { t: 'tpreq', from: client.id, name: client.name });
      log(`  ${client.name} asked to teleport to ${target.name}`);
      return tpInfo(client, `Teleport request sent to ${target.name}.`);
    }
    case 'tpanswer': {
      const from = clients.get(msg.from), r = from?.tpReq;
      if (!r || r.to !== client.id || r.accepted || now - r.t > TP_EXPIRE_MS) return tpInfo(client, 'That teleport request has expired.');
      if (!msg.ok) { from.tpReq = null; tpInfo(from, `${client.name} declined your teleport request.`); return tpInfo(client, `Declined ${from.name}'s request.`); }
      r.accepted = now;
      send(from, { t: 'tpgo', id: client.id, name: client.name, ms: TP_WAIT_MS });
      return tpInfo(client, `Accepted - ${from.name} will arrive in a few seconds.`);
    }
    case 'tpcancel': {
      const r = client.tpReq;
      if (!r) return;
      client.tpReq = null;
      const target = clients.get(r.to);
      if (target && r.accepted) tpInfo(target, `${client.name}'s teleport was cancelled${msg.reason ? ` (${String(msg.reason).slice(0, 60)})` : ''}.`);
      return;
    }
    case 'tpdo': {
      const r = client.tpReq, target = r && clients.get(r.to);
      client.tpReq = null;
      if (!r || !r.accepted) return;
      if (!target || target.status !== 'game' || !target.pos) return tpInfo(client, 'They left the world - teleport cancelled.');
      // the server's own checks: the wait really happened, you didn't move, nobody hit you / you hit nobody
      if (now - r.accepted < TP_WAIT_MS - 300 || now - r.accepted > TP_EXPIRE_MS) return tpInfo(client, 'Teleport cancelled (timing).');
      if (now - (client.lastMoved || 0) < TP_WAIT_MS - 300) return tpInfo(client, 'Teleport cancelled - you moved.');
      if (now - (client.lastCombat || 0) < TP_COMBAT_MS) return tpInfo(client, 'Teleport cancelled - you are in combat.');
      const x = target.pos.x + 24, y = target.pos.y;
      client.pos = { x, y, t: now }; // so the jump isn't taken for a speed hack
      client.tpGrace = now + 1500; // their updates sent before the "tp" arrived still have the old spot - drop those quietly
      log(`  ${client.name} teleported to ${target.name}`);
      send(client, { t: 'tp', x, y, name: target.name });
      return tpInfo(target, `${client.name} teleported to you.`);
    }
  }
}
function checkMove(client, msg) {
  const x = +msg.x, y = +msg.y, now = Date.now();
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const p = client.pos;
  if (p) {
    const dt = Math.max(0.05, (now - p.t) / 1000);
    const d = Math.hypot(x - p.x, y - p.y);
    if (d > MAX_SPEED * dt + 40) { // too fast (teleport/speed hack): snap them back to their last good spot
      if (now < (client.tpGrace || 0)) return false;
      warn(client, `moved ${Math.round(d)} px in ${dt.toFixed(2)} s - rejected`);
      send(client, { t: 'correct', x: p.x, y: p.y });
      p.t = now;
      return false;
    }
  }
  if (!p || Math.hypot(x - p.x, y - p.y) > 3) client.lastMoved = now;
  client.pos = { x, y, t: now };
  return true;
}
function checkHit(client, target, msg) {
  const now = Date.now();
  if (now - (client.lastHit || 0) < HIT_GAP_MS) return false;
  if (!client.pos || !target.pos) return false;
  const ranged = !!msg.ranged;
  const d = Math.hypot(client.pos.x - target.pos.x, client.pos.y - target.pos.y);
  if (d > (ranged ? RANGED_REACH : MELEE_REACH)) { warn(client, `hit ${target.name} from ${Math.round(d)} px - rejected`); return false; }
  if (ranged) { // the projectile has to actually be at the target
    const px = +msg.px, py = +msg.py;
    if (!Number.isFinite(px) || !Number.isFinite(py) || Math.hypot(px - target.pos.x, py - target.pos.y) > 80) return false;
  }
  client.lastHit = now;
  client.lastCombat = target.lastCombat = now;
  msg.dmg = Math.max(0, Math.min(ranged ? RANGED_DMG : MELEE_DMG, +msg.dmg || 0));
  msg.bleed = Math.max(0, Math.min(msg.dmg * 0.5, +msg.bleed || 0));
  msg.ax = client.pos.x; msg.ay = client.pos.y;
  return true;
}
// Animals as the world simulator last reported them, to check what players say about the ones they fight.
const animalsSeen = new Map(); // uid -> { x, y, hp, t }
function trackAnimals(msg) {
  const now = Date.now();
  for (const e of Array.isArray(msg.l) ? msg.l : []) animalsSeen.set(e[0], { x: e[1], y: e[2], hp: e[6], t: now });
  for (const uid of Array.isArray(msg.d) ? msg.d : []) animalsSeen.delete(uid);
  if (animalsSeen.size > 5000) for (const [k, v] of animalsSeen) if (now - v.t > 60000) animalsSeen.delete(k);
}
function checkAnimals(client, msg) {
  if (!client.pos || !Array.isArray(msg.l)) return false;
  const now = Date.now();
  msg.l = msg.l.filter(e => {
    if (!Array.isArray(e) || e.length < 7) return false;
    const [uid, x, y, , , , hp] = e, seen = animalsSeen.get(uid);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(hp)) return false;
    if (Math.hypot(x - client.pos.x, y - client.pos.y) > ANIMAL_REACH) return false; // only animals right around you
    if (seen) {
      const dt = Math.max(0.1, (now - seen.t) / 1000);
      if (Math.hypot(x - seen.x, y - seen.y) > ANIMAL_SPEED * dt + 60) { warn(client, `moved animal ${uid} too far`); return false; }
      if (hp > seen.hp + 1 || seen.hp - hp > ANIMAL_DPS * dt + 30) { warn(client, `changed animal ${uid} health ${seen.hp} -> ${hp}`); return false; }
    }
    animalsSeen.set(uid, { x, y, hp, t: now });
    return true;
  });
  msg.d = (Array.isArray(msg.d) ? msg.d : []).filter(uid => { const s = animalsSeen.get(uid); return s && s.hp <= ANIMAL_KILL_HP && Math.hypot(s.x - client.pos.x, s.y - client.pos.y) < ANIMAL_REACH; });
  for (const uid of msg.d) animalsSeen.delete(uid);
  return msg.l.length > 0 || msg.d.length > 0;
}

// Web client: with ATS_WEB_PASSWORD set (env - never in the repo), the game itself is served on this port, so players
// can play in a browser (same host as the server: plain ws:// works, no HTTPS mixed-content block). Behind a password;
// the right one sets a cookie (a keyed hash of it, 1 year), so it's asked once per browser.
const WEB_PASSWORD = process.env.ATS_WEB_PASSWORD || '';
let webGame = null;
if (WEB_PASSWORD) {
  try { webGame = require('./sim').gameHandler({ player: true }); log('web client: on (password protected)'); }
  catch (err) { log(`!! web client: ${err.message}`); }
}
const webToken = WEB_PASSWORD && crypto.createHmac('sha256', WEB_PASSWORD).update('ats-web-client').digest('hex');
const sameStr = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const webAuthed = req => (req.headers.cookie || '').split(/;\s*/).some(c => c.startsWith('ats_web=') && sameStr(c.slice(8), webToken));
const loginPage = bad => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${NAME}</title>
<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#15170d;color:#f3e6a0;font:16px Arial,sans-serif">
<form method="post" action="/login" style="display:flex;flex-direction:column;gap:.7em;padding:2em;border:2px solid #cdbf93;border-radius:6px;background:#262a17">
<b style="font-size:1.4em;color:#ffd54a">DinoSystem - ${NAME.replace(/[<&]/g, '')}</b>
<input type="password" name="password" placeholder="Password" autofocus style="font-size:1em;padding:.4em">
${bad ? '<span style="color:#ff7a7a">Wrong password.</span>' : ''}<button style="font-size:1em;padding:.4em">Play</button></form>`;
function serveWeb(req, res) {
  if (!webGame) return false;
  if (req.method === 'POST' && req.url === '/login') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      const pw = new URLSearchParams(body).get('password') || '';
      if (!sameStr(pw, WEB_PASSWORD)) { res.writeHead(401, { 'Content-Type': 'text/html' }); return res.end(loginPage(true)); }
      res.writeHead(303, { Location: '/', 'Set-Cookie': `ats_web=${webToken}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax` });
      res.end();
    });
    return true;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!webAuthed(req)) { res.writeHead(401, { 'Content-Type': 'text/html' }); res.end(loginPage(false)); return true; }
  return webGame(req, res);
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.url === '/info') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(info())); }
  if (req.url !== '/status' && serveWeb(req, res)) return;
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`${NAME} - Apes Together Strong server. World simulator: ${simState()}. ${people().length}/${MAX} online:\n${playerList().map(p => ` ${p.name} (${p.status}${p.host ? ', world host' : ''})`).join('\n')}\n`);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  attach(socket);
});

// The simulator must keep up: if it hangs (no messages for a while), restart it.
setInterval(() => {
  const s = simClient();
  if (s && Date.now() - (s.lastMsg || Date.now()) > 90000) { log('!! world simulator stopped responding - restarting it'); s.socket.destroy(); sim?.restart(); }
}, 15000);

// Keep connections alive through NATs/proxies and notice dead clients.
setInterval(() => { for (const c of clients.values()) if (!c.socket.destroyed) c.socket.write(frame(9, Buffer.alloc(0))); }, 20000);

server.listen(PORT, () => {
  log(`"${NAME}" listening on port ${PORT} (max ${MAX} players). Players connect to <this PC's IP>:${PORT}`);
  log(world ? `world "${WORLD}" loaded (${(world.length / 1e6).toFixed(1)} MB, last saved ${new Date(meta.savedAt).toLocaleString()})`
    : `world "${WORLD}" doesn't exist yet - the first player to press Play creates it`);
  log(`world folder: ${DIR}`);
  if (!SIM) log('world simulator off (--sim off): the first player in the world runs it');
  ensureSim();
});
const quit = () => { sim?.stop(); process.exit(); };
process.on('SIGINT', quit); process.on('SIGTERM', quit); process.on('SIGHUP', quit); // SIGHUP = the console window was closed
process.on('exit', () => sim?.stop());
