// test/run-tests.js — boots server.js with the mocked axios and exercises
// the proxy end-to-end over real HTTP. Restores models.json byte-for-byte
// when done (the admin test adds and then deletes a scratch model).
//
//   node test/run-tests.js
'use strict';
process.env.LITEROUTER_COOLDOWN_MS = "0";   // the real 8 s Literouter gap would stall tests that call one key back to back
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'qproxy-tests-'));
const SCEN = path.join(WORK, 'scenario.json');
const PORT = 3113;
const BASE = `http://127.0.0.1:${PORT}`;

let failures = 0;
let serverLog = '';   // everything the server printed — so tests can check what Render would show
function check(name, cond, detail) {
  if (cond) console.log('PASS ' + name);
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const setScenario = obj => fs.writeFileSync(SCEN, JSON.stringify(obj));

async function chat(body, key = 'testkey') {
  return fetch(BASE + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify(body)
  });
}

async function readSSE(res) {
  const text = await res.text();
  let done = false, content = '', reasoning = '', finish = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice(6);
    if (payload.trim() === '[DONE]') { done = true; continue; }
    let j; try { j = JSON.parse(payload); } catch (_) { continue; }
    const c0 = j.choices && j.choices[0];
    if (c0 && c0.delta) {
      if (typeof c0.delta.content === 'string') content += c0.delta.content;
      if (typeof c0.delta.reasoning_content === 'string') reasoning += c0.delta.reasoning_content;
    }
    if (c0 && c0.finish_reason) finish = c0.finish_reason;
  }
  return { done, content, reasoning, finish, raw: text };
}

