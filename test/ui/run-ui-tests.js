// test/ui/run-ui-tests.js — simulated-browser tests for public/admin.html.
//
//   cd test/ui && npm install && node run-ui-tests.js
//
// Boots a COPY of the project in a temp folder (so models.json / usage-state.json
// are never touched) with the mocked axios, sends a few requests through it so
// the logs have content, then opens /admin in jsdom with a real fetch and checks
// what a person would see: login, no login flash, remembered settings, log
// controls, grouped warnings, the API-call panel and the model tester.
// jsdom has no layout engine: this checks behaviour and DOM state, not looks.
'use strict';
process.env.LITEROUTER_COOLDOWN_MS = "0";   // the real 8 s Literouter gap would stall tests that call one key back to back
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSDOM, ResourceLoader } = require('jsdom');
// Only load this server's own files; fonts and other outside links are skipped (no network in tests).
class LocalOnly extends ResourceLoader { fetch(url, o) { return url.startsWith(BASE) ? super.fetch(url, o) : Promise.resolve(Buffer.from('')); } }

const ROOT = path.join(__dirname, '..', '..');
const PORT = 3190;
const BASE = `http://127.0.0.1:${PORT}`;
const KEY = 'adminkey';
let failures = 0, passes = 0;
function check(name, cond, detail) {
  if (cond) { passes++; console.log('PASS ' + name); }
  else { failures++; console.log('FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000, step = 50) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { try { const v = await fn(); if (v) return v; } catch (_) {} await sleep(step); }
  return false;
}

function stageProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-ui-'));
  for (const f of ['server.js', 'limit-schema.js', 'limit-schema.json', 'model-page-parser.js', 'models.json', 'reasoning-schemas.json', 'reasoning-vocab.json', 'provider-limits.json', 'package.json']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  // These tests open two specific hops (an effort-select hop and a hop with no reasoning schema). The real models.json is edited live
  // from the Admin panel and those models get renamed or removed, so the staged copy gets its own fixed copies of them.
  const stagedModels = JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8'));
  stagedModels['kimi-k3-nv'] = { model: 'moonshotai/kimi-k3', provider: 'nvidia', status: 'active', limitType: 'rate-limited', ignoreCatalog: true, reasoningSchema: 'reasoning-effort-select', reasoningFieldOptions: { reasoning_effort: ['low', 'high', 'max'] }, reasoning: { reasoning_effort: 'max' } };
  stagedModels['gemma-4-31b-nv'] = { model: 'google/gemma-4-31b-it', provider: 'nvidia', status: 'active', limitType: 'rate-limited', timeoutMs: 30000, reasoning: { enable_thinking: true }, reasoningSchema: 'chat-template-thinking-toggle' };
  stagedModels['glm-5.3-nv'] = { model: 'z-ai/glm-5.3', provider: 'nvidia', status: 'active', limitType: 'unlimited', timeoutMs: 1800000, retryAsUnlimited: true, maxTokens: 32000 };
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify(stagedModels, null, 2));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'));
  fs.copyFileSync(path.join(ROOT, 'test', 'mock-axios.js'), path.join(dir, 'test', 'mock-axios.js'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'usage-state.json'), '{}');
  const t0 = new Date(Date.now() - 3600e3).toISOString();
  fs.writeFileSync(path.join(dir, 'user-bundles.json'), JSON.stringify({
    bundles: { user1: { 'u1-mix': { notes: 'plain gemma', hops: [{ ref: 'gemma-4-31b-nv', hop: 0, overrides: { reasoning: { enable_thinking: false } } }], createdAt: t0, updatedAt: t0 } } },
    events: [{ ts: t0, user: 'user1', action: 'create', id: 'u1-mix', detail: '1 hop: gemma-4-31b-nv [enable_thinking=false]' }]
  }));
  fs.writeFileSync(path.join(dir, 'test', 'scenario.json'), JSON.stringify({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } }));
  return dir;
}

async function openAdmin(query, storage) {
  const dom = await JSDOM.fromURL(BASE + '/admin' + (query || ''), {
    runScripts: 'dangerously', resources: new LocalOnly(), pretendToBeVisual: true,
    beforeParse(w) {
      w.fetch = (u, o) => fetch(new URL(u, BASE), o);
      w.AbortController = AbortController;
      w.scrollTo = () => {};
      w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
      w.navigator.clipboard = { writeText: async t => { w.__copied = t; } };
      if (storage) for (const k of Object.keys(storage)) w.localStorage.setItem(k, storage[k]);
    }
  });
  return dom;
}
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
const setVal = (w, el, v, ev = 'input') => { el.value = v; el.dispatchEvent(new w.Event(ev, { bubbles: true })); };

