/*
 * FastRead — local profile, plan and progression logic.
 * Shared by the popup, the setup page and the in-page reader (content script).
 * Everything lives in browser.storage.local; there is no account or server.
 */
(function () {
  'use strict';

  const KEY = 'fastread';
  const DAY = 86400000;
  const MIN_WORDS = 40; // a session must cover at least this many words…
  const MIN_SECONDS = 15; // …and last this long to count toward progress
  const SESSIONS_PER_WEEK = 5; // assumed practice rhythm when sizing steps
  const HISTORY = 8; // recent same-mode sessions that define "your usual"
  const WPM_MIN = 60;
  const WPM_MAX = 1500;
  const SIZE_MIN = 1;
  const SIZE_MAX = 6;
  const STEP_CHOICES = [5, 10, 15, 20, 30];

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round5 = (v) => Math.round(v / 5) * 5;

  function defaults() {
    return {
      version: 1,
      profile: null, // { baselineWpm, goalWpm, goalWeeks, planStart }
      training: {
        method: 'pacer',
        pacer: { wpm: 250 },
        chunk: { size: 2, wpm: 250 },
        auto: true, // adapt settings after each session
        step: null, // wpm per adjustment; null = sized from the goal
      },
      sessions: [],
      tests: [],
    };
  }

  async function load() {
    const got = await browser.storage.local.get(KEY);
    const base = defaults();
    const s = Object.assign(base, got[KEY] || {});
    s.training = Object.assign(defaults().training, s.training);
    return s;
  }

  async function save(s) {
    await browser.storage.local.set({ [KEY]: s });
    return s;
  }

  async function reset() {
    await browser.storage.local.remove([KEY, globalThis.FRPacing.STORAGE_KEY]);
  }

  // ---- adaptive pacing data (lib/pacing.js) ---------------------------------

  async function loadAdaptive() {
    const P = globalThis.FRPacing;
    const got = await browser.storage.local.get(P.STORAGE_KEY);
    return P.normalize(got[P.STORAGE_KEY]);
  }

  async function saveAdaptive(data) {
    await browser.storage.local.set({ [globalThis.FRPacing.STORAGE_KEY]: data });
    return data;
  }

  /** Change one adaptive setting without clobbering a session that's being saved. */
  async function updateAdaptive(fn) {
    const data = await loadAdaptive();
    fn(data);
    return saveAdaptive(data);
  }

  // ---- plan ---------------------------------------------------------------

  /** wpm added per successful session, sized so the goal is reachable in time. */
  function step(p) {
    const perSession = (p.goalWpm - p.baselineWpm) / (p.goalWeeks * SESSIONS_PER_WEEK);
    return clamp(round5(perSession), 5, 30);
  }

  /** The step actually used: the reader's override, else the plan's. */
  function stepFor(s) {
    return s.training.step || (s.profile ? step(s.profile) : 10);
  }

  function planDay(p, now = Date.now()) {
    return Math.max(0, Math.floor((now - p.planStart) / DAY));
  }

  function week(p, now) {
    return Math.floor(planDay(p, now) / 7) + 1;
  }

  /** Where the linear plan says the reader should be today. */
  function plannedWpm(p, now) {
    const f = clamp(planDay(p, now) / (p.goalWeeks * 7), 0, 1);
    return round5(p.baselineWpm + (p.goalWpm - p.baselineWpm) * f);
  }

  /** Comfortable chunk size for a given speed: 2 words at ~220 wpm up to 5 at ~550. */
  function chunkSizeFor(wpm) {
    return clamp(Math.floor(wpm / 110), 2, 5);
  }

  function planSessions(s) {
    const since = s.profile ? s.profile.planStart : 0;
    return s.sessions.filter((x) => x.counted && x.date >= since);
  }

  /** Current reading speed: mean of the last 3 comfortable sessions, else the test result. */
  function currentWpm(s) {
    if (!s.profile) return 0;
    const good = planSessions(s).filter((x) => x.feedback !== 'fast' && x.verdict !== 'down').slice(-3);
    if (!good.length) return s.profile.baselineWpm;
    return round5(good.reduce((a, x) => a + x.wpm, 0) / good.length);
  }

  function summary(s, now = Date.now()) {
    const p = s.profile;
    const current = currentWpm(s);
    const sessions = planSessions(s);
    const span = p.goalWpm - p.baselineWpm;
    return {
      current,
      baseline: p.baselineWpm,
      goal: p.goalWpm,
      weeks: p.goalWeeks,
      week: week(p, now),
      planned: plannedWpm(p, now),
      progress: span > 0 ? clamp((current - p.baselineWpm) / span, 0, 1) : 1,
      sessionCount: sessions.length,
      history: [p.baselineWpm, ...sessions.slice(-19).map((x) => x.wpm)],
    };
  }

  // ---- mutations (operate on a loaded state; caller saves) -----------------

  function recordTest(s, t) {
    s.tests.push({ date: Date.now(), ...t });
    if (s.tests.length > 50) s.tests = s.tests.slice(-50);
  }

  /**
   * Set a goal. `fromTest` means the baseline was just measured, so the
   * training speeds restart from it; otherwise current training is kept.
   */
  function setGoal(s, { baselineWpm, goalWpm, goalWeeks, fromTest }) {
    s.profile = { baselineWpm, goalWpm, goalWeeks, planStart: Date.now() };
    if (fromTest) {
      // Pacing slightly above comfortable speed is the point of meta-guiding.
      s.training.pacer.wpm = round5(baselineWpm * 1.1);
      s.training.chunk = { size: chunkSizeFor(baselineWpm), wpm: round5(baselineWpm) };
    }
  }

  // ---- judging a session from behaviour ------------------------------------

  /**
   * Strain: re-reads plus half-weighted pauses, per 100 words. Pauses weigh less
   * because they often have nothing to do with the text. Short sessions are
   * scored as if they were 150 words long so one stray click can't swing them.
   */
  function strain(x) {
    return (((x.regressions || 0) + 0.5 * (x.pauses || 0)) * 100) / Math.max(x.words, 150);
  }

  function median(a) {
    const b = a.slice().sort((p, q) => p - q);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  function describe(x) {
    const n = (k, one, many) => `${k ? k : 'no'} ${k === 1 ? one : many}`;
    const t = `${n(x.regressions, 're-read', 're-reads')} and ${n(x.pauses, 'pause', 'pauses')}`;
    return t[0].toUpperCase() + t.slice(1);
  }

  /**
   * Decide how the next session should change, without asking the reader:
   * compare this session's strain with their own recent sessions in the same
   * mode, and respect any speed or size changes they made while reading.
   * Returns { verdict: 'down'|'hold'|'up'|'up2', reason }.
   */
  function assess(s, x) {
    const st = strain(x);
    const prev = planSessions(s)
      .filter((e) => e.mode === x.mode && e.regressions != null)
      .slice(-HISTORY);
    const usual = prev.length >= 3 ? median(prev.map(strain)) : null;
    const smooth = st <= (usual == null ? 0.7 : Math.max(usual, 0.4));
    const hard = st > (usual == null ? 2.5 : Math.max(usual * 1.6, usual + 1, 1.5));
    const what = describe(x);
    let vs = '';
    if (usual != null) {
      if (hard) vs = ', well above your usual';
      else if (!smooth) vs = ', a bit more than usual';
      else vs = st < usual * 0.75 ? ', fewer than usual' : ', about your usual';
    }

    const dw = x.endWpm - x.startWpm;
    const ds = x.mode === 'chunk' ? x.chunkSize - x.startSize : 0;
    if (dw < 0 || ds < 0) {
      return hard
        ? { verdict: 'down', reason: `You eased the pace and still had ${what.toLowerCase()}${vs}. Easing off one more step.` }
        : { verdict: 'hold', reason: 'You eased the pace yourself, so the next session starts where you left it.' };
    }
    if (dw > 0 || ds > 0) {
      return smooth
        ? { verdict: 'up', reason: `You raised the pace yourself and read smoothly (${what.toLowerCase()}). Building on it.` }
        : { verdict: 'hold', reason: `You raised the pace yourself. ${what}${vs}, so holding there for now.` };
    }

    if (hard) return { verdict: 'down', reason: `${what}${vs}. Easing off one step.` };
    if (!smooth) return { verdict: 'hold', reason: `${what}${vs}. Holding this pace for one more session.` };
    const last = prev[prev.length - 1];
    if (last && last.verdict === 'up') {
      return { verdict: 'up2', reason: `${what}${vs}. Second smooth session in a row, so taking a bigger step.` };
    }
    return { verdict: 'up', reason: `${what}${vs}. Smooth session, stepping up.` };
  }

  /**
   * Record a reading session and adapt the next session's settings.
   * x = { mode, words, seconds, startWpm, endWpm, startSize, chunkSize,
   *       regressions, pauses, skips, adaptive }
   * `adaptive` sessions were paced in-session by lib/pacing.js: they are
   * recorded for progress, but don't change the next session's settings.
   * Returns { entry, verdict, reason, adjusted }.
   */
  function recordSession(s, x) {
    const wpm = x.seconds > 0 ? Math.round(x.words / (x.seconds / 60)) : 0;
    const counted = x.words >= MIN_WORDS && x.seconds >= MIN_SECONDS;
    const a = counted && s.profile && !x.adaptive ? assess(s, x) : null;
    const entry = {
      date: Date.now(),
      mode: x.mode,
      words: x.words,
      seconds: Math.round(x.seconds),
      wpm,
      startWpm: x.startWpm,
      setWpm: x.endWpm,
      chunkSize: x.mode === 'chunk' ? x.chunkSize : null,
      regressions: x.regressions || 0,
      pauses: x.pauses || 0,
      skips: x.skips || 0,
      verdict: a ? a.verdict : null,
      counted,
    };
    if (x.adaptive) entry.adaptive = true;
    s.sessions.push(entry);
    if (s.sessions.length > 500) s.sessions = s.sessions.slice(-500);

    s.training.method = x.mode;
    if (x.adaptive) return { entry, verdict: null, reason: null, adjusted: false };

    // Keep any manual adjustments the reader made during the session.
    if (x.mode === 'chunk') s.training.chunk = { size: x.chunkSize, wpm: x.endWpm };
    else s.training.pacer.wpm = x.endWpm;

    const adjusted = !!(a && s.training.auto);
    if (adjusted) adapt(s, x, a.verdict);
    return { entry, verdict: a && a.verdict, reason: a && a.reason, adjusted };
  }

  function adapt(s, x, verdict) {
    if (verdict === 'hold') return;
    const p = s.profile;
    const inc = stepFor(s);
    const behind = x.endWpm < plannedWpm(p) - inc; // catch up faster when behind plan
    // Plan bounds, widened to include the reader's own setting so auto-adjust
    // never undoes a manual choice by more than one step.
    const lo = Math.min(x.endWpm, Math.max(80, round5(p.baselineWpm * 0.7)));
    const hi = Math.max(x.endWpm, round5(p.goalWpm * 1.25), p.baselineWpm + 100);
    let w = x.endWpm;

    if (x.mode === 'chunk') {
      let size = x.chunkSize;
      if (verdict === 'down') {
        w -= inc;
        if (size > chunkSizeFor(w)) size -= 1;
      } else if (verdict === 'up') {
        // Grow one dimension at a time: widen the chunk if it lags the speed, else speed up.
        if (size < chunkSizeFor(w + inc)) size += 1;
        else w += behind ? 2 * inc : inc;
      } else if (verdict === 'up2') {
        // Speed first; widen only once the new speed calls for a bigger chunk.
        // (Widening at the same wpm keeps each chunk on screen longer, which feels slower.)
        w += 2 * inc;
        if (size < chunkSizeFor(w)) size += 1;
      }
      s.training.chunk = { size: clamp(size, SIZE_MIN, SIZE_MAX), wpm: clamp(round5(w), lo, hi) };
    } else {
      if (verdict === 'down') w -= inc;
      else if (verdict === 'up') w += behind ? 2 * inc : inc;
      else if (verdict === 'up2') w += 2 * inc;
      s.training.pacer.wpm = clamp(round5(w), lo, hi);
    }
  }

  globalThis.FRStore = {
    MIN_WORDS,
    MIN_SECONDS,
    WPM_MIN,
    WPM_MAX,
    SIZE_MIN,
    SIZE_MAX,
    STEP_CHOICES,
    load,
    save,
    reset,
    loadAdaptive,
    saveAdaptive,
    updateAdaptive,
    step,
    stepFor,
    week,
    plannedWpm,
    chunkSizeFor,
    currentWpm,
    summary,
    recordTest,
    setGoal,
    recordSession,
    round5,
    clamp,
  };
})();
