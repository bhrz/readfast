'use strict';

const $ = (sel) => document.querySelector(sel);
let state;
let adaptive; // adaptive_v1 data (lib/pacing.js)

function show(name) {
  for (const v of document.querySelectorAll('body > section')) v.hidden = v.id !== `view-${name}`;
}

function openSetup(step) {
  const url = browser.runtime.getURL('setup/setup.html' + (step ? `?step=${step}` : ''));
  browser.tabs.create({ url });
  window.close();
}

function renderMain() {
  const s = FRStore.summary(state);
  const t = state.training;

  $('#cur-wpm').textContent = s.current;
  $('#goal-wpm').textContent = s.goal;
  $('#bar-fill').style.width = `${Math.round(s.progress * 100)}%`;
  $('#bar').setAttribute('aria-valuenow', Math.round(s.progress * 100));
  $('#week').textContent = s.week > s.weeks ? 'Plan complete' : `Week ${s.week} of ${s.weeks}`;
  $('#sessions').textContent = `${s.sessionCount} session${s.sessionCount === 1 ? '' : 's'}`;

  selectMethod(t.method, false);
  drawSpark(s.history);
  renderSettings();

  $('#goal-summary').textContent = `${s.goal} wpm in ${s.weeks} weeks`;
}

/** Where an adaptive session would start (global baseline; the page's domain may differ). */
function adaptiveStart() {
  return Math.round(FRPacing.startPaceFor(adaptive, null, state.profile && state.profile.baselineWpm));
}

function renderMethodDetails() {
  const t = state.training;
  if (adaptive.enabled) {
    const w = adaptiveStart();
    $('#pacer-detail').textContent = `Guide sweeps each line · auto from ${w} wpm`;
    $('#chunk-detail').textContent = `Words at a glance · auto from ${w} wpm`;
    return;
  }
  $('#pacer-detail').textContent = `Guide sweeps each line · ${t.pacer.wpm} wpm`;
  $('#chunk-detail').textContent = `${t.chunk.size} words at a glance · ${t.chunk.wpm} wpm`;
}

function selectMethod(method, persist = true) {
  for (const b of document.querySelectorAll('.method')) {
    b.setAttribute('aria-checked', String(b.dataset.method === method));
  }
  renderHints(method);
  renderTune();
  if (persist && state.training.method !== method) {
    state.training.method = method;
    FRStore.save(state);
  }
}

// ---- manual tuning -------------------------------------------------------

/** The settings object the selected method reads its speed from. */
function current() {
  const t = state.training;
  return t.method === 'chunk' ? t.chunk : t.pacer;
}

function renderTune() {
  const t = state.training;
  const chunk = t.method === 'chunk';
  if (adaptive.enabled) {
    for (const r of document.querySelectorAll('.tune-row')) r.hidden = true;
    const base = FRPacing.baselineFor(adaptive.baseline, null);
    $('#t-note').textContent = base == null
      ? `Adaptive pace is on. Your first session starts at ${adaptiveStart()} wpm and speeds up while you read smoothly. Turn it off in Settings to set the pace yourself.`
      : `Adaptive pace is on. Your baseline is ${Math.round(base)} wpm, so sessions start at ${adaptiveStart()} wpm and adjust as you read. Turn it off in Settings to set the pace yourself.`;
    renderMethodDetails();
    return;
  }
  $('#t-wpm').closest('.tune-row').hidden = false;
  $('#t-wpm').value = current().wpm;
  $('#t-size-row').hidden = !chunk;
  $('#t-size').value = t.chunk.size;
  $('#t-size-row .sfx').textContent = t.chunk.size === 1 ? 'word' : 'words';

  const auto = t.auto
    ? 'Auto-adjust is on: FastRead tunes this after each session.'
    : 'Auto-adjust is off: these stay as you set them.';
  const jump = chunk ? `One jump every ${((t.chunk.size / t.chunk.wpm) * 60).toFixed(2)} s. ` : '';
  $('#t-note').textContent = jump + auto;
  renderMethodDetails();
}