async function main() {
  for (const f of ['server.js', 'limit-schema.js', 'limit-schema.json', 'model-page-parser.js', 'models.json', 'provider-limits.json', 'reasoning-schemas.json', 'reasoning-vocab.json']) {
    fs.copyFileSync(path.join(ROOT, f), path.join(WORK, f));
  }
  if (fs.existsSync(path.join(ROOT, 'defaults.json'))) fs.copyFileSync(path.join(ROOT, 'defaults.json'), path.join(WORK, 'defaults.json'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(WORK, 'public'), { recursive: true });
  if (fs.existsSync(path.join(ROOT, 'fixtures'))) fs.cpSync(path.join(ROOT, 'fixtures'), path.join(WORK, 'fixtures'), { recursive: true });
  const modelsPath = path.join(WORK, 'models.json');
  // Tests use stand-in models that must not depend on what the live models.json holds today (the provider retired
  // gemma-4-31b on NVIDIA and the Admin panel edits the file). Give the isolated temp copy its own fixed ones.
  {
    const mm = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    mm['gemma-4-31b-nv'] = { model: 'google/gemma-4-31b-it', provider: 'nvidia', status: 'active', limitType: 'rate-limited', timeoutMs: 30000, reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } };
    mm['gemma-4-31b'] = { ...(mm['gemma-4-31b'] || {}), fallback: { model: 'google/gemma-4-31b-it', provider: 'nvidia', status: 'active', limitType: 'rate-limited', timeoutMs: 30000, fallback: { model: 'google/gemma-4-31b-it:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited' } } };
    delete mm['gemini-2.5-flash-lite-g'];   // the google tests need it NOT configured
    // Remove curated media pools from the isolated copy so legacy groq/google sync tests aren't polluted by pool hops.
    for (const pid of ['ocr-pool', 'pdf-pool', 'audio-pool', 'video-pool']) delete mm[pid];
    // The sync tests offer "new" models, so the working copy must not already have them (the live file grows as models are added).
    for (const [id, e] of Object.entries(mm)) {
      if (e.provider === 'groq' && e.model !== 'openai/gpt-oss-120b') delete mm[id];
      else if (e.provider === 'google' && e.model === 'gemini-3.1-flash-lite') delete mm[id];
    }
    fs.writeFileSync(modelsPath, JSON.stringify(mm, null, 2) + '\n');
  }
  const usagePath = path.join(WORK, 'usage-state.json');
  fs.writeFileSync(usagePath, '{}');
  const namesPath = path.join(WORK, 'user-names.json');
  const bundlesPath = path.join(WORK, 'user-bundles.json');
  const limitsPath = path.join(WORK, 'provider-limits.json');
  {   // fixed Literouter rows the tests rely on, whatever the live table says today (it is re-pasted from the dashboard)
    const pl = JSON.parse(fs.readFileSync(limitsPath, 'utf8'));
    pl.literouter.models['qwen3.6-27b'] = { hasFree: false, freeDailyCap: null, premiumBasic: true, premiumCost: 1.4, uncensored: true };
    pl.literouter.models['llama-3-8b-instruct'] = undefined; delete pl.literouter.models['llama-3-8b-instruct'];
    fs.writeFileSync(limitsPath, JSON.stringify(pl, null, 2) + '\n');
  }

  const mockHook = path.join(ROOT, 'test', 'mock-axios.js');
  const nmPath = path.join(ROOT, 'node_modules');
  const child = spawn(process.execPath, ['-r', mockHook, 'server.js'], {
    cwd: WORK,
    env: { ...process.env, NODE_PATH: nmPath, MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv', GOOGLE_KEY_1: 'g1', CROWLLM_API_KEY: 'cw1', LITEROUTER_KEY_1: 'lr1', LITEROUTER_KEY_2: 'lr2', OPENROUTER_KEY_1: 'or1', OPENROUTER_KEY_2: 'or2', ZAI_API_KEY: 'z1', GROQ_API_KEY: 'gq1', AMD_API_KEY: 'amd1', QP_NO_CATALOG_WATCH: '1', QP_NO_AUTO_PROBE: '1', QP_RPM_WINDOW_MS: '1000', QP_WAIT_NOTICE_MS: '600', QP_STREAM_IDLE_MS: '1500', PORT: String(PORT), MOCK_FILE: SCEN },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => process.stderr.write('[server] ' + d));
  const exited = new Promise(resolve => child.on('exit', resolve));

  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { const r = await fetch(BASE + '/health'); up = r.ok; if (!up) await r.text(); } catch (_) {}
      if (!up) await sleep(200);
    }
    check('server booted', up);
    if (!up) throw new Error('server did not boot');

    // ── auth / validation ─────────────────────────────────────────────
    let r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] }, 'wrongkey');
    check('invalid key -> 401 (not 429)', r.status === 401, 'got ' + r.status);
    await r.text();

    r = await chat({ model: 'gemma-4-31b-nv' });
    check('missing messages -> 400', r.status === 400, 'got ' + r.status);
    await r.text();

    r = await chat({ messages: [{ role: 'user', content: 'hi' }] });
    check('missing model -> 400', r.status === 400, 'got ' + r.status);
    await r.text();

    // ── non-stream ────────────────────────────────────────────────────
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: '\n<think>secret plan</think>\n\nVisible answer' }, finish_reason: null }], usage: { total_tokens: 7 } } });
    r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] });
    let j = await r.json();
    check('non-stream think split (leading whitespace tag)',
      j.choices?.[0]?.message?.reasoning_content === 'secret plan' && j.choices?.[0]?.message?.content === 'Visible answer',
      JSON.stringify(j.choices?.[0]?.message));
    check('non-stream finish_reason defaults to stop', j.choices?.[0]?.finish_reason === 'stop', String(j.choices?.[0]?.finish_reason));

    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'A', reasoning: 'orr' }, finish_reason: 'stop' }], usage: {} } });
    r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] });
    j = await r.json();
    check('non-stream OpenRouter reasoning string field', j.choices?.[0]?.message?.reasoning_content === 'orr', JSON.stringify(j.choices?.[0]?.message));

    // ── streaming ─────────────────────────────────────────────────────
    setScenario({
      mode: 'stream', endMode: 'end',
      chunks: [
        { id: '1', choices: [{ delta: { role: 'assistant', content: '<thi' }, finish_reason: null }] },
        { id: '1', choices: [{ delta: { content: 'nk>plan</thi' }, finish_reason: null }] },
        { id: '1', choices: [{ delta: { content: 'nk>ok then' }, finish_reason: null }] },
        { id: '1', choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]'
      ]
    });
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    let s = await readSSE(r);
    check('stream: split-tag reasoning stitched', s.reasoning.includes('plan'), JSON.stringify(s.reasoning));
    check('stream: split-tag first fragment NOT leaked as reply', s.content.trim() === 'ok then', JSON.stringify(s.content));
    check('stream: finish stop + [DONE]', s.finish === 'stop' && s.done, `finish=${s.finish} done=${s.done}`);

    setScenario({
      mode: 'stream', endMode: 'close',
      chunks: [
        { id: '2', choices: [{ delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }] },
        { id: '2', choices: [{ delta: { content: 'lo' }, finish_reason: null }] }
      ]
    });
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    s = await readSSE(r);
    check('stream: premature close (close-only) closed out with finish length', s.finish === 'length', String(s.finish));
    check('stream: premature close keeps delivered content', s.content.trim() === 'Hello', JSON.stringify(s.content));
    check('stream: premature close sends [DONE]', s.done);

    setScenario({ mode: 'stream', endMode: 'close', chunks: [] });
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    s = await readSSE(r);
    check('stream: premature close w/ no reply gets visible notice', s.content.includes('Connection to the model closed'), JSON.stringify(s.content));
    check('stream: premature close empty -> finish length + [DONE]', s.finish === 'length' && s.done, `finish=${s.finish} done=${s.done}`);

    setScenario({
      mode: 'stream', endMode: 'end',
      chunks: [
        { id: '3', choices: [{ delta: { role: 'assistant', reasoning: 'thinky', content: 'A' }, finish_reason: null }] },
        { id: '3', choices: [{ delta: {}, finish_reason: 'stop' }] },
        '[DONE]'
      ]
    });
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    s = await readSSE(r);
    check('stream: OpenRouter reasoning string treated as reasoning', s.reasoning.includes('thinky'), JSON.stringify(s.reasoning));
    check('stream: OpenRouter reply intact', s.content.includes('A'), JSON.stringify(s.content));

    // ── auth: Object.prototype member names must not work as API keys ──
    for (const bad of ['constructor', '__proto__']) {   // few probes: wrong chat keys count toward the per-IP lockout (tested at the very end)
      r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] }, bad); await r.text();
      check(`auth: "Bearer ${bad}" is rejected (401)`, r.status === 401, 'got ' + r.status);
      if (bad === 'constructor') {   // one dashboard probe only: more wrong keys from this IP would trip the 5-strike lockout the later dashboard tests need
        r = await fetch(BASE + '/dashboard/api/profile', { headers: { Authorization: 'Bearer ' + bad } }); await r.text();
        check(`auth: dashboard rejects "Bearer ${bad}"`, r.status === 401, 'got ' + r.status);
      }
    }
    check('auth: Object.prototype was not polluted', ({}).count === undefined);
    r = await fetch(BASE + '/health'); j = await r.json();
    check('/health without the admin key only reports liveness', j.status === 'ok' && !j.users, JSON.stringify(j));

    // ── /health usage counting ────────────────────────────────────────
    r = await fetch(BASE + '/health', { headers: { 'X-Admin-Key': 'adminkey' } });
    j = await r.json();
    const me = (j.users || []).find(u => u.name === 'Q');
    check('/health now counts unlimited-key usage', me && me.used >= 1, JSON.stringify(j.users));

    // ── admin: sync-remove must not drop hop fields ───────────────────
    const admin = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
    r = await fetch(BASE + '/admin/api/models', {
      method: 'POST', headers: admin,
      body: JSON.stringify({
        id: 'zz-test',
        entry: {
          model: 'nv-model', provider: 'nvidia', status: 'active', limitType: 'rate-limited',
          custom: true, maxTokens: 32000, tools: false, retryBudgetMs: 12345, maxRetries: 7,
          reasoningFieldKeys: { enable_thinking: 'thinking' },
          fallback: { model: 'test:free', provider: 'literouter', status: 'active', limitType: 'rate-limited' }
        }
      })
    });
    j = await r.json();
    check('admin: scratch model added', r.ok, JSON.stringify(j));

    r = await fetch(BASE + '/admin/api/sync/literouter/remove', {
      method: 'POST', headers: admin, body: JSON.stringify({ model: 'test:free' })
    });
    j = await r.json();
    check('admin: sync-remove ran', r.ok, JSON.stringify(j));

    r = await fetch(BASE + '/admin/api/models', { headers: admin });
    j = await r.json();
    const kept = j.models['zz-test'];
    check('sync-remove: survives as single-hop entry', !!kept && !kept.fallback, JSON.stringify(kept));
    check('sync-remove: custom flag kept', kept?.custom === true, JSON.stringify(kept));
    check('sync-remove: maxTokens floor kept', kept?.maxTokens === 32000, JSON.stringify(kept));
    check('sync-remove: tools:false kept', kept?.tools === false, JSON.stringify(kept));
    check('sync-remove: retryBudgetMs kept', kept?.retryBudgetMs === 12345, JSON.stringify(kept));
    check('sync-remove: maxRetries kept', kept?.maxRetries === 7, JSON.stringify(kept));
    check('sync-remove: reasoningFieldKeys kept', kept?.reasoningFieldKeys?.enable_thinking === 'thinking', JSON.stringify(kept));

    r = await fetch(BASE + '/admin/api/models/zz-test', { method: 'DELETE', headers: admin });
    check('admin: scratch model deleted', r.ok, String(r.status));
    await r.text();

    // ── streaming tool calls must pass through (regression: the think-tag
    //    hold-back used to swallow chunks that carry no text) ────────────
    setScenario({
      mode: 'stream', endMode: 'end',
      chunks: [
        { id: 't', choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] },
        { id: 't', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Algiers"}' } }] }, finish_reason: null }] },
        { id: 't', choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        '[DONE]'
      ]
    });
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'weather?' }], tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }] });
    s = await readSSE(r);
    check('stream: tool_call delta delivered', s.raw.includes('get_weather') && s.raw.includes('call_1'), s.raw.slice(0, 300));
    check('stream: tool_calls finish + [DONE]', s.finish === 'tool_calls' && s.done, `finish=${s.finish} done=${s.done}`);

    // ── Google TPM counts INPUT tokens only (regression: max_tokens was added
    //    to the estimate, so a ~9.5K prompt + the 9024 fallback = "18.5K > 14K"
    //    and the hop was skipped with NO_HOP) ──────────────────────────
    const admin2 = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({
      id: 'zz-google-tpm', entry: { model: 'gemma-4-31b-it', provider: 'google', status: 'active', limitType: 'rate-limited', tpmLimit: 14000, rpm: 30, tpm: 16000, rpd: 14400 } }) });
    check('tpm: scratch google model added', r.ok); await r.text();
    const bigMsg = tokens => [{ role: 'user', content: 'x'.repeat(tokens * 4) }];
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
    r = await chat({ model: 'zz-google-tpm', max_tokens: 0, messages: bigMsg(9500) });
    check('tpm: ~9.5K-token prompt with max_tokens 0 passes (was NO_HOP)', r.status === 200, 'got ' + r.status + ' ' + (await r.text()).slice(0, 300));
    r = await chat({ model: 'zz-google-tpm', max_tokens: 0, messages: bigMsg(15000) });
    j = await r.json().catch(() => ({}));
    check('tpm: 15K-token prompt (over the 14K request cap) is skipped -> 503', r.status === 503, 'got ' + r.status);
    check('NO_HOP single hop: pinpoints the numbers, says nothing about hops/chains/attempts',
      /^\[Q-Proxy · NO_HOP\] google\/gemma-4-31b-it was skipped — request ≈ 15,0\d\d input tokens is over the max request size of 14,000 set for this model$/.test(j.error?.message || '') && !('attempts' in j) && !/\bhops?\b|chain|budget/i.test(j.error?.message || ''), JSON.stringify(j));
    check('NO_HOP: a prompt too big to EVER fit gets no "try again" hint', j.error?.retry_after_s === undefined);
    // "14K used, then a 3K message can't pass" — retry the pair once if the minute rolled over between them
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({
      id: 'zz-google-win', entry: { model: 'gemma-4-31b-it-win', provider: 'google', status: 'active', limitType: 'rate-limited', tpmLimit: 14000, rpm: 30, tpm: 16000, rpd: 14400 } }) }); await r.text();
    let windowBlocked = false, secondBody = '';
    for (let tries = 0; tries < 2 && !windowBlocked; tries++) {
      const first = await chat({ model: 'zz-google-win', max_tokens: 0, messages: bigMsg(12000) }); await first.text();
      const second = await chat({ model: 'zz-google-win', max_tokens: 0, messages: bigMsg(6000) });
      secondBody = await second.text();
      windowBlocked = second.status === 503;
    }
    check('tpm: rolling minute budget — 12K used, +6K would exceed 16K -> blocked', windowBlocked, secondBody.slice(0, 200));
    let blockJ = {}; try { blockJ = JSON.parse(secondBody); } catch (_) {}
    check('tpm: block says exactly what is full (12,004 of 16,000 used, needs ≈ 6,004 incl. message overhead)', /12,004 of 16,000 input tokens already used this minute and this request needs ≈ 6,004/.test(blockJ.error?.message || ''), secondBody.slice(0, 300));
    check('tpm: half-full minute -> "try again in ~Ns" (+ retry_after_s + Retry-After header)', /try again in ~\d+s/.test(blockJ.error?.message || '') && blockJ.error?.retry_after_s >= 1 && blockJ.error?.retry_after_s <= 60, JSON.stringify(blockJ.error));
    // A 503 "high demand" spends no Google quota, so it must be given back; a real answer counts.
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({
      id: 'zz-google-503', entry: { model: 'gemma-4-31b-it-503', provider: 'google', status: 'active', limitType: 'rate-limited', rpm: 30, rpd: 20 } }) }); await r.text();
    const gUsed = async () => { const u = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json(); const g = (u.googleUsage || []).find(m => m.model === 'gemma-4-31b-it-503'); return g ? g.keys.map(k => k.rpdUsed) : null; };
    setScenario({ mode: 'upstream-error', status: 503, body: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' });
    const ac503 = new AbortController(); setTimeout(() => ac503.abort(), 2500);
    await fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: ac503.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'zz-google-503', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] }) }).then(x => x.text()).catch(() => {});
    await sleep(400);
    const used503 = await gUsed();
    check('google: every key of the model is listed with its own used count (0 after only 503s)', Array.isArray(used503) && used503.length >= 1 && used503.every(n => n === 0), JSON.stringify(used503));
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
    await (await chat({ model: 'zz-google-503', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] })).text();
    const usedOk = await gUsed();
    check('google: a real answer does count (1 used on one key)', Array.isArray(usedOk) && usedOk.reduce((a, b) => a + b, 0) === 1, JSON.stringify(usedOk));
    // All provider models: linked vs not linked, every provider answers (a missing key is reported, not fatal)
    { const am = await (await fetch(BASE + '/admin/api/all-models', { headers: admin2 })).json();
      check('all-models: every syncable provider is listed', ['nvidia', 'google', 'groq', 'literouter', 'openrouter', 'zai', 'amd'].every(n => (am.providers || []).some(x => x.provider === n)), JSON.stringify((am.providers || []).map(x => x.provider)));
      check('all-models: each provider has linked + notLinked lists and a state', (am.providers || []).every(x => Array.isArray(x.linked) && Array.isArray(x.notLinked) && typeof x.ok === 'boolean'));
      check('all-models: a provider that fails says why instead of breaking the list', (am.providers || []).some(x => x.ok === false && /key|reach|Couldn/i.test(x.error || '')) || (am.providers || []).every(x => x.ok));
      const na = await fetch(BASE + '/admin/api/all-models'); check('all-models: needs the admin key', na.status === 401 || na.status === 403); await na.text(); }
    // Limits by hand
    { let lt = await (await fetch(BASE + '/admin/api/limits/table/literouter', { headers: admin2 })).json();
      check('limits table: literouter rows + meta load', Array.isArray(lt.rows) && lt.rows.length > 0 && lt.meta && 'freeContextTokens' in lt.meta);
      const rows = lt.rows.map(x => ({ ...x })); rows.push({ key: 'zz-test-model', hasFree: true, freeDailyCap: 7, premiumBasic: false, premiumCost: '', uncensored: '' });
      let put = await fetch(BASE + '/admin/api/limits/table/literouter', { method: 'PUT', headers: admin2, body: JSON.stringify({ rows, meta: { freeContextTokens: lt.meta.freeContextTokens } }) });
      let pj = await put.json(); check('limits table: saving a new literouter row works', put.status === 200 && pj.ok && pj.rows === rows.length, JSON.stringify(pj).slice(0, 200));
      lt = await (await fetch(BASE + '/admin/api/limits/table/literouter', { headers: admin2 })).json();
      const got = lt.rows.find(x => x.key === 'zz-test-model'); check('limits table: the new row came back with its number', !!got && got.freeDailyCap === 7 && got.hasFree === true, JSON.stringify(got));
      put = await fetch(BASE + '/admin/api/limits/table/literouter', { method: 'PUT', headers: admin2, body: JSON.stringify({ rows: rows.concat([{ key: 'zz-bad', freeDailyCap: 'abc' }]) }) }); await put.text();
      check('limits table: a bad number is refused', put.status === 400);
      put = await fetch(BASE + '/admin/api/limits/table/literouter', { method: 'PUT', headers: admin2, body: JSON.stringify({ rows: lt.rows.filter(x => x.key !== 'zz-test-model') }) }); await put.text();
      let gt = await (await fetch(BASE + '/admin/api/limits/table/google', { headers: admin2 })).json();
      check('limits table: google rows load', Array.isArray(gt.rows) && gt.rows.length > 0);
      const gp = await fetch(BASE + '/admin/api/limits/table/nvidia', { headers: admin2 }); await gp.text(); check('limits table: other providers are refused', gp.status === 400); }
    // Model cards
    { let pr = await fetch(BASE + '/admin/api/model-card', { method: 'PUT', headers: admin2, body: JSON.stringify({ provider: 'nvidia', model: 'zz/card-test', text: 'GLM Test\nContext window: 200,000 tokens\nLicense: MIT\nsome unrelated line here\nParameters: 355B' }) });
      let pj = await pr.json(); check('model card: saved with key lines picked out', pr.status === 200 && pj.ok && pj.facts.length === 3, JSON.stringify(pj).slice(0, 250));
      const idx = await (await fetch(BASE + '/admin/api/model-cards', { headers: admin2 })).json(); check('model card: listed without the full text', !!idx.cards['nvidia/zz/card-test'] && !('text' in idx.cards['nvidia/zz/card-test']));
      const one = await (await fetch(BASE + '/admin/api/model-card?provider=nvidia&model=zz%2Fcard-test', { headers: admin2 })).json(); check('model card: full text comes back', /Context window: 200,000/.test(one.text || ''));
      pr = await fetch(BASE + '/admin/api/model-card', { method: 'PUT', headers: admin2, body: JSON.stringify({ provider: 'nvidia', model: 'zz/card-test', text: 'https://evil.example.com/x' }) }); await pr.text(); check('model card: an address on a host that is not allowed is refused', pr.status === 400);
      const dr = await fetch(BASE + '/admin/api/model-card?provider=nvidia&model=zz%2Fcard-test', { method: 'DELETE', headers: admin2 }); const dj = await dr.json(); check('model card: removed', dj.ok === true);
      try { const cp = path.join(WORK, 'model-cards.json'); if (fs.existsSync(cp)) fs.unlinkSync(cp); } catch (_) {} }
    r = await fetch(BASE + '/admin/api/models/zz-google-503', { method: 'DELETE', headers: admin2 }); await r.text();
    r = await fetch(BASE + '/admin/api/models/zz-google-tpm', { method: 'DELETE', headers: admin2 }); await r.text();
    r = await fetch(BASE + '/admin/api/models/zz-google-win', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── sync-add: models/ prefix stripped, limits pre-filled from provider-limits.json ──
    const addSync = async (prov, model) => { const rr = await fetch(BASE + '/admin/api/sync/' + prov + '/add', { method: 'POST', headers: admin2, body: JSON.stringify({ model }) }); return { status: rr.status, j: await rr.json() }; };
    let a = await addSync('google', 'models/gemini-2.5-flash-lite');
    check('google add: id has no "models-" prefix', a.j.id === 'gemini-2.5-flash-lite-g', a.j.id);
    check('google add: stored model slug is bare', a.j.entry?.model === 'gemini-2.5-flash-lite', a.j.entry?.model);
    check('google add: rpm/tpm/rpd pre-filled (10 / 250K / 20)', a.j.entry?.rpm === 10 && a.j.entry?.tpm === 250000 && a.j.entry?.rpd === 20, JSON.stringify(a.j.entry));
    a = await addSync('google', 'models/gemma-4-26b-a4b-it');
    check('google add: Gemma slug matches (30 / 16K / 14.4K)', a.status === 409 || (a.j.entry?.rpm === 30 && a.j.entry?.tpm === 16000 && a.j.entry?.rpd === 14400), JSON.stringify(a.j));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    a = await addSync('google', 'models/gemini-2.5-pro');
    check('google add: 0/0/0 model gets a warning note, NOT rpm:0 (0 would mean "untracked")', a.j.entry && a.j.entry.rpm === undefined && /0 RPM/.test(a.j.entry.notes || ''), JSON.stringify(a.j.entry));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    a = await addSync('google', 'models/gemini-99-imaginary');
    check('google add: unknown model -> no limits + note', a.j.entry && a.j.entry.rpm === undefined && /No row/.test(a.j.entry.notes || ''), JSON.stringify(a.j.entry));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    r = await fetch(BASE + '/admin/api/models/gemini-2.5-flash-lite-g', { method: 'DELETE', headers: admin2 }); await r.text();

    // Paste the Literouter model cards: preview parses them without saving anything
    const litCards = ['FREE', 'deepseek-flash-cheap:free', 'Daily limit:', '100 on the Basic tier, \u221e on paid tiers', 'Chat', 'Cost 0x', 'deepseek-flash-cheap', 'Limited usage on the Basic tier', 'Cost 1x',
      'zz-new-model:free', 'Daily limit:', '\u221e on the Basic tier, \u221e on paid tiers', 'STANDARD', 'deepseek-flash-cheap:32k-context', 'Requires the Standard plan or permanent credit.', 'Cost 1.8x flat'].join('\n');
    r = await fetch(BASE + '/admin/api/limits/literouter/preview', { method: 'POST', headers: { ...admin2, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: litCards }) }); j = await r.json();
    const lrow = (k) => (j.rows || []).find(x => x.key === k) || {};
    check('literouter paste: free card gives hasFree + the Basic daily cap, the plain card its cost, a :free-only model has no paid version',
      r.ok && lrow('deepseek-flash-cheap').hasFree === true && lrow('deepseek-flash-cheap').freeDailyCap === 100 && lrow('deepseek-flash-cheap').premiumBasic === true && lrow('deepseek-flash-cheap').premiumCost === 1
      && lrow('zz-new-model').hasFree === true && lrow('zz-new-model').freeDailyCap === null && lrow('zz-new-model').premiumBasic === false, JSON.stringify(j).slice(0, 400));
    check('literouter paste: a Standard-plan-only variant is listed as unusable; models missing from the paste are reported as removed; nothing was saved',
      (j.standardOnly || []).join() === 'deepseek-flash-cheap:32k-context' && (j.added || []).includes('zz-new-model') && (j.removed || []).includes('qwen3.6-27b'), JSON.stringify({ s: j.standardOnly, a: j.added, rm: j.removed }));
    r = await fetch(BASE + '/admin/api/limits/literouter/preview', { method: 'POST', headers: { ...admin2, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'nothing useful here' }) });
    check('literouter paste: text with no model cards is refused with 400', r.status === 400); await r.text();

    // The suggested id drops the vendor in front of the model name; the provider suffix says where it runs.
    a = await addSync('nvidia', 'nvidia/zz-guard-8b');
    check('nvidia add: "nvidia/" is not kept in the id (zz-guard-8b-nv, not nvidia-zz-guard-8b-nv)', a.j.id === 'zz-guard-8b-nv', a.j.id);
    r = await fetch(BASE + '/admin/api/models/zz-guard-8b-nv', { method: 'DELETE', headers: admin2 }); await r.text();
    a = await addSync('nvidia', 'moonshotai/zz-kimi-pro');
    check('nvidia add: another vendor prefix ("moonshotai/") is dropped as well', a.j.id === 'zz-kimi-pro-nv', a.j.id);
    r = await fetch(BASE + '/admin/api/models/zz-kimi-pro-nv', { method: 'DELETE', headers: admin2 }); await r.text();

    // These checks treat deepseek-flash-cheap:free as a model that is not configured yet; clear it from the test copy if the real config has it.
    r = await fetch(BASE + '/admin/api/models/deepseek-flash-cheap-free-lr', { method: 'DELETE', headers: admin2 }); await r.text();
    a = await addSync('literouter', 'deepseek-flash-cheap:free');
    check('literouter add: :free model with a 100/day cap gets dailyCap 100', a.j.entry?.dailyCap === 100, JSON.stringify(a.j.entry));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    a = await addSync('literouter', 'l3-8b-lunaris:free');
    check('literouter add: unlimited :free model gets NO dailyCap', a.j.entry && a.j.entry.dailyCap === undefined, JSON.stringify(a.j.entry));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    a = await addSync('literouter', 'qwen3.6-27b');
    check('literouter add: premium model has no dailyCap', a.j.entry && a.j.entry.dailyCap === undefined, JSON.stringify(a.j.entry));
    if (a.j.id) { r = await fetch(BASE + '/admin/api/models/' + a.j.id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // ── sync GET: Google prefix-insensitive matching; Literouter keeps unreachable models ──
    setScenario({ mode: 'nonstream', models: ['models/gemini-2.5-flash', 'models/gemini-3.8-flash', 'gemini-3-flash-preview', 'models/gemini-2.5-flash-lite'] });
    r = await fetch(BASE + '/admin/api/sync/google', { headers: admin2 }); j = await r.json();
    check('google sync: already-configured models are not offered again under the other spelling',
      Array.isArray(j.newlyAvailable) && j.newlyAvailable.length === 1 && j.newlyAvailable[0] === 'gemini-2.5-flash-lite', JSON.stringify(j.newlyAvailable));
    check('google sync: offered model carries its limits preview', j.modelInfo?.['gemini-2.5-flash-lite']?.limits?.rpm === 10, JSON.stringify(j.modelInfo));
    check('sync: limits snapshot age is reported', j.limitsMeta && j.limitsMeta.capturedAt && typeof j.limitsMeta.stale === 'boolean', JSON.stringify(j.limitsMeta));
    setScenario({ mode: 'nonstream', models: ['llama-3-8b-instruct', 'qwen3.6-27b', 'totally-unknown-model', 'deepseek-flash-cheap:free'] });
    r = await fetch(BASE + '/admin/api/sync/literouter', { headers: admin2 }); j = await r.json();
    const tierOf = id => j.modelInfo?.[id]?.tier;
    check('literouter sync: nothing dropped, tiers correct', j.newlyAvailable?.length === 4 && tierOf('llama-3-8b-instruct') === 'unknown' && tierOf('qwen3.6-27b') === 'premium' && tierOf('totally-unknown-model') === 'unknown' && tierOf('deepseek-flash-cheap:free') === 'free', JSON.stringify(j.modelInfo));
    check('literouter sync: no more "hiddenInaccessible" count', !('hiddenInaccessible' in j));

    // ── key pools: shared counts per provider, per-model counts for capped Literouter models, and a manual "use this key" ──
    {
      const pin = (pool, keyIndex) => fetch(BASE + '/admin/api/usage/pin', { method: 'POST', headers: admin2, body: JSON.stringify({ pool, keyIndex }) });
      let up = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
      const orP = (up.keyPools || []).find(p => p.id === 'openrouter'), prP = (up.keyPools || []).find(p => p.id === 'literouter-premium');
      check('pools: OpenRouter is ONE shared pool (cap 50) with both keys listed', orP && orP.kind === 'shared' && orP.cap === 50 && orP.keys.length === 2 && orP.active === 0, JSON.stringify(orP));
      check('pools: Literouter premium is one shared pool across models', prP && prP.kind === 'shared' && prP.keys.length === 2, JSON.stringify(prP));
      let pr = await pin('openrouter', 1); const pj = await pr.json();
      check('pools: "use this key" on OpenRouter moves the pool to key 2', pr.ok && pj.pool.active === 1, JSON.stringify(pj));
      await pin('openrouter', 0);
      check('pools: a key number outside the pool is refused', (await pin('openrouter', 9)).status === 400);
      check('pools: an unknown pool is refused', (await pin('nope', 0)).status === 404);
      await (await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-pool-cap', entry: { provider: 'literouter', status: 'active', limitType: 'rate-limited', model: 'deepseek-flash-cheap:free', dailyCap: 100 } }) })).text();
      up = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
      const mp = (up.keyPools || []).find(p => p.id === 'literouter-model:deepseek-flash-cheap:free');
      check('pools: a capped Literouter model has its own per-model pool', mp && mp.kind === 'per-model' && mp.cap === 100 && mp.keys.length === 2, JSON.stringify(mp));
      pr = await pin('literouter-model:deepseek-flash-cheap:free', 1); check('pools: that model alone can be switched to key 2', pr.ok && (await pr.json()).pool.active === 1);
      await chat({ model: 'zz-pool-cap', messages: [{ role: 'user', content: 'hi' }] }).then(r => r.text());
      up = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
      const mp2 = (up.keyPools || []).find(p => p.id === 'literouter-model:deepseek-flash-cheap:free');
      check('pools: the next request really drains the key you picked (key 2 used, key 1 not)', mp2 && mp2.keys[1].used === 1 && mp2.keys[0].used === 0, JSON.stringify(mp2 && mp2.keys));
      await fetch(BASE + '/admin/api/models/zz-pool-cap', { method: 'DELETE', headers: admin2 });
    }

    // ── rpm: hit the per-minute request limit -> "try again in ~Ns" ──
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-google-rpm', entry: { model: 'gemma-4-26b-a4b-it', provider: 'google', status: 'active', limitType: 'rate-limited', rpm: 1 } }) }); await r.text();
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 1, total_tokens: 8 } } });
    const rpmStatuses = [];
    for (let tries = 0; tries < 3; tries++) { r = await chat({ model: 'zz-google-rpm', messages: [{ role: 'user', content: 'hi' }] }); rpmStatuses.push(r.status); await r.text(); }
    check('rpm: running past the per-minute count never blocks locally (Google decides) — all 3 were sent', rpmStatuses.join() === '200,200,200', rpmStatuses.join());
    let uu = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
    const gRow = (uu.googleUsage || []).find(m => m.model === 'gemma-4-26b-a4b-it');
    check('rpm: the requests are still COUNTED (3 used of 1/min) so the dashboard and key choice stay true', gRow && gRow.keys[0].rpmUsed === 3, JSON.stringify(gRow && gRow.keys));
    check('use log: every Google request is recorded as counted, with the estimate', (uu.googleUseLog || []).filter(e => e.model === 'gemma-4-26b-a4b-it' && e.counted === true).length >= 3, JSON.stringify((uu.googleUseLog || []).slice(0, 2)));
    check('calibration: Google\'s real prompt_tokens is compared with our estimate', uu.googleCalibration?.['gemma-4-26b-a4b-it']?.requests >= 3 && uu.googleCalibration['gemma-4-26b-a4b-it'].actual >= 21, JSON.stringify(uu.googleCalibration));
    r = await fetch(BASE + '/admin/api/models/zz-google-rpm', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── TPM list: Google counts INPUT only; a provider NOT on the list stays conservative (input + max_tokens) ──
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-nv-cap', entry: { model: 'nv-x', provider: 'nvidia', status: 'active', limitType: 'rate-limited', tpmLimit: 4000 } }) }); await r.text();
    r = await chat({ model: 'zz-nv-cap', max_tokens: 5000, messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    j = await r.json().catch(() => ({}));
    check('tpm list: non-listed provider still counts max_tokens (prompt 104 + 5,000 > 4,000 incl. message overhead)', r.status === 503 && /prompt 104 \+ max_tokens 5,000\) is over the max request size of 4,000 set for this model/.test(j.error?.message || ''), JSON.stringify(j.error));
    r = await chat({ model: 'zz-nv-cap', max_tokens: 1000, messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    check('tpm list: same model, smaller max_tokens passes', r.status === 200, 'got ' + r.status); await r.text();
    r = await fetch(BASE + '/admin/api/models/zz-nv-cap', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── errors: short, one line each, no chain talk for a single-hop model ──
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-g503', entry: { model: 'models/gemini-3.8-flash', provider: 'google', status: 'active', limitType: 'rate-limited' } }) }); await r.text();
    const googleErr = JSON.stringify([{ error: { code: 503, message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary.', status: 'UNAVAILABLE' } }], null, 2);
    setScenario({ mode: 'upstream-error', status: 503, body: googleErr });
    let mark = serverLog.length;
    r = await chat({ model: 'zz-g503', messages: [{ role: 'user', content: 'hi' }] });
    j = await r.json(); await sleep(150);
    const errLog = serverLog.slice(mark);
    check('error: Google array-wrapped JSON is reduced to its one-line message', j.error?.provider_message === 'This model is currently experiencing high demand. Spikes in demand are usually temporary.', JSON.stringify(j.error?.provider_message));
    check('error: client message is ONE short line, names the model without "models/", includes HTTP status',
      !/\\n/.test(j.error?.message || '') && (j.error?.message || '').length < 240 && /google\/gemini-3\.8-flash: This model is currently/.test(j.error?.message || '') && /HTTP 503/.test(j.error?.message || ''), j.error?.message);
    check('error: single-hop model -> no attempts array, no "hop"/"chain" wording', !('attempts' in j) && !/\\bhops?\\b|chain/i.test(j.error?.message || ''), JSON.stringify(j).slice(0, 300));
    check('logs: the failure is logged ONCE (no WARN + ERROR pair)', (errLog.match(/high demand/g) || []).length === 1 && /\[ERROR\]/.test(errLog) && !/giving up|no more hops|trying fallback/.test(errLog), errLog.slice(0, 600));
    check('logs: error line is short and has no raw JSON', !/"error":|\[\{/.test(errLog) && !/models\/gemini/.test(errLog), errLog.slice(0, 400));
    r = await fetch(BASE + '/admin/api/models/zz-g503', { method: 'DELETE', headers: admin2 }); await r.text();

    // multi-hop chains DO keep the hop-by-hop trail (it means something there)
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-chain', entry: { model: 'gemma-4-31b-it', provider: 'google', status: 'active', limitType: 'rate-limited', tpmLimit: 1000,
      fallback: { model: 'nv-y', provider: 'nvidia', status: 'active', limitType: 'rate-limited', retryAsUnlimited: false } } }) }); await r.text();
    setScenario({ mode: 'upstream-error', status: 503, body: 'overloaded' });
    r = await chat({ model: 'zz-chain', messages: [{ role: 'user', content: 'x'.repeat(8000) }] });
    j = await r.json();
    check('multi-hop: attempts trail kept, first hop skipped with a plain-English note', Array.isArray(j.attempts) && j.attempts.length === 2 && /over the max request size of 1,000 set for this model/.test(j.attempts[0].note || '') && j.attempts[1].outcome === 'failed', JSON.stringify(j.attempts));
    r = await fetch(BASE + '/admin/api/models/zz-chain', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── request ids, prompt block, compiled think/reply in the console, admin filter ──
    setScenario({ mode: 'stream', endMode: 'end', chunks: [
      { id: 'r', choices: [{ delta: { role: 'assistant', reasoning_content: 'plan A' }, finish_reason: null }] },
      { id: 'r', choices: [{ delta: { content: 'the answer' }, finish_reason: null }] },
      { id: 'r', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]' ] });
    mark = serverLog.length;
    const [pa, pb] = await Promise.all([
      chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi A' }] }),
      chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi B' }] })]);
    await readSSE(pa); await readSSE(pb); await sleep(250);
    const par = serverLog.slice(mark);
    const rids = [...par.matchAll(/REQUEST → model: gemma-4-31b-nv[^\n]*/g)].length && [...par.matchAll(/#([a-z0-9]{4,12}) \[Q\] REQUEST/g)].map(m => m[1]);
    check('rid: two parallel requests get different ids', rids.length === 2 && rids[0] !== rids[1], JSON.stringify(rids));
    const ridA = rids[0];
    const aLines = par.split('\n').filter(l => l.includes('#' + ridA));
    check('rid: every line of a request carries its id (request, provider, stream-complete)', aLines.some(l => /REQUEST/.test(l)) && aLines.some(l => /→ provider:/.test(l)) && aLines.some(l => /stream complete/.test(l)), aLines.join('\n').slice(0, 500));
    check('console: compiled THINK block copied to Render logs, every line tagged', new RegExp(`\\[THINK\\] #${ridA} \\[Q\\] reasoning[^\\n]*\\n#${ridA} │ plan A`).test(par), par.slice(0, 900));
    check('console: compiled REPLY block copied too', new RegExp(`\\[REPLY\\] #${ridA} \\[Q\\] reply[^\\n]*\\n#${ridA} │ the answer`).test(par));
    r = await fetch(BASE + '/admin/api/logs?rid=' + ridA, { headers: admin2 }); j = await r.json();
    const lv = j.logs.map(l => l.level);
    check('admin logs: ?rid= returns only that request, incl. PROMPT + THINK + REPLY', j.logs.length > 0 && j.logs.every(l => l.rid === ridA) && ['PROMPT', 'THINK', 'REPLY'].every(x => lv.includes(x)), JSON.stringify(lv));
    r = await fetch(BASE + '/admin/api/logs?rid=' + ridA + '&level=THINK,reply', { headers: admin2 }); j = await r.json();
    check('admin logs: ?level= takes a comma list, any case (THINK,reply → only those two levels, both present)', j.logs.length >= 2 && j.logs.every(l => ['THINK', 'REPLY'].includes(l.level)) && ['THINK', 'REPLY'].every(x => j.logs.some(l => l.level === x)), JSON.stringify(j.logs.map(l => l.level)));
    r = await fetch(BASE + '/admin/api/logs?rid=' + ridA + '&level=PROMPT', { headers: admin2 }); j = await r.json();
    check('admin logs: a single ?level= still works', j.logs.length >= 1 && j.logs.every(l => l.level === 'PROMPT'), JSON.stringify(j.logs.map(l => l.level)));
    r = await fetch(BASE + '/admin/api/logs?rid=' + ridA + '&level=,,', { headers: admin2 }); j = await r.json();
    check('admin logs: an empty ?level= list means every level', new Set(j.logs.map(l => l.level)).size >= 3, JSON.stringify(j.logs.map(l => l.level)));
    const promptEntry = j.logs.find(l => l.level === 'PROMPT');
    check('admin logs: PROMPT entry lists every message (system + user)', /\[msg 0\] (system|user): /.test(promptEntry?.msg || '') && /\[msg 1\] user: hi A|\[msg 0\] user: hi A/.test(promptEntry?.msg || ''), promptEntry?.msg);
    check('admin logs: capacity raised to 1000', j.capacity === 1000, String(j.capacity));
    check('boot: server clock / time zone logged once', /Server clock: .* all log stamps are UTC/.test(serverLog));

    // ── waiting notices: silent when fast, appear (and resolve) when the first output is slow ──
    mark = serverLog.length;
    setScenario({ mode: 'stream', endMode: 'end', chunks: [{ id: 'f', choices: [{ delta: { role: 'assistant', content: 'quick' }, finish_reason: null }] }, { id: 'f', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] });
    await readSSE(await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] })); await sleep(150);
    check('wait: a fast model prints NO waiting notice', !/⏳|first output arrived/.test(serverLog.slice(mark)), serverLog.slice(mark).slice(0, 300));
    mark = serverLog.length;
    setScenario({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 1500, chunks: [{ id: 's', choices: [{ delta: { role: 'assistant', reasoning_content: 'hmm' }, finish_reason: null }] }, { id: 's', choices: [{ delta: { content: 'done' }, finish_reason: null }] }, { id: 's', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] });
    await readSSE(await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] })); await sleep(200);
    const slow = serverLog.slice(mark);
    check('wait: slow first output -> "still waiting for nvidia/… — Ns and no output yet"', /⏳ still waiting for nvidia\/google\/gemma-4-31b-it to start answering — \d+s and no output yet/.test(slow), slow.slice(0, 500));
    check('wait: …then "first output arrived after Ns" and the summary shows both clocks', /✓ first output arrived after \d+s/.test(slow) && /streaming \| first output after \d+s \| [\d.]+s since request/.test(slow), slow.slice(0, 900));

    // ── client hangs up while the provider is still queueing ──
    // A hop that must NOT outlive the client (finishAfterDisconnect:false, or maxConcurrent:1 = one generation at a
    // time) gets its upstream call CANCELLED. Plain NVIDIA/unlimited hops are allowed to finish — tested below.
    const adminH = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
    const nvHop = (extra, fb) => ({ model: 'google/gemma-4-31b-it', provider: 'nvidia', status: 'active', limitType: 'unlimited', ...extra, ...(fb ? { fallback: fb } : {}) });
    const addScratch = async (id, entry) => { const rr = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: adminH, body: JSON.stringify({ id, entry }) }); await rr.text(); return rr.ok; };
    const delScratch = async id => { const rr = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: adminH }); await rr.text(); };
    const hangUp = async (modelId, afterMs) => {
      const ac = new AbortController();
      const p = fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: modelId, stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).catch(() => 'aborted');
      await sleep(afterMs); ac.abort(); await p;
    };
    for (const [label, entry] of [['finishAfterDisconnect:false', nvHop({ finishAfterDisconnect: false })], ['maxConcurrent:1', nvHop({ maxConcurrent: 1 })]]) {
      try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
      check('hang-up: scratch model added (' + label + ')', await addScratch('zz-noghost', entry));
      setScenario({ mode: 'hang' });
      mark = serverLog.length;
      await hangUp('zz-noghost', 500);
      let cancelled = false; for (let i = 0; i < 20 && !cancelled; i++) { cancelled = fs.existsSync(SCEN + '.aborted'); if (!cancelled) await sleep(100); }
      await sleep(150);
      const gone = serverLog.slice(mark);
      check('hang-up (' + label + '): the in-flight upstream call was aborted (not left running for nobody)', cancelled);
      check('hang-up (' + label + '): logged as a calm INFO (no ERROR), and it never "completes"', /client disconnected after .* cancelling the upstream request/.test(gone) && /request ended — client disconnected/.test(gone) && !/\[ERROR\]|stream complete/.test(gone), gone.slice(0, 600));
      try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
      await delScratch('zz-noghost');
    }

    // ── finish after disconnect: an unlimited (NVIDIA) hop keeps generating and the reply lands in the log ──
    try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
    setScenario({ mode: 'stream', endMode: 'end', firstChunkDelayMs: 900, chunks: [{ id: 'g', choices: [{ delta: { role: 'assistant', reasoning_content: 'ponder GHOSTTHINK' }, finish_reason: null }] }, { id: 'g', choices: [{ delta: { content: 'GHOSTREPLY text' }, finish_reason: null }] }, { id: 'g', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'] });
    mark = serverLog.length;
    await hangUp('gemma-4-31b-nv', 300);
    await sleep(1500);
    const ghost = serverLog.slice(mark);
    check('finish-after-disconnect: logged that the hop is being let finish', /client disconnected after .* letting nvidia\/google\/gemma-4-31b-it finish; the reply will be written to the log/.test(ghost), ghost.slice(0, 600));
    check('finish-after-disconnect: the upstream was NOT aborted', !fs.existsSync(SCEN + '.aborted'));
    check('finish-after-disconnect: the full reply and thinking are in the log, and the stream completes', /GHOSTREPLY text/.test(ghost) && /GHOSTTHINK/.test(ghost) && /stream complete/.test(ghost), ghost.slice(0, 900));

    // ── Admin: Stop on a request that is finishing after its client left ──
    const inflightNow = async () => (await (await fetch(BASE + '/admin/api/inflight', { headers: adminH })).json()).requests || [];
    const stopReq = async rid => { const rr = await fetch(BASE + '/admin/api/stop-request', { method: 'POST', headers: adminH, body: JSON.stringify({ rid }) }); return { status: rr.status, j: await rr.json() }; };
    check('stop: scratch model added', await addScratch('zz-stop', nvHop({})));
    try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
    setScenario({ mode: 'hang' });
    mark = serverLog.length;
    const acStop = new AbortController();
    const pStop = fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: acStop.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'zz-stop', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).catch(() => 'aborted');
    await sleep(400);
    let stopRow = (await inflightNow()).find(x => x.model === 'zz-stop');
    check('stop: while the client is connected the request is listed, but not as finishing for nobody', !!stopRow && stopRow.detached === false);
    let stopTry;
    acStop.abort(); await pStop; await sleep(300);
    stopRow = (await inflightNow()).find(x => x.model === 'zz-stop');
    check('stop: after the client left it stays listed, now marked as finishing for nobody', !!stopRow && stopRow.detached === true && stopRow.detachedForMs >= 0, JSON.stringify(stopRow));
    check('stop: the upstream call is still running (finish-after-disconnect)', !fs.existsSync(SCEN + '.aborted'));
    stopTry = await stopReq(stopRow.rid);
    check('stop: pressing Stop is accepted', stopTry.j.ok === true, JSON.stringify(stopTry));
    let stopCancelled = false; for (let i = 0; i < 20 && !stopCancelled; i++) { stopCancelled = fs.existsSync(SCEN + '.aborted'); if (!stopCancelled) await sleep(100); }
    await sleep(200);
    const stopLog = serverLog.slice(mark);
    check('stop: the upstream call was cancelled', stopCancelled);
    check('stop: logged calmly as stopped from the admin panel (no ERROR, no retry)', /stop requested for #/.test(stopLog) && /⏹ stopped from the admin panel/.test(stopLog) && !/\[ERROR\]|attempt 2\//.test(stopLog), stopLog.slice(0, 700));
    check('stop: the request is no longer listed', !(await inflightNow()).some(x => x.model === 'zz-stop'));
    stopTry = await stopReq('nope');
    check('stop: an unknown request id is a clear 404', stopTry.status === 404 && stopTry.j.ok === false);
    try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
    // Stop on a call whose client is still connected: it ends cleanly for the client, with no retry and no next hop.
    try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
    setScenario({ mode: 'hang' });
    mark = serverLog.length;
    const pConn = fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'zz-stop', stream: false, messages: [{ role: 'user', content: 'hi' }] }) }).then(async r => ({ status: r.status, j: await r.json().catch(() => null) })).catch(e => ({ err: String(e) }));
    await sleep(400);
    const connRow = (await inflightNow()).find(x => x.model === 'zz-stop');
    check('stop-all: a connected call is listed too', !!connRow && connRow.detached === false);
    const connStop = await stopReq(connRow && connRow.rid);
    check('stop-all: Stop is accepted while the client is connected', connStop.j.ok === true, JSON.stringify(connStop));
    const connRes = await Promise.race([pConn, sleep(5000).then(() => ({ hung: true }))]);
    check('stop-all: the client gets a clean 499 error instead of hanging', connRes.status === 499 && connRes.j && connRes.j.error && connRes.j.error.code === 'stopped_by_admin', JSON.stringify(connRes));
    await sleep(200);
    const connLog = serverLog.slice(mark);
    check('stop-all: no retry, no ERROR line', /⏹ stopped from the admin panel/.test(connLog) && !/\[ERROR\]|attempt 2\//.test(connLog), connLog.slice(0, 600));
    check('stop-all: no longer listed', !(await inflightNow()).some(x => x.model === 'zz-stop'));
    try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
    await delScratch('zz-stop');

    // ── a failed try ends a request nobody is waiting for (no retries for nobody), and the retry line says how long it waited ──
    check('retry-for-nobody: scratch model added', await addScratch('zz-503', nvHop({})));
    setScenario({ mode: 'upstream-error', status: 503, body: 'overloaded', delayMs: 400 });
    mark = serverLog.length;
    const acRn = new AbortController();
    const pRn = fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: acRn.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'zz-503', stream: false, messages: [{ role: 'user', content: 'hi' }] }) }).catch(() => 'aborted');
    await sleep(1000);   // try 1 fails at ~0.4s and is retried while the client is still here; the client leaves during try 2
    acRn.abort(); await pRn; await sleep(900);
    const rnLog = serverLog.slice(mark);
    check('retry line: logs the 503 retry concisely (silentHammer for disposable/NVIDIA) or with wait/timeout details', /(?:still trying .* \(attempt 1, .* — UPSTREAM_DEGRADED 503\)|attempt 1\/\d+ failed after (?:\d+ms|[\d.]+s) \([^)]*timeout set to [^,]+, HTTP 503 came back from the provider\) — retrying in)/.test(rnLog), rnLog.slice(0, 700));
    check('retry-for-nobody: once the client left, the failed try was not retried', /client had already left and this try failed, so it was not retried/.test(rnLog) && !/attempt 3\//.test(rnLog), rnLog.slice(0, 900));
    check('retry-for-nobody: nothing is left running in the in-progress list', !(await inflightNow()).some(x => x.model === 'zz-503'));
    await delScratch('zz-503');

    // ── limit basis: points (requests) vs tokens, and what each means for finish-after-disconnect ──
    {
      const behavior = async () => (await (await fetch(BASE + '/admin/api/hop-behavior', { headers: adminH })).json());
      const rowOf = (b, id) => (b.hops || []).find(h => h.id === id && h.hop === 1);
      let b = await behavior();
      const g = rowOf(b, 'gemma-4-31b-g'), nv = rowOf(b, 'gemma-4-31b-nv'), orr = rowOf(b, 'gemma-4-31b-or');
      check('basis: Google gemma (30 rpm + 16K tpm) binds on BOTH requests and tokens', g && g.basis === 'both', JSON.stringify(g));
      check('basis: Google gemma does not finish after disconnect by default (the ghost reply would eat per-minute tokens)', g && g.finishAfterDisconnect === false, JSON.stringify(g));
      check('basis: NVIDIA counts points (requests), is capped at 40/min by default and finishes after disconnect', nv && nv.basis === 'points' && nv.rpmCap === 40 && nv.finishAfterDisconnect === true, JSON.stringify(nv));
      check('basis: OpenRouter counts points and finishes after disconnect by default', orr && orr.basis === 'points' && orr.finishAfterDisconnect === true, JSON.stringify(orr));
      // behaviour, not just labels: a points hop is let finish, a token-bound Google hop is cancelled
      check('basis: scratch points hop added', await addScratch('zz-pts', { model: 'x/some-model:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited' }));
      setScenario({ mode: 'hang' }); mark = serverLog.length;
      await hangUp('zz-pts', 400); await sleep(400);
      check('basis: a points hop (OpenRouter) is let finish when the client leaves', /letting openrouter\/x\/some-model:free finish/.test(serverLog.slice(mark)), serverLog.slice(mark, mark + 500));
      await delScratch('zz-pts');
      try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}
      check('basis: scratch token-bound Google hop added', await addScratch('zz-tok', { model: 'gemma-4-31b-it', provider: 'google', status: 'active', limitType: 'rate-limited', rpm: 30, tpm: 16000, rpd: 14400 }));
      setScenario({ mode: 'hang' }); mark = serverLog.length;
      await hangUp('zz-tok', 400);
      let cancelledTok = false; for (let i = 0; i < 20 && !cancelledTok; i++) { cancelledTok = fs.existsSync(SCEN + '.aborted'); if (!cancelledTok) await sleep(100); }
      check('basis: a token-bound Google hop is cancelled when the client leaves', cancelledTok && !/letting google\//.test(serverLog.slice(mark)), serverLog.slice(mark, mark + 400));
      await delScratch('zz-tok'); try { fs.unlinkSync(SCEN + '.aborted'); } catch (_) {}

      check('basis: scratch hop with an explicit "basis": "tokens" added', await addScratch('zz-basis', { model: 'x/some-model:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited', basis: 'tokens' }));
      b = await behavior();
      check('basis: an explicit basis on the hop overrides the automatic one (and a token basis turns the ghost reply off)', rowOf(b, 'zz-basis') && rowOf(b, 'zz-basis').basis === 'tokens' && rowOf(b, 'zz-basis').finishAfterDisconnect === false, JSON.stringify(rowOf(b, 'zz-basis')));
      await delScratch('zz-basis');
      check('basis: a nonsense basis value is ignored', await addScratch('zz-basis2', { model: 'x/some-model:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited', basis: 'banana' }));
      b = await behavior(); check('basis: …and falls back to automatic', rowOf(b, 'zz-basis2') && rowOf(b, 'zz-basis2').basis === 'points', JSON.stringify(rowOf(b, 'zz-basis2')));
      await delScratch('zz-basis2');

      // ── Admin → Defaults ──
      r = await fetch(BASE + '/admin/api/defaults'); await r.text();
      check('defaults: needs the admin key', r.status === 401, String(r.status));
      r = await fetch(BASE + '/admin/api/defaults', { headers: adminH }); j = await r.json();
      check('defaults: built-in values are served (NVIDIA 40 req/min, 5 min wait, "other providers" row)', j.builtin.providers.nvidia.rpm === 40 && j.builtin.providers['*'].timeoutMs === 300000 && j.effective.providers['*'] && j.effective.providers.nvidia.rpm === 40, JSON.stringify(j.effective.providers.nvidia));
      const putDef = async body => { const rr = await fetch(BASE + '/admin/api/defaults', { method: 'PUT', headers: adminH, body: JSON.stringify(body) }); return { s: rr.status, j: await rr.json() }; };
      let pd = await putDef({ providers: { nvidia: { timeoutMs: 'soon' } } });
      check('defaults: a bad value is refused (400) and nothing is saved', pd.s === 400 && /timeoutMs/.test(pd.j.error.message), JSON.stringify(pd.j));
      pd = await putDef({ providers: { __proto__x: { rpm: 5 }, 'bad name!': { rpm: 5 } } });
      check('defaults: odd provider names are refused', pd.s === 400, JSON.stringify(pd.j));
      pd = await putDef({ providers: { nvidia: { finishAfterDisconnect: false, timeoutMs: 120000 }, '*': { timeoutMs: 600000 } }, global: { patientTimeoutMs: 3600000 } });
      check('defaults: saving works', pd.s === 200 && pd.j.ok && pd.j.effective.providers.nvidia.timeoutMs === 120000 && pd.j.effective.providers.nvidia.finishAfterDisconnect === false, JSON.stringify(pd.j.effective && pd.j.effective.providers.nvidia));
      check('defaults: "every other provider" value reaches providers with no row of their own, but not NVIDIA', pd.j.effective.providers.openrouter.timeoutMs === 600000 && pd.j.effective.providers.nvidia.timeoutMs === 120000, JSON.stringify(pd.j.effective.providers.openrouter));
      b = await behavior();
      check('defaults: NVIDIA finish-after-disconnect switched off here changes the hop behaviour', rowOf(b, 'gemma-4-31b-nv').finishAfterDisconnect === false);
      check('defaults: a provider\'s own saved value beats the built-in value, and the built-in rpm still applies', rowOf(b, 'gemma-4-31b-nv').rpmCap === 40);
      // the saved timeout is what a hop waits when its own field is blank (single-hop => "patient" = max(patient, normal))
      await addScratch('zz-defwait', nvHop({ timeoutMs: undefined }, { model: 'google/gemma-4-31b-it:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited' }));
      mark = serverLog.length;
      setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
      await (await chat({ model: 'zz-defwait', messages: [{ role: 'user', content: 'hi' }] })).text();
      check('defaults: same-model fallback behind it => the saved 2-minute NVIDIA default is used (no patience line)', !/\[patience\]/.test(serverLog.slice(mark)), serverLog.slice(mark, mark + 300));
      await delScratch('zz-defwait');
      // huge limits count as no limit
      pd = await putDef({ global: { bigRpm: 20, bigTpm: 10000 } });
      b = await behavior(); const g2 = rowOf(b, 'gemma-4-31b-g'), nv2 = rowOf(b, 'gemma-4-31b-nv');
      check('huge limits: with the "huge" lines lowered below Gemma\'s numbers it counts as a points hop with no real limit', g2.hugeLimitsOnly === true && g2.basis === 'points' && g2.unlimitedRetry === true && g2.finishAfterDisconnect === true, JSON.stringify(g2));
      check('huge limits: NVIDIA\'s 40/min cap is also "huge" under the lowered line, so no cap is applied', nv2.rpmCap === null, JSON.stringify(nv2));
      pd = await putDef({ providers: {}, global: {} });
      b = await behavior();
      check('defaults: clearing everything returns to the built-ins', rowOf(b, 'gemma-4-31b-nv').finishAfterDisconnect === true && rowOf(b, 'gemma-4-31b-nv').rpmCap === 40 && rowOf(b, 'gemma-4-31b-g').basis === 'both', JSON.stringify(rowOf(b, 'gemma-4-31b-nv')));
    }

    // ── smart waiting: how long an attempt may sit (the "[patience]" line appears only when it differs from 5 min) ──
    // Disable reset-bump during smart-wait & skip-hop assertions so runs between 21:00–00:00 UTC stay deterministic.
    await (await fetch(BASE + '/admin/api/defaults', { method: 'PUT', headers: adminH, body: JSON.stringify({ providers: {}, global: { resetBump: { enabled: false } } }) })).text();
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
    const patienceOf = async (id, entry) => { await addScratch(id, entry); mark = serverLog.length; await (await chat({ model: id, messages: [{ role: 'user', content: 'hi' }] })).text(); await sleep(100); const t = serverLog.slice(mark); await delScratch(id); return t; };
    const orHop = { model: 'google/gemma-4-31b-it:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited' };
    let t = await patienceOf('zz-wait-only', nvHop({}));
    check('smart wait: the only hop (nothing to fall back to) is allowed 30 minutes', /\[patience\] nvidia\/google\/gemma-4-31b-it may take up to 30m.*no other hop could take this request/.test(t), t.slice(0, 400));
    t = await patienceOf('zz-wait-same', nvHop({}, orHop));
    check('smart wait: next hop is the SAME model -> normal 5 minutes (no patience line)', !/\[patience\]/.test(t), t.slice(0, 400));
    t = await patienceOf('zz-wait-weak', nvHop({}, { ...orHop, model: 'meta/some-weaker-model:free' }));
    check('smart wait: next hop is a DIFFERENT model -> unlimited hop waits 30 minutes', /\[patience\] .*may take up to 30m.*weaker model/.test(t), t.slice(0, 400));
    t = await patienceOf('zz-wait-dead', nvHop({}, { ...orHop, status: 'disabled' }));
    check('smart wait: the only fallback is disabled -> counts as no fallback, 30 minutes', /\[patience\] .*may take up to 30m.*no other hop/.test(t), t.slice(0, 400));
    t = await patienceOf('zz-wait-explicit', nvHop({ timeoutMs: 120000 }));
    check('smart wait: an explicit timeout on the hop always wins (no patience line)', !/\[patience\]/.test(t), t.slice(0, 400));

    // ── skip this hop (admin) ──
    {
      const orHop2 = { model: 'meta/some-weaker-model:free', provider: 'openrouter', status: 'active', limitType: 'rate-limited' };
      await addScratch('zz-skip', nvHop({ finishAfterDisconnect: false }, orHop2));
      setScenario({ mode: 'hang' });
      mark = serverLog.length;
      const pending = chat({ model: 'zz-skip', messages: [{ role: 'user', content: 'hi' }] });
      await sleep(900);
      let fl = await (await fetch(BASE + '/admin/api/inflight', { headers: adminH })).json();
      const mine = (fl.requests || []).find(x => x.model === 'zz-skip');
      check('skip hop: the waiting request shows up as in-flight and skippable', !!(mine && mine.waiting && mine.canSkip), JSON.stringify(fl).slice(0, 300));
      setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'from the next hop' }, finish_reason: 'stop' }], usage: {} } });
      r = await fetch(BASE + '/admin/api/skip-hop', { method: 'POST', headers: adminH, body: JSON.stringify({ rid: mine && mine.rid }) });
      const sk = await r.json();
      check('skip hop: the endpoint accepts it', sk.ok === true, JSON.stringify(sk));
      const done = await pending; const dj = await done.json();
      check('skip hop: the request is answered by the NEXT hop, not an error', done.ok && /from the next hop/.test(JSON.stringify(dj)), done.status + ' ' + JSON.stringify(dj).slice(0, 200));
      await sleep(100);
      check('skip hop: logged as SKIPPED (not as a failure of the provider)', /\[SKIPPED\] nvidia\/google\/gemma-4-31b-it skipped by you/.test(serverLog.slice(mark)), serverLog.slice(mark).slice(0, 500));
      await delScratch('zz-skip');
      // nothing behind the hop -> refused, and the request is left alone
      await addScratch('zz-skip1', nvHop({ finishAfterDisconnect: false }));
      setScenario({ mode: 'hang' });
      const pend1 = chat({ model: 'zz-skip1', messages: [{ role: 'user', content: 'hi' }] }).catch(() => null);
      await sleep(700);
      fl = await (await fetch(BASE + '/admin/api/inflight', { headers: adminH })).json();
      const one = (fl.requests || []).find(x => x.model === 'zz-skip1');
      r = await fetch(BASE + '/admin/api/skip-hop', { method: 'POST', headers: adminH, body: JSON.stringify({ rid: one && one.rid }) });
      const sk1 = await r.json();
      check('skip hop: refused when no other usable hop exists', sk1.ok === false && /nothing to skip to/.test(sk1.error || '') && one && one.canSkip === false, JSON.stringify(sk1));
      r = await fetch(BASE + '/admin/api/skip-hop', { method: 'POST', headers: adminH, body: JSON.stringify({ rid: 'nope' }) });
      check('skip hop: unknown request id -> 404', r.status === 404); await r.text();
      await delScratch('zz-skip1');
      await (await fetch(BASE + '/admin/api/defaults', { method: 'PUT', headers: adminH, body: JSON.stringify({ providers: {}, global: {} }) })).text();
      setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
    }

    // ── silence limit mid-reply: a stream that opens, sends a little, then goes quiet is closed after the idle limit ──
    setScenario({ mode: 'stream', endMode: 'stall', chunks: [{ id: 's', choices: [{ delta: { role: 'assistant', content: 'partial reply' }, finish_reason: null }] }] });
    mark = serverLog.length;
    const t0s = Date.now();
    r = await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const stalled = await r.text();
    await sleep(200);
    check('silence limit: a stream that goes quiet mid-reply is closed after the idle limit and the client keeps what streamed', Date.now() - t0s < 8000 && /partial reply/.test(stalled) && /\[DONE\]/.test(stalled) && /\[STREAM_STALL\] .* sent nothing for [\d.]+m?s .*mid-stream/.test(serverLog.slice(mark)), (Date.now() - t0s) + 'ms ' + stalled.slice(0, 200) + ' LOG:' + serverLog.slice(mark).slice(0, 400));

    // ── page-text reader + limit schema endpoints ──
    r = await fetch(BASE + '/admin/api/parse-model-page', { method: 'POST', headers: adminH, body: JSON.stringify({ text: 'reasoning_effort\nstring\nAvailable options: low, high, max\nDefault: low\nmax_tokens\nDefault: 16384. Maximum: 1000000' }) });
    let pgj = await r.json();
    check('page reader: finds effort values, default and max_tokens', pgj.ok && JSON.stringify(pgj.reasoningEffort.values) === '["low","high","max"]' && pgj.reasoningEffort.default === 'low' && pgj.reasoningEffort.hasOff === false && pgj.maxTokens.max === 1000000, JSON.stringify(pgj).slice(0, 300));
    r = await fetch(BASE + '/admin/api/parse-model-page', { method: 'POST', headers: adminH, body: JSON.stringify({ text: 'Model card: reasoning_effort low / medium / high (default high).\nAPI reference: reasoning_effort enum Available options: none, high. If omitted, reasoning is none.' }) });
    pgj = await r.json();
    check('page reader: a self-contradicting page reports the conflict and prefers the API-reference wording', pgj.conflicts.length === 1 && JSON.stringify(pgj.reasoningEffort.values) === '["none","high"]' && pgj.reasoningEffort.hasOff === true && pgj.reasoningEffort.omittedMeans === 'none', JSON.stringify(pgj).slice(0, 400));
    r = await fetch(BASE + '/admin/api/parse-model-page', { method: 'POST', headers: adminH, body: JSON.stringify({ text: 'https://example.com/page' }) });
    pgj = await r.json();
    check('page reader: only allowed hosts are fetched', pgj.ok === false && /Only .*build\.nvidia\.com/.test(pgj.error || ''), JSON.stringify(pgj));
    r = await fetch(BASE + '/admin/api/limit-schema', { headers: adminH });
    pgj = await r.json();
    check('limit schema: served, valid, and key rotation facts present', r.ok && Array.isArray(pgj.problems) && pgj.problems.length === 0 && pgj.providers.amd.records.some(x => x.scope.level === 'key') && Array.isArray(pgj.stopOrder.beforeSend), JSON.stringify(pgj.problems));

    // ── Test-owned models. These checks pin behaviour of an NVIDIA "unlimited" single hop and of a reasoning-effort hop; they
    // must not depend on which real models happen to be in models.json today (the Admin panel renames and removes those).
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-glm-nv', entry: { model: 'z-ai/glm-5.3', provider: 'nvidia', status: 'active', limitType: 'unlimited', timeoutMs: 1800000, retryAsUnlimited: true, maxTokens: 32000, finishAfterDisconnect: false } }) }); await r.text();   // false: when these tests hang up, no ghost retry loop may keep hitting the mock
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-kimi-nv', entry: { model: 'moonshotai/kimi-k3', provider: 'nvidia', status: 'active', limitType: 'rate-limited', ignoreCatalog: true, reasoningSchema: 'thinking-and-effort', reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningFieldOptions: { reasoning_effort: ['low', 'high', 'max'] }, reasoning: { reasoning_effort: 'max' } } }) }); await r.text();

    // ── load-order invariant: the limits table exists before anything can read it ──
    const srcText = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    check('provider-limits is declared above every function that reads it (no TDZ at load)',
      srcText.indexOf('const PROVIDER_LIMITS =') > -1 && srcText.indexOf('const PROVIDER_LIMITS =') < srcText.indexOf('function tpmCountsInputOnly') && !/typeof PROVIDER_LIMITS/.test(srcText));

    // ── QUOTA outranks 429 in classifyError (known, intended): pin what it actually does ──
    const quotaBody = JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED' } });
    setScenario({ mode: 'upstream-error', status: 429, body: quotaBody });
    let qt0 = Date.now();
    r = await chat({ model: 'zz-glm-nv', messages: [{ role: 'user', content: 'hi' }] });
    j = await r.json();
    check('QUOTA: a quota-worded 429 on a single-hop NIM model stops retrying at once and is returned as 429 (not 503)',
      r.status === 429 && r.headers.get('x-qproxy-error-tag') === 'QUOTA' && Date.now() - qt0 < 3000, `${r.status} ${r.headers.get('x-qproxy-error-tag')} ${Date.now() - qt0}ms`);
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-q', entry: { model: 'nv-a', provider: 'nvidia', status: 'active', limitType: 'unlimited',
      fallback: { model: 'gemma-4-31b-it', provider: 'google', status: 'active', limitType: 'rate-limited' } } }) }); await r.text();
    r = await chat({ model: 'zz-q', messages: [{ role: 'user', content: 'hi' }] });
    j = await r.json();
    check('QUOTA: on a two-hop chain it still FALLS BACK to the next hop (only the retry loop stops)',
      Array.isArray(j.attempts) && j.attempts.length === 2 && j.attempts.every(a => a.reason === 'QUOTA'), JSON.stringify(j.attempts));
    r = await fetch(BASE + '/admin/api/models/zz-q', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── admin auth: only ADMIN_KEY opens the panel ──
    r = await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': 'wrongkey' } });
    j = await r.json().catch(() => ({}));
    check('admin: a wrong key is rejected (401)', r.status === 401 && /Invalid or missing admin key/.test(j.error?.message || ''), `${r.status} ${JSON.stringify(j)}`);
    r = await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': 'adminkey' } });
    check('admin: the real ADMIN_KEY works (one wrong try did not lock it out)', r.ok, String(r.status)); await r.text();

    // ── fails closed when ADMIN_KEY is not set at all: 503 for every key, plus a boot WARN ──
    {
      const env2 = { ...process.env, MY_KEY: 'testkey', NIM_API_KEY: 'nv', PORT: String(PORT + 1), MOCK_FILE: SCEN };
      delete env2.ADMIN_KEY;
      const child2 = spawn(process.execPath, ['-r', mockHook, 'server.js'], { cwd: WORK, env: { ...env2, NODE_PATH: nmPath }, stdio: ['ignore', 'pipe', 'pipe'] });
      let log2 = ''; child2.stdout.on('data', d => { log2 += d; }); child2.stderr.on('data', d => { log2 += d; });
      const exited2 = new Promise(resolve => child2.on('exit', resolve));
      const B2 = `http://127.0.0.1:${PORT + 1}`;
      let up2 = false;
      for (let i = 0; i < 50 && !up2; i++) { try { const hr = await fetch(B2 + '/health'); up2 = hr.ok; await hr.text(); } catch (_) {} if (!up2) await sleep(200); }
      check('no ADMIN_KEY: server still boots (the proxy itself does not need it)', up2);
      if (up2) {
        const codes = [];
        for (const k of ['wrongkey', 'adminkey', '']) { const ar = await fetch(B2 + '/admin/api/models', { headers: { 'X-Admin-Key': k } }); codes.push(ar.status); await ar.text(); }
        check('no ADMIN_KEY: admin panel answers 503 for every key', codes.every(c => c === 503), JSON.stringify(codes));
        check('no ADMIN_KEY: a clear WARN is logged at boot', /ADMIN_KEY is not set — the admin panel is disabled/.test(log2), log2.slice(0, 400));
      }
      child2.kill(); await Promise.race([exited2, sleep(3000)]);
    }

    // ══ retry "walls": errors that can't fix themselves must not be retried 100 times ══
    const timedChat = async (model, ms) => {
      const ac = new AbortController(); const t0 = Date.now(); const to = setTimeout(() => ac.abort(), ms);
      try {
        const rr = await fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }) });
        const jj = await rr.json().catch(() => ({})); clearTimeout(to);
        return { status: rr.status, tag: rr.headers.get('x-qproxy-error-tag'), ms: Date.now() - t0, j: jj };
      } catch (_) { return { hung: true, ms: Date.now() - t0 }; }
    };
    setScenario({ mode: 'upstream-error', status: 404, body: 'model not found' });
    let w = await timedChat('zz-glm-nv', 4000);
    check('walls: 404 on an unlimited hop stops at once (was ~100 retries)', w.status === 404 && w.tag === 'NOT_FOUND' && w.ms < 3000, JSON.stringify({ s: w.status, t: w.tag, ms: w.ms, hung: w.hung }));
    setScenario({ mode: 'upstream-error', status: 500, body: 'Invalid API key provided' });
    w = await timedChat('zz-glm-nv', 4000);
    check('walls: a key error reported as a 500 is AUTH and stops at once', w.tag === 'AUTH' && w.ms < 3000, JSON.stringify({ s: w.status, t: w.tag, ms: w.ms, hung: w.hung }));
    setScenario({ mode: 'network-error', code: 'ENOTFOUND' });
    w = await timedChat('zz-glm-nv', 6000);
    check('walls: DNS failure gets 3 tries, not 100', w.tag === 'NET_DNS' && w.ms < 4000 && /after 3 attempts/.test(w.j?.error?.message || ''), JSON.stringify({ t: w.tag, ms: w.ms, hung: w.hung, m: w.j?.error?.message }));
    setScenario({ mode: 'network-error', code: 'CERT_HAS_EXPIRED' });
    w = await timedChat('zz-glm-nv', 4000);
    check('walls: a TLS/URL config error (NET_CONFIG) stops at once', w.tag === 'NET_CONFIG' && w.ms < 1500, JSON.stringify({ t: w.tag, ms: w.ms, hung: w.hung }));
    setScenario({ mode: 'upstream-error', status: 503, body: 'service unavailable' });
    w = await timedChat('zz-glm-nv', 1500);
    check('walls: a 503 on an unlimited hop STILL retries (the intended behaviour is unchanged)', w.hung === true, JSON.stringify(w));
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-404', entry: { model: 'nv-a', provider: 'nvidia', status: 'active', limitType: 'unlimited',
      fallback: { model: 'gemma-4-31b-it', provider: 'google', status: 'active', limitType: 'rate-limited' } } }) }); await r.text();
    setScenario({ mode: 'upstream-error', status: 404, body: 'not found' });
    w = await timedChat('zz-404', 4000);
    check('walls: a 404 still FALLS BACK to the next hop (only the retrying stops)', Array.isArray(w.j?.attempts) && w.j.attempts.length === 2 && w.j.attempts.every(a => /NOT_FOUND/.test(a.reason)) && w.ms < 3000, JSON.stringify(w.j?.attempts));
    r = await fetch(BASE + '/admin/api/models/zz-404', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── the retry-window wording: total time vs the window counted from the FIRST failure ──
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-win', entry: { model: 'nv-slow', provider: 'nvidia', status: 'active', limitType: 'unlimited', retryBudgetMs: 1000 } }) }); await r.text();
    setScenario({ mode: 'upstream-error', status: 504, body: 'gateway timeout', delayMs: 900 });   // each attempt takes ~0.9s to fail; the window is 1s
    w = await timedChat('zz-win', 8000);
    check('retry window: a long last attempt is explained (started inside the window, allowed to finish, how long it took)',
      w.status === 504 && /after 2 attempts over \d+s — the 1s retry window \(counted from the first failure\) ran out; attempt 2 began inside it and was allowed to finish, taking \d+(?:ms|s)/.test(w.j?.error?.message || ''), w.j?.error?.message);
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-win2', entry: { model: 'nv-fast', provider: 'nvidia', status: 'active', limitType: 'unlimited', retryBudgetMs: 300 } }) }); await r.text();
    setScenario({ mode: 'upstream-error', status: 504, body: 'gateway timeout' });                  // instant failures: nothing to explain
    w = await timedChat('zz-win2', 8000);
    check('retry window: quick failures just say the window ran out (no "allowed to finish" clause)',
      /ran out$|ran out\)/.test((w.j?.error?.message || '').split(' — the provider')[0]) && !/allowed to finish/.test(w.j?.error?.message || '') && /the 300ms retry window/.test(w.j?.error?.message || ''), w.j?.error?.message);
    for (const id of ['zz-win', 'zz-win2']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // ══ reasoning controls written by the 🧪 detector must actually reach the provider ══
    // (they used to be silently dropped: the schema ids the detector writes did not exist)
    const upstreamBody = async (id) => {
      setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
      const rr = await chat({ model: id, messages: [{ role: 'user', content: 'hi' }] }); await rr.text(); await sleep(100);
      return JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
    };
    const addHop = async (id, entry) => { const rr = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id, entry: { provider: 'nvidia', status: 'active', limitType: 'unlimited', model: 'org/' + id, ...entry } }) }); await rr.text(); };
    // exactly what admin.html's applyDetectionToHop writes for NVIDIA's DeepSeek-V4-Flash sample (thinking + reasoning_effort, both inside chat_template_kwargs)
    await addHop('zz-think', { reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true, reasoning_effort: 'high' }, reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true },
      reasoningFieldKeys: { thinking_toggle: 'thinking', reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs', reasoning_effort: 'chat_template_kwargs' }, reasoningFieldOptions: { reasoning_effort: ['high', 'low', 'max'] } });
    let ub = await upstreamBody('zz-think');
    check('detect->apply: toggle + effort in chat_template_kwargs reach the provider, under the model\'s own key ("thinking")', JSON.stringify(ub.chat_template_kwargs) === JSON.stringify({ thinking: true, reasoning_effort: 'high' }), JSON.stringify(ub));
    await addHop('zz-think2', { reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: false, reasoning_effort: 'high' }, reasoningFieldEnabled: { thinking_toggle: true },
      reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } });
    ub = await upstreamBody('zz-think2');
    check('detect->apply: a field that is not switched on is NOT sent (effort stays out; toggle can send false)', JSON.stringify(ub.chat_template_kwargs) === JSON.stringify({ enable_thinking: false }) && !('reasoning_effort' in ub), JSON.stringify(ub));
    await addHop('zz-think3', { reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'low' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' } });
    ub = await upstreamBody('zz-think3');
    check('detect->apply: an effort level whose transport is top_level goes to the top of the request', ub.reasoning_effort === 'low' && !('chat_template_kwargs' in ub), JSON.stringify(ub));
    await addHop('zz-raw', { reasoningSchema: 'raw', reasoning: { __raw: { enable_thinking: true, clear_thinking: true } }, reasoningFieldTransport: { __raw: 'chat_template_kwargs' } });
    ub = await upstreamBody('zz-raw');
    check('detect->apply: the "raw" (special case) schema reaches the provider too', JSON.stringify(ub.chat_template_kwargs) === JSON.stringify({ enable_thinking: true, clear_thinking: true }), JSON.stringify(ub));
    check('detect->apply: the hop you already had (a reasoning-effort-select hop) is unchanged', (await upstreamBody('zz-kimi-nv')).reasoning_effort === 'max');
    for (const id of ['zz-think', 'zz-think2', 'zz-think3', 'zz-raw']) { const rr = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await rr.text(); }
    check('every schema id the Admin detector can write exists in reasoning-schemas.json', ['thinking-and-effort', 'raw'].every(k => JSON.parse(fs.readFileSync(path.join(ROOT, 'reasoning-schemas.json'), 'utf8'))[k]));

    // ══ OpenRouter sync: free / paid / premium from the live price list ══
    setScenario({ mode: 'nonstream', modelObjects: [
      { id: 'google/gemma-4-31b-it:free', pricing: { prompt: '0', completion: '0' }, context_length: 262144, supported_parameters: ['temperature', 'tools', 'reasoning'] },   // already configured -> must not be offered
      { id: 'acme/free-by-suffix:free', pricing: { prompt: '0', completion: '0' }, context_length: 131072, supported_parameters: ['tools', 'reasoning'] },
      { id: 'acme/free-no-suffix', pricing: { prompt: '0', completion: '0' } },
      { id: 'acme/cheap', pricing: { prompt: '0.0000003', completion: '0.0000012' }, context_length: 200000, supported_parameters: ['temperature'] },
      { id: 'acme/just-under', pricing: { prompt: '0.000001', completion: '0.0000049' } },
      { id: 'acme/at-threshold', pricing: { prompt: '0.000001', completion: '0.000005' } },
      { id: 'acme/expensive', pricing: { prompt: '0.000015', completion: '0.000075' }, context_length: 1000000 },
      { id: 'acme/router', pricing: { prompt: '-1', completion: '-1' } },
      { id: 'acme/no-price' }
    ] });
    r = await fetch(BASE + '/admin/api/sync/openrouter', { headers: admin2 }); j = await r.json();
    const tierOr = id => j.modelInfo?.[id]?.tier;
    check('openrouter sync: configured models are not offered again; the rest are (8)', r.ok && j.newlyAvailable?.length === 8 && !j.newlyAvailable.includes('google/gemma-4-31b-it:free'), JSON.stringify(j.newlyAvailable));
    check('openrouter sync: free by ":free" suffix AND by zero price (no suffix)', tierOr('acme/free-by-suffix:free') === 'free' && tierOr('acme/free-no-suffix') === 'free');
    check('openrouter sync: everything that is not free is "paid" (cheap, $4.90, $5, expensive, variable -1, unpriced)', ['cheap', 'just-under', 'at-threshold', 'expensive', 'router', 'no-price'].every(k => tierOr('acme/' + k) === 'paid'), JSON.stringify(['cheap', 'just-under', 'at-threshold', 'expensive', 'router', 'no-price'].map(k => tierOr('acme/' + k))));
    check('openrouter sync: every model is either free or paid', Object.values(j.modelInfo).every(v => v.tier === 'free' || v.tier === 'paid'));
    check('openrouter sync: price per MILLION tokens is reported ($0.30 in / $1.20 out)', Math.abs(j.modelInfo['acme/cheap'].price.in - 0.3) < 1e-9 && Math.abs(j.modelInfo['acme/cheap'].price.out - 1.2) < 1e-9 && j.modelInfo['acme/free-by-suffix:free'].price === null, JSON.stringify(j.modelInfo['acme/cheap']));
    check('openrouter sync: context + tool/reasoning support are read from the response (null when not listed)', j.modelInfo['acme/free-by-suffix:free'].context === 131072 && j.modelInfo['acme/free-by-suffix:free'].tools === true && j.modelInfo['acme/free-by-suffix:free'].reasoning === true && j.modelInfo['acme/cheap'].tools === false && j.modelInfo['acme/free-no-suffix'].tools === null, JSON.stringify(j.modelInfo['acme/cheap']));
    check('openrouter sync: the free per-key daily cap is sent along so the panel can say it', j.tierNotes?.freePerDayPerKey === 50, JSON.stringify(j.tierNotes));

    // ══ Admin helpers for the Google-limit tests below ══
    const post = async (url, body) => { const rr = await fetch(BASE + url, { method: 'POST', headers: admin2, body: JSON.stringify(body) }); return { status: rr.status, j: await rr.json().catch(() => ({})) }; };
    const getModels = async () => (await (await fetch(BASE + '/admin/api/models', { headers: admin2 })).json()).models;
    const getStatus = async () => (await fetch(BASE + '/admin/api/limits/status', { headers: admin2 })).json();
    let mm, pv;
    // The 429-learner tests above leave a few Google hops at the numbers Google reported. Put them back to the saved-table values by hand.
    const resetGoogleHops = async () => {
      const cur = await getModels();
      for (const [id, field, val] of [['gemini-2.5-flash-g', 'rpm', 5], ['gemma-4-31b-g', 'rpd', 14400], ['gemma-4-31b', 'rpd', 14400]]) {
        if (cur[id]) await post('/admin/api/models', { id, entry: { ...cur[id], [field]: val } });
      }
      await post('/admin/api/limits/dismiss', {});
    };

    // ══ Google limits: learn from Google's own 429 ══
    const g429 = (id, value, model) => JSON.stringify([{ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: id, quotaDimensions: { location: 'global', model }, quotaValue: String(value) }] }] } }]);
    // returns the HTTP status + whether our OWN rpm window blocked the request before Google was ever called (then there is no 429 to learn from)
    const hit429 = async (body, modelId = 'gemini-2.5-flash-g') => { setScenario({ mode: 'upstream-error', status: 429, body }); const rr = await chat({ model: modelId, messages: [{ role: 'user', content: 'hi' }] }); const txt = await rr.text(); await sleep(200); hit429.lastBlockedLocally = /NO_HOP/.test(txt); return rr.status; };
    check('learn-429: (setup) hop starts at rpm 5', (await getModels())['gemini-2.5-flash-g'].rpm === 5);
    mark = serverLog.length;
    await hit429(g429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', 10, 'gemini-2.5-flash'));
    mm = await getModels(); let st = await getStatus();
    check('learn-429: Google says rpm is 10 -> the hop value is corrected', mm['gemini-2.5-flash-g'].rpm === 10, String(mm['gemini-2.5-flash-g'].rpm));
    check('learn-429: the mismatch is recorded and the "may be outdated" flag is raised', st.outdated === true && st.mismatches.length === 1 && st.mismatches[0].model === 'gemini-2.5-flash' && st.mismatches[0].field === 'rpm' && st.mismatches[0].ours === 5 && st.mismatches[0].google === 10, JSON.stringify(st.mismatches));
    check('learn-429: one clear WARN says what changed and where to refresh', /\[limits\] Google says gemini-2\.5-flash RPM is 10 \(we had 5\).*Refresh limits/.test(serverLog.slice(mark)), serverLog.slice(mark).slice(0, 300));
    await hit429(g429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', 10, 'gemini-2.5-flash'));
    st = await getStatus();
    check('learn-429: the same value again changes nothing and adds no duplicate', st.mismatches.length === 1 && (await getModels())['gemini-2.5-flash-g'].rpm === 10);
    await hit429(g429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier', 99, 'gemini-3-flash'));
    check('learn-429: a violation for a DIFFERENT model is ignored', (await getModels())['gemini-2.5-flash-g'].rpm === 10 && (await getStatus()).mismatches.length === 1);
    await hit429(g429('GenerateContentInputTokensPerModelPerMinute-FreeTier', 250000, 'gemini-2.5-flash'));
    check('learn-429: a value that already matches (tpm 250,000) changes nothing', (await getModels())['gemini-2.5-flash-g'].tpm === 250000 && (await getStatus()).mismatches.length === 1);
    await hit429(g429('SomeQuotaWeDoNotKnow', 7, 'gemini-2.5-flash'));
    check('learn-429: an unrecognised quota id is ignored, never guessed', (await getModels())['gemini-2.5-flash-g'].rpm === 10 && (await getStatus()).mismatches.length === 1);
    const odd = await hit429('Too Many Requests');
    check('learn-429: a plain-text 429 body does not break anything', odd === 429 && (await getStatus()).mismatches.length === 1, String(odd));
    // (a different model: gemini-2.5-flash has already used up this minute's 5 requests, so OUR rpm would block it before Google is called)
    await hit429(g429('GenerateRequestsPerDayPerProjectPerModel-FreeTier', 15000, 'gemma-4-31b-it'), 'gemma-4-31b-g');
    st = await getStatus();
    mm = await getModels();
    check('learn-429: a daily-limit violation maps to rpd (and every hop on that model is corrected)', !hit429.lastBlockedLocally && mm['gemma-4-31b-g'].rpd === 15000 && mm['gemma-4-31b'].rpd === 15000 && st.mismatches[0]?.field === 'rpd' && st.mismatches[0]?.model === 'gemma-4-31b-it' && st.mismatches[0].fixedHops.length >= 2, JSON.stringify({ blockedLocally: hit429.lastBlockedLocally, st: st.mismatches }));
    r = await post('/admin/api/limits/dismiss', {});
    check('limits: Dismiss clears the mismatch list', (await getStatus()).mismatches.length === 0);

    // ══ "model is gone" is recognised however the provider says it ══
    const okReply = { mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } };
    await addHop('zz-gone', { provider: 'literouter', model: 'deepseek-flash-cheap:free', dailyCap: 100 });
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"The model `deepseek-flash-cheap:free` does not exist or you do not have access to it.","type":"invalid_request_error"}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: a 400 "model does not exist" is NOT_FOUND (it used to be a hard BAD_REQUEST that never falls back)', w.status === 400 && w.tag === 'NOT_FOUND' && w.ms < 3000, JSON.stringify({ s: w.status, t: w.tag, ms: w.ms }));
    setScenario({ mode: 'upstream-error', status: 422, body: '{"detail":"unknown model deepseek-flash-cheap:free"}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: a 422 "unknown model" is NOT_FOUND too', w.tag === 'NOT_FOUND', JSON.stringify({ s: w.status, t: w.tag }));
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"Invalid value for temperature: must be between 0 and 2"}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: an ordinary bad request stays BAD_REQUEST', w.tag === 'BAD_REQUEST', JSON.stringify({ s: w.status, t: w.tag }));
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"The model is temporarily unavailable, try again"}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: "temporarily unavailable" is NOT mistaken for gone', w.tag !== 'NOT_FOUND', JSON.stringify({ s: w.status, t: w.tag }));
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"The tool search was not found. The model can only call the listed tools."}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: "tool not found" in a bad request is NOT mistaken for a missing model', w.tag === 'BAD_REQUEST', JSON.stringify({ s: w.status, t: w.tag }));
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"Invalid model parameter: top_k is not supported"}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: "Invalid model parameter ..." (a bad field, not a missing model) stays BAD_REQUEST', w.tag === 'BAD_REQUEST', JSON.stringify({ s: w.status, t: w.tag }));
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"Invalid model: deepseek-flash-cheap:free"}}' });
    w = await timedChat('zz-gone', 4000);
    check('gone: "Invalid model: <id>" is still NOT_FOUND', w.tag === 'NOT_FOUND', JSON.stringify({ s: w.status, t: w.tag }));
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-gone-chain', entry: { provider: 'literouter', model: 'deepseek-flash-cheap:free', status: 'active', limitType: 'rate-limited', dailyCap: 100,
      fallback: { provider: 'nvidia', model: 'org/alive', status: 'active', limitType: 'unlimited' } } }) }); await r.text();
    setScenario({ mode: 'upstream-error', status: 400, body: '{"error":{"message":"The model does not exist"}}' });
    w = await timedChat('zz-gone-chain', 4000);
    check('gone: with a 400 "does not exist" the chain now FALLS BACK to the next hop', Array.isArray(w.j?.attempts) && w.j.attempts.length === 2 && w.j.attempts.every(a => /NOT_FOUND/.test(a.reason)), JSON.stringify(w.j?.attempts));
    r = await fetch(BASE + '/admin/api/models/zz-gone-chain', { method: 'DELETE', headers: admin2 }); await r.text();

    // ══ hop warnings ══
    const getWarn = async () => (await fetch(BASE + '/admin/api/warnings', { headers: admin2 })).json();
    const warnFor = (ww, provider, model) => ww.hops.find(x => x.provider === provider && x.model === model);
    let ww = await getWarn();
    check('warnings: the endpoint answers with hops, counts and the last-check times', Array.isArray(ww.hops) && typeof ww.counts === 'object' && typeof ww.catalogCheckedAt === 'object', JSON.stringify(Object.keys(ww)));
    const gone1 = warnFor(ww, 'literouter', 'deepseek-flash-cheap:free');
    check('warnings (request): a real request that got "does not exist" flags the hop as gone, and says it was seen in a request', gone1 && gone1.kind === 'gone' && gone1.source === 'request' && gone1.entries.includes('zz-gone') && /does not exist/.test(gone1.detail), JSON.stringify(gone1));
    setScenario(okReply);
    await (await chat({ model: 'zz-gone', messages: [{ role: 'user', content: 'hi' }] })).text();
    check('warnings (request): a later success clears it (the provider answered, so it is not gone)', !warnFor(await getWarn(), 'literouter', 'deepseek-flash-cheap:free'));
    r = await fetch(BASE + '/admin/api/models/zz-gone', { method: 'DELETE', headers: admin2 }); await r.text();

    // ══ Literouter free tier: prompts over its fixed context get summarized by Literouter — the log says so ══
    await addHop('zz-ctx', { provider: 'literouter', model: 'zz-ctx-model:free' });
    await addHop('zz-ctx-paid', { provider: 'literouter', model: 'zz-ctx-paid-model' });
    setScenario(okReply);
    const longMsg = [{ role: 'user', content: 'word '.repeat(13000) }];      // ≈ 16.2K estimated tokens (> 15K free & 5K base)
    let mark2 = serverLog.length;
    await (await chat({ model: 'zz-ctx', messages: [{ role: 'user', content: 'hi' }] })).text();
    check('context (literouter free): a short prompt logs no notice', !/\[context\] literouter\/zz-ctx-model:free/.test(serverLog.slice(mark2)));
    mark2 = serverLog.length;
    await (await chat({ model: 'zz-ctx', messages: longMsg })).text();
    check('context (literouter free): a prompt over 15,000 tokens logs that Literouter will summarize it', /\[context\] literouter\/zz-ctx-model:free .*over Literouter's free 15,000-token context.*summarize/.test(serverLog.slice(mark2)), serverLog.slice(mark2).slice(0, 400));
    mark2 = serverLog.length;
    await (await chat({ model: 'zz-ctx-paid', messages: longMsg })).text();
    check('context (literouter base): a plain (non-:free) model also gets the 5,000-token notice, worded as the default the dashboard sliders can raise', /\[context\] literouter\/zz-ctx-paid-model .*over Literouter's 5,000-token context for base models.*Chat memory.*summarize/.test(serverLog.slice(mark2)), serverLog.slice(mark2).slice(0, 400));
    for (const sfx of [':full-context', ':payg', ':32k-context', ':metered:full-context']) {
      await addHop('zz-ctx-x', { provider: 'literouter', model: 'zz-ctx-x-model' + sfx });
      mark2 = serverLog.length;
      await (await chat({ model: 'zz-ctx-x', messages: longMsg })).text();
      check('context (literouter ' + sfx + '): no notice, Literouter sends the full chat / a window sized in the name', !/\[context\]/.test(serverLog.slice(mark2)));
    }
    r = await fetch(BASE + '/admin/api/models/zz-ctx-x', { method: 'DELETE', headers: admin2 }); await r.text();
    // ══ per-model info (OpenCode-style: context / modalities / tools) — in /v1/models and /opencode.json ══
    r = await fetch(BASE + '/v1/models'); j = await r.json();
    let mi = (j.data || []).find(m => m.id === 'zz-ctx');
    check('info: a Literouter :free model advertises its 15,000-token context in /v1/models, and tools', !!mi && mi.context_length === 15000 && mi.supported_parameters.includes('tools'), JSON.stringify(mi));
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: { ...admin2, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'zz-info', entry: { model: 'zz-info-model', provider: 'nvidia', info: { context: 200000, maxOutput: 32000, input: ['text', 'image'], tools: true } } }) }); await r.text();
    r = await fetch(BASE + '/v1/models'); j = await r.json(); mi = (j.data || []).find(m => m.id === 'zz-info');
    check('info: a saved info block shows up (context_length, max_output_tokens, input modalities)', !!mi && mi.context_length === 200000 && mi.max_output_tokens === 32000 && mi.architecture.input_modalities.join() === 'text,image', JSON.stringify(mi));
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: { ...admin2, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'zz-info-bad', entry: { model: 'm', provider: 'nvidia', info: { context: 'big' } } }) });
    check('info: a malformed info block is rejected with 400', r.status === 400); await r.text();
    r = await fetch(BASE + '/opencode.json'); j = await r.json(); const oc = j.provider && j.provider['q-proxy'];
    check('opencode.json: an OpenCode provider block with baseURL, env-var key (never the real key), and per-model limit/modalities/tool_call', !!oc && /\/v1$/.test(oc.options.baseURL) && oc.options.apiKey === '{env:QPROXY_KEY}' && oc.models['zz-info'].limit.context === 200000 && oc.models['zz-info'].modalities.input.join() === 'text,image' && oc.models['zz-info'].tool_call === true && oc.models['zz-ctx'].limit.context === 15000);
    r = await fetch(BASE + '/admin/api/models/zz-info', { method: 'DELETE', headers: admin2 }); await r.text();

    for (const id of ['zz-ctx', 'zz-ctx-paid']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // Earlier sync tests used tiny mock lists, which (correctly) flagged every real hop as gone. Start the saved-table
    // checks from a clean slate: tell each provider's check that EVERYTHING configured is still listed.
    const configuredIds = async (prov) => { const mm = await getModels(); const ids = new Set(); for (const e of Object.values(mm)) for (let h = e; h; h = h.fallback) if (h.provider === prov) ids.add(h.model); return [...ids]; };
    const resetCatalog = async () => { for (const prov of ['google', 'literouter', 'openrouter', 'nvidia', 'zai']) { setScenario({ mode: 'nonstream', models: await configuredIds(prov) }); await post('/admin/api/warnings/check', { provider: prov }); } };
    await resetCatalog();
    ww = await getWarn();
    check('warnings: with every configured model listed there are no catalog warnings', ww.hops.filter(x => x.source === 'catalog').length === 0, JSON.stringify(ww.hops.filter(x => x.source === 'catalog').map(x => x.key)));

    // saved-table warnings. The 429 learner tests above left a Gemma hop at rpd 15,000 (table: 14,400): that IS a "limits changed".
    ww = await getWarn();
    const lim = warnFor(ww, 'google', 'gemma-4-31b-it');
    check('warnings (saved table): a hop whose numbers drifted from the table is "limits changed", with the numbers', lim && lim.kind === 'limits-changed' && lim.source === 'snapshot' && /rpd 15,000 here vs 14,400 in the saved table/.test(lim.detail), JSON.stringify(lim));
    await resetGoogleHops();
    ww = await getWarn();
    check('warnings (saved table): putting the numbers back in line with the table clears it — and no Google saved-table warnings remain', ww.hops.filter(x => x.source === 'snapshot' && x.provider === 'google').length === 0, JSON.stringify(ww.hops.filter(x => x.source === 'snapshot' && x.provider === 'google')));
    await addHop('zz-w-gpaid', { provider: 'google', model: 'gemini-2.5-pro' });
    await addHop('zz-w-glim', { provider: 'google', model: 'gemma-4-26b-a4b-it', rpd: 99999 });
    await addHop('zz-w-lnofree', { provider: 'literouter', model: 'qwen3.6-27b:free' });
    await addHop('zz-w-lcap', { provider: 'literouter', model: 'deepseek-flash-cheap:free', dailyCap: 30 });
    await addHop('zz-w-lnone', { provider: 'literouter', model: 'brand-new-thing:free' });
    ww = await getWarn();
    check('warnings (saved table): a Google model the table lists 0/0/0 is "turned paid"', warnFor(ww, 'google', 'gemini-2.5-pro')?.kind === 'turned-paid', JSON.stringify(warnFor(ww, 'google', 'gemini-2.5-pro')));
    const gl = warnFor(ww, 'google', 'gemma-4-26b-a4b-it');
    check('warnings (saved table): "limits changed" marks ONLY the hop that differs, not the other hops on the same model', gl?.kind === 'limits-changed' && JSON.stringify(gl.entries) === JSON.stringify(['zz-w-glim']) && gl.table?.rpd === 14400, JSON.stringify(gl));
    check('warnings (saved table): a Literouter free model with no free version in the catalog is "turned paid"', warnFor(ww, 'literouter', 'qwen3.6-27b:free')?.kind === 'turned-paid');
    check('warnings (saved table): a Literouter cap that differs from the catalog is "limits changed" (30/day vs 100/day)', /30\/day here vs 100\/day/.test(warnFor(ww, 'literouter', 'deepseek-flash-cheap:free')?.detail || ''), JSON.stringify(warnFor(ww, 'literouter', 'deepseek-flash-cheap:free')));
    check('warnings (saved table): a Literouter model that is not in the catalog at all is "gone"', warnFor(ww, 'literouter', 'brand-new-thing:free')?.kind === 'gone');
    for (const id of ['zz-w-gpaid', 'zz-w-glim', 'zz-w-lnofree', 'zz-w-lcap', 'zz-w-lnone']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // live-catalog warnings, from the provider's /models list
    await addHop('zz-c-ok', { provider: 'literouter', model: 'deepseek-flash-cheap:free', dailyCap: 100 });
    await addHop('zz-c-gone', { provider: 'literouter', model: 'deepseek-v4.1-flash-1017:free' });
    await addHop('zz-c-paid', { provider: 'literouter', model: 'qwen3.6-27b:free', dailyCap: 100 });
    await addHop('zz-c-ign', { provider: 'literouter', model: 'qwen3.6-27b', ignoreCatalog: true });
    await addHop('zz-c-g', { provider: 'google', model: 'gemini-9-flash' });
    setScenario({ mode: 'nonstream', models: ['deepseek-flash-cheap:free', 'qwen3.6-27b', 'something-else'] });
    r = await fetch(BASE + '/admin/api/sync/literouter', { headers: admin2 }); j = await r.json();
    ww = await getWarn();
    check('catalog: a configured model the provider no longer lists is "gone"', warnFor(ww, 'literouter', 'deepseek-v4.1-flash-1017:free')?.kind === 'gone' && warnFor(ww, 'literouter', 'deepseek-v4.1-flash-1017:free')?.source === 'catalog', JSON.stringify(warnFor(ww, 'literouter', 'deepseek-v4.1-flash-1017:free')));
    check('catalog: a ":free" model whose paid twin is still listed is "turned paid" (and the warning says so)', warnFor(ww, 'literouter', 'qwen3.6-27b:free')?.kind === 'turned-paid' && /"qwen3.6-27b" is/.test(warnFor(ww, 'literouter', 'qwen3.6-27b:free')?.detail || ''), JSON.stringify(warnFor(ww, 'literouter', 'qwen3.6-27b:free')));
    check('catalog: a model that is still listed has no warning; ignoreCatalog suppresses it', !warnFor(ww, 'literouter', 'deepseek-flash-cheap:free') && !warnFor(ww, 'literouter', 'qwen3.6-27b'));
    check('catalog: the sync panel tells "gone" and "turned paid" apart in its no-longer-listed rows', j.noLongerListedKinds?.['deepseek-v4.1-flash-1017:free']?.kind === 'gone' && j.noLongerListedKinds?.['qwen3.6-27b:free']?.kind === 'turned-paid', JSON.stringify(j.noLongerListedKinds).slice(0, 300));
    const litBefore2 = ww.hops.filter(x => x.provider === 'literouter' && x.source === 'catalog').length;
    setScenario({ mode: 'nonstream', modelObjects: [] });
    r = await fetch(BASE + '/admin/api/warnings/check', { method: 'POST', headers: admin2, body: JSON.stringify({ provider: 'literouter' }) }); j = await r.json();
    check('catalog: an EMPTY list from the provider is ignored — it never flags everything as gone', /empty list/.test(j.results?.literouter || '') && j.hops.filter(x => x.provider === 'literouter' && x.source === 'catalog').length === litBefore2, JSON.stringify(j.results));
    setScenario({ mode: 'nonstream', models: ['deepseek-flash-cheap:free', 'deepseek-v4.1-flash-1017:free', 'qwen3.6-27b:free'] });
    r = await fetch(BASE + '/admin/api/warnings/check', { method: 'POST', headers: admin2, body: JSON.stringify({ provider: 'literouter' }) }); j = await r.json();
    check('catalog: when a model comes back it is cleared (the "Check now" button works)', j.results?.literouter === 'ok' && !warnFor(j, 'literouter', 'deepseek-v4.1-flash-1017:free') && warnFor(j, 'literouter', 'qwen3.6-27b:free')?.source !== 'catalog' && typeof j.catalogCheckedAt?.literouter === 'string', JSON.stringify({ r: j.results, a: warnFor(j, 'literouter', 'deepseek-v4.1-flash-1017:free'), b: warnFor(j, 'literouter', 'qwen3.6-27b:free'), c: j.catalogCheckedAt }));
    setScenario({ mode: 'nonstream', modelObjects: [{ id: 'models/gemini-9-flash-preview' }, { id: 'models/gemini-2.5-flash' }] });
    r = await fetch(BASE + '/admin/api/sync/google', { headers: admin2 }); j = await r.json();
    ww = await getWarn(); const gren = warnFor(ww, 'google', 'gemini-9-flash');
    check('catalog (Google): a renamed model is "gone" and the warning says what is listed instead', gren?.kind === 'gone' && JSON.stringify(gren.instead) === JSON.stringify(['gemini-9-flash-preview']) && j.noLongerListedKinds?.['gemini-9-flash']?.instead?.[0] === 'gemini-9-flash-preview', JSON.stringify({ gren, k: j.noLongerListedKinds?.['gemini-9-flash'] }));
    for (const id of ['zz-c-ok', 'zz-c-gone', 'zz-c-paid', 'zz-c-ign', 'zz-c-g']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    check('warnings: removing the hop removes its warning', !warnFor(await getWarn(), 'google', 'gemini-9-flash') && !warnFor(await getWarn(), 'literouter', 'deepseek-v4.1-flash-1017:free'));

    // ══ Z.ai: "insufficient balance" is a billing answer; its /models list leaves out the free flash models ══
    await addHop('zz-zpay', { provider: 'zai', model: 'zz-zai-paywalled', limitType: 'rate-limited' });
    setScenario({ mode: 'upstream-error', status: 429, body: '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}' });
    w = await timedChat('zz-zpay', 4000);
    check('zai: HTTP 429 code 1113 "Insufficient balance..." is QUOTA, not a retryable rate limit (and it comes back fast)', w.tag === 'QUOTA' && w.ms < 3000, JSON.stringify({ s: w.status, t: w.tag, ms: w.ms }));
    const zp = warnFor(await getWarn(), 'zai', 'zz-zai-paywalled');
    check('zai: a free hop that answers "insufficient balance" is flagged "turned paid", seen in a request', zp && zp.kind === 'turned-paid' && zp.source === 'request' && /Insufficient balance/.test(zp.detail), JSON.stringify(zp));
    setScenario(okReply);
    await (await chat({ model: 'zz-zpay', messages: [{ role: 'user', content: 'hi' }] })).text();
    check('zai: a later success clears the "turned paid" warning', !warnFor(await getWarn(), 'zai', 'zz-zai-paywalled'));
    setScenario({ mode: 'upstream-error', status: 429, body: '{"error":{"message":"You exceeded your current quota, please check your plan and billing details."}}' });
    w = await timedChat('zz-zpay', 4000);
    check('billing: an ordinary daily-quota message that merely mentions "billing" is QUOTA but NOT a "turned paid" flag', w.tag === 'QUOTA' && !warnFor(await getWarn(), 'zai', 'zz-zai-paywalled'), JSON.stringify({ t: w.tag }));
    await addHop('zz-zfree', { provider: 'zai', model: 'glm-4.5-flash', limitType: 'rate-limited' });
    await addHop('zz-zgone', { provider: 'zai', model: 'glm-9-turbo', limitType: 'rate-limited' });
    setScenario({ mode: 'nonstream', models: ['glm-5.2', 'glm-5.3'] });         // like Z.ai's real list: no flash models in it
    r = await fetch(BASE + '/admin/api/warnings/check', { method: 'POST', headers: admin2, body: JSON.stringify({ provider: 'zai' }) }); j = await r.json();
    check('zai catalog: the free flash models are NOT called gone just because /models leaves them out (they are in the saved free list)', !warnFor(j, 'zai', 'glm-4.5-flash') && !warnFor(j, 'zai', 'glm-4.7-flash'), JSON.stringify(j.hops.filter(x => x.provider === 'zai')));
    check('zai catalog: a Z.ai model that is neither listed nor in the free list is still "gone"', warnFor(j, 'zai', 'glm-9-turbo')?.kind === 'gone', JSON.stringify(warnFor(j, 'zai', 'glm-9-turbo')));
    for (const id of ['zz-zpay', 'zz-zfree', 'zz-zgone']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // ══ a hop that is already switched off (status not "active") needs no warning ══
    await addHop('zz-dep', { provider: 'literouter', model: 'brand-new-thing2:free', status: 'deprecated' });
    setScenario({ mode: 'nonstream', models: ['deepseek-flash-cheap:free'] });
    r = await fetch(BASE + '/admin/api/warnings/check', { method: 'POST', headers: admin2, body: JSON.stringify({ provider: 'literouter' }) }); j = await r.json();
    check('warnings: a deprecated hop gets no warning, neither from the saved table nor from the live list', !warnFor(await getWarn(), 'literouter', 'brand-new-thing2:free') && !warnFor(j, 'literouter', 'brand-new-thing2:free'), JSON.stringify(warnFor(j, 'literouter', 'brand-new-thing2:free')));
    await addHop('zz-dep', { provider: 'literouter', model: 'brand-new-thing2:free', status: 'active' });
    check('warnings: the same hop set back to active is flagged again', warnFor(await getWarn(), 'literouter', 'brand-new-thing2:free')?.kind === 'gone');
    r = await fetch(BASE + '/admin/api/models/zz-dep', { method: 'DELETE', headers: admin2 }); await r.text();

    await resetCatalog();

    // ══ free / paid groups for Google and Z.ai (NIM is free-only: no grouping) ══
    setScenario({ mode: 'nonstream', modelObjects: ['gemma-4-26b-it', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-pro', 'text-embedding-004'].map(id => ({ id: 'models/' + id })) });
    r = await fetch(BASE + '/admin/api/sync/google', { headers: admin2 }); j = await r.json();
    const tg = id => j.modelInfo?.[id]?.tier;
    check('google tiers: 14.4K and 500 requests/day are "generous"; 20/day is "thin"; 0/0/0 is "paid only"; not in the table is "unknown"',
      tg('gemma-4-26b-it') === 'generous' && tg('gemini-3.1-flash-lite') === 'generous' && tg('gemini-2.5-flash-lite') === 'thin' && tg('gemini-2.5-pro') === 'paidonly' && tg('text-embedding-004') === 'unknown', JSON.stringify(Object.fromEntries(Object.entries(j.modelInfo || {}).map(([k, v]) => [k, v.tier]))));
    check('google tiers: the generous line (500/day) is sent along so the panel can say it', j.tierNotes?.generousRpd === 500, JSON.stringify(j.tierNotes));
    // glm-4.6v-flash IS in models.json now, so take it out for the "not configured yet" checks below and put it back after
    const glmVisionEntry = JSON.parse(fs.readFileSync(path.join(ROOT, 'models.json'), 'utf8'))['glm-4.6v-flash-z'];
    r = await fetch(BASE + '/admin/api/models/glm-4.6v-flash-z', { method: 'DELETE', headers: admin2 }); await r.text();
    setScenario({ mode: 'nonstream', models: ['glm-4.7-flash', 'glm-4.5-flash', 'glm-4.6v-flash', 'glm-5.2'] });
    r = await fetch(BASE + '/admin/api/sync/zai', { headers: admin2 }); j = await r.json();
    check('zai tiers: the vision flash model is free, glm-5.2 is paid (the free list comes from Z.ai\'s pricing page); Z.ai has no limits snapshot to show', j.modelInfo?.['glm-4.6v-flash']?.tier === 'free' && j.modelInfo?.['glm-5.2']?.tier === 'paid' && j.limitsMeta === null, JSON.stringify({ m: j.modelInfo, l: j.limitsMeta }));
    setScenario({ mode: 'nonstream', models: ['glm-5.2', 'glm-5.3'] });      // what Z.ai really lists: no free flash models in it
    r = await fetch(BASE + '/admin/api/sync/zai', { headers: admin2 }); j = await r.json();
    check('zai sync: the free flash hops are NOT shown as "no longer listed" just because /models leaves them out', !(j.noLongerListed || []).includes('glm-4.7-flash') && !(j.noLongerListed || []).includes('glm-4.5-flash'), JSON.stringify(j.noLongerListed));
    check('zai sync: a free model that is not configured yet is still offered (as free), and the live count stays the real 2', (j.newlyAvailable || []).includes('glm-4.6v-flash') && j.modelInfo?.['glm-4.6v-flash']?.tier === 'free' && j.liveCount === 2, JSON.stringify({ n: j.newlyAvailable, c: j.liveCount }));
    await addHop('glm-4.6v-flash-z', glmVisionEntry);
    // ══ Model tester: one tiny direct request, and what the answer means ══
    const tm = async (body, headers = admin2) => { const rr = await fetch(BASE + '/admin/api/test-model', { method: 'POST', headers, body: JSON.stringify(body) }); return { s: rr.status, j: await rr.json() }; };
    const errSc = (status, body) => setScenario({ mode: 'upstream-error', status, body });
    setScenario(okReply);
    let tt = await tm({ provider: 'zai', model: 'glm-4.7-flash' });
    check('tester: a model that answers is "works", with its reply, HTTP 200 and a timing', tt.j.verdict === 'works' && tt.j.ok === true && tt.j.reply === 'ok' && tt.j.status === 200 && typeof tt.j.ms === 'number', JSON.stringify(tt));
    const sent = JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
    check('tester: what reaches the provider is one small non-streaming request for exactly that model (256 max tokens by default)', sent.model === 'glm-4.7-flash' && sent.stream === false && sent.max_tokens === 256 && sent.messages.length === 1 && /one word/i.test(sent.messages[0].content), JSON.stringify(sent));
    // Groq and AMD: each goes to its own base URL with its OWN key (an unwired provider would silently fall through to NVIDIA's)
    const lastCall = () => JSON.parse(fs.readFileSync(SCEN + '.lastcall', 'utf8'));
    tt = await tm({ provider: 'groq', model: 'openai/gpt-oss-120b' });
    check('groq: the tester accepts it and a model that answers is "works"', tt.j.verdict === 'works' && tt.j.ok === true, JSON.stringify(tt));
    check('groq: the request goes to api.groq.com/openai/v1 with GROQ_API_KEY as the Bearer key', lastCall().url === 'https://api.groq.com/openai/v1/chat/completions' && lastCall().auth === 'Bearer gq1', JSON.stringify(lastCall()));
    tt = await tm({ provider: 'amd', model: 'DeepSeek-V4-Flash' });
    check('amd: the tester accepts it and a model that answers is "works"', tt.j.verdict === 'works' && tt.j.ok === true, JSON.stringify(tt));
    check('amd: the request goes to developer.amd.com.cn/radeon/api/v1 with AMD_API_KEY as the Bearer key', lastCall().url === 'https://developer.amd.com.cn/radeon/api/v1/chat/completions' && lastCall().auth === 'Bearer amd1', JSON.stringify(lastCall()));
    tt = await tm({ provider: 'zai', model: 'glm-4.7-flash' });
    check('routing check: Z.ai still uses its own URL and key (the new providers did not disturb it)', lastCall().url === 'https://api.z.ai/api/paas/v4/chat/completions' && lastCall().auth === 'Bearer z1', JSON.stringify(lastCall()));
    // Groq answers 400 to messages[].name (its docs). The proxy passes messages through as sent, so the name is dropped for Groq only.
    // (logprobs / logit_bias / top_logprobs / n never reach ANY provider: the upstream request is built from a fixed set of fields.)
    r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'zz-groq', entry: { model: 'openai/gpt-oss-120b', provider: 'groq', status: 'active', limitType: 'rate-limited' } }) }); await r.text();
    const sentBody = () => JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
    const fancy = { logprobs: true, top_logprobs: 2, logit_bias: { '50256': -100 }, n: 2, temperature: 0.7, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', name: 'bob', content: 'hi' }] };
    setScenario(okReply);
    r = await chat({ model: 'zz-groq', ...fancy }); await r.text();
    let gb = sentBody();
    check('groq: messages[].name is removed before sending (Groq answers 400 to it) and the rest of every message is kept', gb.messages.length === 2 && JSON.stringify(gb.messages[0]) === '{"role":"system","content":"be brief"}' && JSON.stringify(gb.messages[1]) === '{"role":"user","content":"hi"}', JSON.stringify(gb));
    check('groq: model, temperature are untouched; logprobs/top_logprobs/logit_bias/n are not forwarded (the proxy only sends a fixed set of fields)', gb.model === 'openai/gpt-oss-120b' && gb.temperature === 0.7 && !('logprobs' in gb) && !('top_logprobs' in gb) && !('logit_bias' in gb) && !('n' in gb), JSON.stringify(gb));
    r = await chat({ model: 'gemma-4-31b-nv', ...fancy }); await r.text();
    gb = sentBody();
    check('other providers get the name untouched (an NVIDIA hop still receives messages[1].name)', gb.messages[1].name === 'bob' && gb.messages[1].content === 'hi', JSON.stringify(gb));
    // Sync: both are in the Sync panel, each asks its own /models with its own key; a model the list drops is flagged
    setScenario({ mode: 'nonstream', models: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'] });
    r = await fetch(BASE + '/admin/api/sync/groq', { headers: admin2 }); j = await r.json();
    check('groq sync: asks api.groq.com/openai/v1/models with GROQ_API_KEY; offers the new model, not the one already configured', r.ok && lastCall().url === 'https://api.groq.com/openai/v1/models' && lastCall().auth === 'Bearer gq1' && j.liveCount === 2 && (j.newlyAvailable || []).join() === 'llama-3.3-70b-versatile' && (j.noLongerListed || []).length === 0, JSON.stringify({ c: lastCall(), j }).slice(0, 400));
    setScenario({ mode: 'nonstream', models: ['llama-3.3-70b-versatile'] });
    r = await fetch(BASE + '/admin/api/sync/groq', { headers: admin2 }); j = await r.json();
    check('groq sync: a configured model that Groq no longer lists is reported as "no longer listed"', (j.noLongerListed || []).includes('openai/gpt-oss-120b'), JSON.stringify(j.noLongerListed));
    // ══ CrowLLM: https://crowllm.com/v1, key CROWLLM_API_KEY, ":free" ids listed as free in the sync ══
    await addHop('zz-crow', { provider: 'crowllm', model: 'hy4-flash:free' });
    setScenario(okReply);
    await (await chat({ model: 'zz-crow', messages: [{ role: 'user', content: 'hi' }] })).text();
    check('crowllm: the request goes to crowllm.com/v1/chat/completions with the CrowLLM key', lastCall().url === 'https://crowllm.com/v1/chat/completions' && lastCall().auth === 'Bearer cw1', JSON.stringify(lastCall()));
    setScenario({ mode: 'nonstream', models: ['hy4-flash:free', 'deepseek-v4.1-flash', 'solar-mini4:free'] });
    r = await fetch(BASE + '/admin/api/sync/crowllm', { headers: admin2 }); j = await r.json();
    check('crowllm sync: asks crowllm.com/v1/models; offers the ids not configured, ":free" ones tagged free', r.ok && lastCall().url === 'https://crowllm.com/v1/models' && (j.newlyAvailable || []).join() === 'deepseek-v4.1-flash,solar-mini4:free' && j.modelInfo['solar-mini4:free'].tier === 'free' && j.modelInfo['deepseek-v4.1-flash'].tier === 'paid', JSON.stringify({ c: lastCall(), j }).slice(0, 400));
    r = await fetch(BASE + '/admin/api/models/zz-crow', { method: 'DELETE', headers: admin2 }); await r.text();
    setScenario({ mode: 'nonstream', models: ['ZZ-Amd-One', 'ZZ-Amd-Two'] });
    r = await fetch(BASE + '/admin/api/sync/amd', { headers: admin2 }); j = await r.json();
    check('amd sync: asks developer.amd.com.cn/radeon/api/v1/models with the AMD key and offers both models (ids exactly as listed, no prefix)', r.ok && lastCall().url === 'https://developer.amd.com.cn/radeon/api/v1/models' && lastCall().auth === 'Bearer amd1' && j.liveCount === 2 && (j.newlyAvailable || []).join() === 'ZZ-Amd-One,ZZ-Amd-Two', JSON.stringify({ c: lastCall(), j }).slice(0, 400));
    let rw2 = await (async () => { const rr = await fetch(BASE + '/admin/api/sync/amd/raw', { headers: admin2 }); return { s: rr.status, j: await rr.json() }; })();
    check('amd api call panel: shows the exact URL and a curl line with a placeholder key', rw2.j.url === 'https://developer.amd.com.cn/radeon/api/v1/models' && /Bearer YOUR_RADEON_API_KEY/.test(rw2.j.curl) && rw2.j.hasKey === true, JSON.stringify(rw2.j));
    r = await fetch(BASE + '/admin/api/models/zz-groq', { method: 'DELETE', headers: admin2 }); await r.text();

    // ── owner name, private models, per-user logs ─────────────────────
    r = await fetch(BASE + '/health', { headers: { 'X-Admin-Key': 'adminkey' } }); j = await r.json();
    check('owner key is named Q by default (MY_NAME not set)', (j.users || []).some(u => u.name === 'Q') && !(j.users || []).some(u => u.name === 'me'), JSON.stringify(j.users));
    r = await fetch(BASE + '/admin/api/users', { headers: admin2 }); j = await r.json();
    check('/admin/api/users lists the owner for the "view as" dropdown', j.owner === 'Q' && j.users.includes('Q'), JSON.stringify(j));

    const mkModel = async (id, extra) => { const rr = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id, entry: { model: 'gpt-x', provider: 'groq', status: 'active', limitType: 'rate-limited', ...extra } }) }); const jj = await rr.json(); return { s: rr.status, j: jj }; };
    // ── the user dashboard (/dashboard): the Admin's page in read-only user mode; key-only sign-in, own models and logs, a display name ──
    const meApi = async (pth, opt, k) => { const rr = await fetch(BASE + pth, { ...(opt || {}), headers: { ...(k === null ? {} : { Authorization: 'Bearer ' + (k || 'testkey') }), 'Content-Type': 'application/json', ...((opt && opt.headers) || {}) } }); let jj = null; try { jj = await rr.json(); } catch (_) {} return { s: rr.status, j: jj, h: rr.headers }; };
    r = await fetch(BASE + '/dashboard'); const dashHtml = await r.text();
    check('/dashboard serves the dashboard page in user mode (public shell, no key needed to load it)', r.ok && /window\.QP_MODE = "user"/.test(dashHtml) && /Models by provider/.test(dashHtml) && !/adminkey/.test(dashHtml), String(r.status));
    r = await fetch(BASE + '/admin'); const adminHtml = await r.text();
    check('/admin is the same page but NOT in user mode', r.ok && !/window\.QP_MODE = "user"/.test(adminHtml) && /Models by provider/.test(adminHtml));
    let mp = await meApi('/dashboard/api/profile', {}, null);
    check('/dashboard/api/profile without a key is refused (401)', mp.s === 401, String(mp.s));
    mp = await meApi('/dashboard/api/profile', {}, 'adminkey');
    check('/dashboard/api: the ADMIN key is not a user key (401)', mp.s === 401, String(mp.s));
    mp = await meApi('/admin/api/models');
    check('a user (chat) key cannot open any /admin/api route (401)', mp.s === 401, String(mp.s));
    mp = await meApi('/dashboard/api/profile');
    check('/dashboard/api/profile with the owner key: id Q and no display name yet', mp.s === 200 && mp.j.id === 'Q' && mp.j.displayName === '', JSON.stringify(mp.j).slice(0, 200));
    check('/dashboard responses are not readable cross-origin and are never cached', !mp.h.get('access-control-allow-origin') && /no-store/.test(mp.h.get('cache-control') || ''), JSON.stringify([...mp.h.entries()]).slice(0, 300));
    const mine = await mkModel('zz-mp-mine', { private: ['Q', 'somebody'] }); const theirs = await mkModel('zz-mp-theirs', { private: ['someone-else'] });
    mp = await meApi('/dashboard/api/models');
    check('/dashboard/api/models: has public models, includes one private to this user, leaves out one private to somebody else', mine.s === 200 && theirs.s === 200 && mp.s === 200 && Object.keys(mp.j.models).length > 5 && !!mp.j.models['zz-mp-mine'] && !mp.j.models['zz-mp-theirs'], Object.keys((mp.j || {}).models || {}).filter(k => /^zz-/.test(k)).join());
    check('/dashboard/api/models: other people\'s names in "private" are never shown (only the user\'s own)', JSON.stringify(mp.j.models['zz-mp-mine'].private) === '["Q"]', JSON.stringify(mp.j.models['zz-mp-mine'].private));
    for (const id of ['zz-mp-mine', 'zz-mp-theirs']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    mp = await meApi('/dashboard/api/logs');
    check('/dashboard/api/logs: only the user\'s own lines — none of the admin-only system lines (GitHub sync, boot warnings, locks)', mp.s === 200 && Array.isArray(mp.j.logs) && typeof mp.j.total === 'number' && !mp.j.logs.some(l => /github-sync|model-presets|ADMIN_KEY|locking out|\[dashboard\]/.test(l.msg) || l.user), JSON.stringify(mp.j).slice(0, 200));
    mp = await meApi('/dashboard/api/logos');
    check('/dashboard/api/logos lists the logo files (needs a key)', mp.s === 200 && typeof mp.j.logos === 'object' && (await meApi('/dashboard/api/logos', {}, null)).s === 401);
    mp = await meApi('/dashboard/api/name', { method: 'POST', body: JSON.stringify({ name: '  Alex   Q ' }) });
    check('/dashboard/api/name: saves a tidy display name (spaces collapsed)', mp.s === 200 && mp.j.displayName === 'Alex Q', JSON.stringify(mp));
    check('/dashboard/api/name: written to user-names.json under the key id (not the key)', fs.existsSync(namesPath) && JSON.parse(fs.readFileSync(namesPath, 'utf8')).Q === 'Alex Q' && !/testkey/.test(fs.readFileSync(namesPath, 'utf8')));
    mp = await meApi('/dashboard/api/profile');
    check('/dashboard/api/profile now returns the display name; the id is unchanged', mp.j.displayName === 'Alex Q' && mp.j.id === 'Q', JSON.stringify(mp.j).slice(0, 120));
    r = await fetch(BASE + '/admin/api/users', { headers: admin2 }); j = await r.json();
    check('/admin/api/users carries the display name for the View-as list; the id stays Q', j.users.includes('Q') && j.names && j.names.Q === 'Alex Q', JSON.stringify(j));
    for (const bad of ['<b>x</b>', 'x'.repeat(25), '-leading', 'a\u0000b']) { mp = await meApi('/dashboard/api/name', { method: 'POST', body: JSON.stringify({ name: bad }) }); check(`/dashboard/api/name: rejects ${JSON.stringify(bad).slice(0, 24)}`, mp.s === 400, String(mp.s)); }
    mp = await meApi('/dashboard/api/name', { method: 'POST', body: JSON.stringify({ name: '' }) });
    r = await fetch(BASE + '/admin/api/users', { headers: admin2 }); j = await r.json();
    check('/dashboard/api/name: an empty name clears it', mp.s === 200 && mp.j.displayName === '' && !(j.names && j.names.Q), JSON.stringify(j));
    // ── custom bundles: a user builds their own model out of hops the owner already set up ──
    const dj = (pth, method, body) => meApi(pth, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    const delAdmin = async (id) => { const rr = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await rr.text(); };
    await mkModel('zz-src-a', { model: 'gpt-a', reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } });
    await mkModel('zz-src-b', { model: 'gpt-b' });
    await mkModel('zz-src-priv', { model: 'gpt-p', private: ['someone-else'] });
    const hopsOk = [{ ref: 'zz-src-a', hop: 0, overrides: { reasoning: { thinking_toggle: false }, timeoutMs: 20000 } }, { ref: 'zz-src-b' }];
    let bd = await dj('/dashboard/api/mybundles', 'POST', { id: 'zz-my', notes: 'my mix', hops: hopsOk });
    check('bundle: a user can create one from hops the owner configured', bd.s === 200 && bd.j.id === 'zz-my', JSON.stringify(bd.j));
    mp = await meApi('/dashboard/api/models');
    const mb = mp.j.models['zz-my'];
    check('bundle: it appears on the user\'s dashboard as a normal model (custom, owned, two hops chained), and in "mine"', !!mb && mb.custom === true && mb.owner === 'Q' && mb.model === 'gpt-a' && mb.fallback && mb.fallback.model === 'gpt-b' && !!mp.j.mine['zz-my'] && mp.j.mine['zz-my'].broken === false && mp.j.limits.bundles === 20, JSON.stringify(mb).slice(0, 300));
    check('bundle: the allowed settings were applied to the hop (thinking off, 20 s limit); the other hop is untouched', mb.reasoning.thinking_toggle === false && mb.timeoutMs === 20000 && mb.fallback.reasoning === undefined);
    r = await fetch(BASE + '/v1/models', { headers: { Authorization: 'Bearer testkey' } }); j = await r.json();
    const r2 = await fetch(BASE + '/v1/models'); const j2 = await r2.json();
    check('bundle: listed in /v1/models for its owner only', j.data.some(m => m.id === 'zz-my') && !j2.data.some(m => m.id === 'zz-my'));
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'bundle ok' }, finish_reason: 'stop' }], usage: { total_tokens: 3 } } });
    r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer testkey', 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'zz-my', messages: [{ role: 'user', content: 'hi' }] }) }); j = await r.json();
    check('bundle: calling it works — the request goes to the first hop\'s provider and model, with the changed setting', r.ok && j.choices[0].message.content === 'bundle ok' && lastCall().url === 'https://api.groq.com/openai/v1/chat/completions' && sentBody().model === 'gpt-a' && JSON.stringify(sentBody()).includes('"enable_thinking":false'), JSON.stringify({ s: r.status, c: lastCall(), b: sentBody() }).slice(0, 400));
    r = await fetch(BASE + '/admin/api/user-bundles', { headers: admin2 }); j = await r.json();
    check('bundle: the Admin sees every user\'s bundles and a history of who changed what', !!(j.bundles.Q && j.bundles.Q['zz-my']) && j.events.some(e => e.user === 'Q' && e.action === 'create' && e.id === 'zz-my' && /thinking_toggle=false/.test(e.detail) && /time limit 20000 ms/.test(e.detail) && /my mix/.test(e.detail)), JSON.stringify(j.events).slice(0, 300));
    check('bundle: saved to user-bundles.json', fs.existsSync(bundlesPath) && !!JSON.parse(fs.readFileSync(bundlesPath, 'utf8')).bundles.Q['zz-my']);
    mp = await meApi('/dashboard/api/mybundles'); const created = mp.j.bundles['zz-my'].createdAt;
    await sleep(15);
    bd = await dj('/dashboard/api/mybundles', 'POST', { id: 'zz-my', notes: 'changed', hops: [hopsOk[1]] });
    mp = await meApi('/dashboard/api/mybundles');
    check('bundle: saving the same name again updates it (created time kept, new time set)', bd.s === 200 && mp.j.bundles['zz-my'].notes === 'changed' && mp.j.bundles['zz-my'].createdAt === created && mp.j.bundles['zz-my'].updatedAt > created && mp.j.bundles['zz-my'].hops.length === 1);
    bd = await dj('/dashboard/api/mybundles', 'POST', { id: 'zz-my', hops: hopsOk });
    // the owner changes / removes a model a bundle is built on: the bundle follows
    await mkModel('zz-src-a', { model: 'gpt-a2', reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } });
    mp = await meApi('/dashboard/api/models');
    check('bundle: when the owner changes a model, bundles built on it follow (new model slug, user\'s setting kept)', mp.j.models['zz-my'].model === 'gpt-a2' && mp.j.models['zz-my'].reasoning.thinking_toggle === false, JSON.stringify(mp.j.models['zz-my']).slice(0, 200));
    await delAdmin('zz-src-b');
    mp = await meApi('/dashboard/api/models');
    check('bundle: when the owner removes a model, that hop drops out of the bundle (it does not break)', !mp.j.models['zz-my'].fallback && mp.j.mine['zz-my'].broken === false);
    // validation
    const bad = async (label, body, code) => { const x = await dj('/dashboard/api/mybundles', 'POST', body); check(`bundle: rejected — ${label}`, x.s === code, `${x.s} ${JSON.stringify(x.j).slice(0, 160)}`); };
    await bad('a name that is too short', { id: 'a', hops: [{ ref: 'zz-src-a' }] }, 400);
    await bad('a name with odd characters', { id: 'bad name!', hops: [{ ref: 'zz-src-a' }] }, 400);
    await bad('a name that is already a model', { id: 'zz-src-a', hops: [{ ref: 'zz-src-a' }] }, 409);
    await bad('no hops', { id: 'zz-x1', hops: [] }, 400);
    await bad('seven hops', { id: 'zz-x2', hops: Array.from({ length: 7 }, () => ({ ref: 'zz-src-a' })) }, 400);
    await bad('a model that does not exist', { id: 'zz-x3', hops: [{ ref: 'no-such-model' }] }, 400);
    await bad('a model private to somebody else', { id: 'zz-x4', hops: [{ ref: 'zz-src-priv' }] }, 400);
    await bad('a hop number the model does not have', { id: 'zz-x5', hops: [{ ref: 'zz-src-a', hop: 5 }] }, 400);
    await bad('trying to change the provider', { id: 'zz-x6', hops: [{ ref: 'zz-src-a', overrides: { provider: 'nvidia' } }] }, 400);
    await bad('trying to change the model slug', { id: 'zz-x7', hops: [{ ref: 'zz-src-a', overrides: { model: 'gpt-4' } }] }, 400);
    await bad('a reasoning setting the hop does not have', { id: 'zz-x8', hops: [{ ref: 'zz-src-a', overrides: { reasoning: { sneaky_field: true } } }] }, 400);
    await bad('a reasoning value of the wrong type', { id: 'zz-x9', hops: [{ ref: 'zz-src-a', overrides: { reasoning: { enable_thinking: 'yes' } } }] }, 400);
    await bad('a time limit out of range', { id: 'zz-x10', hops: [{ ref: 'zz-src-a', overrides: { timeoutMs: 10 } }] }, 400);
    await bad('notes that are not text', { id: 'zz-x11', notes: { a: 1 }, hops: [{ ref: 'zz-src-a' }] }, 400);
    // delete
    bd = await dj('/dashboard/api/mybundles/zz-my', 'DELETE');
    r = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer testkey', 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'zz-my', messages: [{ role: 'user', content: 'hi' }] }) }); await r.text();
    mp = await meApi('/dashboard/api/models');
    check('bundle: deleting it removes it everywhere (dashboard, chat answers "not found")', bd.s === 200 && r.status === 404 && !mp.j.models['zz-my'] && !mp.j.mine['zz-my']);
    r = await fetch(BASE + '/admin/api/user-bundles', { headers: admin2 }); j = await r.json();
    check('bundle: the history keeps create, update and delete', ['create', 'update', 'delete'].every(a => j.events.some(e => e.id === 'zz-my' && e.action === a)), JSON.stringify(j.events.map(e => e.action + ':' + e.id)));
    // the per-user cap
    let made = 0; for (let i = 0; i < 20; i++) { const x = await dj('/dashboard/api/mybundles', 'POST', { id: 'zz-lim-' + i, hops: [{ ref: 'zz-src-a' }] }); if (x.s === 200) made++; }
    const over = await dj('/dashboard/api/mybundles', 'POST', { id: 'zz-lim-over', hops: [{ ref: 'zz-src-a' }] });
    check('bundle: at most 20 per user (the 21st is refused)', made === 20 && over.s === 400 && /up to 20/.test(over.j.error.message), JSON.stringify({ made, s: over.s }));
    for (let i = 0; i < 20; i++) await dj('/dashboard/api/mybundles/zz-lim-' + i, 'DELETE');
    for (const id of ['zz-src-a', 'zz-src-priv']) await delAdmin(id);
    let codes = []; for (let i = 0; i < 6; i++) codes.push((await meApi('/dashboard/api/profile', {}, 'wrong-' + i)).s);
    mp = await meApi('/dashboard/api/profile');
    check('/dashboard: wrong keys are counted per IP — 5 wrong tries lock further tries out (429), even with the right key', codes.slice(0, 5).every(c => c === 401) && codes[5] === 429 && mp.s === 429, JSON.stringify(codes) + ' then ' + mp.s);
    let pm = await mkModel('zz-priv-q', { private: ['Q', ' Q '] });
    check('saving a private model keeps the list de-duplicated and trimmed', pm.s === 200 && JSON.stringify(pm.j.entry.private) === '["Q"]', JSON.stringify(pm.j));
    pm = await mkModel('zz-priv-other', { private: ['somebody-else'] });
    pm = await mkModel('zz-priv-bad', { private: 'Q' });
    check('a private list that is not a list of names is refused', pm.s === 400, JSON.stringify(pm.j));
    const ids = async (hdr) => (await (await fetch(BASE + '/v1/models', { headers: hdr })).json()).data.map(m => m.id);
    let l1 = await ids({ Authorization: 'Bearer testkey' }), l2 = await ids({}), l3 = await ids({ Authorization: 'Bearer wrong' });
    check('/v1/models: the owner sees the model private to Q but not one private to someone else', l1.includes('zz-priv-q') && !l1.includes('zz-priv-other'), JSON.stringify(l1.filter(x => x.startsWith('zz-'))));
    check('/v1/models: no key or a wrong key sees neither private model, but still sees public ones', !l2.includes('zz-priv-q') && !l3.includes('zz-priv-q') && l2.includes('gemma-4-31b-nv'), JSON.stringify(l2.filter(x => x.startsWith('zz-'))));
    setScenario(okReply);
    r = await chat({ model: 'zz-priv-q', messages: [{ role: 'user', content: 'hi' }] }); let pj = await r.text();
    check('calling a model private to you works', r.ok, r.status + ' ' + pj.slice(0, 120));
    r = await chat({ model: 'zz-priv-other', messages: [{ role: 'user', content: 'hi' }] }); pj = await r.text();
    check('calling a model private to someone else answers "not found", as if it did not exist', r.status === 404 && /not found/i.test(pj), r.status + ' ' + pj.slice(0, 120));
    // logs: each line is tagged with its user; the Admin sees all, a user sees only theirs minus admin-only lines
    const logsAs = async (as) => (await (await fetch(BASE + '/admin/api/logs' + (as ? '?as=' + encodeURIComponent(as) : ''), { headers: admin2 })).json()).logs;
    const allLogs = await logsAs(''), qLogs = await logsAs('Q'), noLogs = await logsAs('nobody');
    check('admin log view includes the owner\'s raw prompt and system lines', allLogs.some(l => l.level === 'PROMPT' && l.user === 'Q') && allLogs.some(l => !l.user), String(allLogs.length));
    check('view as Q: their request lines are there', qLogs.some(l => /REQUEST →/.test(l.msg)), String(qLogs.length));
    check('view as Q: their own prompt is there (what they sent), but no system lines and no provider/routing details', qLogs.length > 0 && qLogs.some(l => l.level === 'PROMPT') && qLogs.every(l => l.user === 'Q' && !/→ provider:|fallback path/.test(l.msg)), JSON.stringify(qLogs.filter(l => l.level === 'PROMPT' || !l.user || /→ provider:/.test(l.msg)).slice(0, 2)));
    check('view as a user with no traffic: empty — nothing of Q\'s leaks across', noLogs.length === 0, String(noLogs.length));
    // errors: a provider-key problem is the owner's, not the user's; a rate/timeout problem is shown to the user
    setScenario({ mode: 'upstream-error', status: 401, body: '{"error":{"message":"bad key"}}' });
    r = await chat({ model: 'zz-priv-q', messages: [{ role: 'user', content: 'hi' }] }); await r.text();
    setScenario({ mode: 'upstream-error', status: 504, body: '{"error":{"message":"gateway"}}' });
    r = await chat({ model: 'zz-priv-q', messages: [{ role: 'user', content: 'hi' }] }); await r.text();
    const qErr = (await logsAs('Q')).filter(l => l.level === 'ERROR'), allErr = (await logsAs('')).filter(l => l.level === 'ERROR' && l.user === 'Q');
    check('admin sees both errors (AUTH and GATEWAY_TIMEOUT)', allErr.some(l => /\[AUTH\]/.test(l.msg)) && allErr.some(l => /\[GATEWAY_TIMEOUT\]/.test(l.msg)), allErr.map(l => l.msg.slice(0, 60)).join(' | '));
    check('user view: the gateway-timeout error is shown, the bad-provider-key error is not', qErr.some(l => /\[GATEWAY_TIMEOUT\]/.test(l.msg)) && !qErr.some(l => /\[AUTH\]/.test(l.msg)), qErr.map(l => l.msg.slice(0, 60)).join(' | '));
    for (const id of ['zz-priv-q', 'zz-priv-other']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }

    // ── optional provider logos: public/logos/<provider>.svg|png|webp ──
    const logoDir = path.join(WORK, 'public', 'logos'), hadLogoDir = fs.existsSync(logoDir);
    r = await fetch(BASE + '/admin/api/logos'); await r.text();
    check('logos list: needs the admin key', r.status === 401, String(r.status));
    r = await fetch(BASE + '/admin/api/logos', { headers: admin2 }); j = await r.json();
    check('logos list: answers with a plain id -> url map (empty while the folder holds no logo files, which is fine: the Admin then uses letter badges); the README is never listed', r.ok && j.logos && typeof j.logos === 'object' && !('zz-test' in j.logos) && !Object.keys(j.logos).some(k => /readme/i.test(k)), JSON.stringify(j));
    fs.mkdirSync(logoDir, { recursive: true });
    const logoFile = path.join(logoDir, 'zz-test.svg');
    fs.writeFileSync(logoFile, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#888"/></svg>');
    try {
      r = await fetch(BASE + '/admin/api/logos', { headers: admin2 }); j = await r.json();
      check('logos list: a file named <provider>.svg is listed under its provider id', j.logos && j.logos['zz-test'] === '/admin/logos/zz-test.svg', JSON.stringify(j));
      r = await fetch(BASE + '/admin/logos/zz-test.svg'); const svgText = await r.text();
      check('logo file: served as an image, with a CSP that blocks scripts, and no admin key needed (an <img> tag cannot send one)', r.ok && /image\/svg\+xml/.test(r.headers.get('content-type') || '') && /default-src 'none'/.test(r.headers.get('content-security-policy') || '') && /<svg/.test(svgText), r.status + ' ' + r.headers.get('content-type'));
      r = await fetch(BASE + '/admin/logos/README.txt'); await r.text();
      check('logo folder: only plain <name>.svg|png|webp files are served (README.txt is not)', r.status === 404, String(r.status));
      r = await fetch(BASE + '/admin/logos/..%2Fserver.js'); await r.text();
      check('logo folder: a path that climbs out of it is refused', r.status === 404, String(r.status));
      r = await fetch(BASE + '/admin/logos/nothere.svg'); await r.text();
      check('logo file: a name with no file is a plain 404', r.status === 404, String(r.status));
    } finally {
      try { fs.unlinkSync(logoFile); } catch (_) {}
      if (!hadLogoDir) { try { fs.rmdirSync(logoDir); } catch (_) {} }
    }
    tt = await tm({ provider: 'zai', model: 'x', prompt: 'say hi', maxTokens: 99999 });
    const sent2 = JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
    check('tester: a custom prompt is used and max tokens is capped at 2000', sent2.messages[0].content === 'say hi' && sent2.max_tokens === 2000, JSON.stringify(sent2));
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: '', reasoning_content: 'let me think...' }, finish_reason: 'length' }] } });
    tt = await tm({ provider: 'zai', model: 'glm-4.7-flash', maxTokens: 16 });
    check('tester: HTTP 200 with only reasoning is "works (no text)" and says the tokens went into thinking (not "broken")', tt.j.verdict === 'works-empty' && tt.j.ok === true && /thinking/.test(tt.j.message), JSON.stringify(tt.j));
    errSc(429, '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}');
    tt = await tm({ provider: 'zai', model: 'glm-5.3' });
    check('tester: Z.ai 429 code 1113 is "paid — needs balance"', tt.j.verdict === 'paid' && tt.j.ok === false && tt.j.status === 429 && /Insufficient balance/.test(tt.j.message), JSON.stringify(tt.j));
    errSc(404, '{"error":{"message":"The model `nope` does not exist"}}');
    tt = await tm({ provider: 'nvidia', model: 'nope/nope' });
    check('tester: a missing model is "model not found"', tt.j.verdict === 'gone', JSON.stringify(tt.j));
    errSc(401, '{"error":{"message":"Invalid API key"}}');
    tt = await tm({ provider: 'google', model: 'gemini-x' });
    check('tester: a rejected key is "key rejected"', tt.j.verdict === 'auth', JSON.stringify(tt.j));
    errSc(429, '{"error":{"message":"Too many requests, slow down"}}');
    tt = await tm({ provider: 'openrouter', model: 'x/y:free' });
    check('tester: a plain 429 is "rate limited (alive)", not dead and not paid', tt.j.verdict === 'rate-limited', JSON.stringify(tt.j));
    errSc(429, '{"error":{"message":"You exceeded your current quota"}}');
    tt = await tm({ provider: 'google', model: 'gemini-x' });
    check('tester: "quota exceeded" is its own verdict (used up for now)', tt.j.verdict === 'quota', JSON.stringify(tt.j));
    errSc(400, '{"error":{"message":"Invalid model parameter: top_k is not supported"}}');
    tt = await tm({ provider: 'nvidia', model: 'a/b' });
    check('tester: a 400 about a bad field is "request rejected", not "model not found"', tt.j.verdict === 'rejected', JSON.stringify(tt.j));
    setScenario(okReply);
    tt = await tm({ provider: 'deepseek', model: 'deepseek-chat' });
    check('tester: a provider with no key on the server says so instead of sending anything', tt.j.verdict === 'no-key' && tt.j.ok === false, JSON.stringify(tt.j));
    tt = await tm({ provider: 'bogus', model: 'x' });
    check('tester: an unknown provider is a 400', tt.s === 400, JSON.stringify(tt));
    tt = await tm({ provider: 'zai', model: '   ' });
    check('tester: an empty model id is a 400', tt.s === 400, JSON.stringify(tt));
    tt = await tm({ provider: 'zai', model: 'glm-4.7-flash' }, { 'Content-Type': 'application/json' });
    check('tester: needs the admin key', tt.s === 401 || tt.s === 403, String(tt.s));
    // ══ "Test this config": a hop sent as it is on screen, with its own reasoning fields ══
    const tc = async (hop, headers = admin2, extra = {}) => { const rr = await fetch(BASE + '/admin/api/test-model/config', { method: 'POST', headers, body: JSON.stringify({ hop, ...extra }) }); return { s: rr.status, j: await rr.json() }; };
    const lastBody = () => JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
    setScenario(okReply);
    const tgg = (val) => ({ provider: 'nvidia', model: 'google/gemma-4-x', reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: val }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } });
    let tcx = await tc(tgg(false));
    check('test config: the hop\'s reasoning fields are really sent (chat_template_kwargs.enable_thinking=false), exactly as a real request would build them, and the answer lists them', tcx.j.verdict === 'works' && tcx.j.ok === true && JSON.stringify(tcx.j.sent) === '{"chat_template_kwargs":{"enable_thinking":false}}' && lastBody().chat_template_kwargs?.enable_thinking === false && lastBody().model === 'google/gemma-4-x' && lastBody().stream === false, JSON.stringify({ r: tcx.j, b: lastBody() }));
    check('test config: a 200 is reported as "not rejected", and says that is not proof the provider acted on it', /did not reject/.test(tcx.j.message) && /does not prove/.test(tcx.j.message), tcx.j.message);
    setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok', reasoning_content: 'x'.repeat(40) }, finish_reason: 'stop' }] } });
    tcx = await tc(tgg(true));
    check('test config: the answer says how much thinking text came back (40 characters here)', tcx.j.reasoningChars === 40 && /40 characters of thinking/.test(tcx.j.message), JSON.stringify(tcx.j));
    setScenario(okReply);
    tcx = await tc({ provider: 'zai', model: 'glm-4.7-flash' });
    check('test config: a hop with no reasoning schema sends no reasoning field and says there was nothing to check', tcx.j.sent === null && lastBody().chat_template_kwargs === undefined && /no reasoning field/.test(tcx.j.message) && tcx.j.verdict === 'works', JSON.stringify({ r: tcx.j, b: lastBody() }));
    errSc(400, '{"error":{"message":"Unsupported parameter: enable_thinking"}}');
    tcx = await tc(tgg(false));
    check('test config: a provider that refuses the fields is "request rejected", with the provider\'s own words and the fields that were sent', tcx.j.verdict === 'rejected' && tcx.j.ok === false && /rejected the request/.test(tcx.j.message) && /Unsupported parameter/.test(tcx.j.message) && tcx.j.sent?.chat_template_kwargs?.enable_thinking === false, JSON.stringify(tcx.j));
    setScenario(okReply);
    tcx = await tc({ provider: 'nvidia', model: 'a/b', reasoningSchema: 'no-such-schema-xyz' });
    check('test config: a schema that is not defined says so and sends nothing (no silent "works")', tcx.j.ok === false && tcx.j.sent === null && /not defined/.test(tcx.j.message), JSON.stringify(tcx.j));
    tcx = await tc({ ...tgg(false), model: 'a/b' }, admin2, { maxTokens: 99999, prompt: 'say hi' });
    check('test config: max tokens is capped at 2000 and a custom prompt is used', lastBody().max_tokens === 2000 && lastBody().messages[0].content === 'say hi', JSON.stringify(lastBody()));
    tcx = await tc({ provider: 'bogus', model: 'x' });
    check('test config: an unknown provider is a 400', tcx.s === 400, JSON.stringify(tcx));
    tcx = await tc({ provider: 'zai', model: '  ' });
    check('test config: a hop with no model id is a 400', tcx.s === 400, JSON.stringify(tcx));
    tcx = await tc({ provider: 'zai', model: 'glm-4.7-flash' }, { 'Content-Type': 'application/json' });
    check('test config: needs the admin key', tcx.s === 401 || tcx.s === 403, String(tcx.s));
    // ══ "Use default" flag + normalized reasoning facts (must match the live body for every hop shape) ══
    const nv = (extra) => ({ provider: 'nvidia', model: 'x/y', ...extra });
    const shapes = {
      'toggle on': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } }),
      'toggle off': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: false }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } }),
      'effort max': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'max' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningFieldOptions: { reasoning_effort: ['low', 'high', 'max'] } }),
      'effort blank (Custom, nothing typed)': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: '' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' } }),
      'unified: toggle only, renamed key': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: false }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } }),
      'unified: effort only, top level': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'mid' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningFieldOptions: { reasoning_effort: ['low', 'mid', 'high'] } }),
      'unified: both, mixed placement': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true, reasoning_effort: 'high' }, reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking', reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs', reasoning_effort: 'top_level' } }),
      'unified: nothing switched on': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: {} }),
      'raw chat_template_kwargs': nv({ reasoningSchema: 'raw', reasoning: { __raw: { foo: 1 } }, reasoningFieldTransport: { __raw: 'chat_template_kwargs' } }),
      'raw top level': nv({ reasoningSchema: 'raw', reasoning: { __raw: { bar: { baz: 2 } } }, reasoningFieldTransport: { __raw: 'top_level' } }),
      'thinking locked always-on, effort still sent': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true, reasoning_effort: 'high' }, reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking', reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs', reasoning_effort: 'top_level' }, reasoningLocks: { thinking: 'always' } }),
      'effort fixed (never sent)': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'max' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningLocks: { effort: 'max' } }),
      'both locked': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true, reasoning_effort: 'max' }, reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true }, reasoningLocks: { thinking: 'always', effort: 'max' } }),
      'effort-only + off word, thinking ON': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'high' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningFieldOptions: { reasoning_effort: ['none', 'high', 'max'] }, reasoningOffValue: 'none', reasoningThinkingOff: false }),
      'effort-only + off word, thinking OFF': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { reasoning_effort: 'high' }, reasoningFieldEnabled: { reasoning_effort: true }, reasoningFieldKeys: { reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { reasoning_effort: 'top_level' }, reasoningFieldOptions: { reasoning_effort: ['none', 'high', 'max'] }, reasoningOffValue: 'none', reasoningThinkingOff: true }),
      'off word ignored when a real thinking toggle is active': nv({ reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true, reasoning_effort: 'high' }, reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true }, reasoningFieldKeys: { thinking_toggle: 'thinking', reasoning_effort: 'reasoning_effort' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs', reasoning_effort: 'top_level' }, reasoningOffValue: 'none', reasoningThinkingOff: true }),
      'no schema': nv({}),
    };
    for (const [name, hopShape] of Object.entries(shapes)) {
      setScenario(okReply);
      const rr = await tc(hopShape);
      check(`facts: "${name}" — the normalized record rebuilds exactly the body the live code sends`, rr.j.factsMatchLive === true || (name === 'no schema' && rr.j.sent === null), JSON.stringify({ sent: rr.j.sent, facts: rr.j.facts, same: rr.j.factsMatchLive }));
    }
    setScenario(okReply);
    tcx = await tc(shapes['toggle off']);
    check('facts: a plain thinking toggle is recorded as thinking=toggle with its wire key and placement', tcx.j.facts && tcx.j.facts.thinking && tcx.j.facts.thinking.key === 'enable_thinking' && tcx.j.facts.thinking.transport === 'chat_template_kwargs' && tcx.j.facts.thinking.value === false && tcx.j.facts.effort === null, JSON.stringify(tcx.j.facts));
    tcx = await tc(shapes['effort max']);
    check('facts: an effort select is recorded with the words the hop really accepts', tcx.j.facts && tcx.j.facts.effort && tcx.j.facts.effort.values.join() === 'low,high,max' && tcx.j.facts.effort.key === 'reasoning_effort' && tcx.j.facts.thinking === null, JSON.stringify(tcx.j.facts));
    const sentOf = async (shape) => { setScenario(okReply); const rr = await tc(shape); return rr.j; };
    let lk = await sentOf(shapes['thinking locked always-on, effort still sent']);
    check('locks: thinking "always on" is never sent, the effort still is, and facts say always_on', JSON.stringify(lk.sent) === '{"reasoning_effort":"high"}' && lk.facts.thinking.mode === 'always_on', JSON.stringify(lk));
    lk = await sentOf(shapes['effort fixed (never sent)']);
    check('locks: a fixed effort is never sent, and facts say fixed', lk.sent === null && lk.facts.effort.mode === 'fixed' && lk.facts.effort.value === 'max', JSON.stringify(lk));
    lk = await sentOf(shapes['both locked']);
    check('locks: with both locked nothing is sent', lk.sent === null, JSON.stringify(lk));
    lk = await sentOf(shapes['effort-only + off word, thinking ON']);
    check('off word: thinking ON sends the chosen effort and facts record a synthetic thinking switch', JSON.stringify(lk.sent) === '{"reasoning_effort":"high"}' && lk.facts.syntheticThinkingSwitch === true, JSON.stringify(lk));
    lk = await sentOf(shapes['effort-only + off word, thinking OFF']);
    check('off word: thinking OFF sends the off word as the effort', JSON.stringify(lk.sent) === '{"reasoning_effort":"none"}', JSON.stringify(lk));
    lk = await sentOf(shapes['off word ignored when a real thinking toggle is active']);
    check('off word: ignored when the hop has a real, usable thinking toggle', lk.sent && lk.sent.chat_template_kwargs && lk.sent.chat_template_kwargs.thinking === true && lk.sent.reasoning_effort === 'high', JSON.stringify(lk));
    setScenario(okReply);
    tcx = await tc({ ...shapes['toggle off'], reasoningUseDefault: true });
    check('use default: sends NO reasoning field at all, and says the provider decides', tcx.j.sent === null && lastBody().chat_template_kwargs === undefined && /use default/.test(tcx.j.message), JSON.stringify({ r: tcx.j, b: lastBody() }));
    setScenario(okReply);
    tcx = await tc({ ...shapes['toggle off'], reasoningUseDefault: false });
    check('use default: switching it back off uses the saved setting again, untouched', JSON.stringify(tcx.j.sent) === '{"chat_template_kwargs":{"enable_thinking":false}}', JSON.stringify(tcx.j.sent));
    tcx = await tc({ ...shapes['toggle off'], reasoningUseDefault: 'yes' });
    check('use default: only a real true switches it on (a stray string does not)', JSON.stringify(tcx.j.sent) === '{"chat_template_kwargs":{"enable_thinking":false}}', JSON.stringify(tcx.j.sent));
    // ══ Master facts: a compound model's hop takes its reasoning FACTS from the standalone provider+model ══
    const putModel = async (id, entry) => { const rr = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id, entry }) }); await rr.text(); return rr.ok; };
    const delModel = async (id) => { const rr = await fetch(BASE + '/admin/api/models/' + encodeURIComponent(id), { method: 'DELETE', headers: admin2 }); await rr.text(); };
    const sendTo = async (id) => { setScenario(okReply); const rr = await chat({ model: id, messages: [{ role: 'user', content: 'hi' }] }); await rr.text(); return { status: rr.status, body: lastBody() }; };
    const masterEntry = { model: 'x/inh', provider: 'nvidia', status: 'active', limitType: 'rate-limited', reasoningSchema: 'thinking-and-effort', reasoning: { thinking_toggle: true }, reasoningFieldEnabled: { thinking_toggle: true }, reasoningFieldKeys: { thinking_toggle: 'enable_thinking' }, reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs' } };
    const chainEntry = (hop0) => ({ model: 'x/inh', provider: 'nvidia', status: 'active', limitType: 'rate-limited', ...hop0, fallback: { model: 'glm-4.7-flash', provider: 'zai', status: 'active', limitType: 'rate-limited' } });
    check('master: scratch master + compound model added', await putModel('zz-inh-master', masterEntry) && await putModel('zz-inh-chain', chainEntry({ reasoning: { thinking_toggle: false } })));
    let sd = await sendTo('zz-inh-chain');
    check('master: a compound hop with no controls of its own takes the master\'s thinking control and keeps its OWN choice (false)', sd.status === 200 && sd.body.chat_template_kwargs && sd.body.chat_template_kwargs.enable_thinking === false, JSON.stringify(sd));
    sd = await sendTo('zz-inh-master');
    check('master: the standalone model itself still sends its own setting (true)', sd.body.chat_template_kwargs && sd.body.chat_template_kwargs.enable_thinking === true, JSON.stringify(sd));
    check('master: its own stale facts lose to the master (raw foo is not sent)', await putModel('zz-inh-chain', chainEntry({ reasoningSchema: 'raw', reasoning: { __raw: { foo: 1 } }, reasoningFieldTransport: { __raw: 'top_level' } })));
    sd = await sendTo('zz-inh-chain');
    check('master: master facts win over a hop\'s stale copy (thinking control sent, raw foo not)', sd.body.foo === undefined && sd.body.chat_template_kwargs && 'enable_thinking' in sd.body.chat_template_kwargs, JSON.stringify(sd));
    check('master: updating the master (thinking always on) is picked up by the compound hop at once', await putModel('zz-inh-master', { ...masterEntry, reasoningLocks: { thinking: 'always' } }));
    sd = await sendTo('zz-inh-chain');
    check('master: always-on thinking means the compound hop sends no thinking toggle either', sd.body.chat_template_kwargs === undefined, JSON.stringify(sd));
    await delModel('zz-inh-master');
    check('master: without a master the compound hop falls back to its own (stale) facts', await putModel('zz-inh-chain', chainEntry({ reasoningSchema: 'raw', reasoning: { __raw: { foo: 1 } }, reasoningFieldTransport: { __raw: 'top_level' } })));
    sd = await sendTo('zz-inh-chain');
    check('master: ...so raw foo is sent again', sd.body.foo === 1, JSON.stringify(sd));
    await delModel('zz-inh-chain');
    // a hop with locks but no schema: facts exist, nothing is sent
    setScenario(okReply);
    tcx = await tc(nv({ reasoningLocks: { thinking: 'always', effort: 'max' } }));
    check('locks need no schema: GLM-5.3-style hop (always on, effort fixed, nothing sent) is recorded as facts', tcx.j.sent === null && tcx.j.facts && tcx.j.facts.thinking.mode === 'always_on' && tcx.j.facts.effort.mode === 'fixed' && tcx.j.facts.effort.value === 'max', JSON.stringify(tcx.j));
    r = await fetch(BASE + '/admin/api/reasoning-vocab?words=medium,Medium,xhigh,mid,very_high,off,banana', { headers: admin2 }); j = await r.json();
    const vocabLv = Object.fromEntries((j.words || []).map(w => [w.word, w.level]));
    check('vocab: exact level names match (case-insensitive): "medium", "Medium", "xhigh"', vocabLv.medium === 'medium' && vocabLv.Medium === 'medium' && vocabLv.xhigh === 'xhigh', JSON.stringify(j.words));
    check('vocab: unified aliases collapse cleanly — "mid" -> medium, "very_high" -> xhigh, "off" -> none', vocabLv.mid === 'medium' && vocabLv.very_high === 'xhigh' && vocabLv.off === 'none', JSON.stringify(j.words));
    check('vocab: an unknown word is shown as typed (no level), not dropped or guessed', vocabLv.banana === null && j.words.find(w => w.word === 'banana').label === 'banana', JSON.stringify(j.words));
    r = await fetch(BASE + '/admin/api/reasoning-vocab', {}); check('vocab: needs the admin key', r.status === 401 || r.status === 403, String(r.status));
    // The reasoning hops you actually have in models.json: live body vs facts body
    const realHops = []; const walkH = (id, e) => { if (e && e.reasoningSchema) realHops.push([id, e]); if (e && e.fallback) walkH(id + '>fallback', e.fallback); };
    for (const [id, e] of Object.entries(JSON.parse(fs.readFileSync(path.join(ROOT, 'models.json'), 'utf8')))) walkH(id, e);
    check('facts: models.json really has reasoning hops to compare', realHops.length >= 2, String(realHops.length));
    for (const [id, e] of realHops) {
      setScenario(okReply);
      const rr = await tc({ provider: e.provider, model: e.model, reasoningSchema: e.reasoningSchema, reasoning: e.reasoning, reasoningFieldEnabled: e.reasoningFieldEnabled, reasoningFieldKeys: e.reasoningFieldKeys, reasoningFieldTransport: e.reasoningFieldTransport, reasoningFieldOptions: e.reasoningFieldOptions });
      check(`facts: your real hop "${id}" — facts body is identical to the live body`, rr.j.factsMatchLive === true && rr.j.sent !== null, JSON.stringify(rr.j.sent));
    }
    r = await fetch(BASE + '/admin/api/test-model/configured?provider=zai', { headers: admin2 }); j = await r.json();
    check('tester: "load my configured models" lists the Z.ai models from models.json', Array.isArray(j.models) && j.models.includes('glm-4.7-flash') && j.models.includes('glm-4.5-flash'), JSON.stringify(j));
    // proxy names AND provider slugs in the same box
    const resolve = async (provider, lines) => { const rr = await fetch(BASE + '/admin/api/test-model/resolve', { method: 'POST', headers: admin2, body: JSON.stringify({ provider, lines }) }); return { s: rr.status, j: await rr.json() }; };
    await addHop('zz-chain', { provider: 'nvidia', model: 'zz-a/model-a', fallback: { provider: 'zai', model: 'zz-model-b', status: 'deprecated' } });
    let rs = await resolve('zai', ['glm-4.7-flash']);
    check('tester names: a plain id is a provider slug on the selected provider', rs.j.targets?.length === 1 && rs.j.targets[0].provider === 'zai' && rs.j.targets[0].model === 'glm-4.7-flash' && rs.j.targets[0].via === null, JSON.stringify(rs.j));
    rs = await resolve('google', ['zz-chain']);
    check('tester names: one of YOUR model names expands to every hop of it, each on its own provider (selected provider ignored)', rs.j.targets?.length === 2 && rs.j.targets[0].provider === 'nvidia' && rs.j.targets[0].model === 'zz-a/model-a' && rs.j.targets[1].provider === 'zai' && rs.j.targets[1].model === 'zz-model-b' && rs.j.targets.every(x => x.via === 'zz-chain') && rs.j.targets[1].note === 'deprecated', JSON.stringify(rs.j));
    rs = await resolve('google', ['ZZ-CHAIN']);
    check('tester names: your own names match in any letter case', rs.j.targets?.length === 2, JSON.stringify(rs.j));
    await addHop('zz-slug', { provider: 'zai', model: 'zz-slug' });
    rs = await resolve('nvidia', ['zz-slug']);
    const viaName = rs.j.targets || [];
    rs = await resolve('nvidia', ['zai:zz-slug']);
    check('tester names: provider:id forces the provider\'s own id even when it is also one of your names', viaName.length === 1 && viaName[0].via === 'zz-slug' && viaName[0].provider === 'zai' && rs.j.targets?.length === 1 && rs.j.targets[0].provider === 'zai' && rs.j.targets[0].model === 'zz-slug' && rs.j.targets[0].via === null, JSON.stringify({ viaName, forced: rs.j }));
    rs = await resolve('literouter', ['glm-5.3-flash:free', 'nope:thing']);
    check('tester names: a colon that is not a provider prefix stays part of the slug (glm-5.3-flash:free, nope:thing)', rs.j.targets?.length === 2 && rs.j.targets[0].model === 'glm-5.3-flash:free' && rs.j.targets[1].model === 'nope:thing' && rs.j.targets.every(x => x.provider === 'literouter'), JSON.stringify(rs.j));
    rs = await resolve('zai', ['glm-4.7-flash', 'glm-4.7-flash', '', '  ']);
    check('tester names: duplicates and blank lines are dropped', rs.j.targets?.length === 1, JSON.stringify(rs.j));
    rs = await resolve('bogus', ['x']);
    check('tester names: an unknown provider is a 400', rs.s === 400);
    r = await fetch(BASE + '/admin/api/test-model/configured?provider=zai', { headers: admin2 }); j = await r.json();
    check('tester names: "Load my configured models" prefixes a slug that is also one of your names (zai:zz-slug) so it is read as the slug, and leaves normal ones plain', j.lines.includes('zai:zz-slug') && j.lines.includes('glm-4.7-flash') && j.models.includes('zz-slug'), JSON.stringify(j.lines));
    for (const id of ['zz-chain', 'zz-slug']) { r = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: admin2 }); await r.text(); }
    // ══ "API call" behind the update check: describe it, then send it and show the raw answer ══
    const rawCall = async (p, send, headers = admin2) => { const rr = await fetch(BASE + '/admin/api/sync/' + p + '/raw' + (send ? '?send=1' : ''), { headers }); return { s: rr.status, j: await rr.json() }; };
    let rw = await rawCall('zai', false);
    check('api call: describes the exact call (method, URL, a curl line with a PLACEHOLDER key) without sending anything', rw.j.method === 'GET' && rw.j.url === 'https://api.z.ai/api/paas/v4/models' && /Bearer YOUR_ZAI_API_KEY/.test(rw.j.curl) && rw.j.hasKey === true && rw.j.sent === undefined, JSON.stringify(rw.j));
    setScenario({ mode: 'nonstream', models: ['glm-5.2', 'glm-5.3'] });
    rw = await rawCall('zai', true);
    check('api call: ?send=1 makes the call and returns status, timing, model count, ids and the raw JSON', rw.j.sent === true && rw.j.ok === true && rw.j.status === 200 && rw.j.count === 2 && rw.j.ids.join() === 'glm-5.2,glm-5.3' && /"id": "glm-5.3"/.test(rw.j.raw) && typeof rw.j.ms === 'number', JSON.stringify(rw.j));
    check('api call: the real key is never in the answer (not in the curl line, not in the raw text)', !JSON.stringify(rw.j).includes('"z1"') && !/Bearer z1/.test(JSON.stringify(rw.j)), JSON.stringify(rw.j).slice(0, 300));
    check('api call: also says what Q-Proxy itself has from that provider, and what differs', Array.isArray(rw.j.qproxyModels) && rw.j.qproxyCount === rw.j.qproxyModels.length && Array.isArray(rw.j.listedNotInQproxy) && Array.isArray(rw.j.qproxyNotListed) && rw.j.listedNotInQproxy.every(i => !rw.j.qproxyModels.includes(i)) && rw.j.ids.every(i => rw.j.qproxyModels.includes(i) || rw.j.listedNotInQproxy.includes(i)), JSON.stringify(rw.j).slice(0, 400));
    setScenario({ mode: 'nonstream', modelsStatus: 401, modelsBody: { error: { message: 'Invalid API key' } } });
    rw = await rawCall('google', true);
    check('api call: a provider error comes back as ok:false with its status and its own message (still HTTP 200 from us, so the page can show it)', rw.s === 200 && rw.j.ok === false && rw.j.status === 401 && /Invalid API key/.test(rw.j.message) && /Invalid API key/.test(rw.j.raw), JSON.stringify(rw.j));
    setScenario({ mode: 'nonstream', models: ['deepseek-chat'] });
    rw = await rawCall('deepseek', false);
    check('api call: deepseek is now syncable by default (UNSYNCABLE_PROVIDERS is empty)', rw.s === 200, String(rw.s));
    rw = await rawCall('__proto__', false);
    check('api call: reserved provider name "__proto__" is rejected with 400', rw.s === 400, String(rw.s));
    rw = await rawCall('bogus-unknown-prov', false);
    check('api call: unknown arbitrary provider is rejected with 400 (does not route to NVIDIA)', rw.s === 400, String(rw.s));
    rw = await rawCall('zai', true, { 'Content-Type': 'application/json' });
    check('api call: needs the admin key', rw.s === 401 || rw.s === 403, String(rw.s));
    setScenario({ mode: 'nonstream', models: ['org/some-nim-model'] });
    r = await fetch(BASE + '/admin/api/sync/nvidia', { headers: admin2 }); j = await r.json();
    check('nvidia: free-only, so no free/paid grouping (everything stays "unknown")', Object.values(j.modelInfo || {}).every(v => v.tier === 'unknown') && !j.tierNotes, JSON.stringify(j.modelInfo));

    // ── regression: prototype model names rejected + whitespace preserved after </think> + 402/410/403 fallback + maxTokens isolation ──
    {
      r = await chat({ model: 'constructor', messages: [{ role: 'user', content: 'hi' }] });
      check('models: "constructor" returns 404 (null-prototype MODEL_MAPPING)', r.status === 404, String(r.status));
      await r.text();
      r = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'constructor', entry: { provider: 'nvidia', model: 'x/y' } }) });
      check('admin: reserved model id "constructor" is refused (400)', r.status === 400, String(r.status));
      await r.text();

      setScenario({
        mode: 'stream', endMode: 'end',
        chunks: [
          { id: 'ws', choices: [{ delta: { role: 'assistant', content: '<think>plan</think>   indented' }, finish_reason: null }] },
          { id: 'ws', choices: [{ delta: {}, finish_reason: 'stop' }] }, '[DONE]'
        ]
      });
      const wsRes = await readSSE(await chat({ model: 'gemma-4-31b-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
      check('stream: leading whitespace after </think> is preserved', wsRes.content === '   indented', JSON.stringify(wsRes.content));

      await addHop('zz-maxtok-fb', {
        provider: 'nvidia', model: 'nv/big', maxTokens: 262144, limitType: 'rate-limited', retryAsUnlimited: false,
        fallback: { provider: 'google', model: 'gemma-4-31b-it', status: 'active', limitType: 'rate-limited' }
      });
      setScenario({ mode: 'upstream-error', status: 410, body: 'gone' });
      const fb410 = await timedChat('zz-maxtok-fb', 4000);
      check('fallback: unpatterned 410 triggers fallback to next hop', Array.isArray(fb410.j?.attempts) && fb410.j.attempts.length === 2 && /NOT_FOUND/.test(fb410.j.attempts[0].reason), JSON.stringify(fb410.j?.attempts));
      setScenario({ mode: 'upstream-error', status: 402, body: 'Payment Required' });
      const fb402 = await timedChat('zz-maxtok-fb', 4000);
      check('fallback: unpatterned 402 triggers fallback to next hop', Array.isArray(fb402.j?.attempts) && fb402.j.attempts.length === 2 && fb402.j.attempts[0].reason === 'QUOTA', JSON.stringify(fb402.j?.attempts));
      const lastBodyFb = JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
      check('maxTokens: hop 0 maxTokens (262144) does not bleed into hop 1', lastBodyFb.max_tokens === 32768, JSON.stringify(lastBodyFb.max_tokens));
      // Regression: reserved keys rejected in reasoning-schemas and defaults
      const rsc = await fetch(BASE + '/admin/api/reasoning-schemas', { method: 'POST', headers: admin2, body: JSON.stringify({ id: 'constructor', schema: { transport: 'top_level', fields: {} } }) });
      check('security: reserved schema id "constructor" rejected (400)', rsc.status === 400, String(rsc.status));
      await rsc.text();
      const rd = await fetch(BASE + '/admin/api/defaults', { method: 'PUT', headers: admin2, body: JSON.stringify({ providers: { constructor: { rpm: 1 } }, global: { resetBump: { enabled: true, sleepStartHour: 1, sleepEndHour: 8 } } }) });
      check('security: reserved provider "constructor" in defaults rejected (400)', rd.status === 400, String(rd.status));
      await rd.text();
      r = await fetch(BASE + '/admin/api/models/zz-maxtok-fb', { method: 'DELETE', headers: admin2 }); await r.text();
    }

    // ── /health after a cycle-free run (cycle guard smoke) ────────────
    r = await fetch(BASE + '/health');
    check('/health still healthy at end', r.ok, String(r.status));
    // ── requests/min gate: a try the provider would refuse is held back, not spent (own server, 1.5s window, cap of 2) ──
    {
      setScenario({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } });
      const env4 = { ...process.env, MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv', QP_NO_CATALOG_WATCH: '1', QP_RPM_WINDOW_MS: '1500', PORT: String(PORT + 3), MOCK_FILE: SCEN };
      const child4 = spawn(process.execPath, ['-r', mockHook, 'server.js'], { cwd: WORK, env: { ...env4, NODE_PATH: nmPath }, stdio: ['ignore', 'pipe', 'pipe'] });
      let log4 = ''; child4.stdout.on('data', d => { log4 += d; }); child4.stderr.on('data', d => { log4 += d; });
      const exited4 = new Promise(resolve => child4.on('exit', resolve));
      const B4 = `http://127.0.0.1:${PORT + 3}`;
      let up4 = false;
      for (let i = 0; i < 50 && !up4; i++) { try { const hr = await fetch(B4 + '/health'); up4 = hr.ok; await hr.text(); } catch (_) {} if (!up4) await sleep(200); }
      check('rpm gate: second server booted', up4);
      if (up4) {
        const adm4 = { 'X-Admin-Key': 'adminkey', 'Content-Type': 'application/json' };
        let rr = await fetch(B4 + '/admin/api/defaults', { method: 'PUT', headers: adm4, body: JSON.stringify({ providers: { nvidia: { rpm: 2 } } }) }); await rr.text();
        const timed = async () => { const t0 = Date.now(); const x = await fetch(B4 + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] }) }); await x.text(); return { s: x.status, ms: Date.now() - t0 }; };
        const a1 = await timed(), a2 = await timed(), a3 = await timed();
        check('rpm gate: the first two requests (cap 2/min) go straight out', a1.s === 200 && a2.s === 200 && a1.ms < 700 && a2.ms < 700, JSON.stringify([a1, a2]));
        check('rpm gate: the third is held until the window opens, then succeeds (no refused try spent)', a3.s === 200 && a3.ms >= 900, JSON.stringify(a3));
        check('rpm gate: the hold is logged as [rpm]', /\[rpm\] nvidia\/google\/gemma-4-31b-it — 2 requests\/min already used/.test(log4), log4.slice(-500));
        rr = await fetch(B4 + '/admin/api/defaults', { method: 'PUT', headers: adm4, body: JSON.stringify({ providers: {}, global: {} }) }); await rr.text();
      }
      child4.kill(); await Promise.race([exited4, sleep(3000)]);
    }

    // ── custom bundle invariant: always keep a standalone entry per bundled hop; sync flags bundle-only hops ──
    {
      const bRes = await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({
          id: 'zz-solo-bundle',
          entry: {
            custom: true, provider: 'crowllm', model: 'zz-bundle-hop-a:free', status: 'active', poolType: 'renewable',
            fallback: { provider: 'crowllm', model: 'zz-bundle-hop-b:free', status: 'active', poolType: 'renewable', maxTokens: 16000 }
          }
        })
      });
      const bj = await bRes.json();
      const createdIds = (bj.createdStandalone || []).map(c => c.id).sort();
      check('bundle solo: saving a custom bundle auto-creates standalone entries for missing hops',
        bRes.ok && createdIds.join(',') === 'zz-bundle-hop-a-free-cr,zz-bundle-hop-b-free-cr', JSON.stringify(bj));
      // Remove one standalone entry while keeping it inside the bundle -> sync must offer it again as bundledOnly
      await (await fetch(BASE + '/admin/api/models/zz-bundle-hop-b-free-cr', { method: 'DELETE', headers: admin2 })).text();
      setScenario({ mode: 'nonstream', models: ['zz-bundle-hop-a:free', 'zz-bundle-hop-b:free'] });
      const sy = await (await fetch(BASE + '/admin/api/sync/crowllm', { headers: admin2 })).json();
      check('bundle solo: a hop present only inside a bundle is still offered in newlyAvailable and tagged bundledOnly',
        (sy.newlyAvailable || []).includes('zz-bundle-hop-b:free') && (sy.bundledOnly || []).includes('zz-bundle-hop-b:free') &&
        !(sy.newlyAvailable || []).includes('zz-bundle-hop-a:free') && (sy.linked || []).includes('zz-bundle-hop-a:free'),
        JSON.stringify({ newly: sy.newlyAvailable, bundledOnly: sy.bundledOnly, linked: sy.linked }));
      setScenario({ mode: 'nonstream', models: ['zz-bundle-hop-a:free'] });
      const sy2 = await (await fetch(BASE + '/admin/api/sync/crowllm', { headers: admin2 })).json();
      check('bundle solo: noLongerListed still catches dropped hops inside a bundle',
        (sy2.noLongerListed || []).includes('zz-bundle-hop-b:free'), JSON.stringify(sy2.noLongerListed));
      await (await fetch(BASE + '/admin/api/models/zz-solo-bundle', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/zz-bundle-hop-a-free-cr', { method: 'DELETE', headers: admin2 })).text();
    }

    // ── Phase 1: image token estimates + stream_options.include_usage + tokenCalibration ──
    {
      await addHop('zz-p1-g', { provider: 'google', model: 'zz-p1-img', tpm: 1500, rpm: 30, rpd: 100 });
      setScenario(okReply);
      // Tiny text + 1 image (Google image estimate = 1112 + overhead > 0; 2 images = 2224 > 1500 TPM -> blocked!)
      const twoImg = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
      const imgBlock = await chat({ model: 'zz-p1-g', messages: twoImg });
      const imgBody = await imgBlock.text();
      check('phase1: image_url parts count toward Google TPM (2 images = 2,229 > 1,500 -> blocked)', imgBlock.status === 503 && /2,229 input tokens/.test(imgBody), imgBody.slice(0, 220));
      setScenario({ mode: 'stream', chunks: ['hi'] });
      await (await chat({ model: 'zz-p1-g', stream: true, messages: [{ role: 'user', content: 'hi' }] })).text();
      check('phase1: Google stream requests include stream_options.include_usage', sentBody().stream_options?.include_usage === true, JSON.stringify(sentBody().stream_options));
      const ur = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
      check('phase1: /admin/api/usage exposes tokenCalibration map', ur.tokenCalibration && typeof ur.tokenCalibration === 'object', JSON.stringify(Object.keys(ur)));
      await (await fetch(BASE + '/admin/api/models/zz-p1-g', { method: 'DELETE', headers: admin2 })).text();
    }

    // ── Phase 2: worker-pool admission, exclude list, image filtering & AMD budgeted tier ──
    {
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({
          id: 'zz-pool-test',
          entry: {
            custom: true, strategy: 'pool', provider: 'google', model: 'zz-pool-txt', status: 'active', poolType: 'renewable',
            rpm: 15, tpm: 16000, rpd: 500,
            fallback: { provider: 'zai', model: 'zz-pool-vis', status: 'active', poolType: 'unlimited', maxConcurrent: 1, info: { input: ['text', 'image'] } }
          }
        })
      })).text();
      const pr = await (await fetch(BASE + '/admin/api/pool', { headers: admin2 })).json();
      const wpRows = pr.pools?.['zz-pool-test'] || [];
      check('phase2: /admin/api/pool returns live rows + config + expiringStandalone',
        wpRows.length === 2 && pr.config && Array.isArray(pr.expiringStandalone), JSON.stringify({ len: wpRows.length, cfg: pr.config }));
      const exRes = await (await fetch(BASE + '/admin/api/pool/exclude', {
        method: 'POST', headers: admin2, body: JSON.stringify({ key: 'google|zz-pool-txt', excluded: true })
      })).json();
      const pr2 = await (await fetch(BASE + '/admin/api/pool', { headers: admin2 })).json();
      const rowEx = (pr2.pools?.['zz-pool-test'] || []).find(x => x.key === 'google|zz-pool-txt');
      check('phase2: excluding a hop via /admin/api/pool/exclude marks it excluded in live preview',
        exRes.ok && rowEx && rowEx.excluded === true && rowEx.admitted === false, JSON.stringify(rowEx));
      await (await fetch(BASE + '/admin/api/pool/exclude', {
        method: 'POST', headers: admin2, body: JSON.stringify({ key: 'google|zz-pool-txt', excluded: false })
      })).text();
      await (await fetch(BASE + '/admin/api/models/zz-pool-test', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/zz-pool-txt-g', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/zz-pool-vis-z', { method: 'DELETE', headers: admin2 })).text();

      // Huge-RPD / TPM-bound paceable hops (e.g. Google Gemma 14,400 RPD / 16K TPM) must NOT appear in expiringStandalone
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({
          id: 'zz-gemma-paceable',
          entry: { provider: 'google', model: 'gemma-4-test-it', status: 'active', poolType: 'renewable', rpm: 30, tpm: 16000, rpd: 14400 }
        })
      })).text();
      const prG = await (await fetch(BASE + '/admin/api/pool', { headers: admin2 })).json();
      check('reset-bump: huge-RPD paceable Google Gemma hop is excluded from expiringStandalone',
        Array.isArray(prG.expiringStandalone) && !prG.expiringStandalone.some(x => x.id === 'zz-gemma-paceable'),
        JSON.stringify(prG.expiringStandalone));
      const uRes = await (await fetch(BASE + '/admin/api/usage', { headers: admin2 })).json();
      const orGo = uRes.providerResets?.openrouter?.go;
      check('reset-bump: /admin/api/usage includes OpenRouter "use without fear" goAt timestamp',
        Boolean(orGo && orGo.enabled && orGo.goAt && Number.isFinite(Date.parse(orGo.goAt)) && orGo.windowMin >= 60 && orGo.cap > 0),
        JSON.stringify(orGo));

      // Gemma must also NOT get expiring=true inside computePoolDecision()
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({
          id: 'zz-gemma-pool',
          entry: { custom: true, strategy: 'pool', provider: 'google', model: 'gemma-4-test-it', status: 'active', poolType: 'renewable', rpm: 30, tpm: 16000, rpd: 14400 }
        })
      })).text();
      const prGP = await (await fetch(BASE + '/admin/api/pool', { headers: admin2 })).json();
      const gRow = (prGP.pools?.['zz-gemma-pool'] || [])[0];
      check('pools: Gemma 14,400 RPD does NOT get fake expiring/urgency boost inside computePoolDecision',
        Boolean(gRow && gRow.expiring === false && gRow.burnUrgency === 0),
        JSON.stringify(gRow));
      await (await fetch(BASE + '/admin/api/models/zz-gemma-pool', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/zz-gemma-paceable', { method: 'DELETE', headers: admin2 })).text();
    }

    // ── Auto-probe onboarding, Google PDF file->image_url translation & media pools ──
    {
      const prb = await (await fetch(BASE + '/admin/api/probes', { headers: admin2 })).json();
      check('auto-probe: fixtures are loaded and ready', prb.fixturesReady === true, JSON.stringify(prb));

      // Repo models.json carries the 4 curated media pools
      const repoModels = JSON.parse(fs.readFileSync(path.join(ROOT, 'models.json'), 'utf8'));
      check('pools: repo models.json has ocr-pool / pdf-pool / audio-pool / video-pool with strategy "pool"',
        ['ocr-pool', 'pdf-pool', 'audio-pool', 'video-pool'].every(k => repoModels[k]?.strategy === 'pool' && Array.isArray(repoModels[k]?.poolModalities)),
        JSON.stringify(['ocr-pool', 'pdf-pool', 'audio-pool', 'video-pool'].map(k => ({ k, s: repoModels[k]?.strategy }))));

      // Create an isolated ocr-pool for live endpoint tests (verifies standalone info.input inheritance + auto-join)
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({ id: 'ocr-pool', autoProbe: false, entry: { custom: true, strategy: 'pool', poolModalities: ['image'], provider: 'zai', model: 'glm-4.6v-flash', status: 'active', poolType: 'unlimited', maxConcurrent: 1, info: { input: ['text', 'image'], output: ['text'], tools: false } } })
      })).text();
      const pInfo = await (await fetch(BASE + '/admin/api/pool', { headers: admin2 })).json();
      check('pools: /admin/api/pool exposes poolMeta + modalities for task pools',
        Boolean(pInfo.poolMeta?.['ocr-pool'] && (pInfo.poolMeta['ocr-pool'].modalities || []).includes('image')),
        JSON.stringify(pInfo.poolMeta));

      // Google file -> image_url translation on PDF request
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({ id: 'zz-gpdf', autoProbe: false, entry: { provider: 'google', model: 'gemini-pdf-test', status: 'active', poolType: 'renewable', rpm: 15, tpm: 250000, rpd: 500, info: { input: ['text', 'pdf'] } } })
      })).text();
      setScenario({ mode: 'nonstream', status: 200, json: { id: 'p1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } });
      await (await chat({ model: 'zz-gpdf', messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, { type: 'file', file: { filename: 'doc.pdf', file_data: 'data:application/pdf;base64,JVBERi0x' } }] }] })).text();
      const gpdfBody = JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8'));
      const gPart = gpdfBody.messages?.[0]?.content?.[1];
      check('google pdf: file part is translated to image_url data URI for Google',
        gPart && gPart.type === 'image_url' && String(gPart.image_url?.url || '').startsWith('data:application/pdf;base64,'),
        JSON.stringify(gPart));
      await (await fetch(BASE + '/admin/api/models/zz-gpdf', { method: 'DELETE', headers: admin2 })).text();

      // Manual probe on a standalone model updates info.input and auto-joins ocr-pool
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({ id: 'zz-new-ocr', autoProbe: false, entry: { provider: 'groq', model: 'zz-new-ocr-m', status: 'active', poolType: 'renewable' } })
      })).text();
      setScenario({
        mode: 'nonstream', status: 200,
        json: { id: 'o1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'INV-4829 | Total: $1,234.56 | 0O1Il | Alpha-Beta\nRef QX-77/B; Date 2027-01-02; Code #A9-z' }, finish_reason: 'stop' }] }
      });
      await (await fetch(BASE + '/admin/api/models/zz-new-ocr/probe', { method: 'POST', headers: admin2, body: JSON.stringify({ modalities: ['image'] }) })).text();
      let doneSt = null;
      for (let i = 0; i < 30; i++) {
        await sleep(150);
        const ps = await (await fetch(BASE + '/admin/api/probes', { headers: admin2 })).json();
        if (ps.probes?.['zz-new-ocr']?.state === 'done') { doneSt = ps.probes['zz-new-ocr']; break; }
      }
      const mAfter = await (await fetch(BASE + '/admin/api/models', { headers: admin2 })).json();
      const ocrEntry = mAfter.models?.['ocr-pool'];
      let foundInOcr = false;
      for (let h = ocrEntry; h; h = h.fallback) if (h.provider === 'groq' && h.model === 'zz-new-ocr-m') foundInOcr = true;
      check('auto-probe: spotless OCR probe saves image tag + ocrQuality and auto-joins ocr-pool',
        Boolean(doneSt && doneSt.results?.image?.verdict === 'pass' && mAfter.models?.['zz-new-ocr']?.info?.ocrQuality === 'spotless' && foundInOcr),
        JSON.stringify({ doneSt, info: mAfter.models?.['zz-new-ocr']?.info, foundInOcr }));
      await (await fetch(BASE + '/admin/api/models/zz-new-ocr', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/ocr-pool', { method: 'DELETE', headers: admin2 })).text();
    }

    // ── Custom OpenAI-compatible providers (providers.json) & fail-closed routing ──
    {
      const lastCall2 = () => JSON.parse(fs.readFileSync(SCEN + '.lastcall', 'utf8'));
      const okR = { mode: 'nonstream', status: 200, body: { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] } };

      // 1. Unknown provider in models.json must fail closed (400), never silently route to NVIDIA NIM
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({ id: 'zz-unknown-prov', entry: { model: 'llama3', provider: 'ollama', status: 'active' } })
      })).text();
      setScenario(okR);
      if (fs.existsSync(SCEN + '.lastcall')) fs.unlinkSync(SCEN + '.lastcall');
      const ur = await chat({ model: 'zz-unknown-prov', messages: [{ role: 'user', content: 'hi' }] });
      const urBody = await ur.text();
      check('custom providers: unknown provider "ollama" fails closed (400) without calling NVIDIA NIM',
        ur.status === 400 && !fs.existsSync(SCEN + '.lastcall') && /no silent fallback/i.test(urBody),
        JSON.stringify({ status: ur.status, body: urBody.slice(0, 200), called: fs.existsSync(SCEN + '.lastcall') }));
      await (await fetch(BASE + '/admin/api/models/zz-unknown-prov', { method: 'DELETE', headers: admin2 })).text();

      // 2. Built-in collision and bad config validation
      const ov = await fetch(BASE + '/admin/api/providers/nvidia', {
        method: 'PUT', headers: admin2, body: JSON.stringify({ baseUrl: 'https://evil.example/v1', requireKey: false })
      });
      await ov.text();
      check('custom providers: cannot overwrite built-in provider id (409)', ov.status === 409, String(ov.status));

      const rawKey = await fetch(BASE + '/admin/api/providers/zz-badkey', {
        method: 'PUT', headers: admin2, body: JSON.stringify({ baseUrl: 'https://example.com/v1', apiKeyEnv: 'sk-123456', requireKey: true })
      });
      await rawKey.text();
      check('custom providers: rejects raw API key in apiKeyEnv (400)', rawKey.status === 400, String(rawKey.status));

      const badUrl = await fetch(BASE + '/admin/api/providers/zz-badurl', {
        method: 'PUT', headers: admin2, body: JSON.stringify({ baseUrl: 'https://user:pass@example.com/v1', requireKey: false })
      });
      await badUrl.text();
      check('custom providers: rejects URL with embedded credentials (400)', badUrl.status === 400, String(badUrl.status));

      // 3. Keyless custom provider: CRUD + defaults + sync + chat with no Authorization header
      const addCp = await fetch(BASE + '/admin/api/providers/zz-local', {
        method: 'PUT', headers: admin2,
        body: JSON.stringify({ label: 'Local Test', baseUrl: 'https://local.example/v1/', requireKey: false, suffix: 'loc', syncable: true, enabled: true })
      });
      const addCpJ = await addCp.json();
      check('custom providers: saves keyless custom provider and strips trailing slash',
        addCp.status === 200 && addCpJ.ok && addCpJ.provider.baseUrl === 'https://local.example/v1' && addCpJ.custom.some(c => c.id === 'zz-local'),
        JSON.stringify(addCpJ).slice(0, 300));

      const defsJ = await (await fetch(BASE + '/admin/api/defaults', { headers: admin2 })).json();
      check('custom providers: appears in /admin/api/defaults', Array.isArray(defsJ.providers) && defsJ.providers.includes('zz-local'), JSON.stringify(defsJ.providers));

      setScenario({ mode: 'nonstream', models: ['local-model-a', 'local-model-b'] });
      const syncCp = await (await fetch(BASE + '/admin/api/sync/zz-local', { headers: admin2 })).json();
      const syncCall = lastCall2();
      check('custom providers: sync hits custom /models without Authorization header',
        syncCall.url === 'https://local.example/v1/models' && !syncCall.auth && syncCp.liveCount === 2,
        JSON.stringify({ syncCall, liveCount: syncCp.liveCount }));

      const saCp = await (await fetch(BASE + '/admin/api/sync/zz-local/add', {
        method: 'POST', headers: admin2, body: JSON.stringify({ model: 'local-model-a' })
      })).json();
      check('custom providers: sync-add uses custom suffix', saCp.ok && saCp.id === 'local-model-a-loc', JSON.stringify(saCp).slice(0, 200));

      setScenario(okR);
      const chatCp = await chat({ model: 'local-model-a-loc', messages: [{ role: 'user', content: 'hi' }] });
      await chatCp.text();
      const chatCall = lastCall2();
      check('custom providers: chat routes to custom baseUrl without Authorization header',
        chatCp.status === 200 && chatCall.url === 'https://local.example/v1/chat/completions' && !chatCall.auth,
        JSON.stringify({ status: chatCp.status, chatCall }));

      // 4. Delete guard while referenced
      const delRef = await fetch(BASE + '/admin/api/providers/zz-local', { method: 'DELETE', headers: admin2 });
      await delRef.text();
      check('custom providers: deleting while referenced returns 409', delRef.status === 409, String(delRef.status));

      // 5. Keyed custom provider with missing env var fails closed (503) without sending request
      await (await fetch(BASE + '/admin/api/providers/zz-keyed', {
        method: 'PUT', headers: admin2,
        body: JSON.stringify({ label: 'Keyed Missing', baseUrl: 'https://keyed.example/v1', apiKeyEnv: 'ZZ_MISSING_TEST_KEY', requireKey: true })
      })).text();
      await (await fetch(BASE + '/admin/api/models', {
        method: 'POST', headers: admin2,
        body: JSON.stringify({ id: 'zz-keyed-m', entry: { model: 'm1', provider: 'zz-keyed', status: 'active' } })
      })).text();
      if (fs.existsSync(SCEN + '.lastcall')) fs.unlinkSync(SCEN + '.lastcall');
      const kRes = await chat({ model: 'zz-keyed-m', messages: [{ role: 'user', content: 'hi' }] });
      const kBody = await kRes.text();
      check('custom providers: missing env key fails closed (503) without calling upstream',
        kRes.status === 503 && !fs.existsSync(SCEN + '.lastcall') && /ZZ_MISSING_TEST_KEY/.test(kBody),
        JSON.stringify({ status: kRes.status, body: kBody.slice(0, 200), called: fs.existsSync(SCEN + '.lastcall') }));

      // Cleanup
      await (await fetch(BASE + '/admin/api/models/zz-keyed-m', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/providers/zz-keyed', { method: 'DELETE', headers: admin2 })).text();
      await (await fetch(BASE + '/admin/api/models/local-model-a-loc', { method: 'DELETE', headers: admin2 })).text();
      const delOk = await fetch(BASE + '/admin/api/providers/zz-local', { method: 'DELETE', headers: admin2 });
      await delOk.text();
      check('custom providers: delete succeeds after removing referencing model', delOk.status === 200, String(delOk.status));
    }

    // ── Locked aliases (aliasOf + lockedParams + stripClientReasoning) ──
    {
      const adminA = { 'Content-Type': 'application/json', 'X-Admin-Key': 'adminkey' };
      const postA = (body) => fetch(BASE + '/admin/api/models', { method: 'POST', headers: adminA, body: JSON.stringify(body) });

      // Missing target rejected (400)
      const missRes = await postA({ id: 'zz-alias-miss', entry: { aliasOf: 'does-not-exist-xyz' } });
      await missRes.text();
      check('aliases: missing target rejected (400)', missRes.status === 400, String(missRes.status));

      // Self-cycle rejected (400)
      const cycRes = await postA({ id: 'zz-alias-self', entry: { aliasOf: 'zz-alias-self' } });
      await cycRes.text();
      check('aliases: self-cycle rejected (400)', cycRes.status === 400, String(cycRes.status));

      // Invalid lockedParams rejected (400)
      const badLpRes = await postA({ id: 'zz-alias-badlp', entry: { aliasOf: 'gemma-4-31b-nv', lockedParams: { temperature: 9 } } });
      await badLpRes.text();
      check('aliases: invalid lockedParams rejected (400)', badLpRes.status === 400, String(badLpRes.status));

      // Create locked target base + alias with thinking ON, effort high, max_tokens floor 16000, temp 0.25
      const baseAdd = await postA({
        id: 'zz-alias-base',
        entry: {
          model: 'test/alias-base',
          provider: 'nvidia',
          status: 'active',
          poolType: 'unlimited',
          info: { context: 128000, maxOutput: 32000, input: ['text', 'image'], output: ['text'], tools: true, reasoning: true },
          reasoningSchema: 'thinking-and-effort',
          reasoning: { thinking_toggle: false, reasoning_effort: 'low' },
          reasoningFieldEnabled: { thinking_toggle: true, reasoning_effort: true },
          reasoningFieldKeys: { thinking_toggle: 'enable_thinking', reasoning_effort: 'reasoning_effort' },
          reasoningFieldTransport: { thinking_toggle: 'chat_template_kwargs', reasoning_effort: 'chat_template_kwargs' },
          reasoningFieldOptions: { reasoning_effort: ['low', 'medium', 'high'] },
        }
      });
      await baseAdd.text();
      check('aliases: base model created', baseAdd.status === 200, String(baseAdd.status));

      const alAdd = await postA({
        id: 'zz-alias-think',
        entry: {
          aliasOf: 'zz-alias-base',
          lockedParams: { thinking: true, effort: 'high', max_tokens: 16000, max_tokensMode: 'floor', temperature: 0.25 },
          stripClientReasoning: true,
        }
      });
      const alJson = await alAdd.json();
      check('aliases: locked alias created without auto-probe', alAdd.status === 200 && alJson.autoProbeQueued === false, JSON.stringify({ s: alAdd.status, p: alJson.autoProbeQueued }));

      // Mutual cycle A -> B -> A rejected (400)
      const alB = await postA({ id: 'zz-alias-chain', entry: { aliasOf: 'zz-alias-think', lockedParams: { max_tokens: 4096, max_tokensMode: 'lock' } } });
      await alB.text();
      check('aliases: chained alias created', alB.status === 200, String(alB.status));
      const mutCyc = await postA({ id: 'zz-alias-think', entry: { aliasOf: 'zz-alias-chain' } });
      await mutCyc.text();
      check('aliases: mutual cycle rejected (400)', mutCyc.status === 400, String(mutCyc.status));

      // Deleting target referenced by alias is blocked (409)
      const delBlock = await fetch(BASE + '/admin/api/models/zz-alias-base', { method: 'DELETE', headers: adminA });
      await delBlock.text();
      check('aliases: deleting referenced target blocked (409)', delBlock.status === 409, String(delBlock.status));

      // /opencode.json inherits modalities/context/reasoning from target
      const ocRes = await fetch(BASE + '/opencode.json', { headers: { Authorization: 'Bearer testkey' } });
      const oc = await ocRes.json();
      const ocAlias = oc?.provider?.['q-proxy']?.models?.['zz-alias-think'];
      check('aliases: /opencode.json inherits context, modalities, and reasoning',
        Boolean(ocAlias && ocAlias.limit?.context === 128000 && ocAlias.modalities?.input?.includes('image') && ocAlias.reasoning === true),
        JSON.stringify(ocAlias));

      // Chat call enforces lockedParams and strips client reasoning overrides
      setScenario({ rules: [{ match: 'alias-base', json: { id: 'ok1', choices: [{ message: { role: 'assistant', content: 'alias-ok' }, finish_reason: 'stop' }] } }] });
      if (fs.existsSync(SCEN + '.lastbody')) fs.unlinkSync(SCEN + '.lastbody');
      const rFloor = await chat({
        model: 'zz-alias-think',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 512,
        temperature: 1.5,
        reasoning_effort: 'low',
        enable_thinking: false,
        chat_template_kwargs: { enable_thinking: false, reasoning_effort: 'low' },
      });
      await rFloor.text();
      const b1 = fs.existsSync(SCEN + '.lastbody') ? JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8')) : {};
      check('aliases: enforces thinking ON, effort high, temp 0.25, max_tokens floor, strips client overrides',
        rFloor.status === 200
        && b1.chat_template_kwargs?.enable_thinking === true
        && b1.chat_template_kwargs?.reasoning_effort === 'high'
        && b1.reasoning_effort === undefined
        && b1.enable_thinking === undefined
        && b1.temperature === 0.25
        && b1.max_tokens === 16000,
        JSON.stringify(b1));

      // max_tokensMode = 'lock' forces exact value even when client requests more
      if (fs.existsSync(SCEN + '.lastbody')) fs.unlinkSync(SCEN + '.lastbody');
      const rLock = await chat({ model: 'zz-alias-chain', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64000 });
      await rLock.text();
      const b2 = fs.existsSync(SCEN + '.lastbody') ? JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8')) : {};
      check('aliases: max_tokensMode=lock overrides larger client max_tokens',
        rLock.status === 200 && b2.max_tokens === 4096 && b2.chat_template_kwargs?.reasoning_effort === 'high',
        JSON.stringify(b2));

      // thinking: false overrides reasoning in /opencode.json
      const alOff = await postA({ id: 'zz-alias-off', entry: { aliasOf: 'zz-alias-base', lockedParams: { thinking: false }, stripClientReasoning: false } });
      await alOff.text();
      const ocOff = await (await fetch(BASE + '/opencode.json', { headers: { Authorization: 'Bearer testkey' } })).json();
      check('aliases: thinking:false sets reasoning=false in /opencode.json',
        ocOff?.provider?.['q-proxy']?.models?.['zz-alias-off']?.reasoning === false,
        JSON.stringify(ocOff?.provider?.['q-proxy']?.models?.['zz-alias-off']));

      // stripClientReasoning: false lets unlocked client effort pass through while keeping thinking:false lock
      if (fs.existsSync(SCEN + '.lastbody')) fs.unlinkSync(SCEN + '.lastbody');
      const rPass = await chat({ model: 'zz-alias-off', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'medium' });
      await rPass.text();
      const b3 = fs.existsSync(SCEN + '.lastbody') ? JSON.parse(fs.readFileSync(SCEN + '.lastbody', 'utf8')) : {};
      check('aliases: stripClientReasoning=false passes unlocked param while keeping locked thinking=false',
        rPass.status === 200 && b3.chat_template_kwargs?.enable_thinking === false && b3.reasoning_effort === 'medium',
        JSON.stringify(b3));

      // Cleanup in leaf-first order
      await (await fetch(BASE + '/admin/api/models/zz-alias-off', { method: 'DELETE', headers: adminA })).text();
      await (await fetch(BASE + '/admin/api/models/zz-alias-chain', { method: 'DELETE', headers: adminA })).text();
      await (await fetch(BASE + '/admin/api/models/zz-alias-think', { method: 'DELETE', headers: adminA })).text();
      const delBaseOk = await fetch(BASE + '/admin/api/models/zz-alias-base', { method: 'DELETE', headers: adminA });
      await delBaseOk.text();
      check('aliases: target deletes cleanly after removing referencing aliases', delBaseOk.status === 200, String(delBaseOk.status));
    }

    // ── chat-route lockout + /budget (kept last: the lockout blocks this IP's chat calls) ──
    r = await fetch(BASE + '/budget'); await r.text();
    check('/budget needs the admin key', r.status === 401, String(r.status));
    r = await fetch(BASE + '/budget', { headers: { 'X-Admin-Key': 'adminkey' } }); await r.text();
    check('/budget works with the admin key', r.ok, String(r.status));
    let lastS = 0;
    for (let i = 0; i < 6; i++) { r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] }, 'nope' + i); await r.text(); lastS = r.status; }
    check('chat: repeated wrong keys get locked out (429)', lastS === 429, 'got ' + lastS);
    r = await chat({ model: 'gemma-4-31b-nv', messages: [{ role: 'user', content: 'hi' }] }, 'testkey'); await r.text();
    check('chat: the lockout also blocks that IP\'s valid key until it expires', r.status === 429, 'got ' + r.status);
  } finally {
    child.kill();
    await Promise.race([exited, sleep(3000)]);
    // ══ "Most used" survives a restart: the shutdown flush writes the per-model counts, a fresh boot reads them back ══
    try {
      const snap = JSON.parse(fs.readFileSync(usagePath, 'utf8'));
      const rows = Object.values(snap.providerUsage || {});
      check('usage counts: the shutdown flush saved the per-model counts to usage-state.json', rows.length > 0 && rows.some(u => u.count > 0), JSON.stringify(Object.keys(snap)));
      const top = rows.slice().sort((x, y) => y.count - x.count)[0];
      const child3 = spawn(process.execPath, ['-r', mockHook, 'server.js'], { cwd: WORK, env: { ...process.env, NODE_PATH: nmPath, MY_KEY: 'testkey', ADMIN_KEY: 'adminkey', NIM_API_KEY: 'nv', GOOGLE_KEY_1: 'g1', LITEROUTER_KEY_1: 'lr1', OPENROUTER_KEY_1: 'or1', ZAI_API_KEY: 'z1', QP_NO_CATALOG_WATCH: '1', PORT: String(PORT + 2), MOCK_FILE: SCEN }, stdio: ['ignore', 'pipe', 'pipe'] });
      child3.stdout.on('data', () => {}); child3.stderr.on('data', () => {});
      const exited3 = new Promise(resolve => child3.on('exit', resolve));
      const B3 = `http://127.0.0.1:${PORT + 2}`;
      let up3 = false;
      for (let i = 0; i < 50 && !up3; i++) { try { const hr = await fetch(B3 + '/health'); up3 = hr.ok; await hr.text(); } catch (_) {} if (!up3) await sleep(200); }
      let back = null;
      if (up3) { const ur = await fetch(B3 + '/admin/api/usage', { headers: { 'X-Admin-Key': 'adminkey' } }); const uj = await ur.json(); back = (uj.providerUsage || []).find(u => u.provider === top.provider && u.model === top.model); }
      check('usage counts: after a restart the same model still shows its count, errors and last-used time', up3 && back && back.count === top.count && back.errors === top.errors && back.lastUsed === top.lastUsed, JSON.stringify({ top, back }));
      child3.kill(); await Promise.race([exited3, sleep(3000)]);
    } catch (e) { check('usage counts: restart round-trip ran', false, e.message); }
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch (_) {}
  }

  console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL PASS');
  process.exit(failures ? 1 : 0);
}

main().catch(e => { console.error('TEST DRIVER ERROR', e); process.exit(2); });

