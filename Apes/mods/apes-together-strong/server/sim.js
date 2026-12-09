// Apes Together Strong - the server's own copy of the game ("world simulator").
//
// The server can't re-implement DinoSystem's ecosystem, but it doesn't have to: the game is a web page. This runs the
// game's own code from this PC's DinoSystem install (www/assets.dat) in a hidden headless Edge/Chrome, with only this
// mod loaded in "simulator" mode. That copy joins the server as a special client and becomes the world host: it runs the
// dinosaurs, plants, weather and time for everyone, applies what players build/break, and is the only thing that saves
// the world. Players never simulate (or save) the shared world, so a modified client can't fake it.
const http = require('http');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const path = require('path');
const { spawn } = require('child_process');

const GAME = path.resolve(__dirname, '..', '..', '..', '..'); // <game>/Apes/mods/apes-together-strong/server
const APES = path.join(GAME, 'Apes');
const MOD_DIR = path.resolve(__dirname, '..');
const BROWSERS = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/microsoft-edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);

// assets.dat ("c3ab" bundle): "c3ab" u64 | "fdir" u64 len, u32 count, {u64 0, u64 off, u64 size, u64 size, u8 flag, u32 nameLen, name}* | "blob" u64 len, data
function readBundle(file) {
  const b = fs.readFileSync(file);
  if (b.toString('latin1', 0, 4) !== 'c3ab') throw new Error(`${file} is not a DinoSystem asset bundle`);
  let p = 0x1c; const n = b.readUInt32BE(p); p += 4;
  const raw = [];
  for (let i = 0; i < n; i++) {
    const off = Number(b.readBigUInt64BE(p + 8)), size = Number(b.readBigUInt64BE(p + 16)), nl = b.readUInt32BE(p + 33);
    raw.push({ name: b.toString('utf8', p + 37, p + 37 + nl), off, size }); p += 37 + nl;
  }
  const blob = p + 12;
  return new Map(raw.map(e => [e.name, b.subarray(blob + e.off, blob + e.off + e.size)]));
}

// Pretend to be the WebView2 wrapper (no native extensions), so the game boots in a plain browser.
const SHIM = `(() => { if (self.chrome?.webview) return; const ls = []; self.chrome = self.chrome || {};
  self.chrome.webview = { addEventListener: (t, f) => t === 'message' && ls.push(f), removeEventListener() {}, hostObjects: {},
    postMessage: m => { try { if (JSON.parse(m).type === 'wrapper-init') setTimeout(() => ls.forEach(f => f({ data: { type: 'wrapper-init-response', registeredComponentIds: [] }, additionalObjects: [] }))); } catch {} } };
  try { localStorage.setItem('apes-together-strong:name', JSON.stringify('(world)')); } catch {}
})();`;

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.png': 'image/png', '.webp': 'image/webp', '.webm': 'audio/webm', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

// Players' browser copy (the server's web client): same wrapper shim, but it keeps the player's own name and adds
// this server (the page's own host) to the server list, so Multiplayer shows it right away.
const PLAYER_SHIM = `(() => { if (self.chrome?.webview) return; const ls = []; self.chrome = self.chrome || {};
  self.chrome.webview = { addEventListener: (t, f) => t === 'message' && ls.push(f), removeEventListener() {}, hostObjects: {},
    postMessage: m => { try { if (JSON.parse(m).type === 'wrapper-init') setTimeout(() => ls.forEach(f => f({ data: { type: 'wrapper-init-response', registeredComponentIds: [] }, additionalObjects: [] }))); } catch {} } };
  try { const k = 'apes-together-strong:servers'; const l = JSON.parse(localStorage.getItem(k) || '[]');
    if (!l.some(s => s.address === location.host)) { l.unshift({ address: location.host }); localStorage.setItem(k, JSON.stringify(l)); } } catch {}
})();`;

