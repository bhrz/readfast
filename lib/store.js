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
    await browser.storage.local.remove(KEY);
  }

  // ---- plan ---------------------------------------------------------------

  /** wpm added per successful session, sized so the goal is reachable in time. */
  function step(p) {
    const perSession = (p.goalWpm - p.baselineWpm) / (p.goalWeeks * SESSIONS_PER_WEEK);
    return clamp(round5(perSession), 5, 30);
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
    const good = planSessions(s).filter((x) => x.feedback !== 'fast').slice(-3);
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

  /**
   * Record a reading session and adapt the next session's settings.
   * x = { mode, words, seconds, endWpm, chunkSize, feedback: 'fast'|'right'|'easy'|null }
   */
  function recordSession(s, x) {
    const wpm = x.seconds > 0 ? Math.round(x.words / (x.seconds / 60)) : 0;
    const counted = x.words >= MIN_WORDS && x.seconds >= MIN_SECONDS;
    const entry = {
      date: Date.now(),
      mode: x.mode,
      words: x.words,
      seconds: Math.round(x.seconds),
      wpm,
      setWpm: x.endWpm,
      chunkSize: x.mode === 'chunk' ? x.chunkSize : null,
      feedback: x.feedback || null,
      counted,
    };
    s.sessions.push(entry);
    if (s.sessions.length > 500) s.sessions = s.sessions.slice(-500);

    // Keep any manual adjustments the reader made during the session.
    s.training.method = x.mode;
    if (x.mode === 'chunk') s.training.chunk = { size: x.chunkSize, wpm: x.endWpm };
    else s.training.pacer.wpm = x.endWpm;

    if (counted && x.feedback && s.profile) adapt(s, x);
    return entry;
  }

  function adapt(s, x) {
    const p = s.profile;
    const inc = step(p);
    const behind = x.endWpm < plannedWpm(p) - inc; // catch up faster when behind plan
    const lo = Math.max(80, round5(p.baselineWpm * 0.7));
    const hi = Math.max(round5(p.goalWpm * 1.25), p.baselineWpm + 100);
    let w = x.endWpm;

    if (x.mode === 'chunk') {
      let size = x.chunkSize;
      if (x.feedback === 'fast') {
        w -= inc;
        if (size > chunkSizeFor(w)) size -= 1;
      } else if (x.feedback === 'right') {
        // Grow one dimension at a time: widen the chunk if it lags the speed, else speed up.
        if (size < chunkSizeFor(w + inc)) size += 1;
        else w += behind ? 2 * inc : inc;
      } else if (x.feedback === 'easy') {
        // Speed first; widen only once the new speed calls for a bigger chunk.
        // (Widening at the same wpm keeps each chunk on screen longer, which feels slower.)
        w += 2 * inc;
        if (size < chunkSizeFor(w)) size += 1;
      }
      s.training.chunk = { size: clamp(size, 1, 6), wpm: clamp(round5(w), lo, hi) };
    } else {
      if (x.feedback === 'fast') w -= inc;
      else if (x.feedback === 'right') w += behind ? 2 * inc : inc;
      else if (x.feedback === 'easy') w += 2 * inc;
      s.training.pacer.wpm = clamp(round5(w), lo, hi);
    }
  }

  globalThis.FRStore = {
    MIN_WORDS,
    MIN_SECONDS,
    load,
    save,
    reset,
    step,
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
