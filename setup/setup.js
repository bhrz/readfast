'use strict';

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);

let state;
let passage;
let startedAt = 0;
let test = null; // { raw, wpm, score, total, passage }
let goalMode = 'test'; // 'test' (after a speed test) | 'change' (edit goal only)
let baseline = 0;

function go(step) {
  for (const s of document.querySelectorAll('[data-step]')) s.hidden = s.dataset.step !== step;
  window.scrollTo(0, 0);
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const countWords = (text) => (text.match(/\S+/g) || []).length;
const round10 = (v) => Math.round(v / 10) * 10;

// ---- speed test ----------------------------------------------------------

function pickPassage() {
  const last = state.tests.length ? state.tests[state.tests.length - 1].passage : null;
  const pool = FRPassages.filter((p) => p.id !== last);
  return pool[Math.floor(Math.random() * pool.length)] || FRPassages[0];
}

function beginTest() {
  passage = pickPassage();
  $('#p-title').textContent = passage.title;
  const body = $('#p-body');
  body.textContent = '';
  for (const para of passage.text.split(/\n\s*\n/)) {
    const p = document.createElement('p');
    p.textContent = para.trim();
    body.appendChild(p);
  }
  go('read');
  startedAt = performance.now();
}

function finishReading() {
  const minutes = (performance.now() - startedAt) / 60000;
  const raw = Math.round(countWords(passage.text) / minutes);
  test = { raw, passage: passage.id };
  renderQuiz();
  go('quiz');
}

function renderQuiz() {
  const form = $('#quiz');
  form.textContent = '';
  passage.questions.forEach((item, qi) => {
    const fs = document.createElement('fieldset');
    const lg = document.createElement('legend');
    lg.textContent = `${qi + 1}. ${item.q}`;
    fs.appendChild(lg);
    shuffle(item.options.map((text, oi) => ({ text, correct: oi === 0 }))).forEach((opt) => {
      const label = document.createElement('label');
      label.className = 'opt';
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = `q${qi}`;
      input.value = opt.correct ? '1' : '0';
      label.append(input, document.createTextNode(opt.text));
      fs.appendChild(label);
    });
    form.appendChild(fs);
  });
  $('#btn-score').disabled = true;
}

function onQuizChange() {
  const answered = new FormData($('#quiz'));
  $('#btn-score').disabled = [...answered.keys()].length < passage.questions.length;
}

function scoreQuiz() {
  const data = new FormData($('#quiz'));
  const total = passage.questions.length;
  const score = [...data.values()].filter((v) => v === '1').length;
  // Speed only counts with understanding: discount the result when most answers were wrong.
  const wpm = FRStore.round5(score >= 2 ? test.raw : test.raw * 0.75);
  test = { ...test, wpm, score, total };

  $('#r-wpm').textContent = wpm;
  let note = `You answered ${score} of ${total} questions correctly.`;
  if (test.raw > 900) {
    note += ' That was very fast. If you skimmed, consider retaking the test at your normal pace.';
  } else if (score < 2) {
    note += ` Your raw speed was ${test.raw} wpm, adjusted down because of low comprehension.`;
  } else {
    note += ' Most adults read somewhere around 200–300 wpm.';
  }
  $('#r-note').textContent = note;
  go('result');
}

// ---- goal ------------------------------------------------------------------

function openGoal() {
  const base = baseline;
  $('#g-base').textContent = base;
  $('#g-eyebrow').textContent = goalMode === 'change' ? 'Change goal' : 'Step 2 of 2 · Goal';

  const wpm = $('#g-wpm');
  wpm.min = round10(base + 20);
  wpm.max = Math.max(1000, round10(base + 300));
  const prev = state.profile;
  wpm.value = goalMode === 'change' && prev ? prev.goalWpm : round10(Math.min(Math.max(base * 1.6, base + 100), 700));
  $('#g-weeks').value = goalMode === 'change' && prev ? prev.goalWeeks : 8;

  chips('#g-wpm-chips', [
    ['+30%', round10(base * 1.3)],
    ['+60%', round10(base * 1.6)],
    ['2×', round10(base * 2)],
  ].filter(([, v]) => v >= +wpm.min && v <= +wpm.max), wpm);
  chips('#g-weeks-chips', [['4 weeks', 4], ['8 weeks', 8], ['12 weeks', 12]], $('#g-weeks'));

  updatePlan();
  go('goal');
}

function chips(sel, items, input) {
  const box = $(sel);
  box.textContent = '';
  for (const [label, value] of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.dataset.value = value;
    b.addEventListener('click', () => { input.value = value; updatePlan(); });
    box.appendChild(b);
  }
}

function updatePlan() {
  const goal = +$('#g-wpm').value;
  const weeks = +$('#g-weeks').value;
  $('#g-wpm-out').textContent = `${goal} wpm`;
  $('#g-weeks-out').textContent = `${weeks} week${weeks === 1 ? '' : 's'}`;
  for (const [sel, val] of [['#g-wpm-chips', goal], ['#g-weeks-chips', weeks]]) {
    for (const b of $(sel).children) b.setAttribute('aria-pressed', String(+b.dataset.value === val));
  }

  const perWeek = Math.round((goal - baseline) / weeks);
  $('#g-plan').textContent = '';
  $('#g-plan').append(
    'About ', bold(`+${perWeek} wpm`), ' per week, ', bold(`${goal - baseline} wpm`), ' in total.'
  );
  const tag = $('#g-tag');
  tag.className = 'tag';
  if (perWeek <= 25) tag.textContent = 'Comfortable';
  else if (perWeek <= 45) tag.textContent = 'Ambitious';
  else { tag.textContent = 'Very ambitious'; tag.classList.add('warn'); }
  $('#g-warn').hidden = goal <= 500;
}

function bold(text) {
  const b = document.createElement('b');
  b.textContent = text;
  return b;
}

async function saveGoal() {
  const goalWpm = +$('#g-wpm').value;
  const goalWeeks = +$('#g-weeks').value;
  if (goalMode === 'test') {
    FRStore.recordTest(state, test);
    FRStore.setGoal(state, { baselineWpm: test.wpm, goalWpm, goalWeeks, fromTest: true });
  } else {
    FRStore.setGoal(state, { baselineWpm: baseline, goalWpm, goalWeeks, fromTest: false });
  }
  await FRStore.save(state);
  go('done');
}

async function closeTab() {
  const tab = await browser.tabs.getCurrent();
  if (tab) browser.tabs.remove(tab.id);
  else window.close();
}

// ---- wiring --------------------------------------------------------------

async function init() {
  state = await FRStore.load();

  $('#btn-begin').addEventListener('click', beginTest);
  $('#btn-done').addEventListener('click', finishReading);
  $('#quiz').addEventListener('change', onQuizChange);
  $('#btn-score').addEventListener('click', scoreQuiz);
  $('#btn-retry').addEventListener('click', () => go('intro'));
  $('#btn-to-goal').addEventListener('click', () => { goalMode = 'test'; baseline = test.wpm; openGoal(); });
  $('#g-wpm').addEventListener('input', updatePlan);
  $('#g-weeks').addEventListener('input', updatePlan);
  $('#btn-save').addEventListener('click', saveGoal);
  $('#btn-close').addEventListener('click', closeTab);

  if (params.get('step') === 'goal' && state.profile) {
    goalMode = 'change';
    baseline = FRStore.currentWpm(state);
    openGoal();
  } else {
    go('intro');
  }
}

init();