/** The game (from assets.dat) + loader + this mod, as an HTTP handler: (req, res) -> true if it answered. */
const BOOT = Date.now().toString(36);
function gameHandler({ player = false } = {}) {
  const backup = path.join(APES, 'backup', 'assets.dat');
  const files = readBundle(fs.existsSync(backup) ? backup : path.join(GAME, 'www', 'assets.dat'));
  const mod = JSON.parse(fs.readFileSync(path.join(MOD_DIR, 'mod.json'), 'utf8').replace(/^﻿/, ''));
  let gameVersion = null;
  try { gameVersion = JSON.parse(fs.readFileSync(path.join(GAME, 'package.json'), 'utf8').replace(/^﻿/, ''))['project-details'].version; } catch {}
  const manifest = JSON.stringify({ apesVersion: 'server', gameVersion, mods: [{ id: mod.id, name: mod.name, version: mod.version,
    gameVersion: mod.gameVersion, author: mod.author, description: mod.description, entry: `apes/mods/${mod.id}/${mod.entry}` }] });
  const inside = (root, rel) => { const p = path.resolve(root, rel); return p.startsWith(root + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : undefined; };
  // The game's own files are served under /g<hash>/ (the hash changes with every game update). Browsers cache images for
  // a day, and an update re-encodes sprite sheets under the same names: a browser holding the old sheets next to the new
  // game data drew a broken HUD. A new base path = new URLs for everything (the game loads its files relative to the page).
  const ver = crypto.createHash('md5').update(String(gameVersion)).update(String(files.size)).update(String(files.get('data.json')?.length)).update(String(files.get('scripts/c3main.js')?.length)).digest('hex').slice(0, 8);
  const prefix = `/g${ver}/`;
  return (req, res) => {
    let name;
    try {
      const u = new URL(req.url, 'http://x');
      if (player && (u.pathname === '/' || u.pathname === '/index.html')) { // the page itself: always the versioned one
        res.writeHead(302, { Location: prefix + u.search, 'Cache-Control': 'no-store' }); res.end(); return true;
      }
      let path_ = decodeURIComponent(u.pathname);
      if (path_.startsWith(prefix)) path_ = '/' + path_.slice(prefix.length);
      name = path_.replace(/^\/+/, '') || 'index.html';
    } catch { return false; }
    let data;
    if (name === 'ats-shim.js') data = Buffer.from(player ? PLAYER_SHIM : SHIM);
    else if (name === 'apes/apes-loader.js' || name === 'apes/apes-early.js') data = inside(path.join(APES, 'loader'), name.slice(5));
    else if (name === 'apes/mods.json') data = Buffer.from(manifest);
    else if (name.startsWith(`apes/mods/${mod.id}/`)) data = inside(MOD_DIR, name.slice(`apes/mods/${mod.id}/`.length));
    else data = files.get(name);
    if (name === 'index.html' && data) {
      let html = data.toString('utf8').replace(/<script src="apes\/[^"]+"( type="module")?><\/script>\s*/g, ''); // a launcher-built bundle already has the tags
      html = html.replace('<script src="scripts/main.js" type="module"></script>',
        '<script src="ats-shim.js"></script>\n\t<script src="apes/apes-early.js"></script>\n\t<script src="scripts/main.js" type="module"></script>\n\t<script src="apes/apes-loader.js" type="module"></script>');
      // new script URLs every server start: a browser can never be stuck on an old/broken cached copy
      if (player) html = html.replace(/(src|href)="([^"?:]+\.(?:js|css))"/g, `$1="$2?v=${BOOT}"`);
      data = Buffer.from(html);
    }
    if (!data) return false;
    // the game's own files never change while the server runs - let browsers cache them (the mod's files: always fresh)
    // only big media is cached: a cached script cut off by a server restart left Chrome stuck waiting on it
    const fresh = !/\.(webp|png|webm|woff2)$/.test(name);
    // Content-Length: a download cut off by a restart is then seen as broken and never kept in the browser's cache
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream', 'Content-Length': data.length,
      'Cache-Control': player && !fresh ? 'private, max-age=86400' : 'no-store' });
    res.end(data);
    return true;
  };
}
function gameServer() {
  const handle = gameHandler();
  return http.createServer((req, res) => { if (!handle(req, res)) { res.writeHead(404); res.end(); } });
}

