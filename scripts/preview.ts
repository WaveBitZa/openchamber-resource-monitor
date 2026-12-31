// Preview the section in a normal browser, without OpenChamber.
//
//   bun run preview            # http://127.0.0.1:4790
//   bun run preview -- 4800    # another port
//
// In the address: ?demo shows invented values (for the pictures in the README),
// ?light the light theme, ?width=300 another width, ?open=memory,disks the open
// tiles (?open= for none), ?interval=50 the pace, ?locale=de a language, ?only no buttons, ?zoom=1.6 larger.
//
// A minimal stand-in for the host: it loads the built frame in a sandboxed
// iframe, answers the SDK handshake with a theme and locale, and passes
// `/stats` to a real service started from dist/. Run `bun run build` first.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

import { demoStats } from './demo.ts';

const root = resolve(import.meta.dir, '..');
const port = Number(process.argv[2] ?? 4790);
const servicePort = port + 1;
const token = randomBytes(16).toString('hex');

const service = spawn(process.execPath, [resolve(root, 'dist/service/main.js')], {
  env: { ...process.env, OPENCHAMBER_SERVICE_PORT: String(servicePort), OPENCHAMBER_SERVICE_TOKEN: token },
  stdio: ['ignore', 'inherit', 'inherit'],
});
process.on('exit', () => service.kill());
process.on('SIGINT', () => process.exit(0));

const page = `<!doctype html>
<html><head><meta charset="utf-8"><title>Resource Monitor preview</title>
<style>
  body{margin:0;padding:20px;font:13px -apple-system,system-ui,sans-serif;display:flex;gap:20px;align-items:flex-start;flex-wrap:wrap}
  body.dark{background:#120f0e;color:#ebe7dc} body.light{background:#fdfcfa;color:#262521}
  .box{border:1px solid #8884;border-radius:12px;overflow:hidden}
  .box h3{margin:0;padding:8px 12px;font-size:12px;border-bottom:1px solid #8884}
  iframe{display:block;border:0;background:transparent}
  #status{width:250px;height:270px;margin:8px 12px}
  .controls{width:100%;display:flex;gap:8px} button{font:inherit}
</style></head>
<body class="dark">
  <div class="controls" id="controls">
    <button id="theme">Toggle theme</button>
  </div>
  <div class="box" id="work"><h3>System</h3><iframe id="status" sandbox="allow-scripts" src="/dist/status/index.html"></iframe></div>
<script>
const query = new URLSearchParams(location.search);
const typography = { font: 'system-ui, sans-serif', mono: 'ui-monospace, monospace', radius: '10px', fontSize: 14 };
// OpenChamber's own default themes.
const themes = {
  dark: { background:'#120f0e', elevated:'#1b1918', foreground:'#ebe7dc', muted:'#9a978d', subtle:'#171616', border:'#242323bf',
    hover:'#ffffff0f', selection:'#c8c6c52b', focus:'#da7c4755', primary:'#da7c47', mutedSurface:'#0e0c0b', elevatedForeground:'#ebe7dc',
    active:'#ffffff1a', selectionForeground:'#ebe7dc', primaryForeground:'#120f0e', primaryText:'#da7c47', successText:'#76ad4f',
    warningText:'#c67f13', errorText:'#da5b4a', infoText:'#479fe6', success:'#76ad4f', warning:'#c67f13', error:'#da5b4a', info:'#479fe6', ...typography },
  light: { background:'#fdfcfa', elevated:'#f3f2f0', foreground:'#262521', muted:'#696960', subtle:'#f7f6f4', border:'#e5e1debf',
    hover:'#0000000a', selection:'#26252120', focus:'#b3501755', primary:'#b35017', mutedSurface:'#f7f6f4', elevatedForeground:'#262521',
    active:'#00000014', selectionForeground:'#262521', primaryForeground:'#fdfcfa', primaryText:'#b35017', successText:'#517734',
    warningText:'#886914', errorText:'#b7493f', infoText:'#2c6ebd', success:'#517734', warning:'#886914', error:'#b7493f', info:'#2c6ebd', ...typography },
};
let mode = query.has('light') ? 'light' : 'dark';
let locale = query.get('locale') ?? 'en';
document.body.className = mode;
document.body.style.zoom = query.get('zoom') ?? '1';
document.getElementById('status').style.width = (query.get('width') ?? 250) + 'px';
if (query.has('only')) document.getElementById('controls').remove();
const frame = document.getElementById('status');
const envelope = { channel: 'openchamber.sdk', v: 1 };
const ready = () => ({ ...envelope, type: 'ready', payload: {
  theme: { mode, tokens: themes[mode] }, locale, directory: null, session: null, surface: 'status',
  connection: { connected: false, account: null }, settings: { 'update-interval': query.get('interval') ?? '2000' }, item: null } });
const pushReady = () => frame.contentWindow.postMessage(ready(), '*');
if (!query.has('only')) document.getElementById('theme').onclick = () => { mode = mode === 'dark' ? 'light' : 'dark'; document.body.className = mode; pushReady(); };
addEventListener('message', async (event) => {
  const message = event.data;
  if (frame.contentWindow !== event.source || !message || message.channel !== 'openchamber.sdk') return;
  const reply = (body) => frame.contentWindow.postMessage({ ...envelope, type: 'result', id: message.id, ...body }, '*');
  if (message.type === 'hello') { pushReady(); return; }
  if (!message.id) return;
  if (message.type === 'service-request') {
    const response = await fetch((query.has('demo') ? '/demo' : '/service') + message.payload.path + '?' + new URLSearchParams(message.payload.query ?? {}));
    reply({ ok: true, payload: { status: response.status, body: await response.text() } });
    return;
  }
  if (message.type === 'storage') {
    const { op } = message.payload;
    const wanted = query.get('open');
    reply({ ok: true, payload: { storage: true, op, ...(op !== 'get' ? {} : wanted === null ? { found: false } : { found: true, value: wanted.split(',') }) } });
    return;
  }
  if (message.type === 'resize') frame.style.height = Math.min(480, Math.max(24, message.payload.height)) + 'px';
  reply({ ok: true });
});
</script></body></html>`;

Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(request) {
    const { pathname, search } = new URL(request.url);
    if (pathname === '/') return new Response(page, { headers: { 'content-type': 'text/html' } });
    if (pathname.startsWith('/service/')) {
      return fetch(`http://127.0.0.1:${servicePort}${pathname.slice('/service'.length)}${search}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    }
    if (pathname.startsWith('/demo/')) return Response.json(demoStats(Date.now()));
    if (pathname.startsWith('/dist/')) {
      const file = Bun.file(resolve(root, `.${pathname}`));
      if (await file.exists()) return new Response(file);
    }
    return new Response('Not found', { status: 404 });
  },
});

console.log(`Resource Monitor preview on http://127.0.0.1:${port}`);
