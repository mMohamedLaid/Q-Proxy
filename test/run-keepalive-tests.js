// test/run-keepalive-tests.js — keep-alive pings for slow streaming requests, and gzip on the Admin log route.
// Boots its own server (own port, short keep-alive timings) with the mocked axios.
//
//   node test/run-keepalive-tests.js
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const SCEN = path.join(__dirname, 'scenario-keepalive.json');
const PORT = 3114;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const setScenario = obj => fs.writeFileSync(SCEN, JSON.stringify(obj));
const chat = (body) => fetch(BASE + '/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' },
  body: JSON.stringify(body)
});
const MODEL = 'glm-5.3-flash-nv';
const MSGS = [{ role: 'user', content: 'hi' }];
const okChunks = [
  { id: 'k', choices: [{ delta: { role: 'assistant', content: 'hello there' }, finish_reason: null }] },
  { id: 'k', choices: [{ delta: {}, finish_reason: 'stop' }] },
  '[DONE]'
];

// Raw GET with an explicit Accept-Encoding, so the test sees the bytes on the wire (fetch would hide the gzip).
function rawGet(urlPath, headers) {
  return new Promise((resolve, reject) => {
    http.get(BASE + urlPath, { headers }, res => {
      const bufs = [];
      res.on('data', d => bufs.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs) }));
    }).on('error', reject);
  });
}

async function main() {
  const child = spawn(process.execPath, ['-r', './test/mock-axios.js', 'server.js'], {
    cwd: ROOT,
    env: { ...process.env, MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv', QP_NO_CATALOG_WATCH: '1', QP_KEEPALIVE_AFTER_MS: '250', QP_KEEPALIVE_EVERY_MS: '150', PORT: String(PORT), MOCK_FILE: SCEN },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverLog = '';
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => process.stderr.write('[server] ' + d));
  const exited = new Promise(resolve => child.on('exit', resolve));
  const usagePath = path.join(ROOT, 'usage-state.json');
  const hadUsage = fs.existsSync(usagePath);
  if (hadUsage) fs.copyFileSync(usagePath, usagePath + '.kabak');

  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/health'); up = r.ok; if (!up) await r.text(); } catch (_) {}
      if (!up) await sleep(200);
    }
    check('server booted', up);
    if (!up) throw new Error('server did not boot');

    // 1. A stream whose first output is slow gets pings, then the real reply arrives intact.
    setScenario({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 1000, chunks: okChunks });
    let r = await chat({ model: MODEL, messages: MSGS, stream: true });
    let text = await r.text();
    check('slow stream: status 200', r.status === 200, 'got ' + r.status);
    check('slow stream: keep-alive comments were sent', (text.match(/: keep-alive/g) || []).length >= 2, JSON.stringify(text.slice(0, 200)));
    check('slow stream: the reply still arrives and ends with [DONE]', text.includes('hello there') && text.includes('data: [DONE]'));
    check('slow stream: content type is event-stream', /text\/event-stream/.test(r.headers.get('content-type') || ''), r.headers.get('content-type'));
    check('slow stream: no ping after the reply started', text.lastIndexOf(': keep-alive') < text.indexOf('hello there'));

    // 2. A fast stream gets no ping and keeps its X-QProxy-Used header.
    setScenario({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 20, chunks: okChunks });
    r = await chat({ model: MODEL, messages: MSGS, stream: true });
    text = await r.text();
    check('fast stream: no keep-alive', !text.includes('keep-alive'));
    check('fast stream: X-QProxy-Used header still present', !!r.headers.get('x-qproxy-used'));

    // 3. A slow stream that then FAILS: the 200 already went out, so the error rides inside the stream.
    setScenario({ mode: 'upstream-error', status: 400, body: 'bad thing', delayMs: 900 });
    r = await chat({ model: MODEL, messages: MSGS, stream: true });
    text = await r.text();
    check('slow failing stream: the error arrives as an SSE data event', /data: \{"error":\{"message":"\[Q-Proxy/.test(text), JSON.stringify(text.slice(0, 300)));
    check('slow failing stream: ends with [DONE]', /data: \[DONE\]\s*$/.test(text));

    // 4. A slow NON-streaming failure keeps its real HTTP status and JSON error body (no pings possible there).
    r = await chat({ model: MODEL, messages: MSGS, stream: false });
    const j = await r.json().catch(() => null);
    check('slow failing non-stream: real error status, not 200', r.status === 400, 'got ' + r.status);
    check('slow failing non-stream: JSON error body', !!(j && j.error && /Q-Proxy/.test(j.error.message)), JSON.stringify(j));

    // 5. A fast stream failure also keeps its real status.
    setScenario({ mode: 'upstream-error', status: 400, body: 'bad thing' });
    r = await chat({ model: MODEL, messages: MSGS, stream: true });
    await r.text();
    check('fast failing stream: real error status', r.status === 400, 'got ' + r.status);

    // 6. Admin log route: gzip when asked, plain otherwise, 304 when unchanged.
    const adm = { 'X-Admin-Key': 'adminkey' };
    const gz = await rawGet('/admin/api/logs', { ...adm, 'Accept-Encoding': 'gzip' });
    check('logs: gzip when the browser accepts it', gz.status === 200 && gz.headers['content-encoding'] === 'gzip', JSON.stringify(gz.headers));
    let parsed = null; try { parsed = JSON.parse(zlib.gunzipSync(gz.body).toString('utf8')); } catch (_) {}
    check('logs: the gzip body is the same JSON', !!(parsed && Array.isArray(parsed.logs) && parsed.logs.length > 0));
    const plain = await rawGet('/admin/api/logs', { ...adm, 'Accept-Encoding': 'identity' });
    let parsedPlain = null; try { parsedPlain = JSON.parse(plain.body.toString('utf8')); } catch (_) {}
    check('logs: plain JSON without Accept-Encoding gzip', plain.status === 200 && !plain.headers['content-encoding'] && !!parsedPlain);
    check('logs: Vary: Accept-Encoding is set', /accept-encoding/i.test(gz.headers['vary'] || ''));
    const again = await rawGet('/admin/api/logs', { ...adm, 'Accept-Encoding': 'gzip', 'If-None-Match': gz.headers['etag'] });
    check('logs: unchanged log is still a tiny 304', again.status === 304 && again.body.length === 0, 'status ' + again.status);
    check('logs: gzip is much smaller than the text', gz.body.length < zlib.gunzipSync(gz.body).length * 0.6, gz.body.length + ' vs ' + zlib.gunzipSync(gz.body).length);

    check('server log mentions the keep-alive once per slow request', /sending keep-alive pings/.test(serverLog));
  } finally {
    child.kill('SIGTERM');
    await Promise.race([exited, sleep(3000)]);
    try { fs.unlinkSync(SCEN); } catch (_) {}
    if (hadUsage) { fs.copyFileSync(usagePath + '.kabak', usagePath); fs.unlinkSync(usagePath + '.kabak'); }
  }
  console.log(failures ? `\n${failures} FAILURE(S)` : '\nall keep-alive tests passed');
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.log('TEST DRIVER ERROR', e); process.exit(2); });