async function main() {
  const dir = stageProject();
  // one stand-in logo file (a plain grey square, not anyone's logo) so the "a logo file replaces the letter badge" path is exercised
  fs.rmSync(path.join(dir, 'public', 'logos'), { recursive: true, force: true });   // the repo's own logo files (if you add some) must not change what this run expects
  fs.mkdirSync(path.join(dir, 'public', 'logos'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'public', 'logos', 'groq.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#888"/></svg>');
  const child = spawn(process.execPath, ['-r', './test/mock-axios.js', 'server.js'], {
    cwd: dir,
    env: { ...process.env, MY_KEY: 'testkey', ADMIN_KEY: KEY, NIM_API_KEY: 'nv', GOOGLE_KEY_1: 'g1', LITEROUTER_KEY_1: 'lr1', OPENROUTER_KEY_1: 'or1', ZAI_API_KEY: 'z1', QP_NO_CATALOG_WATCH: '1', PORT: String(PORT), MOCK_FILE: path.join(dir, 'test', 'scenario.json') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let serverOut = '';
  child.stdout.on('data', d => serverOut += d); child.stderr.on('data', d => serverOut += d);
  const dones = [];
  try {
    const up = await until(async () => (await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': KEY } })).status === 200, 8000, 150);
    check('server booted', !!up, serverOut.slice(-300));
    if (!up) return;

    // Traffic so the logs have several requests (one with an upstream error).
    const models = await (await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': KEY } })).json();
    const names = Object.keys(models.models || models).filter(n => !n.startsWith('_'));
    const sendChat = (model) => fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream: false }) }).then(r => r.text());
    await sendChat(names[0]); await sendChat(names[0]);
    fs.writeFileSync(path.join(dir, 'test', 'scenario.json'), JSON.stringify({ mode: 'upstream-error', status: 401, body: 'bad key' }));
    await sendChat(names[0]);
    fs.writeFileSync(path.join(dir, 'test', 'scenario.json'), JSON.stringify({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } }));

    // ── 1. Fresh visit: login gate, no dashboard ──
    let dom = await openAdmin('');
    dones.push(dom);
    let w = dom.window, d = w.document;
    await sleep(300);
    check('fresh visit shows the login gate', d.getElementById('dashboard').hidden === true && d.getElementById('login-gate').style.display !== 'none');
    check('fresh visit does NOT add the autologin class', !d.documentElement.classList.contains('autologin'));
    check('"Stay signed in" is ticked by default', d.getElementById('stay-signed-in').checked === true);

    // wrong key
    setVal(w, d.getElementById('key-input'), 'nope'); click(w, d.getElementById('key-submit'));
    check('wrong key shows an error and stays on the gate', !!(await until(() => d.getElementById('login-error').textContent.length > 0)) && d.getElementById('dashboard').hidden === true);

    // right key
    setVal(w, d.getElementById('key-input'), KEY); click(w, d.getElementById('key-submit'));
    check('right key opens the dashboard', !!(await until(() => d.getElementById('dashboard').hidden === false)));
    check('key saved because Stay signed in was ticked', w.localStorage.getItem('qproxy-admin-key') === KEY);

    // ── 2. Logs controls ──
    await until(() => d.querySelectorAll('#log-viewer .log-line, .log-line').length > 0, 6000);
    const lineCount = () => d.querySelectorAll('.log-line').length;
    check('logs render lines', lineCount() > 0, 'lines=' + lineCount());
    const chip = lvl => d.querySelector(`#log-level-chips [data-lvl="${lvl}"]`);
    const lvls = [...d.querySelectorAll('#log-level-chips [data-lvl]')].map(c => c.getAttribute('data-lvl'));
    check('level chips exist', lvls.length >= 3, lvls.join(','));
    const errChip = chip('ERROR');
    if (errChip) {
      click(w, errChip);
      await sleep(500);
      const shown = [...d.querySelectorAll('.log-line .lvl')].map(x => x.textContent.trim());
      check('ERROR chip alone leaves only ERROR lines', shown.length > 0 && shown.every(x => x === 'ERROR'), shown.join(','));
      check('"All" chip is no longer lit', !d.getElementById('log-chip-all').classList.contains('on'));
      const warnChip = chip('WARN');
      if (warnChip) {
        click(w, warnChip); await sleep(500);
        const s2 = new Set([...d.querySelectorAll('.log-line .lvl')].map(x => x.textContent.trim()));
        check('ERROR + WARN chips can be combined', [...s2].every(x => x === 'ERROR' || x === 'WARN') && s2.size >= 1, [...s2].join(','));
      }
      click(w, d.getElementById('log-chip-all')); await sleep(500);
      check('"All" brings every level back', d.getElementById('log-chip-all').classList.contains('on'));
    }
    // group by request
    d.getElementById('log-group').checked = true; d.getElementById('log-group').dispatchEvent(new w.Event('change', { bubbles: true }));
    await sleep(400);
    const heads = d.querySelectorAll('.log-group-head');
    check('Group by request makes collapsible chunks', heads.length >= 2, 'heads=' + heads.length);
    const before = lineCount();
    if (heads[0]) { click(w, heads[0]); await sleep(300); check('clicking a chunk head folds it', lineCount() < before, before + ' -> ' + lineCount()); }
    click(w, d.getElementById('log-collapse-btn')); await sleep(300);
    const afterCollapse = lineCount();
    click(w, d.getElementById('log-expand-btn')); await sleep(300);
    check('Collapse all / Expand all change the visible lines', lineCount() > afterCollapse, afterCollapse + ' -> ' + lineCount());
    // order
    const ord = d.getElementById('log-order');
    const firstRid = () => (d.querySelector('.log-group-head .gid') || {}).textContent;
    const a = firstRid();
    setVal(w, ord, [...ord.options].map(o => o.value).find(v => v !== ord.value), 'change'); await sleep(400);
    check('changing the order reorders the chunks', firstRid() !== a, a + ' vs ' + firstRid());

    // ── 3. Remembered settings (qproxy-ui) ──
    await sleep(900);
    const ui1 = JSON.parse(w.localStorage.getItem('qproxy-ui') || '{}');
    check('view settings were saved to localStorage', !!ui1 && Object.keys(ui1).length > 0 && ui1.logs && ui1.logs.group === true, JSON.stringify(ui1).slice(0, 200));

    // ── 4. Model tester ──
    const sel = d.getElementById('tester-provider');
    check('tester lists providers', sel.options.length >= 3, sel.options.length + '');
    setVal(w, sel, 'nvidia', 'change');
    click(w, d.getElementById('tester-load'));
    await until(() => d.getElementById('tester-models').value.trim().length > 0);
    const lines = d.getElementById('tester-models').value.split('\n').filter(Boolean);
    check('Load my configured models fills the box', lines.length > 0, lines.length + '');
    setVal(w, d.getElementById('tester-models'), lines.slice(0, 2).join('\n'));
    click(w, d.getElementById('tester-run'));
    check('tester shows result rows', !!(await until(() => d.querySelectorAll('#tester-results > *').length >= 1, 8000)));
    const resTxt = d.getElementById('tester-results').textContent;
    check('tester rows carry a verdict', /works|ok|no text|fail|quota|auth|not found|rate/i.test(resTxt), resTxt.slice(0, 120));

    // ── 4a. usage under each model: shared key pool (collapsed x/50, switchable) and clear Google meters ──
    {
      const kp = d.querySelector('details.kp[data-kp="openrouter"]');
      check('OpenRouter models show their shared count collapsed as "x / 50"', !!kp && !kp.open && /\d+\s*\/\s*50/.test(kp.querySelector('summary').textContent), kp && kp.querySelector('summary').textContent);
      check('opening it lists every key with a "use this key" button on the ones not in use', !!kp && kp.querySelectorAll('.kp-row').length >= 1 && kp.querySelectorAll('.kp-now').length === 1);
      const gm = d.querySelector('.gm-wrap .gm');
      check('Google usage is shown as labelled meters (RPM / TPM / RPD) with used in bold and the limit after it', !!gm && /RPM|TPM|RPD/.test(gm.textContent) && !!gm.querySelector('.gm-v b'), gm && gm.textContent);
      check('no "keys have room" / strike-through wording any more', !/keys have room/.test(d.body.textContent));
    }
    // ── 4b. "Test this config" button on a hop ──
    const editBtn = d.querySelector('.edit-btn[data-edit="gemma-4-31b-nv"]');
    check('Models list has an Edit button for a model with reasoning controls', !!editBtn);
    if (editBtn) {
      click(w, editBtn);
      const cfgBtn = await until(() => d.querySelector('#hop-list .cfg-test-btn'));
      check('the hop editor has a labelled "Test this config" button', !!cfgBtn && /Test this config/.test(cfgBtn.textContent));
      if (cfgBtn) {
        check('no result is shown before the button is pressed', !d.querySelector('#hop-list .cfg-test'));
        click(w, cfgBtn);
        const panel = await until(() => { const p = d.querySelector('#hop-list .cfg-test'); return p && /accepted/.test(p.textContent) ? p : null; }, 8000);
        check('pressing it shows "accepted" with the exact reasoning fields that were sent', !!panel && /enable_thinking/.test(panel.textContent) && /chat_template_kwargs/.test(panel.textContent), panel ? panel.textContent.slice(0, 200) : 'no panel');
        const rf = d.querySelector('#hop-list [data-rf="enable_thinking"]');
        if (rf) {
          setVal(w, rf, rf.value === 'true' ? 'false' : 'true', 'change');
          check('changing a reasoning field clears the old result (it no longer describes the hop)', !d.querySelector('#hop-list .cfg-test'));
        } else check('changing a reasoning field clears the old result (it no longer describes the hop)', false, 'no enable_thinking control found');
        const cfgBtn2 = d.querySelector('#hop-list .cfg-test-btn');
        click(w, cfgBtn2);
        const panel2 = await until(() => { const p = d.querySelector('#hop-list .cfg-test'); return p && /accepted/.test(p.textContent) ? p : null; }, 8000);
        check('testing again sends the NEW value, not the saved one', !!panel2 && /"enable_thinking":(true|false)/.test(panel2.textContent) && panel2.textContent.includes('"enable_thinking":' + (rf ? rf.value : 'x')), panel2 ? panel2.textContent.slice(0, 200) : 'no panel');
      }
    }

    // ── 4b2. Per-hop "Test" button on the model cards ──
    const card1 = d.querySelector('.model-card[data-id="gemma-4-31b-nv"]');
    const t1 = card1 && card1.querySelector('.model-card-top .test-hop-btn');
    check('single-hop card has a Test button next to Edit/Remove', !!t1 && /Test/.test(t1.textContent) && !card1.querySelector('.chain .test-hop-btn'));
    if (t1) {
      click(w, t1);
      const dp = await until(() => d.querySelector('#hop-list .detect-panel, #hop-list .detect-nv-link, #hop-list [data-detect-input]'));
      check('Test opens the editor with the detect panel (link + paste box) already expanded', !!dp && !!d.querySelector('#hop-list textarea'));
      check('no request is sent by just opening it', !d.querySelector('#hop-list .cfg-test'));
      const ta = d.querySelector('#hop-list .test-area');
      check('the Test area is a visible box holding the link, paste box, reasoning settings and a Run button', !!ta && !!ta.querySelector('.detect-nv-link') && !!ta.querySelector('[data-detect-input]') && !!ta.querySelector('[data-rf]') && /Run test/.test(ta.textContent));
      const runBtn = ta && ta.querySelector('.cfg-test-btn');
      if (runBtn) {
        click(w, runBtn);
        const res = await until(() => { const p = d.querySelector('#hop-list .test-area .cfg-test'); return p && /accepted/.test(p.textContent) ? p : null; }, 8000);
        check('Run test shows the result inside the Test area, with what was sent', !!res && /sent/.test(res.textContent));
      }
      const pasteBox = d.querySelector('#hop-list .test-area [data-detect-input]');
      if (pasteBox) {
        setVal(w, pasteBox, 'client.chat.completions.create(model="google/gemma-4-31b-it", messages=[], extra_body={"chat_template_kwargs": {"enable_thinking": True}})', 'input');
        click(w, d.querySelector('#hop-list .test-area [data-act="detect-scan"]'));
        const ap = await until(() => d.querySelector('#hop-list .test-area [data-act="detect-apply"]'));
        check('pasting + Scan inside the Test area offers Apply', !!ap);
        if (ap) {
          click(w, ap);
          check('Apply keeps the Test area open and says the settings were filled in', !!d.querySelector('#hop-list .test-area') && /Applied/.test(d.querySelector('#hop-list .test-area').textContent));
        }
      }
    }
    const multiCard = d.querySelector('.model-card[data-id="gemma-4-31b"]');
    const multiBtns = multiCard ? multiCard.querySelectorAll('.chain .test-hop-btn') : [];
    check('multi-hop card has one Test button per hop (none by Edit)', multiBtns.length >= 2 && !multiCard.querySelector('.model-card-top .test-hop-btn'), String(multiBtns.length));
    if (multiBtns.length >= 2) {
      click(w, multiBtns[1]);
      const blocks = await until(() => { const b = d.querySelectorAll('#hop-list .hop-block'); return b.length >= 2 ? b : null; });
      const setupBtn2 = blocks && blocks[1].querySelector('.detect-btn');
      check('Test on a compound hop opens that hop in its normal view (its facts live on the standalone model, so no Setup box here)', !!blocks && !blocks[1].querySelector('.test-area') && !!setupBtn2 && /Setup → gemma-4-31b-nv/.test(setupBtn2.textContent), setupBtn2 && setupBtn2.textContent);
      check('that hop says where its facts come from, and still lets you choose its own values', !!blocks && /comes from\s*gemma-4-31b-nv/.test(blocks[1].textContent) && !!blocks[1].querySelector('[data-rf]'));
      w.confirm = () => true;
      if (setupBtn2) click(w, setupBtn2);
      const jumped = await until(() => d.getElementById('f-id') && d.getElementById('f-id').value === 'gemma-4-31b-nv' && d.querySelector('#hop-list .test-area'));
      check('Setup on a compound hop jumps to the standalone provider+model, with its Setup box open', !!jumped && d.querySelectorAll('#hop-list .hop-block').length === 1);
    }

    // ── 4b3. Use default, locked labels and the "Enable thinking" switch for effort-with-off ──
    const openTest = async (modelId) => {
      const c = d.querySelector(`.model-card[data-id="${modelId}"]`);
      const b = c && c.querySelector('.model-card-top .test-hop-btn');
      if (!b) return null;
      click(w, b);
      return await until(() => d.querySelector('#hop-list .test-area'));
    };
    const runAndRead = async () => {
      const before = d.querySelector('#hop-list .test-area .cfg-test');
      if (before) before.remove();
      click(w, d.querySelector('#hop-list .test-area .cfg-test-btn'));
      return await until(() => { const p = d.querySelector('#hop-list .test-area .cfg-test'); return p && !/testing…/.test(p.textContent) ? p : null; }, 8000);
    };
    let ta2 = await openTest('gemma-4-31b-nv');
    check('Test area has a "Use provider default" checkbox', !!ta2 && !!ta2.querySelector('[data-rfuse]'));
    if (ta2) {
      const useBox = ta2.querySelector('[data-rfuse]');
      useBox.checked = true; useBox.dispatchEvent(new w.Event('change', { bubbles: true }));
      const dimmed = await until(() => { const rf = d.querySelector('#hop-list .test-area [data-rf="enable_thinking"]'); return rf && rf.disabled ? rf : null; });
      check('ticking it greys out and disables the reasoning controls (settings are kept)', !!dimmed && !!d.querySelector('#hop-list .test-area .rf-dim'));
      let res2 = await runAndRead();
      check('with it on, Run test says nothing is sent and the provider decides', !!res2 && /use default/i.test(res2.textContent) && !/enable_thinking/.test(res2.textContent), res2 && res2.textContent);
      const useBox2 = d.querySelector('#hop-list .test-area [data-rfuse]');
      useBox2.checked = false; useBox2.dispatchEvent(new w.Event('change', { bubbles: true }));
      const back = await until(() => { const rf = d.querySelector('#hop-list .test-area [data-rf="enable_thinking"]'); return rf && !rf.disabled ? rf : null; });
      check('unticking it brings the saved setting straight back, enabled', !!back && back.value === 'true', back && back.value);
      const lockSel = d.querySelector('#hop-list .test-area [data-rflock-thinking]');
      lockSel.value = 'always'; lockSel.dispatchEvent(new w.Event('change', { bubbles: true }));
      const lockedRow = await until(() => d.querySelector('#hop-list .test-area .rf-locked'));
      check('"Always on" replaces the thinking control with a locked label and no toggle', !!lockedRow && /Always on/.test(lockedRow.textContent) && !d.querySelector('#hop-list .test-area [data-rf="enable_thinking"]'));
      res2 = await runAndRead();
      check('an always-on thinking hop sends nothing for it (Run test shows no reasoning field)', !!res2 && /no reasoning field/i.test(res2.textContent) && !/enable_thinking/.test(res2.textContent), res2 && res2.textContent);
    }
    ta2 = await openTest('kimi-k3-nv');
    check('effort model: Test area offers the "which value means OFF" picker', !!ta2 && !!ta2.querySelector('[data-rfoff]'));
    if (ta2) {
      const offSel = ta2.querySelector('[data-rfoff]');
      offSel.value = 'low'; offSel.dispatchEvent(new w.Event('change', { bubbles: true }));
      const synth = await until(() => d.querySelector('#hop-list .test-area [data-rfsynth]'));
      check('naming an off word adds an "Enable thinking" ON/OFF switch', !!synth && /Enable thinking/.test(d.querySelector('#hop-list .test-area').textContent));
      const effSel = d.querySelector('#hop-list .test-area [data-rf="reasoning_effort"]');
      check('and hides that word from the effort list', !!effSel && !Array.from(effSel.options).some(o => o.value === 'low') && Array.from(effSel.options).some(o => o.value === 'high'), effSel && Array.from(effSel.options).map(o => o.value).join());
      let res3 = await runAndRead();
      check('thinking ON sends the effort that was picked (not the off word)', !!res3 && /"reasoning_effort":"max"/.test(res3.textContent), res3 && res3.textContent);
      const sw = d.querySelector('#hop-list .test-area [data-rfsynth]');
      sw.value = 'off'; sw.dispatchEvent(new w.Event('change', { bubbles: true }));
      await until(() => d.querySelector('#hop-list .test-area [data-rfsynth]').value === 'off');
      res3 = await runAndRead();
      check('thinking OFF sends the off word as the effort', !!res3 && /"reasoning_effort":"low"/.test(res3.textContent), res3 && res3.textContent);
      const sw2 = d.querySelector('#hop-list .test-area [data-rfsynth]');
      sw2.value = 'on'; sw2.dispatchEvent(new w.Event('change', { bubbles: true }));
      await until(() => d.querySelector('#hop-list .test-area [data-rfsynth]').value === 'on');
      const lockE = d.querySelector('#hop-list .test-area [data-rflock-effort]');
      lockE.value = 'max'; lockE.dispatchEvent(new w.Event('change', { bubbles: true }));
      const lockedE = await until(() => { const r = d.querySelector('#hop-list .test-area .rf-locked'); return r && /Fixed at/.test(r.textContent) ? r : null; });
      check('a fixed effort shows "Fixed at max", with no effort list and no switch', !!lockedE && !d.querySelector('#hop-list .test-area [data-rf="reasoning_effort"]') && !d.querySelector('#hop-list .test-area [data-rfsynth]'));
      res3 = await runAndRead();
      check('a fixed effort sends nothing', !!res3 && /no reasoning field/i.test(res3.textContent), res3 && res3.textContent);
      // save, close, reopen: the new settings must survive
      const offSel2 = d.querySelector('#hop-list .test-area [data-rfoff]');
      click(w, d.getElementById('submit-model'));
      const saved = await until(() => /Saved/.test(d.getElementById('add-model-status').textContent), 6000);
      check('saving the hop works with the new settings on it', !!saved, d.getElementById('add-model-status').textContent);
      await until(() => d.getElementById('add-model-panel').hidden, 6000);
      const again = await openTest('kimi-k3-nv');
      const lockedAgain = again && again.querySelector('.rf-locked');
      check('after saving and reopening, the fixed effort is still fixed at max', !!lockedAgain && /Fixed at\s*max/.test(lockedAgain.textContent), lockedAgain && lockedAgain.textContent);
      check('and the off-word choice (low) was saved too', !!again && !!again.querySelector('[data-rfoff]') && again.querySelector('[data-rfoff]').value === 'low');
    }

    // put Kimi back the way it was (the 4b3 checks above saved a fixed effort and an off word on it)
    if (await (async () => { const eb = d.querySelector('.edit-btn[data-edit="kimi-k3-nv"]'); if (!eb) return false; click(w, eb); return !!(await until(() => d.getElementById('f-id') && d.getElementById('f-id').value === 'kimi-k3-nv' && d.querySelector('#hop-list .hop-block'))); })()) {
      click(w, d.querySelector('#hop-list .detect-btn'));
      const fx = await until(() => d.querySelector('#hop-list .test-area [data-rflock-effort]'));
      if (fx) {
        fx.value = ''; fx.dispatchEvent(new w.Event('change', { bubbles: true }));
        const ow = await until(() => { const o = d.querySelector('#hop-list .test-area [data-rfoff]'); return o && !o.disabled ? o : null; });
        if (ow) { ow.value = ''; ow.dispatchEvent(new w.Event('change', { bubbles: true })); }
        await until(() => { const o = d.querySelector('#hop-list .test-area [data-rfoff]'); return o && o.value === ''; });
        click(w, d.getElementById('submit-model'));
        await until(() => /Saved/.test(d.getElementById('add-model-status').textContent), 6000);
        await until(() => d.getElementById('add-model-panel').hidden, 6000);
      }
    }
    // ── 4b4. Normal view vs Setup view, locks without a schema, presets ──
    const openEditor = async (modelId) => {
      const eb = d.querySelector(`.edit-btn[data-edit="${modelId}"]`);
      if (!eb) return false;
      click(w, eb);
      return !!(await until(() => d.getElementById('f-id') && d.getElementById('f-id').value === modelId && d.querySelector('#hop-list .hop-block')));
    };
    check('Edit opens a model', await openEditor('kimi-k3-nv'));
    check('Normal view: no schema picker, no Setup box, just the small controls', !d.querySelector('#hop-list [data-f="reasoningSchema"]') && !d.querySelector('#hop-list .test-area') && !!d.querySelector('#hop-list [data-rf="reasoning_effort"]'));
    check('Normal view: an effort-only model says thinking is always on (no switch recorded)', /Thinking:\s*Always on — no thinking switch is recorded/.test(d.querySelector('#hop-list').textContent), d.querySelector('#hop-list .rf-locked') && d.querySelector('#hop-list .rf-locked').textContent);
    click(w, d.querySelector('#hop-list .detect-btn'));
    const setupBox = await until(() => d.querySelector('#hop-list .test-area'));
    check('⚙ Setup opens the admin box, with the schema picker and the locks', !!setupBox && !!d.querySelector('#hop-list [data-f="reasoningSchema"]') && !!setupBox.querySelector('[data-rflock-effort]'));
    // a model with no schema at all: record the facts, nothing is sent
    check('Edit opens a model that has no reasoning schema (GLM-5.3 on NVIDIA)', await openEditor('glm-5.3-nv'));
    check('Normal view: no recorded settings says so plainly', /No reasoning settings are recorded/.test(d.querySelector('#hop-list').textContent));
    click(w, d.querySelector('#hop-list .detect-btn'));
    await until(() => d.querySelector('#hop-list .test-area [data-rflock-thinking]'));
    check('Setup offers the always-on and fixed-effort facts even with no schema', !!d.querySelector('#hop-list .test-area [data-rflock-thinking]') && !!d.querySelector('#hop-list .test-area [data-rflock-effort]'));
    const lt = d.querySelector('#hop-list .test-area [data-rflock-thinking]');
    lt.value = 'always'; lt.dispatchEvent(new w.Event('change', { bubbles: true }));
    await until(() => d.querySelector('#hop-list .test-area [data-rflock-effort]') && d.querySelector('#hop-list .test-area .rf-locked'));
    const le = d.querySelector('#hop-list .test-area [data-rflock-effort]');
    le.value = 'max'; le.dispatchEvent(new w.Event('change', { bubbles: true }));
    await until(() => /Fixed at\s*max/.test(d.querySelector('#hop-list .test-area').textContent));
    check('both facts show as locked labels', /Always on/.test(d.querySelector('#hop-list .test-area').textContent) && /Fixed at\s*max/.test(d.querySelector('#hop-list .test-area').textContent));
    // Save as preset, clear the fact, apply the preset: it must come back
    const presetBtn = await until(() => d.querySelector('#hop-list .save-preset-btn'));
    check('the 💾 Save-as-preset button appears for a schema-free hop that has locks', !!presetBtn);
    if (presetBtn) {
      click(w, presetBtn);
      await until(() => /✓/.test(d.querySelector('#hop-list .save-preset-btn').textContent), 6000);
      const le2 = d.querySelector('#hop-list .test-area [data-rflock-effort]');
      le2.value = ''; le2.dispatchEvent(new w.Event('change', { bubbles: true }));
      await until(() => !/Fixed at/.test(d.querySelector('#hop-list .test-area').textContent));
      click(w, d.querySelector('#hop-list .apply-preset-btn'));
      const back2 = await until(() => /Fixed at\s*max/.test(d.querySelector('#hop-list .test-area').textContent));
      check('applying the preset brings the saved facts back (always on, fixed at max)', !!back2 && /Always on/.test(d.querySelector('#hop-list .test-area').textContent));
    }
    // save the master, then a compound hop must show it
    click(w, d.getElementById('submit-model'));
    await until(() => /Saved/.test(d.getElementById('add-model-status').textContent), 6000);
    await until(() => d.getElementById('add-model-panel').hidden, 6000);
    check('Edit opens a model that has no reasoning schema (GLM-5.3 on NVIDIA)', await openEditor('glm-5.3-nv'));
    check('after saving and reopening, the locks are still there and nothing is sent for them', /Always on/.test(d.querySelector('#hop-list').textContent) && /Fixed at\s*max/.test(d.querySelector('#hop-list').textContent));

    // ── 4c. Detect controls: link to NVIDIA's page, and reading pasted Python / JS / curl examples ──
    const EX_GLM = `from openai import OpenAI

client = OpenAI(
  base_url = "https://integrate.api.nvidia.com/v1",
  api_key = "$NVIDIA_API_KEY"
)

completion = client.chat.completions.create(
  model="z-ai/glm-5.3",
  messages=[{"role":"system","content":"You are a helpful assistant."},{"role":"user","content":"Which number is larger, 9.11 or 9.8?"}],
  temperature=0.5,
  top_p=1,
  max_tokens=1024,
  stream=False
)

print(completion.choices[0].message)`;
    const EX_KIMI = `import requests

invoke_url = "https://integrate.api.nvidia.com/v1/chat/completions"
stream = True

headers = {
    "Authorization": "Bearer $NVIDIA_API_KEY",
    "Accept": "text/event-stream" if stream else "application/json",
}

payload = {
  "messages": [
    {
      "role": "user",
      "content": [
        {
          "type": "text",
          "text": "What is in this image?"
        },
        {
          "type": "image_url",
          "image_url": {
            "url": "https://assets.ngc.nvidia.com/products/api-catalog/phi-3-5-vision/example1b.jpg"
          }
        }
      ]
    }
  ],
  "model": "moonshotai/kimi-k3",
  "max_tokens": 16384,
  "seed": 0,
  "stream": stream,
  "temperature": 1,
  "reasoning_effort": "max"
}

response = requests.post(invoke_url, headers=headers, json=payload, stream=stream)
if stream:
    for line in response.iter_lines():
        if line:
            print(line.decode("utf-8"))
else:
    print(response.json())`;
    const EX_GEMMA = `payload = {
  "messages": [{"role": "user", "content": [{"type": "text", "text": "What is in this image?"}]}],
  "model": "google/diffusiongemma-26b-a4b-it",
  "chat_template_kwargs": {
    "enable_thinking": True
  },
  "max_tokens": 4096,
  "stream": stream,
  "temperature": 1,
  "top_p": 0.95
}`;
    const EX_JS = `const completion = await openai.chat.completions.create({
    model: "z-ai/glm-5.3",
    messages: [{"role":"user","content":"hi"}],
    temperature: 1, // a comment
    extra_body: { chat_template_kwargs: { enable_thinking: true } },
    stream: true,
})`;
    const EX_CURL = `curl https://integrate.api.nvidia.com/v1/chat/completions -H "Authorization: Bearer $K" -H "Content-Type: application/json" -d '{"model":"z-ai/glm-5.3","messages":[{"role":"user","content":"x"}],"reasoning_effort":"high"}'`;
    const detectOn = async (modelId, text) => {
      const eb = d.querySelector(`.edit-btn[data-edit="${modelId}"]`);
      if (!eb) return null;
      click(w, eb);
      const det = await until(() => d.querySelector('#hop-list .detect-btn'));
      if (!det) return null;
      if (!d.querySelector('#hop-list [data-detect-input]')) click(w, det);
      const ta = await until(() => d.querySelector('#hop-list [data-detect-input]'));
      if (text != null) {
        setVal(w, ta, text);
        click(w, d.querySelector('#hop-list [data-act="detect-scan"]'));
        await until(() => d.querySelector('#hop-list .detect-result'));
      }
      return det;
    };
    const resultText = () => (d.querySelector('#hop-list .detect-result') || {}).textContent || '';
    let detBtn = await detectOn('glm-5.3-nv', null);
    check('the hop editor has a ⚙ Setup button', !!detBtn && /Setup/.test(detBtn.textContent), detBtn && detBtn.textContent);
    const provOpts = [...d.querySelectorAll('#hop-list select[data-f="provider"] option')].map(o => o.value + '=' + o.textContent);
    check('the provider dropdown offers Groq and AMD', provOpts.includes('groq=Groq') && provOpts.includes('amd=AMD'), provOpts.join(', '));
    const nvLinks = [...d.querySelectorAll('#hop-list .detect-nv-link a')].map(a => a.getAttribute('href'));
    check('NVIDIA hop: the panel links to the model\'s page (z-ai/glm-5.3 -> build.nvidia.com/z-ai/glm-5-3) and offers the "_" form too', nvLinks[0] === 'https://build.nvidia.com/z-ai/glm-5-3' && nvLinks[1] === 'https://build.nvidia.com/z-ai/glm-5_3', JSON.stringify(nvLinks));
    check('NVIDIA link opens in a new tab safely', [...d.querySelectorAll('#hop-list .detect-nv-link a')].every(a => a.getAttribute('target') === '_blank' && /noopener/.test(a.getAttribute('rel') || '')));
    const cssText = [...d.querySelectorAll('style')].map(x => x.textContent).join('\n');
    check('textareas have a dark style rule (they used to be white with pale text, almost unreadable)', /(^|[\s}])textarea\s*\{[^}]*background:\s*var\(--bg\)/.test(cssText) && /textarea\s*\{[^}]*color:\s*var\(--text\)/.test(cssText));
    check('the effort-values box is hidden before any scan (a thinking-only model never sees it); a small link offers it', !d.querySelector('#hop-list [data-detect-values]') && !!d.querySelector('#hop-list [data-act="detect-values-open"]'));
    setVal(w, d.querySelector('#hop-list [data-detect-input]'), EX_GLM);
    click(w, d.querySelector('#hop-list [data-act="detect-scan"]'));
    await until(() => d.querySelector('#hop-list .detect-result'));
    let rt = resultText();
    check('Python OpenAI-client example (GLM-5.3, no reasoning field): reads the request and says "No reasoning parameter"', /No reasoning parameter/.test(rt) && /z-ai\/glm-5\.3/.test(rt) && /temperature/.test(rt) && /max_tokens/.test(rt), rt.slice(0, 300));
    check('...and does not warn about a model mismatch (same model)', !/This example is for/.test(rt));
    check('...and the effort-values box stays hidden when the scan found no effort field', !d.querySelector('#hop-list [data-detect-values]'));
    click(w, d.querySelector('#hop-list [data-act="detect-values-open"]'));
    check('"+ The docs list effort values" reveals the box (for models whose docs describe effort only in words)', !!(await until(() => d.querySelector('#hop-list [data-detect-values]'))));
    const applyNone = d.querySelector('#hop-list [data-act="detect-apply"]');
    check('...and offers "Apply: send no reasoning fields"', !!applyNone && /send no reasoning fields/.test(applyNone.textContent), applyNone && applyNone.textContent);
    if (applyNone) {
      click(w, applyNone);
      const schemaSel = d.querySelector('#hop-list select[data-f="reasoningSchema"]');
      check('applying it leaves the hop with no reasoning schema (nothing is sent)', !!schemaSel && schemaSel.value === '', schemaSel && schemaSel.value);
    }
    await detectOn('kimi-k3-nv', EX_KIMI);
    rt = resultText();
    check('Python requests example (Kimi-K3, with "stream": stream and a headers dict with an if-else): finds reasoning_effort = "max" at the top level', /reasoning_effort/.test(rt) && /"max"/.test(rt) && /top_level/.test(rt), rt.slice(0, 300));
    check('...and says the example shows only ONE value, so the other values are not known from it', /ONE value/.test(rt), rt.slice(0, 400));
    check('...and the effort-values box appears now that a scan found an effort field', !!d.querySelector('#hop-list [data-detect-values]'));
    await detectOn('gemma-4-31b-nv', EX_GEMMA);
    rt = resultText();
    check('Python dict with True (diffusiongemma): finds enable_thinking inside chat_template_kwargs', /enable_thinking/.test(rt) && /chat_template_kwargs/.test(rt), rt.slice(0, 300));
    check('...and warns when the example is for a different model than the hop (gemma-4-31b-it vs diffusiongemma)', /This example is for/.test(rt) && /diffusiongemma/.test(rt), rt.slice(0, 400));
    await detectOn('glm-5.3-nv', EX_JS);
    rt = resultText();
    check('JavaScript create({...}) call with bare keys, a comment and extra_body: finds enable_thinking (extra_body is read as top level)', /enable_thinking/.test(rt) && /chat_template_kwargs/.test(rt), rt.slice(0, 300));
    await detectOn('glm-5.3-nv', EX_CURL);
    rt = resultText();
    check('curl -d \'{...}\': finds reasoning_effort "high"', /reasoning_effort/.test(rt) && /"high"/.test(rt), rt.slice(0, 300));
    await detectOn('glm-5.3-nv', 'client.chat.completions.create(model="z-ai/glm-5.3", messages=[], extra_body={"google": {"thinking_config": {"thinking_level": "low", "include_thoughts": True}}})');
    rt = resultText();
    check('a nested wrapper such as Google\'s google.thinking_config is flagged as a special case (Raw), NOT reported as "no reasoning parameter"', /Special case/.test(rt) && /google/.test(rt) && !/No reasoning parameter/.test(rt), rt.slice(0, 300));
    await detectOn('glm-5.3-nv', 'client.chat.completions.create(model="z-ai/glm-5.3", messages=[], response_format={"type": "json_schema", "json_schema": {"schema": {"properties": {"reasoning": {"type": "string"}}}}})');
    rt = resultText();
    check('a JSON schema that merely has a property named "reasoning" is NOT mistaken for a reasoning control', /No reasoning parameter/.test(rt) && !/Special case/.test(rt), rt.slice(0, 300));
    await detectOn('glm-5.3-nv', 'client.chat.completions.create(model="z-ai/glm-5.3", messages=[], reasoning_effort=my_effort)');
    rt = resultText();
    check('a reasoning field whose value is a variable is reported as unreadable (not as "no controls")', /variables or expressions/.test(rt) && !/No reasoning parameter/.test(rt), rt.slice(0, 300));
    await detectOn('glm-5.3-nv', 'hello, this is not code');
    rt = resultText();
    check('text with no request in it says it could not read one', /Couldn't read a request/.test(rt), rt.slice(0, 200));
    await detectOn('glm-4.7-flash-z', null);
    check('a non-NVIDIA hop has no NVIDIA link', !d.querySelector('#hop-list .detect-nv-link'));

    // ── 5. Warnings: grouped + collapsible ──
    const cats = d.querySelectorAll('details[data-warn-cat]');
    if (cats.length) {
      const c = cats[0], k = c.getAttribute('data-warn-cat'), was = c.open;
      c.open = !was; c.dispatchEvent(new w.Event('toggle', { bubbles: true }));
      await sleep(900);
      const ui2 = JSON.parse(w.localStorage.getItem('qproxy-ui') || '{}');
      check('opening/closing a warning group is remembered', ui2.warnOpen && ui2.warnOpen[k] === !was, JSON.stringify(ui2.warnOpen));
    } else console.log('SKIP warning groups (no warnings in this run)');

    // ── view as: user / admin ──
    const va = d.querySelector('#view-as');
    await until(() => va && va.options.length > 1, 4000);
    check('view-as dropdown lists Admin first, then the owner Q', va && va.options[0].textContent.startsWith('View: Admin') && [...va.options].some(o => o.value === 'Q' && /owner/.test(o.textContent)), va && [...va.options].map(o => o.textContent).join(' | '));
    va.value = 'Q'; va.dispatchEvent(new d.defaultView.Event('change', { bubbles: true }));
    await until(() => !d.querySelector('#view-as-banner').hidden, 3000);
    check('view as Q: banner shows, editing controls are hidden by the body class', /Viewing as\s*Q/.test(d.querySelector('#view-as-banner').textContent) && d.body.classList.contains('viewing-user'));
    va.value = ''; va.dispatchEvent(new d.defaultView.Event('change', { bubbles: true }));
    await until(() => d.querySelector('#view-as-banner').hidden, 3000);
    check('back to Admin: banner gone, controls back', !d.body.classList.contains('viewing-user'));
    d.querySelector('#add-form-toggle').click();
    check('the model form has the "Private to" field', !!d.querySelector('#f-private'));
    d.querySelector('#cancel-model').click();

    // ── brand, provider badges, label links, view-as hiding ──
    check('header carries the Q-Proxy mark and name; the page title and favicon match', !!d.querySelector('header.top .brand svg.qmark use[href="#q-mark"]') && d.querySelector('header.top h1').textContent === 'Q-Proxy' && d.title === 'Q-Proxy — Admin' && /^data:image\/svg\+xml,/.test((d.querySelector('link[rel="icon"]') || {}).href || ''), d.title);
    check('the login card has the mark too, and the Q symbol is defined once', !!d.querySelector('.login-card svg.qmark') && d.querySelectorAll('symbol#q-mark').length === 1);
    const tabs2 = [...d.querySelectorAll('#provider-tabs .provider-tab-btn')];
    const nvTab = tabs2.find(b => b.dataset.providerTab === 'nvidia'), gqTab = tabs2.find(b => b.dataset.providerTab === 'groq');
    check('provider tabs carry a letter badge, and the letter is CSS so the tab text stays clean', !!nvTab && !!nvTab.querySelector('.pbadge[data-l="N"]') && /^NVIDIA NIM \(\d+\)$/.test(nvTab.textContent.replace(/\s+/g, ' ').trim()), nvTab && nvTab.innerHTML);
    check('a logo file in public/logos replaces the letter badge (Groq has one in this run, NVIDIA does not)', !!gqTab && !!gqTab.querySelector('.pbadge-img img[src="/admin/logos/groq.svg"]') && !!nvTab && !nvTab.querySelector('img'), gqTab && gqTab.innerHTML);
    check('the badge also shows on model cards and hop chips', d.querySelectorAll('.model-card .model-combo .pbadge').length > 0 && d.querySelectorAll('.hop .pbadge').length > 0);
    // provider and model maker: one split icon when they differ, a plain provider badge when it is the same company
    const comboOf = (re) => [...d.querySelectorAll('.model-card .model-combo')].find(c => re.test(c.textContent.replace(/\s+/g, ' ')));
    const splitC = comboOf(/NVIDIA NIM • z-ai\/glm/), sameC = comboOf(/Google AI Studio • (models\/)?gem(ma|ini)/);
    check('different companies (NVIDIA serving Z.AI\'s GLM): ONE split icon with "Provider: …" on one half and "Model by: …" on the other', !!splitC && splitC.querySelectorAll('.pbadge2').length === 1 && /^Provider: NVIDIA NIM$/.test(splitC.querySelector('.pb-prov').title) && /^Model by: Z\.AI$/.test(splitC.querySelector('.pb-model').title) && !splitC.querySelector('.pbadge'), splitC && splitC.innerHTML.slice(0, 300));
    check('same company (Google AI Studio serving Gemma/Gemini): the plain provider badge, not split', !!sameC && !sameC.querySelector('.pbadge2') && !!sameC.querySelector('.pbadge'), sameC && sameC.innerHTML.slice(0, 200));
    check('the split icon has an accessible name and is made of two hover zones', !!splitC && /Provider: NVIDIA NIM; model by Z\.AI/.test(splitC.querySelector('.pbadge2').getAttribute('aria-label')) && splitC.querySelectorAll('.pb-half[title]').length === 2);
    check('split icon: with no logo file for a half, that half falls back to a letter badge (data-l)', !!splitC && !!splitC.querySelector('.pb-in[data-l]'));
    check('split icon also appears on hop chips', [...d.querySelectorAll('.hop .pbadge2')].length > 0);
    // a model with one hop has no "#1" chain box (the card already names provider and model); several hops keep it
    const cards = [...d.querySelectorAll('.model-card')];
    const oneHop = cards.filter(c => !/→/.test(c.textContent) && !c.querySelector('.hop-order'));
    check('single-hop models show no "#1" hop box, and no empty "Fallbacks 0 / Fallback order 1." rows', cards.length > 10 && !cards.some(c => c.querySelectorAll('.hop-order').length === 1) && !cards.some(c => /Fallbacks\s*0\b/.test(c.textContent.replace(/\s+/g, ' '))) && oneHop.length > 10, 'cards ' + cards.length);
    check('single-hop cards keep their usage line without repeating provider and model (a compact line)', !!d.querySelector('.model-card .chain .hop-compact') && !d.querySelector('.model-card .chain .hop-compact .hop-model'));
    const multi = d.querySelector('.model-card[data-id="gemma-4-31b"]');
    check('a model with real fallbacks still shows #1 → #2 …', !!multi && multi.querySelectorAll('.hop-order').length >= 2 && /#1/.test(multi.textContent) && /#2/.test(multi.textContent), multi && multi.textContent.slice(0, 200));
    check('toolbar labels point at their fields (click the name, the field gets focus)', [...d.querySelectorAll('.toolbar-field > label')].every(l => l.getAttribute('for') && d.getElementById(l.getAttribute('for'))), [...d.querySelectorAll('.toolbar-field > label')].map(l => l.getAttribute('for')).join());
    check('the admin-only panels are marked, and "view as" hides them with the editing buttons', d.querySelectorAll('.admin-only').length >= 8 && /body\.viewing-user\s*:is\([^)]*\.admin-only[^)]*\.del-btn|body\.viewing-user\s*:is\([^)]*\.del-btn[^)]*\.admin-only/.test(cssText), String(d.querySelectorAll('.admin-only').length));
    d.querySelector('#add-form-toggle').click();
    await until(() => d.querySelector('#add-model-panel label[for]'), 2000);
    const flds = [...d.querySelectorAll('#add-model-panel .field > label[for]')];
    check('form labels get linked to their fields after each redraw (Private to, Model slug, Provider …)', flds.length >= 5 && flds.every(l => d.getElementById(l.getAttribute('for'))) && flds.some(l => /Model slug/.test(l.textContent)) && !!d.querySelector('label[for="f-private"]'), String(flds.length));
    check('the "Custom bundle" tick-box label is a normal sentence, not a field-name label', !!d.querySelector('#add-model-panel label.check-label #f-custom'));
    d.querySelector('#cancel-model').click();

    const tabLabels = [...d.querySelectorAll('#provider-tabs .provider-tab-btn')].map(b => b.textContent.replace(/\s+/g, ' ').trim());
    check('provider tabs include Groq and AMD (whatever their counts are)', tabLabels.some(l => /^Groq \(\d+\)/.test(l)) && tabLabels.some(l => /^AMD \(\d+\)/.test(l)), tabLabels.join(' | '));
    const groqTab = d.querySelector('#provider-tabs [data-provider-tab="groq"]');
    if (groqTab) {
      click(w, groqTab); await sleep(300);
      const gs = d.querySelector('.sync-btn[data-provider="groq"]');
      check('the Groq tab has its sync button (Groq is in the Sync panel) and shows no error', !!gs && /Groq/.test(gs.textContent), gs && gs.textContent.trim());
      const allTab = d.querySelector('#provider-tabs [data-provider-tab="__all__"]');
      if (allTab) { click(w, allTab); await sleep(300); }
    }
    // ── 6. Provider tab remembered + API call panel ──
    const tabs = [...d.querySelectorAll('#provider-tabs button, #provider-tabs [data-tab], #provider-tabs [data-provider]')];
    check('provider tabs render', tabs.length >= 2, tabs.length + '');
    const tabOf = el => el.getAttribute('data-tab') || el.getAttribute('data-provider') || el.textContent.trim();
    const pick = tabs.find(t => /google|literouter|zai|openrouter/i.test(tabOf(t))) || tabs[1];
    if (pick) {
      click(w, pick); await sleep(1000);
      const ui3 = JSON.parse(w.localStorage.getItem('qproxy-ui') || '{}');
      check('chosen provider tab is saved', !!ui3.providerTab, JSON.stringify(ui3.providerTab));
      const apiBtn = d.querySelector('[data-sync-api]');
      if (apiBtn) {
        click(w, apiBtn);
        check('API call panel opens', !!(await until(() => d.querySelector('[data-sync-api-send]'), 4000)));
        const sendBtn = d.querySelector('[data-sync-api-send]');
        if (sendBtn) {
          click(w, sendBtn);
          check('"Send it now" shows a raw answer', !!(await until(() => d.querySelector('[data-sync-api-copy]'), 6000)));
        }
      } else console.log('SKIP API call panel (tab has no Sync button)');
    }

    // ── 7. Click to copy ──
    const copyEl = d.querySelector('.copyable[data-copy]');
    if (copyEl) {
      click(w, copyEl); await sleep(200);
      check('click-to-copy puts the text on the clipboard', w.__copied === copyEl.getAttribute('data-copy'), String(w.__copied));
      check('a toast appears', d.getElementById('toast').classList.contains('show') || d.getElementById('toast').textContent.length > 0);
    } else console.log('SKIP click-to-copy (no copyable element)');
    const saved = { 'qproxy-admin-key': KEY, 'qproxy-ui': w.localStorage.getItem('qproxy-ui') };
    dom.window.close();

    // ── 8. Reload with the saved key: no login flash, settings restored ──
    dom = await openAdmin('', saved); dones.push(dom);
    w = dom.window; d = w.document;
    check('saved key adds the autologin class before anything paints', d.documentElement.classList.contains('autologin'));
    check('dashboard opens by itself', !!(await until(() => d.getElementById('dashboard').hidden === false)));
    check('autologin class is removed once signed in', !d.documentElement.classList.contains('autologin'));
    check('login gate was never shown on the way', d.getElementById('login-gate').style.display === 'none');
    check('Group by request is restored', d.getElementById('log-group').checked === true);
    dom.window.close();

    // ── 9. Rejected saved key ──
    dom = await openAdmin('', { 'qproxy-admin-key': 'stale' }); dones.push(dom);
    w = dom.window; d = w.document;
    check('stale saved key falls back to the login screen with a message', !!(await until(() => /rejected/i.test(d.getElementById('login-error').textContent))));
    check('stale key is forgotten', w.localStorage.getItem('qproxy-admin-key') === null);
    check('autologin class removed after rejection', !d.documentElement.classList.contains('autologin'));
    dom.window.close();

    // ── 10. ?key= in the URL signs in and is stripped ──
    dom = await openAdmin('?key=' + KEY); dones.push(dom);
    w = dom.window; d = w.document;
    check('?key= signs in', !!(await until(() => d.getElementById('dashboard').hidden === false)));
    check('?key= is removed from the address bar', !/key=/.test(w.location.search), w.location.href);
    // Collapsible sections, "Most used" and the model list's "show more"
    await until(() => d.querySelectorAll('#providers .provider-group').length > 0);
    const secState = (k) => { const s = d.querySelector(`section[data-collapse="${k}"]`); return s && s.querySelector(':scope > .sec-body') ? s.querySelector(':scope > .sec-body').hidden : null; };
    check('Model tester, Defaults and Reasoning schemas start collapsed', secState('tester') === true && secState('defaults') === true && secState('schemas') === true, [secState('tester'), secState('defaults'), secState('schemas')].join());
    click(w, d.querySelector('section[data-collapse="defaults"] > .section-head'));
    check('clicking a collapsed section\'s header opens it, and its inner elements are still the same ones (id kept)', secState('defaults') === false && !!d.getElementById('defaults-body'));
    click(w, d.querySelector('section[data-collapse="defaults"] > .section-head'));
    check('clicking the header again collapses it', secState('defaults') === true);
    check('Models, Catalog, Usage, User activity and Logs are collapsible too, and start open', ['models', 'catalog', 'usage', 'activity', 'logs'].every(k => secState(k) === false), ['models', 'catalog', 'usage', 'activity', 'logs'].map(secState).join());
    click(w, d.querySelector('section[data-collapse="logs"] > .section-head'));
    check('collapsing Logs hides its body and keeps the log container in the page', secState('logs') === true && !!d.getElementById('log-count'));
    click(w, d.querySelector('section[data-collapse="logs"] > .section-head'));
    check('opening Logs again shows it', secState('logs') === false);
    const qu = d.querySelectorAll('#quick-usage .quick-usage-item');
    check('Most used: only the first line is visible, the rest sit in a folded block with a "Show N more" button', qu.length < 2 || (d.querySelector('.qu-rest') && d.querySelector('.qu-rest').hidden && /^Show \d+ more$/.test(d.querySelector('.qu-more').textContent)), String(qu.length));
    if (d.querySelector('.qu-more')) { click(w, d.querySelector('.qu-more')); check('Most used: "Show N more" unfolds the rest and the button turns into "Show fewer"', d.querySelector('.qu-rest').hidden === false && d.querySelector('.qu-more').textContent === 'Show fewer'); }
    dom.window.close();

    // ── 11. Stay signed in unticked: nothing stored; Sign out clears ──
    dom = await openAdmin(''); dones.push(dom);
    w = dom.window; d = w.document; await sleep(200);
    d.getElementById('stay-signed-in').checked = false;
    setVal(w, d.getElementById('key-input'), KEY); click(w, d.getElementById('key-submit'));
    await until(() => d.getElementById('dashboard').hidden === false);
    check('unticked Stay signed in stores no key', w.localStorage.getItem('qproxy-admin-key') === null);
    w.localStorage.setItem('qproxy-admin-key', KEY);
    check('Sign out button exists', !!d.getElementById('signout-btn'));
    dom.window.close();

    // ── 12. The user dashboard (/dashboard): the Admin page in read-only user mode ──
    {
      const openDash = async (storage) => JSDOM.fromURL(BASE + '/dashboard', {
        runScripts: 'dangerously', resources: new LocalOnly(), pretendToBeVisual: true,
        beforeParse(w) {
          w.fetch = (u, o) => fetch(new URL(u, BASE), o); w.AbortController = AbortController; w.scrollTo = () => {};
          w.matchMedia = w.matchMedia || (() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }));
          w.navigator.clipboard = { writeText: async t => { w.__copied = t; } };
          if (storage) for (const k of Object.keys(storage)) w.localStorage.setItem(k, storage[k]);
        }
      });
      const udom = await openDash(); dones.push(udom);
      const uw = udom.window, ud = uw.document;
      await sleep(300);
      check('/dashboard: user mode — title, login wording, and no mention of the admin key', ud.title === 'Q-Proxy' && ud.documentElement.classList.contains('user-mode') && /Sign in with your key/.test(ud.querySelector('#login-gate .login-card p').textContent) && ud.getElementById('key-submit').textContent === 'Sign in' && !/admin key/i.test(ud.getElementById('login-gate').textContent));
      setVal(uw, ud.getElementById('key-input'), 'wrong-key'); click(uw, ud.getElementById('key-submit'));
      check('/dashboard: a wrong key shows a message and stays on the login card', !!(await until(() => /not valid/i.test(ud.getElementById('login-error').textContent))) && ud.getElementById('dashboard').hidden === true);
      setVal(uw, ud.getElementById('key-input'), 'testkey'); click(uw, ud.getElementById('key-submit'));
      check('/dashboard: the right key opens the dashboard as Q', !!(await until(() => ud.getElementById('dashboard').hidden === false && ud.getElementById('acct-who').textContent === 'Q')));
      check('/dashboard: the key is remembered under its own name, never as the admin key', uw.localStorage.getItem('qproxy-user-key') === 'testkey' && uw.localStorage.getItem('qproxy-admin-key') === null);
      check('/dashboard: same dashboard — model cards, provider tabs, filters, logs', ud.querySelectorAll('.model-card').length > 10 && ud.querySelectorAll('#provider-tabs .provider-tab-btn').length > 3 && !!ud.getElementById('filter-search') && !!ud.getElementById('logs-view'));
      check('/dashboard: read-only — viewing-user is on and the editing buttons/panels are covered by the hide rule', ud.body.classList.contains('viewing-user') && /body\.viewing-user\s*:is\([^)]*\.edit-btn/.test(ud.documentElement.innerHTML));
      check('/dashboard: nothing of the owner\'s usage or credits is loaded (no stats, warnings, usage table, schemas, quick usage)', ud.getElementById('usage-grid').children.length === 0 && ud.getElementById('stats').children.length === 0 && ud.getElementById('warnings').children.length === 0 && ud.getElementById('quick-usage').children.length === 0 && !/requests yet|ran out|turned paid/.test(ud.getElementById('providers').textContent), JSON.stringify({ usage: ud.getElementById('usage-grid').children.length, stats: ud.getElementById('stats').children.length, warn: ud.getElementById('warnings').children.length, quick: ud.getElementById('quick-usage').children.length, txt: (ud.getElementById('providers').textContent.match(/requests yet|ran out|turned paid/) || [''])[0] }));
      check('/dashboard: the view-as picker, "Admin" label and Clear-logs button are hidden for users', /html\.user-mode\s*:is\([^)]*#view-as[^)]*#log-clear-btn/.test(ud.documentElement.innerHTML));
      check('/dashboard: the account box shows the base URL', ud.getElementById('acct-base').textContent === BASE + '/v1');
      click(uw, ud.getElementById('acct-copy')); await sleep(80);
      check('/dashboard: Copy puts the base URL on the clipboard', uw.__copied === BASE + '/v1');
      setVal(uw, ud.getElementById('acct-name'), 'Alex'); ud.getElementById('acct-form').dispatchEvent(new uw.Event('submit', { cancelable: true, bubbles: true }));
      check('/dashboard: saving a display name confirms it and shows it', !!(await until(() => /Saved/.test(ud.getElementById('acct-msg').textContent) && ud.getElementById('acct-who').textContent === 'Alex')));
      setVal(uw, ud.getElementById('acct-name'), '<script>'); ud.getElementById('acct-form').dispatchEvent(new uw.Event('submit', { cancelable: true, bubbles: true }));
      check('/dashboard: a bad name shows the server\'s message and keeps the old one', !!(await until(() => /letters, numbers/i.test(ud.getElementById('acct-msg').textContent))) && ud.getElementById('acct-who').textContent === 'Alex');
      // ── own bundles: build, change, delete ──
      const mineApi = async () => (await (await fetch(BASE + '/dashboard/api/mybundles', { headers: { Authorization: 'Bearer testkey' } })).json());
      uw.confirm = () => true;
      check('/dashboard: "New bundle" button and a bundle counter are there', !!ud.getElementById('mine-new') && /^0 of 20 bundles$/.test(ud.getElementById('mine-count').textContent), ud.getElementById('mine-count').textContent);
      click(uw, ud.getElementById('mine-new'));
      check('/dashboard: the editor opens with one empty hop and a list of the owner\'s models grouped by provider', ud.getElementById('mine-editor').hidden === false && ud.querySelectorAll('.mine-hop').length === 1 && ud.querySelectorAll('.mine-src optgroup').length > 2 && ud.querySelectorAll('.mine-src option').length > 20);
      click(uw, ud.getElementById('mine-save'));
      check('/dashboard: saving with no model chosen says so (nothing is sent)', /choose a model/i.test(ud.getElementById('mine-status').textContent));
      const pick = (row, value) => { const sel = ud.querySelectorAll('.mine-hop')[row].querySelector('.mine-src'); sel.value = value; sel.dispatchEvent(new uw.Event('change', { bubbles: true })); };
      pick(0, 'gemma-4-31b-nv|0');
      const thinkBox = () => ud.querySelectorAll('.mine-hop')[0].querySelector('input[data-rk="enable_thinking"]');
      check('/dashboard: choosing a model shows that hop\'s settings (its thinking switch, on by default) and a time limit', !!thinkBox() && thinkBox().checked === true && !!ud.querySelector('.mine-hop [data-tm]'));
      thinkBox().checked = false; thinkBox().dispatchEvent(new uw.Event('change', { bubbles: true }));
      click(uw, ud.getElementById('mine-add-hop'));
      pick(1, 'gemma-4-31b-g|0');
      click(uw, ud.querySelectorAll('.mine-hop')[1].querySelector('.mine-up'));
      check('/dashboard: a hop can be moved up (and the settings stay with it)', ud.querySelectorAll('.mine-hop')[0].querySelector('.mine-src').value === 'gemma-4-31b-g|0' && ud.querySelectorAll('.mine-hop')[1].querySelector('input[data-rk="enable_thinking"]').checked === false);
      click(uw, ud.querySelectorAll('.mine-hop')[0].querySelector('.mine-down'));
      setVal(uw, ud.getElementById('mine-id'), 'zz-ui-mine'); setVal(uw, ud.getElementById('mine-notes'), 'from the ui test');
      click(uw, ud.getElementById('mine-save'));
      check('/dashboard: saving shows the new bundle as a card with two chained hops, marked "yours", with Edit and Delete', !!(await until(() => ud.querySelector('.model-card[data-id="zz-ui-mine"]'), 4000)) && /yours/.test(ud.querySelector('.model-card[data-id="zz-ui-mine"]').textContent) && ud.querySelectorAll('.model-card[data-id="zz-ui-mine"] .hop-order').length === 2 && !!ud.querySelector('.model-card[data-id="zz-ui-mine"] .mine-edit-btn') && !!ud.querySelector('.model-card[data-id="zz-ui-mine"] .mine-del-btn'));
      const saved = (await mineApi()).bundles['zz-ui-mine'];
      check('/dashboard: only the changed setting was sent (thinking off on the first hop); the second hop carries no override', !!saved && saved.hops.length === 2 && saved.hops[0].ref === 'gemma-4-31b-nv' && saved.hops[0].overrides.reasoning.enable_thinking === false && !saved.hops[1].overrides && saved.notes === 'from the ui test', JSON.stringify(saved));
      check('/dashboard: it is in the "Custom bundles" tab and the counter says 1 of 20', /Custom bundles \(\d+\)/.test(ud.getElementById('provider-tabs').textContent) && /^1 of 20 bundles$/.test(ud.getElementById('mine-count').textContent));
      check('/dashboard: the owner\'s own cards have no Edit/Delete for users (only bundles the user made do)', ud.querySelectorAll('.model-card .mine-edit-btn').length === 1);
      click(uw, ud.querySelector('.model-card[data-id="zz-ui-mine"] .mine-edit-btn'));
      check('/dashboard: Edit opens it again with the name locked and the saved setting (thinking off) in place', ud.getElementById('mine-id').readOnly === true && ud.getElementById('mine-id').value === 'zz-ui-mine' && ud.querySelectorAll('.mine-hop').length === 2 && ud.querySelectorAll('.mine-hop')[0].querySelector('input[data-rk="enable_thinking"]').checked === false);
      click(uw, ud.getElementById('mine-cancel'));
      check('/dashboard: Cancel closes the editor', ud.getElementById('mine-editor').hidden === true);
      click(uw, ud.querySelector('.model-card[data-id="zz-ui-mine"] .mine-del-btn'));
      check('/dashboard: Delete removes the card and the saved bundle', !!(await until(() => !ud.querySelector('.model-card[data-id="zz-ui-mine"]'), 4000)) && !(await mineApi()).bundles['zz-ui-mine'] && /^0 of 20 bundles$/.test(ud.getElementById('mine-count').textContent));
      const adom = await openAdmin('?key=' + KEY); dones.push(adom);
      const ad = adom.window.document;
      await until(() => [...ad.querySelectorAll('#view-as option')].length > 1);
      check('Admin "View as" lists the display name next to the id: "Alex · Q (owner)"', [...ad.querySelectorAll('#view-as option')].some(o => o.value === 'Q' && /^View as Alex · Q \(owner\)$/.test(o.textContent)), [...ad.querySelectorAll('#view-as option')].map(o => o.textContent).join(' | '));
      adom.window.close();
      click(uw, ud.getElementById('signout-btn'));
      check('/dashboard: Sign out forgets the key', uw.localStorage.getItem('qproxy-user-key') === null);
      await sleep(300); uw.close();
      // a saved key signs in by itself, without a flash of the login card
      const sdom = await openDash({ 'qproxy-user-key': 'testkey' }); dones.push(sdom);
      check('/dashboard: a saved key signs in by itself', !!(await until(() => sdom.window.document.getElementById('dashboard').hidden === false)) && sdom.window.document.documentElement.classList.contains('autologin') === false);
      await sleep(300); sdom.window.close();
    }

    // ── 14. Admin: who did what — log lines per user, and the User activity section ──
    {
      await fetch(BASE + '/dashboard/api/mybundles', { method: 'POST', headers: { Authorization: 'Bearer testkey', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'q-mix', hops: [{ ref: 'gemma-4-31b-nv', hop: 0, overrides: { reasoning: { enable_thinking: false }, timeoutMs: 20000 } }] }) });
      const udom2 = await openAdmin('?key=' + KEY); dones.push(udom2);
      const uw2 = udom2.window, u2 = uw2.document;
      await until(() => u2.querySelectorAll('#ua-bundles .ua-bundle').length >= 2, 6000);
      check('User activity: lists every user\'s bundles with the hops and the settings they changed', u2.querySelectorAll('#ua-bundles .ua-bundle').length === 2 && /q-mix/.test(u2.getElementById('ua-bundles').textContent) && /enable_thinking=false/.test(u2.getElementById('ua-bundles').textContent) && /time limit 20000 ms/.test(u2.getElementById('ua-bundles').textContent) && /u1-mix/.test(u2.getElementById('ua-bundles').textContent) && /NVIDIA NIM/.test(u2.getElementById('ua-bundles').textContent), u2.getElementById('ua-bundles').textContent.slice(0, 300));
      check('User activity: the change history shows who created what (with the settings)', u2.querySelectorAll('#ua-events .ua-ev').length >= 2 && /create/.test(u2.getElementById('ua-events').textContent) && /time limit 20000 ms/.test(u2.getElementById('ua-events').textContent) && /user1/.test(u2.getElementById('ua-events').textContent) && /delete/.test(u2.getElementById('ua-events').textContent), u2.getElementById('ua-events').textContent.slice(0, 200));
      check('User activity: one chip per user plus All; the count line adds up', [...u2.querySelectorAll('#ua-chips .log-chip')].map(b => b.getAttribute('data-uafocus') || 'All').join(',') === 'All,Q,user1' && /Alex · Q/.test(u2.getElementById('ua-chips').textContent) && /^2 bundles · \d+ changes$/.test(u2.getElementById('ua-count').textContent), u2.getElementById('ua-chips').textContent + ' / ' + u2.getElementById('ua-count').textContent);
      const uaChip = name => u2.querySelector(`#ua-chips [data-uafocus="${name}"]`);
      click(uw2, uaChip('user1'));
      check('User activity: following only user1 hides everyone else\'s bundles and changes', u2.querySelectorAll('#ua-bundles .ua-bundle').length === 1 && /u1-mix/.test(u2.getElementById('ua-bundles').textContent) && !/q-mix/.test(u2.getElementById('ua-bundles').textContent) && u2.querySelectorAll('#ua-events .ua-ev').length === 1 && /^1 bundle · 1 change$/.test(u2.getElementById('ua-count').textContent) && !/Q\b/.test(u2.getElementById('ua-events').textContent.replace(/user1/g, '')));
      click(uw2, uaChip('Q'));
      check('User activity: following user1 and Q shows both', u2.querySelectorAll('#ua-bundles .ua-bundle').length === 2);
      click(uw2, uaChip('user1'));
      check('User activity: following only Q hides user1', u2.querySelectorAll('#ua-bundles .ua-bundle').length === 1 && /q-mix/.test(u2.getElementById('ua-bundles').textContent) && !/u1-mix/.test(u2.getElementById('ua-events').textContent));
      click(uw2, u2.querySelector('#ua-chips [data-uafocus-all]'));
      check('User activity: All brings everyone back', u2.querySelectorAll('#ua-bundles .ua-bundle').length === 2);
      const viewBtn = u2.querySelector('[data-uaview="Q"]');
      check('User activity: each user has a "View as" button', !!viewBtn, u2.getElementById('ua-bundles').innerHTML.slice(0, 300));
      if (viewBtn) click(uw2, viewBtn);
      await until(() => u2.body.classList.contains('viewing-user'), 3000);
      check('User activity: "View as" on a user switches the panel to that user\'s view', u2.body.classList.contains('viewing-user') && u2.getElementById('view-as').value === 'Q' && u2.getElementById('view-as-banner').hidden === false, u2.getElementById('view-as').value);
      u2.getElementById('view-as').value = ''; u2.getElementById('view-as').dispatchEvent(new uw2.Event('change', { bubbles: true }));
      await until(() => !u2.body.classList.contains('viewing-user'), 3000);
      // log lines per user
      await until(() => u2.querySelectorAll('.log-line').length > 5, 6000);
      const lines = () => u2.querySelectorAll('#logs-view .log-line').length;
      const luChip = name => u2.querySelector(`#log-user-chips [data-luser="${name === 'System' ? '' : name}"]`);
      check('Logs: user chips — All, System and each user', [...u2.querySelectorAll('#log-user-chips .log-chip')].map(b => b.id === 'log-user-all' ? 'All' : b.getAttribute('data-luser') === '' ? 'System' : b.getAttribute('data-luser')).join(',') === 'All,System,Q' && /Alex · Q/.test(u2.getElementById('log-user-chips').textContent), u2.getElementById('log-user-chips').textContent);
      const all = lines();
      click(uw2, luChip('System')); await until(() => lines() < all, 3000);
      const noSystem = lines();
      check('Logs: switching System off hides the lines that belong to no user', noSystem > 0 && noSystem < all, `${all} → ${noSystem}`);
      click(uw2, luChip('Q')); await until(() => lines() === 0, 3000);
      check('Logs: switching Q off as well leaves nothing to show', lines() === 0 && !luChip('Q').classList.contains('on') && !luChip('System').classList.contains('on'));
      click(uw2, luChip('System')); await until(() => lines() > 0, 3000);
      check('Logs: System back on and Q off shows only system lines', lines() > 0 && lines() === all - noSystem, `${lines()} vs ${all - noSystem}`);
      click(uw2, u2.getElementById('log-user-all')); await until(() => lines() === all || lines() > all - 1, 3000);
      check('Logs: All shows everything again', lines() >= all && luChip('Q').classList.contains('on') && luChip('System').classList.contains('on'));
      click(uw2, luChip('Q'));
      await sleep(400);
      check('Logs: the choice is remembered in this browser', (() => { try { return JSON.parse(uw2.localStorage.getItem('qproxy-ui')).logs.usersOff.includes('Q'); } catch (_) { return false; } })());
      await sleep(300); udom2.window.close();
    }

    // ── 13. A variant (same provider + model, own settings) points back to the plain model ──
    {
      const ah = { 'X-Admin-Key': KEY, 'Content-Type': 'application/json' };
      for (const [id, extra] of [['zz-var-base', {}], ['zz-var-nothink', { reasoning: { enable_thinking: false }, reasoningSchema: 'chat-template-thinking-toggle' }]]) {
        const rr = await fetch(BASE + '/admin/api/models', { method: 'POST', headers: ah, body: JSON.stringify({ id, entry: { model: 'zz-model', provider: 'groq', status: 'active', limitType: 'rate-limited', ...extra } }) }); await rr.text();
      }
      const vdom = await openAdmin('?key=' + KEY); dones.push(vdom);
      const vd = vdom.window.document;
      await until(() => vd.querySelector('.model-card[data-id="zz-var-nothink"]'), 6000);
      const vn = vd.querySelector('.model-card[data-id="zz-var-nothink"]'), vb = vd.querySelector('.model-card[data-id="zz-var-base"]');
      check('a variant card says which plain model it is based on', !!vn && /variant of\s*zz-var-base/.test(vn.querySelector('.variant-line') ? vn.querySelector('.variant-line').textContent : ''), vn && vn.textContent.slice(0, 160));
      check('the plain model has no variant line', !!vb && !vb.querySelector('.variant-line'));
      await until(() => vd.getElementById('dashboard').hidden === false, 4000); await sleep(400);   // let the page finish signing in before it is closed
      vdom.window.close();
      for (const id of ['zz-var-base', 'zz-var-nothink']) { const rr = await fetch(BASE + '/admin/api/models/' + id, { method: 'DELETE', headers: ah }); await rr.text(); }
    }

    // ── 15. Durations take ms / s / min, and Stop appears for a request finishing after its client left (last: it saves settings, which the User activity counts above must not see) ──
    {
      const ndom = await openAdmin('?key=' + KEY); dones.push(ndom);
      const w = ndom.window, d = w.document;
      await until(() => d.getElementById('dashboard').hidden === false && d.querySelector('.edit-btn[data-edit="glm-5.3-nv"]'), 8000); await sleep(400);
      const scenFile = path.join(dir, 'test', 'scenario.json');
      const scenBefore = fs.readFileSync(scenFile, 'utf8');
      w.alert = () => {};
      const eb = d.querySelector('.edit-btn[data-edit="glm-5.3-nv"]');
      check('duration: the staged glm-5.3-nv model has an Edit button', !!eb);
      if (eb) {
        click(w, eb);
        const tNum = await until(() => d.querySelector('#hop-list .dur-num[data-f="timeoutMs"]'));
        const tUnit = tNum && tNum.parentElement.querySelector('.dur-unit');
        check('duration: 1800000 ms shows as 30 with unit min (largest unit that divides evenly)', !!tNum && tNum.value === '30' && tUnit.value === 'min', tNum && (tNum.value + ' ' + (tUnit && tUnit.value)));
        check('duration: one control for every provider — the old minutes-only label is gone', !/Timeout, minutes|Timeout ms/.test(d.getElementById('hop-list').textContent));
        check('duration: all three units are offered', [...tUnit.options].map(o => o.value).join() === 'ms,s,min');
        const iNum = d.querySelector('#hop-list .dur-num[data-f="idleTimeoutMs"]');
        check('duration: the silence-limit field uses the same control', !!iNum && !!iNum.parentElement.querySelector('.dur-unit'));
        // 90 seconds
        tUnit.value = 's'; tUnit.dispatchEvent(new w.Event('change', { bubbles: true }));
        setVal(w, tNum, '90');
        // 800 ms on the silence limit
        const iUnit = iNum.parentElement.querySelector('.dur-unit');
        iUnit.value = 'ms'; iUnit.dispatchEvent(new w.Event('change', { bubbles: true }));
        setVal(w, iNum, '2500');
        click(w, d.getElementById('submit-model'));
        await sleep(900);
        let saved = (await (await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': KEY } })).json());
        saved = (saved.models || saved)['glm-5.3-nv'] || {};
        check('duration: 90 with unit s is saved as 90000 ms', saved.timeoutMs === 90000, JSON.stringify(saved));
        check('duration: 2500 with unit ms is saved as 2500 ms', saved.idleTimeoutMs === 2500, JSON.stringify(saved));
        // reopen: shows 90 s and 2500 ms, then put the original back
        click(w, d.querySelector('.edit-btn[data-edit="glm-5.3-nv"]'));
        const t2 = await until(() => { const e = d.querySelector('#hop-list .dur-num[data-f="timeoutMs"]'); return e && e.value === '90' ? e : null; });
        check('duration: reopened, 90000 ms shows as 90 s and 2500 ms as 2500 ms', !!t2 && t2.parentElement.querySelector('.dur-unit').value === 's' && d.querySelector('#hop-list .dur-num[data-f="idleTimeoutMs"]').value === '2500' && d.querySelector('#hop-list .dur-num[data-f="idleTimeoutMs"]').parentElement.querySelector('.dur-unit').value === 'ms');
        const t3 = d.querySelector('#hop-list .dur-num[data-f="timeoutMs"]'); const u3 = t3.parentElement.querySelector('.dur-unit');
        u3.value = 'min'; u3.dispatchEvent(new w.Event('change', { bubbles: true })); setVal(w, t3, '30');
        const i3 = d.querySelector('#hop-list .dur-num[data-f="idleTimeoutMs"]'); setVal(w, i3, ''); 
        click(w, d.getElementById('submit-model')); await sleep(900);
        let back = (await (await fetch(BASE + '/admin/api/models', { headers: { 'X-Admin-Key': KEY } })).json()); back = (back.models || back)['glm-5.3-nv'] || {};
        check('duration: 30 min is saved back as 1800000 ms and an empty box clears the silence limit', back.timeoutMs === 1800000 && back.idleTimeoutMs === undefined, JSON.stringify(back));
      }

      // Defaults panel
      const dNum = await until(() => d.querySelector('#defaults-body .dur-num[data-dp="nvidia"][data-dk="timeoutMs"]'), 4000);
      check('duration: the Defaults table uses number + unit too', !!dNum && !!dNum.parentElement.querySelector('.dur-unit'));
      if (dNum) {
        const du = dNum.parentElement.querySelector('.dur-unit');
        du.value = 's'; setVal(w, dNum, '45');
        const gl = d.querySelector('#defaults-body .dur-num[data-dg="patientTimeoutMs"]');
        const gu = gl.parentElement.querySelector('.dur-unit'); gu.value = 'min'; setVal(w, gl, '25');
        click(w, d.getElementById('defaults-save')); await sleep(900);
        const dj = await (await fetch(BASE + '/admin/api/defaults', { headers: { 'X-Admin-Key': KEY } })).json();
        check('duration: Defaults saves 45 s as 45000 ms and 25 min as 1500000 ms', dj.saved && dj.saved.providers.nvidia && dj.saved.providers.nvidia.timeoutMs === 45000 && dj.saved.global.patientTimeoutMs === 1500000, JSON.stringify(dj.saved));
        w.confirm = () => true; click(w, d.getElementById('defaults-reset')); await sleep(700);
      }

      // Stop button: a request whose client left while it is still waiting
      fs.writeFileSync(scenFile, JSON.stringify({ mode: 'hang' }));
      const acU = new AbortController();
      const pU = fetch(BASE + '/v1/chat/completions', { method: 'POST', signal: acU.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'glm-5.3-nv', stream: true, messages: [{ role: 'user', content: 'hi' }] }) }).catch(() => 'aborted');
      await sleep(500);
      const liveBtn = await until(() => d.querySelector('#inflight-strip [data-stop-rid]'), 9000, 250);
      check('stop: a call whose client is still connected has a Stop button too', !!liveBtn && !/client left/.test(d.getElementById('inflight-strip').textContent), d.getElementById('inflight-strip').textContent.slice(0, 200));
      acU.abort(); await pU;
      const stopBtn = await until(() => /client left/.test(d.getElementById('inflight-strip').textContent) && d.querySelector('#inflight-strip [data-stop-rid]'), 12000, 250);
      check('stop: a request finishing for nobody gets a Stop button in the in-progress strip', !!stopBtn && /client left/.test(d.getElementById('inflight-strip').textContent), d.getElementById('inflight-strip').textContent.slice(0, 200));
      if (stopBtn) {
        click(w, stopBtn);
        const gone = await until(async () => !((await (await fetch(BASE + '/admin/api/inflight', { headers: { 'X-Admin-Key': KEY } })).json()).requests || []).length, 6000, 250);
        check('stop: pressing it ends the request (it leaves the in-progress list)', !!gone);
        await until(() => !d.querySelector('#inflight-strip [data-stop-rid]'), 6000, 250);
        check('stop: and the button goes away', !d.querySelector('#inflight-strip [data-stop-rid]'));
      }
      fs.writeFileSync(scenFile, scenBefore);

    // 16: catalog / limits / model cards tools, section guide, log peek + jump arrows (same window as 15, last)
      click(w, d.getElementById('tool-allmodels-btn'));
      const amOk = await until(() => /Already linked|Not linked|No API key|Couldn't/.test(d.getElementById('tool-allmodels').textContent), 15000, 300);
      check('all models: the button opens a list per provider', !d.getElementById('tool-allmodels').hidden && !!amOk && /NVIDIA/i.test(d.getElementById('tool-allmodels').textContent), d.getElementById('tool-allmodels').textContent.slice(0, 200));
      check('all models: paid / unreachable models are behind a checkbox', !!d.getElementById('am-paid') && d.getElementById('am-paid').checked === false);
      click(w, d.getElementById('tool-limits-btn'));
      const limOk = await until(() => d.querySelectorAll('#tool-limits tbody tr').length > 0, 6000, 200);
      check('limits editor: Google rows load into a table', !!limOk && /RPM/.test(d.getElementById('tool-limits').textContent));
      const ps = d.getElementById('lim-prov'); setVal(w, ps, 'literouter', 'change');
      const litOk = await until(() => /Free daily cap/.test(d.getElementById('tool-limits').textContent), 6000, 200);
      check('limits editor: switching to Literouter shows its own columns', !!litOk);
      click(w, d.getElementById('tool-cards-btn'));
      const mcOk = await until(() => d.getElementById('mc-text'), 6000, 200);
      check('model cards: the paste box opens', !!mcOk && d.getElementById('tool-allmodels').hidden && d.getElementById('tool-limits').hidden);
      if (mcOk) {
        setVal(w, d.getElementById('mc-model-custom'), 'nvidia/zz/ui-card'); setVal(w, d.getElementById('mc-text'), 'Context window: 8,000 tokens\nLicense: MIT');
        click(w, d.getElementById('mc-save'));
        const saved = await until(() => /Saved \d/.test((d.getElementById('mc-msg') || {}).textContent || ''), 6000, 200);
        check('model cards: saving shows how many key lines were found', !!saved && /2 key lines/.test(d.getElementById('mc-msg').textContent), (d.getElementById('mc-msg') || {}).textContent);
        await fetch(BASE + '/admin/api/model-card?provider=nvidia&model=zz%2Fui-card', { method: 'DELETE', headers: { 'X-Admin-Key': KEY } });
        try { fs.unlinkSync(path.join(dir, 'model-cards.json')); } catch (_) {}
      }
      // section guide (side panel)
      await until(() => d.querySelectorAll('#sg-list button').length >= 4, 5000, 100);
      const sgBtns = d.querySelectorAll('#sg-list button').length;
      check('section guide: the side panel lists the page sections', !d.getElementById('section-guide').hidden && sgBtns >= 4, 'buttons=' + sgBtns);
      check('section guide: on a window narrower than 1100px it starts folded, with the tab showing', !d.getElementById('section-guide').classList.contains('open') && !d.getElementById('sg-tab').hidden);
      click(w, d.getElementById('sg-tab'));
      check('section guide: opening it docks the panel and the page makes room for it', d.getElementById('section-guide').classList.contains('open') && d.body.classList.contains('sg-docked'));
      check('section guide: no arrow buttons left, only the list', !d.getElementById('sg-up') && !d.getElementById('sg-down') && !d.getElementById('sg-menu'));
      let scrolled = null; const logsSec = d.getElementById('logs-view').closest('section'); logsSec.scrollIntoView = () => { scrolled = true; };
      const logBtn = [...d.querySelectorAll('#sg-list button')].find(b => /^Logs$/.test(b.textContent.trim()));
      if (logBtn) click(w, logBtn);
      check('section guide: picking a section jumps to it and highlights it', scrolled === true && !!logBtn && logBtn.classList.contains('on'));
      click(w, d.getElementById('sg-close'));
      check('section guide: the close button folds the panel into a tab and gives the page its width back', !d.getElementById('section-guide').classList.contains('open') && !d.body.classList.contains('sg-docked') && !d.getElementById('sg-tab').hidden);
      click(w, d.getElementById('sg-tab'));
      check('section guide: the tab opens it again', d.getElementById('section-guide').classList.contains('open') && d.getElementById('sg-tab').hidden);
      // logs: 12+ requests, grouped; only the newest 10 are fully open, older ones show a short preview
      fs.writeFileSync(scenFile, JSON.stringify({ mode: 'nonstream', json: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: {} } }));
      for (let i = 0; i < 13; i++) await (await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer testkey' }, body: JSON.stringify({ model: 'glm-5.3-nv', messages: [{ role: 'user', content: 'p' + i }] }) })).text();
      const gb = d.getElementById('log-group'); if (!gb.checked) { gb.checked = true; gb.dispatchEvent(new w.Event('change', { bubbles: true })); }
      click(w, d.getElementById('log-refresh-btn')); await sleep(900);
      const groups = d.querySelectorAll('#logs-view .log-group').length, peeks = d.querySelectorAll('#logs-view .log-peek').length;
      check('logs: only the newest 10 requests are fully open, the older ones show a preview', groups > 10 && peeks === groups - 10, `groups=${groups} peeks=${peeks}`);
      const lastGroup = [...d.querySelectorAll('#logs-view .log-group')].pop();
      check('logs: the newest request is fully open', !!lastGroup && !lastGroup.querySelector('.log-peek'));
      const firstPeek = d.querySelector('#logs-view .log-peek');
      if (firstPeek) { click(w, firstPeek); await sleep(300); check('logs: clicking a preview opens that request fully', d.querySelectorAll('#logs-view .log-peek').length === peeks - 1); }
      const viewEl = d.getElementById('logs-view'); let to = null; viewEl.scrollTo = (o) => { to = o; };
      click(w, d.getElementById('log-jump-end'));
      check('logs: the ⤓ arrow scrolls to the very latest line', to && typeof to.top === 'number');
      to = null; click(w, d.getElementById('log-jump-next')); check('logs: the ↓ arrow scrolls to the next section', to && typeof to.top === 'number');
      to = null; click(w, d.getElementById('log-jump-prev')); check('logs: the ↑ arrow scrolls to the previous section', to && typeof to.top === 'number');
      fs.writeFileSync(scenFile, scenBefore);
    }

  } finally {
    finished = true;
    for (const x of dones) { try { x.window.close(); } catch (_) {} }
    child.kill('SIGTERM');
    await sleep(300);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  finished = true;
  console.log(`\n${failures ? 'SOME FAILED' : 'ALL PASS'} — ${passes} pass / ${failures} fail`);
  process.exit(failures ? 1 : 0);
}
// A page request that finishes just AFTER its window was closed rejects inside the page's own code (document is gone).
// That is a teardown race, not a bug in the admin page, so it is ignored once the test run is over - never before.
let finished = false;
process.on('unhandledRejection', (e) => {
  if (finished && /127\.0\.0\.1:\d+\/(admin|me|dashboard)/.test(String(e && e.stack))) return;
  console.error(e); process.exit(2);
});
main().catch(e => { console.error(e); process.exit(2); });
