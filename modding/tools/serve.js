// Dev server: runs DinoSystem in a browser with the Apes loader + enabled mods, read LIVE from Apes/
// (edit a mod, refresh the page - no rebuild). Mirrors what Apes/apes.ps1 bakes into assets.dat.
//   node modding/tools/serve.js [port]   -> http://localhost:8080
const http = require('http');
const fs = require('fs');
const path = require('path');
const bundle = require('./bundle');

const GAME = path.resolve(__dirname, '..', '..');
const APES = path.join(GAME, 'Apes');
const PORT = +process.argv[2] || 8080;
const ENTRY_TAG = '<script src="scripts/main.js" type="module"></script>';
const LOADER_TAG = '<script src="apes/apes-loader.js" type="module"></script>';
const SHIM_TAG = '<script src="__dev/webview2-shim.js"></script>';
const EARLY_TAG = '<script src="apes/apes-early.js"></script>';

// Always serve the untouched game: the Apes backup if there is one, else a vanilla assets.dat.
function loadVanilla() {
  const backup = path.join(APES, 'backup', 'assets.dat');
  const b = bundle.read(fs.existsSync(backup) ? backup : path.join(GAME, 'www', 'assets.dat'));
  if (b.files.some(f => f.name === 'apes/apes-loader.js')) throw new Error('assets.dat is modded and no Apes backup exists');
  return new Map(b.files.map(f => [f.name, f.data]));
}
const files = loadVanilla();
const readJson = p => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); // tolerate BOM from Windows editors

function enabledMods() {
  const cfg = path.join(APES, 'config.json');
  const disabled = fs.existsSync(cfg) ? readJson(cfg).disabled || [] : [];
  const dir = path.join(APES, 'mods');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
    .map(d => ({ dir: path.join(dir, d.name), file: path.join(dir, d.name, 'mod.json') }))
    .filter(m => fs.existsSync(m.file))
    .map(m => ({ ...m, info: readJson(m.file) }))
    .filter(m => !disabled.includes(m.info.id));
}

function manifest() {
  return {
    apesVersion: (fs.readFileSync(path.join(APES, 'apes.ps1'), 'utf8').match(/\$ApesVersion = '([^']+)'/) || [])[1] + '-dev',
    gameVersion: readJson(path.join(GAME, 'package.json'))['project-details'].version,
    mods: enabledMods().map(({ info: m }) => ({ id: m.id, name: m.name, version: m.version, gameVersion: m.gameVersion,
      author: m.author, description: m.description, entry: `apes/mods/${m.id}/${m.entry}` })),
  };
}

// The files DinoSystem.exe's <app> folder handle would expose to the loader (package.json, Apes\config.json, Apes\mods\**).
function appFiles() {
  const out = [];
  const add = (abs, rel) => out.push({ path: rel, base64: fs.readFileSync(abs).toString('base64') });
  const walk = (dir, rel) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) walk(path.join(dir, d.name), `${rel}/${d.name}`);
      else add(path.join(dir, d.name), `${rel}/${d.name}`);
    }
  };
  add(path.join(GAME, 'package.json'), 'package.json');
  if (fs.existsSync(path.join(APES, 'config.json'))) add(path.join(APES, 'config.json'), 'Apes/config.json');
  if (fs.existsSync(path.join(APES, 'mods'))) walk(path.join(APES, 'mods'), 'Apes/mods');
  return out;
}

// Only serve files from inside `root`.
const safeRead = (root, rel) => { const p = path.resolve(root, rel); return p.startsWith(root + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : undefined; };

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css',
  '.png': 'image/png', '.webp': 'image/webp', '.webm': 'audio/webm', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, '') || 'index.html';
  let data;
  if (name === '__dev/webview2-shim.js') data = fs.readFileSync(path.join(__dirname, 'dev', 'webview2-shim.js'));
  else if (name === '__dev/app-files.json') data = Buffer.from(JSON.stringify(appFiles())); // for ?apes-disk (see the shim)
  else if (name === 'apes/apes-loader.js') data = fs.readFileSync(path.join(APES, 'loader', 'apes-loader.js'));
  else if (name === 'apes/apes-early.js') data = fs.readFileSync(path.join(APES, 'loader', 'apes-early.js'));
  else if (name === 'apes/mods.json') data = Buffer.from(JSON.stringify(manifest(), null, 2));
  else if (name.startsWith('apes/mods/')) {
    const [, , id, ...rest] = name.split('/');
    const mod = enabledMods().find(m => m.info.id === id);
    if (mod) data = safeRead(mod.dir, rest.join('/'));
  } else data = files.get(name);
  if (name === 'index.html' && data) data = Buffer.from(data.toString('utf8').replace(ENTRY_TAG, `${SHIM_TAG}\n\t${EARLY_TAG}\n\t${ENTRY_TAG}\n\t${LOADER_TAG}`));
  if (!data) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(data);
}).listen(PORT, () => console.log(`DinoSystem + Apes dev server: http://localhost:${PORT}`));
