/**
 * Execute synthetic browser cache acceptance in REAL Chromium and REAL time.
 * Headless Chrome's --virtual-time-budget advances setTimeout faster than
 * IndexedDB upgrade/blocked events, producing false timeout failures.
 *
 * No third-party driver, accounts, credentials, remote URL or production code
 * are required. CDP is bound to 127.0.0.1 in a disposable browser profile.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const browserExe = process.argv[2];
const targetUrl = process.argv[3];
if (!browserExe || !/^http:\/\/127\.0\.0\.1:\d+\/device-cache-matrix\.html$/.test(targetUrl ?? '')) {
  throw new Error('Expected chromium path and local synthetic fixture URL');
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const withTimeout = (work, ms, label) => new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error(label + ' timed out')), ms);
  Promise.resolve(work).then(v => { clearTimeout(timeout); resolve(v); },
    err => { clearTimeout(timeout); reject(err); });
});

const directory = await mkdtemp(join(tmpdir(), 'atlas-cache-chromium-'));
const profile = join(directory, 'profile');
// Use a real ephemeral loopback port rather than --remote-debugging-port=0:
// some packaged Chrome builds run headless but never create DevToolsActivePort.
const port = await new Promise((resolve, reject) => {
  const listener = createServer();
  listener.once('error', reject);
  listener.listen(0, '127.0.0.1', () => {
    const bound = listener.address();
    if (!bound || typeof bound === 'string') return reject(new Error('Cannot reserve local CDP port'));
    listener.close(() => resolve(bound.port));
  });
});
const child = spawn(browserExe, [
  '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-background-networking', '--no-first-run',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port,
  '--remote-allow-origins=*', '--user-data-dir=' + profile, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
child.stderr.on('data', chunk => {
  diagnostics = (diagnostics + chunk.toString()).slice(-1800);
});
child.on('error', error => { diagnostics = ('spawn error: ' + error.message + '\\n' + diagnostics).slice(-1800); });
let socket = null;

try {
  const started = Date.now();
  let pages = null;
  while (Date.now() - started < 15_000) {
    try {
      const res = await withTimeout(fetch('http://127.0.0.1:' + port + '/json/list'), 1500, 'CDP readiness');
      if (res.ok) {
        const found = await res.json();
        if (Array.isArray(found) && found.some(x => x.type === 'page')) {
          pages = found;
          break;
        }
      }
    } catch { /* Chromium is still opening its debugging listener */ }
    await pause(100);
  }
  if (!pages) throw new Error('Chromium CDP did not become reachable on local port ' + port);
  const page = pages.find(x => x.type === 'page' && typeof x.webSocketDebuggerUrl === 'string');
  if (!page) throw new Error('No browser page available for synthetic cache acceptance');

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await withTimeout(new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('CDP WebSocket failed')), { once: true });
  }), 5000, 'CDP connection');
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', event => {
    try {
      const msg = JSON.parse(event.data);
      if (typeof msg.id !== 'number') return;
      const reply = pending.get(msg.id);
      if (!reply) return;
      pending.delete(msg.id);
      if (msg.error) reply.reject(new Error('CDP ' + reply.method + ': ' + msg.error.message));
      else reply.resolve(msg.result);
    } catch { /* a malformed CDP message cannot create a false pass */ }
  });
  const call = (method, params = {}) => withTimeout(new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject, method });
    socket.send(JSON.stringify({ id, method, params }));
  }), 6_000, method);

  await call('Page.enable');
  await call('Runtime.enable');
  const nav = await call('Page.navigate', { url: targetUrl });
  if (nav?.errorText) throw new Error('Fixture page load failed: ' + nav.errorText);

  let last = '';
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await call('Runtime.evaluate', {
      expression: '(document.body?.dataset?.result || "pending") + ":" + (document.getElementById("result")?.textContent || "")',
      returnByValue: true,
    });
    const value = response?.result?.value;
    if (typeof value === 'string') last = value;
    if (last.startsWith('PASS:')) {
      process.stdout.write(last + '\n');
      process.exitCode = 0;
      break;
    }
    if (last.startsWith('FAIL:')) throw new Error(last);
    await pause(150);
  }
  if (!last.startsWith('PASS:')) throw new Error('Browser probe did not finish: ' + last.slice(0, 250));
} catch (error) {
  process.exitCode = 1;
  process.stderr.write('Atlas browser cache verification failed: ' + (error?.message ?? 'unknown') + '\n');
  // Chrome system D-Bus warnings are not failures; only include bounded
  // diagnostic tail when no more precise browser assertion is available.
  if (!String(error?.message).includes('FAIL:')) process.stderr.write(diagnostics + '\n');
} finally {
  if (socket) socket.close();
  child.kill('SIGTERM');
  await rm(directory, { recursive: true, force: true });
}
