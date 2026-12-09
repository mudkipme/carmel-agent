export const browserBridgeScript = String.raw`
const { execFile } = require('node:child_process');
const { createInterface } = require('node:readline');
let stream, closed = false, refreshTimer, refreshing = false, commands = Promise.resolve();
const children = new Set();
const send = m => { if (!closed) process.stdout.write(JSON.stringify(m) + '\n'); };
function commandError(args, error, stdout, stderr) {
  let detail = stderr || '';
  try { detail += JSON.parse(stdout).error || ''; } catch {}
  if (/profile appears to be in use|ProcessSingleton|SingletonLock|user data directory is already in use/i.test(detail))
    return new Error('The browser profile is locked by another Chromium process or a previous sandbox. Ask the administrator to recover this agent\'s stale profile lock; saved sign-ins should be retained.');
  if (error?.code === 'ENOENT' || /unknown command.*stream|unrecognized.*stream/i.test(detail))
    return new Error('The runner is missing compatible browser tooling. Rebuild it with agent-browser 0.45.0 and Chromium.');
  if (error?.killed) return new Error('The browser command timed out (' + args.slice(0, 2).join(' ') + '). Reconnect to try again.');
  return new Error('The browser command failed (' + args.slice(0, 2).join(' ') + '). Check this agent\'s sandbox browser process and profile.');
}
function cli(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/local/bin/agent-browser', ['--session', 'carmel', '--json', ...args],
      { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        children.delete(child);
        try {
          const r = JSON.parse(stdout);
          if (!r.success) throw new Error(r.error || 'Browser command failed.');
          if (error) throw error;
          resolve(r.data);
        } catch { reject(commandError(args, error, stdout, stderr)); }
      });
    children.add(child);
    if (input !== undefined) {
      child.stdin.on('error', () => reject(new Error('Browser input disconnected.')));
      child.stdin.end(input);
    }
  });
}
async function clipboard(message) {
  let cdp, previous, origin, granted = false, rpcId = 0, result;
  const pending = new Map();
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcId, timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')); }, 5000);
    pending.set(id, { resolve, reject, timer });
    cdp.send(JSON.stringify({ id, method, params }));
  });
  const permission = (name, setting) => rpc('Browser.setPermission', { origin, permission: { name }, setting });
  try {
    origin = new URL((await cli(['get', 'url'])).url).origin;
    previous = (await cli(['eval', 'Promise.all(["clipboard-read","clipboard-write"].map(async name => (await navigator.permissions.query({name})).state))'])).result;
    if (!Array.isArray(previous) || previous.length !== 2) throw new Error('Clipboard unavailable');
    const endpoint = new URL((await cli(['get', 'cdp-url'])).cdpUrl);
    if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) throw new Error('Local browser required');
    cdp = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { cdp.close(); reject(new Error('CDP timeout')); }, 5000);
      cdp.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      cdp.addEventListener('error', () => { clearTimeout(t); reject(new Error('CDP unavailable')); }, { once: true });
    });
    cdp.addEventListener('message', e => {
      try {
        const res = JSON.parse(String(e.data)), req = pending.get(res.id);
        if (!req) return;
        clearTimeout(req.timer); pending.delete(res.id);
        res.error ? req.reject(new Error('Clipboard permission failed')) : req.resolve(res.result);
      } catch {}
    });
    granted = true;
    await permission('clipboard-read', 'granted');
    await permission('clipboard-write', 'granted');
    await cli(['clipboard', 'write', '']);
    if (message.operation === 'paste') {
      await cli(['eval', '--stdin'], 'navigator.clipboard.writeText(' + JSON.stringify(message.text) + ')');
      await cli(['clipboard', 'paste']);
      result = { type: 'clipboard_result', requestId: message.requestId };
    } else {
      await cli(['clipboard', 'copy']);
      const { text } = await cli(['clipboard', 'read']);
      if (typeof text !== 'string' || text.length > 16384) throw new Error('Clipboard text exceeds limit');
      result = { type: 'clipboard_result', requestId: message.requestId, text };
    }
  } catch {
    result = { type: 'clipboard_result', requestId: message.requestId, error: 'Clipboard transfer failed. Use a secure page and copy or paste at most 16,384 characters.' };
  } finally {
    if (granted) {
      try { await cli(['clipboard', 'write', '']); } catch {}
      for (const [i, name] of ['clipboard-read', 'clipboard-write'].entries()) try { await permission(name, previous[i]); } catch {}
    }
    for (const req of pending.values()) { clearTimeout(req.timer); req.reject(new Error('Clipboard disconnected')); }
    cdp?.close();
  }
  send(result);
}
async function refresh() {
  if (refreshing || closed) return;
  refreshing = true;
  try {
    const tabs = ((await cli(['tab', 'list'])).tabs || []).map((t, i) => ({
      id: String(t.tabId || t.targetId || i), title: t.title || 'Untitled', url: t.url || '', active: Boolean(t.active)
    }));
    send({ type: 'tabs', tabs });
    const active = tabs.find(t => t.active);
    if (active) send({ type: 'url', url: active.url });
  } catch {} finally { refreshing = false; }
}
function stop() {
  if (closed) return;
  closed = true;
  clearInterval(refreshTimer);
  for (const c of children) c.kill();
  stream?.close();
  process.exit(0);
}
for (const ev of ['end', 'error']) process.stdin.on(ev, stop);
process.stdout.on('error', stop);
process.on('SIGTERM', stop);
createInterface({ input: process.stdin }).on('line', line => {
  try {
    const m = JSON.parse(line);
    if (m.type === 'clipboard') commands = commands.then(() => clipboard(m));
    else if (m.type === 'command') {
      commands = commands.then(async () => {
        try { await cli(m.args); await refresh(); }
        catch { send({ type: 'error', message: 'The browser action failed. Try again.' }); }
        finally { send({ type: 'command_done', id: m.id }); }
      });
    } else if (stream?.readyState === WebSocket.OPEN) {
      if (m.type === 'input_keyboard' && m.eventType === 'char')
        for (const text of m.text || '') stream.send(JSON.stringify({ ...m, text }));
      else stream.send(JSON.stringify(m));
    }
  } catch {}
});
(async () => {
  let s = await cli(['stream', 'status']);
  if (!s.connected) await cli(['get', 'url']);
  if (!s.enabled) await cli(['stream', 'enable']);
  s = await cli(['stream', 'status']);
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error('Browser stream is unavailable.');
  if (closed) return;
  stream = new WebSocket('ws://127.0.0.1:' + s.port + '/?pacing=ack&maxFps=15');
  stream.addEventListener('open', () => { send({ type: 'ready' }); void refresh(); refreshTimer = setInterval(refresh, 2000); });
  stream.addEventListener('message', e => {
    try { const m = JSON.parse(String(e.data)); if (['frame', 'status', 'url'].includes(m.type)) send(m); } catch {}
  });
  stream.addEventListener('error', () => { send({ type: 'error', message: 'Browser stream disconnected.' }); stop(); });
  stream.addEventListener('close', stop);
})().catch(e => { send({ type: 'error', message: 'Unable to start the browser. ' + e.message }); stop(); });
`;