function setTune(key, value) {
  const S = FRStore;
  if (!Number.isFinite(value)) { renderTune(); return; }
  if (key === 'wpm') current().wpm = S.clamp(S.round5(value), S.WPM_MIN, S.WPM_MAX);
  else state.training.chunk.size = S.clamp(Math.round(value), S.SIZE_MIN, S.SIZE_MAX);
  renderTune();
  FRStore.save(state); // save right away: the popup can close at any moment
}

// ---- auto-adjust settings ------------------------------------------------

function renderSettings() {
  const t = state.training;
  $('#s-adaptive').checked = adaptive.enabled;
  $('#s-auto').disabled = adaptive.enabled;
  $('#s-auto-row').classList.toggle('disabled', adaptive.enabled);
  $('#s-auto-note').textContent = adaptive.enabled
    ? 'Only used when adaptive pace is off'
    : 'After each session, tune speed and chunk size from how you read: re-reads, pauses and your own changes';
  const n = adaptive.sessions.length;
  $('#reset-adaptive-note').textContent = `Clears your pace baseline and session logs (${n} session${n === 1 ? '' : 's'})`;
  $('#s-auto').checked = t.auto;
  const sel = $('#s-step');
  sel.textContent = '';
  const opts = [['', `Auto (${FRStore.step(state.profile)} wpm)`], ...FRStore.STEP_CHOICES.map((v) => [String(v), `${v} wpm`])];
  for (const [value, label] of opts) sel.append(new Option(label, value, false, value === String(t.step || '')));
  sel.disabled = !t.auto || adaptive.enabled;
}

function renderHints(method) {
  const hints = [[['Space'], 'pause'], [['⌫'], 'back a line'], [['←', '→'], 'speed']];
  if (method === 'chunk') hints.push([['↑', '↓'], 'words']);
  hints.push([['Esc'], 'finish']);

  const box = $('#hints');
  box.textContent = '';
  hints.forEach(([keys, label], i) => {
    if (i) box.append(' ·  ');
    for (const k of keys) {
      const kbd = document.createElement('kbd');
      kbd.textContent = k;
      box.append(kbd);
    }
    box.append(` ${label}`);
  });
  box.append(document.createElement('br'), 'Tip: select text first to read only that part.');
}

function drawSpark(values) {
  const svg = $('#spark');
  if (values.length < 3) { svg.hidden = true; return; }
  const w = 288, h = 36, pad = 3;
  const lo = Math.min(...values), hi = Math.max(...values);
  const range = hi - lo || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - pad - ((v - lo) / range) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  $('#spark-line').setAttribute('points', pts.join(' '));
  svg.hidden = false;
}

function showError(msg, offerAllow = false) {
  const el = $('#error');
  el.textContent = msg;
  el.hidden = !msg;
  $('#btn-allow').hidden = !offerAllow;
}

// Pages Firefox never lets extensions touch.
const RESTRICTED = /^(about|moz-extension|chrome|resource|view-source|jar|data|blob):|^https?:\/\/(addons\.mozilla\.org|accounts-static\.cdn\.mozilla\.net)\//i;

let activeTab = null;

/** The origin pattern to request, or all sites when the URL isn't visible to us. */
function originPattern() {
  try {
    const u = new URL(activeTab.url);
    if (/^https?:$/.test(u.protocol)) return `${u.protocol}//${u.host}/*`;
  } catch (e) { /* url hidden without host access */ }
  return '<all_urls>';
}

