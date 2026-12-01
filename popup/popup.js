'use strict';

const $ = (sel) => document.querySelector(sel);
let state;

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

  $('#pacer-detail').textContent = `Guide sweeps each line · ${t.pacer.wpm} wpm`;
  $('#chunk-detail').textContent = `${t.chunk.size} words at a glance · ${t.chunk.wpm} wpm`;
  selectMethod(t.method, false);
  drawSpark(s.history);

  $('#goal-summary').textContent = `${s.goal} wpm in ${s.weeks} weeks`;
}

function selectMethod(method, persist = true) {
  for (const b of document.querySelectorAll('.method')) {
    b.setAttribute('aria-checked', String(b.dataset.method === method));
  }
  renderHints(method);
  if (persist && state.training.method !== method) {
    state.training.method = method;
    FRStore.save(state);
  }
}

function renderHints(method) {
  const hints = [[['Space'], 'pause'], [['←', '→'], 'speed']];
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
      const loaded = await browser.scripting.executeScript({ target, files: ['/lib/store.js', '/content/reader.js'] }); // absolute: Firefox resolves relative paths against popup/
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
  show('welcome');
}

async function init() {
  state = await FRStore.load();

  $('#btn-test').addEventListener('click', () => openSetup());
  $('#btn-settings').addEventListener('click', () => show('settings'));
  $('#btn-back').addEventListener('click', () => show('main'));
  $('#btn-retest').addEventListener('click', () => openSetup());
  $('#btn-goal').addEventListener('click', () => openSetup('goal'));
  $('#btn-reset').addEventListener('click', resetAll);
  $('#btn-start').addEventListener('click', startReading);
  $('#btn-allow').addEventListener('click', allowSite);
  for (const b of document.querySelectorAll('.method')) {
    b.addEventListener('click', () => selectMethod(b.dataset.method));
  }

  if (!state.profile) {
    show('welcome');
    return;
  }
  renderMain();
  show('main');
  $('#btn-start').focus();
}

init();
