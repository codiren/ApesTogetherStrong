// Dev test harness: runs N headless Edge/Chrome instances of the dev server (each with its own profile = its own
// player) and exposes them over a tiny HTTP API so tests can be scripted with curl.
//   node modding/tools/dev/harness.js [count=2] [url=http://localhost:8080/] [port=9300]
//   curl -s localhost:9300/eval/0 --data-binary 'Apes.layoutName'      -> JSON result (await works)
//   curl -s localhost:9300/shot/1 -o shot.png                             -> screenshot
//   curl -s localhost:9300/click/0?x=400&y=300                            -> mouse click (CSS px)
//   curl -s localhost:9300/key/0 --data 'w,down' / 'w,up'                 -> key event
//   curl -s localhost:9300/log/0                                          -> console messages since last call
//   curl -s localhost:9300/reload/0
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const COUNT = +process.argv[2] || 2;
const URL_ = process.argv[3] || 'http://localhost:8080/';
const PORT = +process.argv[4] || 9300;
const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
];
const exe = BROWSERS.find(f => fs.existsSync(f));

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function connect(dbg) {
  let targets;
  for (let t = 0; t < 50; t++) {
    try { targets = await (await fetch(`http://127.0.0.1:${dbg}/json`)).json(); if (targets.some(x => x.type === 'page')) break; } catch {}
    await sleep(200);
  }
  const page = targets.find(x => x.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  return ws;
}

async function launch(i) {
  const dbg = 9400 + i;
  const profile = path.join(os.tmpdir(), `dino-harness-${i}`);
  let reuse = false;
  try { await fetch(`http://127.0.0.1:${dbg}/json`); reuse = true; } catch {}
  const proc = reuse ? null : spawn(exe, [
    '--headless=new', '--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', `--remote-debugging-port=${dbg}`, `--user-data-dir=${profile}`, '--window-size=1024,768',
    '--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ], { stdio: 'ignore', detached: true });
  const b = { i, proc, ws: null, id: 0, pending: new Map(), logs: [] };
  const attachWs = async () => {
    const ws = await connect(dbg);
    b.ws = ws;
    ws.onmessage = e => {
      const m = JSON.parse(e.data);
      if (m.id && b.pending.has(m.id)) { b.pending.get(m.id)(m); b.pending.delete(m.id); }
      else if (m.method === 'Runtime.consoleAPICalled')
        b.logs.push(`[${m.params.type}] ` + m.params.args.map(a => a.value ?? a.description ?? a.type).join(' '));
      else if (m.method === 'Runtime.exceptionThrown') b.logs.push('[exception] ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
      if (b.logs.length > 500) b.logs.splice(0, b.logs.length - 500);
    };
    ws.onclose = () => { for (const r of b.pending.values()) r({ result: { exceptionDetails: { text: 'cdp closed' } } }); b.pending.clear(); setTimeout(attachWs, 500); };
    await b.send('Runtime.enable');
    await b.send('Page.enable');
    await b.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  };
  b.send = (method, params = {}, timeout = 30000) => new Promise(res => {
    const id = ++b.id; b.pending.set(id, res); b.ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (b.pending.delete(id)) res({ result: { exceptionDetails: { text: 'timeout' } } }); }, timeout);
  });
  await attachWs();
  if (!reuse) await b.send('Page.navigate', { url: URL_ });
  return b;
}

(async () => {
  const bs = [];
  for (let i = 0; i < COUNT; i++) bs.push(await launch(i));
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const [, cmd, idx] = u.pathname.split('/');
    const b = bs[+idx || 0];
    let body = '';
    for await (const c of req) body += c;
    try {
      if (cmd === 'eval') {
        const r = await b.send('Runtime.evaluate', { expression: `(async () => { return (${body}); })()`, awaitPromise: true, returnByValue: true, userGesture: true });
        const out = r.result?.exceptionDetails ? { error: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text } : r.result?.result?.value;
        res.end(JSON.stringify(out, null, 1));
      } else if (cmd === 'run') { // statements, use `return`
        const r = await b.send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
        const out = r.result?.exceptionDetails ? { error: r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text } : r.result?.result?.value;
        res.end(JSON.stringify(out, null, 1));
      } else if (cmd === 'shot') {
        const r = await b.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 });
        res.end(Buffer.from(r.result.data, 'base64'));
      } else if (cmd === 'click') {
        const x = +u.searchParams.get('x'), y = +u.searchParams.get('y');
        const button = u.searchParams.get('button') || 'left';
        await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await sleep(80);
        await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: 1 });
        await sleep(80);
        await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
        res.end('ok');
      } else if (cmd === 'down' || cmd === 'up') { // hold / release: /down/0?x=&y=  ... /up/0?x=&y=
        const x = +u.searchParams.get('x'), y = +u.searchParams.get('y');
        const button = u.searchParams.get('button') || 'left';
        await b.send('Input.dispatchMouseEvent', { type: cmd === 'down' ? 'mousePressed' : 'mouseReleased', x, y, button, clickCount: 1 });
        res.end('ok');
      } else if (cmd === 'move') {
        await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: +u.searchParams.get('x'), y: +u.searchParams.get('y') });
        res.end('ok');
      } else if (cmd === 'key') {
        const [key, dir] = body.split(',');
        const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
        const vk = key.length === 1 ? key.toUpperCase().charCodeAt(0) : { Space: 32, Escape: 27, Enter: 13, ShiftLeft: 16 }[key] || 0;
        const k = key === 'Space' ? ' ' : key;
        for (const type of dir ? [dir === 'down' ? 'keyDown' : 'keyUp'] : ['keyDown', 'keyUp'])
          await b.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, text: type === 'keyDown' && key.length === 1 ? key : undefined });
        res.end('ok');
      } else if (cmd === 'type') {
        await b.send('Input.insertText', { text: body });
        res.end('ok');
      } else if (cmd === 'log') {
        res.end(b.logs.splice(0).join('\n'));
      } else if (cmd === 'reload') {
        await b.send('Page.navigate', { url: body || URL_ });
        res.end('ok');
      } else if (cmd === 'kill') {
        await b.send('Browser.close'); res.end('ok');
      } else res.end('?');
    } catch (err) { res.statusCode = 500; res.end(String(err.stack || err)); }
  });
  server.listen(PORT, () => console.log(`harness: ${COUNT} browser(s) on ${URL_}, control on http://localhost:${PORT}`));
  const quit = () => process.exit(); // browsers keep running; the next harness run reuses them (POST /kill/N to close one)
  process.on('SIGINT', quit); process.on('SIGTERM', quit);
})();
