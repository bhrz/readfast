/*
 * FastRead adaptive pacing controller (spec v1).
 *
 * Tunes pace (wpm) and chunk size during a session with AIMD: a small fixed
 * increase after each clean streak of chunks, a multiplicative cut on friction
 * (re-reads, long pauses, manual slow-downs). Measured speed equals the pace we
 * set, so the controller is driven only by friction events, never by wpm.
 *
 * Pure module: no DOM, no storage, and an injectable clock, so it runs (and is
 * unit-tested) in Node as well as in the extension. The persistence helpers at
 * the bottom only transform a plain `adaptive_v1` object; the caller loads and
 * saves it.
 */
(function () {
  'use strict';

  const DEFAULTS = Object.freeze({
    defaultPace: 300, // wpm when there is no baseline yet
    startFactor: 0.88, // a session starts at baseline × this (warm-up)
    cleanStreakChunks: 8, // chunks without friction before an increase
    increaseStep: 10, // additive increase, wpm
    minPace: 120,
    maxPace: 1000,
    chunkThresholds: [300, 500], // pace < 300 → 2 words, < 500 → 3, otherwise 4
    chunkSizes: [2, 3, 4],
    chunkHysteresis: 25, // wpm past a threshold before the chunk size changes
    chunkMinIntervalMs: 30000, // and at most ±1 word per change
    baselineAlpha: 0.3, // weight of the newest session in the baseline
    minSessionForBaselineMs: 60000, // active reading needed to update the baseline
    domainMinSessions: 3, // qualifying sessions before a domain baseline is used

    regressionFactor: 0.85,
    longPauseFactor: 0.9,
    skipAheadFactor: 1.05,
    accidentalTapMs: 300, // a back-tap this soon after a chunk change is ignored
    regressionCutWindowMs: 5000, // at most one regression cut per window
    longPauseMs: 2000,
    manualSlowHoldMs: 60000, // no auto-increase for this long after a manual slow-down
    manualSlowFloor: 0.98, // …and friction can't cut below this × the user's value

    maxSessions: 50, // ring buffer of session summaries
    rawChunkSessions: 10, // sessions that keep their per-chunk logs
    maxChunkLog: 6000, // per-session cap on logged chunks
    storageBudgetBytes: 1900000, // stay under ~2 MB
  });

  const FRICTION = ['regression', 'long_pause', 'manual_slow_down', 'manual_speed_up', 'skip_ahead'];
  // Events that mean the reader struggled. Only a session with one of these may lower a baseline.
  const STRUGGLE = ['regression', 'long_pause', 'manual_slow_down'];

  /** True if the session summary has any struggle event (re-read, long pause, manual slow-down). */
  function struggled(summary) {
    const ev = (summary && summary.events) || {};
    return STRUGGLE.some((k) => ev[k] > 0);
  }

  function configWith(overrides) {
    return Object.assign({}, DEFAULTS, overrides || {});
  }

  const r1 = (v) => Math.round(v * 10) / 10;

  function median(a) {
    if (!a.length) return null;
    const b = a.slice().sort((p, q) => p - q);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  /** Chunk size for a pace, without hysteresis. */
  function chunkFor(pace, cfg) {
    let i = 0;
    while (i < cfg.chunkThresholds.length && pace >= cfg.chunkThresholds[i]) i++;
    return cfg.chunkSizes[i];
  }

  /** Chunk size the pace calls for, given the current one: thresholds must be crossed by the hysteresis margin. */
  function chunkTarget(pace, current, cfg) {
    const up = chunkFor(pace - cfg.chunkHysteresis, cfg);
    if (up > current) return up;
    const down = chunkFor(pace + cfg.chunkHysteresis, cfg);
    if (down < current) return down;
    return current;
  }

  /** Domain baseline once it has enough qualifying sessions, else the global one (may be null). */
  function baselineFor(baseline, domain, cfg) {
    cfg = cfg || DEFAULTS;
    if (!baseline) return null;
    const d = domain && baseline.byDomain && baseline.byDomain[domain];
    if (d && d.sessions >= cfg.domainMinSessions && d.pace != null) return d.pace;
    return baseline.global != null ? baseline.global : null;
  }

  /** The pace a new session would start at. `seedPace` (e.g. the speed-test result) is used before any baseline exists. */
  function startPaceFor(data, domain, seedPace) {
    const cfg = configWith(data && data.config);
    const base = baselineFor(data && data.baseline, domain, cfg);
    const b = base != null ? base : seedPace || cfg.defaultPace;
    return Math.min(cfg.maxPace, Math.max(cfg.minPace, b * cfg.startFactor));
  }

  /**
   * opts: {
   *   config, clock (ms, default Date.now), baseline, domain, seedPace,
   *   startPace / startChunk (start from these instead of the baseline, e.g.
   *     when adaptive mode is switched on mid-session; a given chunk size is
   *     kept for at least chunkMinIntervalMs),
   *   chunkPinned (the user already chose the chunk size: never change it),
   *   useChunks (false in pacer mode: chunk size is not adapted or logged),
   *   logText (false on incognito tabs), id
   * }
   */
  function createController(opts) {
    opts = opts || {};
    const cfg = configWith(opts.config);
    const clock = opts.clock || (() => Date.now());
    const useChunks = opts.useChunks !== false;
    const logText = opts.logText !== false;

    // Controller time stops while focus is lost.
    let lostAt = null;
    let lostTotal = 0;
    const now = () => (lostAt != null ? lostAt : clock()) - lostTotal;

    let floor = cfg.minPace;
    let ceiling = cfg.maxPace;
    const clampPace = (v) => Math.min(ceiling, Math.max(floor, v));

    let pace;
    if (opts.startPace != null) {
      floor = Math.min(floor, opts.startPace);
      ceiling = Math.max(ceiling, opts.startPace);
      pace = opts.startPace;
    } else {
      const base = baselineFor(opts.baseline, opts.domain, cfg);
      pace = clampPace((base != null ? base : opts.seedPace || cfg.defaultPace) * cfg.startFactor);
    }
    let chunk = useChunks ? (opts.startChunk != null ? opts.startChunk : chunkFor(pace, cfg)) : null;
    let chunkPinned = !!opts.chunkPinned; // the user picked a chunk size: leave it alone
    let lastChunkChange = useChunks && opts.startChunk != null ? now() : -Infinity;

    let cleanStreak = 0;
    let holdUntil = -Infinity; // no auto-increase before this
    let slowFloor = 0; // friction floor while the hold is active
    let lastChunkAt = -Infinity;
    let lastRegressionCut = -Infinity;
    let pausedAt = null;
    let pausedByUser = false;
    let pausedTotal = 0;

    const startedAt = clock();
    const t0 = now();
    const startPace = pace;
    const events = Object.fromEntries(FRICTION.map((k) => [k, 0]));
    const samples = []; // pace during clean streaks
    const chunks = [];
    let pending = []; // events to attach to the next logged chunk
    let ended = null;

    function snapshot(extra) {
      return Object.assign({ pace, chunk, cleanStreak }, extra);
    }

    function cut(factor, t) {
      const min = t < holdUntil ? slowFloor : 0;
      pace = clampPace(Math.max(pace * factor, Math.min(pace, min)));
    }

    function note(type) {
      if (type in events) events[type]++;
      pending.push(type);
    }

    /**
     * A chunk (a line in pacer mode) is now on screen, shown at the current
     * pace and chunk size. Any change made here applies to the next chunk.
     * info: { words, text, displayMs }
     */
    function chunkShown(info) {
      info = info || {};
      const t = now();
      lastChunkAt = t;
      if (chunks.length < cfg.maxChunkLog) {
        const entry = { t: Math.round(t - t0), words: info.words || 0, pace: r1(pace), chunkSize: chunk, displayMs: Math.round(info.displayMs || 0) };
        if (logText && info.text != null) entry.text = info.text;
        if (pending.length) entry.event = pending.join(',');
        chunks.push(entry);
      }
      pending = [];

      let change = 0;
      if (t >= holdUntil) {
        cleanStreak++;
        if (cleanStreak >= cfg.cleanStreakChunks) {
          const before = pace;
          pace = clampPace(pace + cfg.increaseStep);
          change = Math.sign(pace - before);
          cleanStreak = 0;
        }
      }
      maybeUpdateChunk(t);
      if (cleanStreak > 0) samples.push(pace);
      return snapshot({ change });
    }

    function maybeUpdateChunk(t) {
      if (!useChunks || chunkPinned) return;
      const target = chunkTarget(pace, chunk, cfg);
      if (target !== chunk && t - lastChunkChange >= cfg.chunkMinIntervalMs) {
        chunk += Math.sign(target - chunk);
        lastChunkChange = t;
      }
    }

    /**
     * Friction and manual events: 'regression', 'skip_ahead',
     * 'manual_slow_down' / 'manual_speed_up' (value = the user's new wpm),
     * 'focus_lost' / 'focus_gained'. Returns { pace, chunk, applied }.
     */
    function event(type, value) {
      const t = now();
      const before = pace;
      let applied = true;
      switch (type) {
        case 'regression':
          if (t - lastChunkAt < cfg.accidentalTapMs) return snapshot({ applied: false, change: 0 });
          note(type);
          cleanStreak = 0;
          // A burst of back-taps is one re-read: one cut per window.
          if (t - lastRegressionCut >= cfg.regressionCutWindowMs) {
            cut(cfg.regressionFactor, t);
            lastRegressionCut = t;
          } else {
            applied = false;
          }
          break;
        case 'skip_ahead':
          note(type);
          pace = clampPace(pace * cfg.skipAheadFactor);
          break;
        case 'manual_slow_down':
          note(type);
          cleanStreak = 0;
          floor = Math.min(floor, value);
          pace = value;
          holdUntil = t + cfg.manualSlowHoldMs;
          slowFloor = value * cfg.manualSlowFloor;
          break;
        case 'manual_speed_up':
          note(type);
          ceiling = Math.max(ceiling, value);
          pace = value;
          holdUntil = -Infinity; // the user wants faster: lift any slow-down hold
          break;
        case 'focus_lost':
          if (lostAt == null) lostAt = clock();
          return snapshot({ applied: true, change: 0 });
        case 'focus_gained':
          if (lostAt != null) { lostTotal += clock() - lostAt; lostAt = null; }
          return snapshot({ applied: true, change: 0 });
        default:
          throw new Error(`Unknown pacing event: ${type}`);
      }
      return snapshot({ applied, change: Math.sign(pace - before) });
    }

    /** The reader paused. Only pauses the user makes can become a long_pause. */
    function pause(byUser) {
      if (pausedAt != null) return snapshot({ change: 0 });
      pausedAt = now();
      pausedByUser = byUser !== false;
      return snapshot({ change: 0 });
    }

    function resume() {
      if (pausedAt == null) return snapshot({ change: 0 });
      const t = now();
      const len = t - pausedAt;
      pausedTotal += len;
      pausedAt = null;
      const before = pace;
      if (pausedByUser && len > cfg.longPauseMs) {
        note('long_pause');
        cleanStreak = 0;
        cut(cfg.longPauseFactor, t);
      }
      return snapshot({ change: Math.sign(pace - before) });
    }

    /** The user picked a chunk size: use it and stop adapting chunk size this session. */
    function manualChunk(size) {
      if (!useChunks) return snapshot();
      chunk = size;
      chunkPinned = true;
      pending.push('manual_chunk');
      return snapshot();
    }

    function activeReadingMs() {
      const t = now();
      return Math.max(0, t - t0 - pausedTotal - (pausedAt != null ? t - pausedAt : 0));
    }

    /** Close the session. { wordsRead, completed } come from the reader. Returns the session summary. */
    function end(info) {
      if (ended) return ended;
      info = info || {};
      const stable = median(samples);
      const endedAt = lostAt != null ? lostAt : clock();
      ended = {
        id: opts.id || `${startedAt.toString(36)}-${Math.round(startPace)}`,
        startedAt,
        endedAt,
        domain: opts.domain || null,
        startPace: r1(startPace),
        endPace: r1(pace),
        stablePace: r1(stable != null ? stable : pace),
        activeReadingMs: Math.round(activeReadingMs()),
        wordsRead: info.wordsRead || 0,
        completed: !!info.completed,
        events: Object.assign({}, events),
        chunks,
      };
      return ended;
    }

    return {
      config: cfg,
      chunkShown,
      event,
      pause,
      resume,
      manualChunk,
      end,
      activeReadingMs,
      get pace() { return pace; },
      get chunk() { return chunk; },
      get cleanStreak() { return cleanStreak; },
      get holding() { return now() < holdUntil; },
    };
  }

  // ---- persistence (pure transforms of the adaptive_v1 object) --------------

  const STORAGE_KEY = 'adaptive_v1';

  function emptyData() {
    return {
      schemaVersion: 1,
      enabled: true,
      config: {},
      baseline: { global: null, byDomain: {} },
      sessions: [],
    };
  }

  /** Fill in missing fields of stored data (or start fresh for an unknown schema). */
  function normalize(raw) {
    const d = emptyData();
    if (!raw || raw.schemaVersion !== 1) return d;
    return {
      schemaVersion: 1,
      enabled: raw.enabled !== false,
      config: raw.config || {},
      baseline: {
        global: raw.baseline && raw.baseline.global != null ? raw.baseline.global : null,
        byDomain: (raw.baseline && raw.baseline.byDomain) || {},
      },
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
    };
  }

  /** Clear the baseline and session logs, keeping the on/off switch and config. */
  function resetData(data) {
    data.baseline = { global: null, byDomain: {} };
    data.sessions = [];
    return data;
  }

  function byteSize(obj) {
    const s = JSON.stringify(obj);
    return typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(s).length : s.length * 2;
  }

  /** Keep raw chunk logs only for recent sessions, and the whole object under the storage budget. */
  function trim(data, cfg) {
    if (data.sessions.length > cfg.maxSessions) data.sessions = data.sessions.slice(-cfg.maxSessions);
    const keepFrom = data.sessions.length - cfg.rawChunkSessions;
    data.sessions.forEach((s, i) => { if (i < keepFrom && s.chunks && s.chunks.length) s.chunks = []; });
    let size = byteSize(data);
    for (const s of data.sessions) {
      if (size <= cfg.storageBudgetBytes) break;
      if (s.chunks && s.chunks.length) { s.chunks = []; size = byteSize(data); }
    }
    // Still too big (one enormous session): keep only the newest raw chunks.
    const last = data.sessions[data.sessions.length - 1];
    while (size > cfg.storageBudgetBytes && last && last.chunks && last.chunks.length) {
      last.chunks = last.chunks.slice(Math.floor(last.chunks.length / 2) || 1);
      size = byteSize(data);
    }
    return size;
  }

  /**
   * Fold a finished session into the stored data: update the baselines if the
   * session qualifies, append it to the ring buffer and trim old raw logs.
   *
   * Sessions start below the baseline (startFactor) and climb from there, so a
   * short session's stable pace sits under the baseline even when reading went
   * fine. A session without struggle (no re-read, long pause or manual
   * slow-down) may therefore raise a baseline but never lower it; `held` is
   * true when that kept the baseline from going down.
   *
   * Mutates `data`. Returns { qualified, held, baseline, nextStartPace, bytes }.
   */
  function recordSession(data, summary, seedPace) {
    const cfg = configWith(data.config);
    const qualified = summary.activeReadingMs >= cfg.minSessionForBaselineMs;
    const clean = !struggled(summary);
    const b = data.baseline;
    const held = { global: false, domain: false };
    if (qualified) {
      const sp = summary.stablePace;
      const a = cfg.baselineAlpha;
      const blend = (old, which) => {
        const v = (1 - a) * old + a * sp;
        if (clean && v < old) { held[which] = true; return old; }
        return r1(v);
      };
      b.global = b.global == null ? r1(sp) : blend(b.global, 'global');
      if (summary.domain) {
        const d = b.byDomain[summary.domain];
        if (!d) b.byDomain[summary.domain] = { pace: r1(sp), sessions: 1 };
        else { d.pace = blend(d.pace, 'domain'); d.sessions++; }
      }
    }
    data.sessions.push(summary);
    const bytes = trim(data, cfg);
    const baseline = baselineFor(b, summary.domain, cfg);
    const d = summary.domain && b.byDomain[summary.domain];
    const usesDomain = !!d && d.sessions >= cfg.domainMinSessions && d.pace === baseline;
    return {
      qualified,
      held: usesDomain ? held.domain : held.global,
      baseline,
      nextStartPace: startPaceFor(data, summary.domain, seedPace),
      bytes,
    };
  }

  const api = {
    DEFAULTS,
    STORAGE_KEY,
    configWith,
    chunkFor,
    chunkTarget,
    baselineFor,
    startPaceFor,
    createController,
    emptyData,
    normalize,
    resetData,
    recordSession,
    struggled,
    byteSize,
    median,
  };
  globalThis.FRPacing = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