/**
 * Start (and keep running) the simulator. Returns { stop() } or null if it can't run here.
 * opts: { wsPort, token, log, browser?, debugPort? (Chrome DevTools port, for working on the mod) }
 */
// The game needs WebGL. The simulator draws in software (SwiftShader, on the CPU) everywhere: Linux servers have no GPU,
// and on a gaming PC the player's own game takes the GPU - a hidden simulator on the same integrated GPU (e.g. a laptop's
// Intel Iris Xe) got starved to 2-8 fps while the host played at 140+, though its CPU was 98% idle. Its window is tiny,
// so software drawing is cheap. ATS_SIM_GPU=1 uses the GPU instead (d3d11 on Windows, Metal on macOS).
const ANGLE = process.env.ATS_SIM_GPU === '1' && process.platform === 'win32' ? ['--use-angle=d3d11']
  : process.env.ATS_SIM_GPU === '1' && process.platform === 'darwin' ? ['--use-angle=metal']
  : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

function startSim({ wsPort, token, log, browser, debugPort, onExit }) {
  const exe = browser || BROWSERS.find(f => fs.existsSync(f));
  if (!exe) { log('!! no Edge/Chrome found - the world simulator can\'t run (use --browser <path>)'); return null; }
  if (!fs.existsSync(path.join(GAME, 'www', 'assets.dat'))) { log(`!! DinoSystem not found at ${GAME} - the world simulator can't run`); return null; }
  let http_;
  try { http_ = gameServer(); } catch (err) { log(`!! world simulator: ${err.message}`); return null; }
  let proc = null, stopped = false, restarts = 0;
  // A fresh browser profile per server run (a leftover browser from a crashed run can't take this one over);
  // old ones are cleaned up when they're no longer in use.
  // Only profiles of servers that aren't running any more: deleting a running server's profile (another server on this
  // PC - a second world, a test) broke its simulator, which then never connected ("Asking the server for the world...").
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
  for (const d of fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('ats-sim-'))) {
    const pid = +d.split('-').pop();
    if (pid && pid !== process.pid && alive(pid)) continue;
    try { fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true }); } catch {}
  }
  const profile = path.join(os.tmpdir(), `ats-sim-${wsPort}-${process.pid}`);
  http_.listen(0, '127.0.0.1', () => {
    const url = `http://localhost:${http_.address().port}/?ats-sim=${wsPort}&token=${token}`;
    const run = () => {
      if (stopped) return;
      const started = Date.now();
      proc = spawn(exe, ['--headless=new', ...ANGLE, '--enable-gpu', '--ignore-gpu-blocklist', `--user-data-dir=${profile}`,
        // Nobody looks at the simulator: a tiny window (240x154, the game scales its camera to fit) at the lowest device scale (same layout/camera for the game's logic, 1/16 of
        // the pixels). Without a GPU (Linux servers) full-size drawing held it at ~2 fps, and the game caps time per
        // frame, so the world's clock ran far slower than real time - players' skies and clocks kept fighting it.
        '--force-device-scale-factor=0.1',
        '--window-size=240,154', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--autoplay-policy=no-user-gesture-required',
        '--disable-extensions', '--disable-sync', ...(debugPort ? [`--remote-debugging-port=${debugPort}`] : []), url], { stdio: 'ignore' });
      proc.on('exit', code => {
        proc = null;
        try { onExit?.(); } catch {}
        if (stopped) return;
        restarts = Date.now() - started > 120000 ? 0 : restarts + 1;
        const wait = Math.min(60000, 3000 * 2 ** restarts);
        log(`!! world simulator stopped (code ${code}) - restarting in ${Math.round(wait / 1000)} s`);
        setTimeout(run, wait);
      });
    };
    log(`world simulator: starting the game in hidden ${path.basename(exe)}`);
    run();
  });
  return {
    restart() { if (proc) proc.kill(); }, // the exit handler starts a new one
    stop() { stopped = true; if (proc) proc.kill(); http_.close(); },
  };
}

module.exports = { startSim, gameHandler };