async function startReading() {
  showError('');
  const btn = $('#btn-start');
  btn.disabled = true;
  try {
    [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
    const url = activeTab.url || '';
    if (RESTRICTED.test(url) || /^file:.*\.pdf$/i.test(url)) {
      showError("Firefox doesn't let extensions run on this page (internal pages, Reader View, PDFs, the add-ons site). Switch to the tab with the article you want to read.");
      return;
    }

    let res;
    try {
      const target = { tabId: activeTab.id };
      const loaded = await browser.scripting.executeScript({ target, files: ['/lib/pacing.js', '/lib/store.js', '/content/reader.js'] }); // absolute: Firefox resolves relative paths against popup/
      const loadErr = loaded.find((r) => r.error);
      if (loadErr) throw new Error(`Script error: ${loadErr.error}`);

      const [run] = await browser.scripting.executeScript({
        target,
        func: (mode) => (globalThis.__fastread
          ? globalThis.__fastread.start(mode)
          : { ok: false, error: "FastRead didn't load on this page. Reload the page and try again." }),
        args: [state.training.method],
      });
      if (run.error) throw new Error(`Script error: ${run.error}`);
      res = run.result;
    } catch (e) {
      console.warn('FastRead inject failed:', e);
      if (/permission|host|access/i.test(String(e && e.message))) {
        showError('FastRead needs permission to read this page.', true);
      } else {
        showError(`FastRead couldn't run on this page (${e.message}).`);
      }
      return;
    }

    if (res && res.ok) { window.close(); return; }
    showError((res && res.error) || 'Something went wrong. Reload the page and try again.');
  } finally {
    btn.disabled = false;
  }
}

function allowSite() {
  // Must be called directly from the click so Firefox treats it as a user action.
  browser.permissions.request({ origins: [originPattern()] }).then((granted) => {
    if (granted) startReading();
    else showError('Permission was not granted. FastRead can only run where it has access.');
  }, (e) => showError(`Couldn't request permission (${e.message}).`));
}

let resetArmed = false;
async function resetAll() {
  if (!resetArmed) {
    resetArmed = true;
    $('#reset-label').textContent = 'Click again to delete everything';
    setTimeout(() => { resetArmed = false; $('#reset-label').textContent = 'Reset all data'; }, 4000);
    return;
  }
  await FRStore.reset();
  state = await FRStore.load();
  adaptive = await FRStore.loadAdaptive();
  show('welcome');
}

let resetAdaptiveArmed = false;
async function resetAdaptive() {
  const label = $('#reset-adaptive-label');
  if (!resetAdaptiveArmed) {
    resetAdaptiveArmed = true;
    label.textContent = 'Click again to clear pace data';
    setTimeout(() => { resetAdaptiveArmed = false; label.textContent = 'Reset adaptive pace'; }, 4000);
    return;
  }
  resetAdaptiveArmed = false;
  adaptive = await FRStore.updateAdaptive((d) => FRPacing.resetData(d));
  label.textContent = 'Adaptive pace cleared';
  renderSettings();
  renderTune();
}

async function init() {
  [state, adaptive] = await Promise.all([FRStore.load(), FRStore.loadAdaptive()]);

  $('#btn-test').addEventListener('click', () => openSetup());
  $('#btn-settings').addEventListener('click', () => show('settings'));
  $('#btn-back').addEventListener('click', () => show('main'));
  $('#btn-retest').addEventListener('click', () => openSetup());
  $('#btn-goal').addEventListener('click', () => openSetup('goal'));
  $('#btn-reset').addEventListener('click', resetAll);
  $('#btn-reset-adaptive').addEventListener('click', resetAdaptive);
  $('#s-adaptive').addEventListener('change', async (e) => {
    const on = e.target.checked;
    adaptive = await FRStore.updateAdaptive((d) => { d.enabled = on; });
    renderSettings();
    renderTune();
  });
  $('#btn-start').addEventListener('click', startReading);
  $('#btn-allow').addEventListener('click', allowSite);
  for (const b of document.querySelectorAll('.method')) {
    b.addEventListener('click', () => selectMethod(b.dataset.method));
  }
  for (const b of document.querySelectorAll('[data-tune]')) {
    b.addEventListener('click', () => {
      const key = b.dataset.tune;
      const now = key === 'wpm' ? current().wpm : state.training.chunk.size;
      setTune(key, now + Number(b.dataset.d));
    });
  }
  $('#t-wpm').addEventListener('change', (e) => setTune('wpm', parseFloat(e.target.value)));
  $('#t-size').addEventListener('change', (e) => setTune('size', parseFloat(e.target.value)));
  $('#s-auto').addEventListener('change', (e) => {
    state.training.auto = e.target.checked;
    renderSettings();
    renderTune();
    FRStore.save(state);
  });
  $('#s-step').addEventListener('change', (e) => {
    state.training.step = e.target.value ? Number(e.target.value) : null;
    FRStore.save(state);
  });

  if (!state.profile) {
    show('welcome');
    return;
  }
  renderMain();
  show('main');
  $('#btn-start').focus();
}

init();
