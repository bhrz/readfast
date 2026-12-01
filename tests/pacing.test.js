'use strict';
// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../lib/pacing.js');

const cfg = P.DEFAULTS;

function fakeClock(start = 1_000_000) {
  let t = start;
  const clock = () => t;
  clock.tick = (ms) => { t += ms; };
  return clock;
}

/** Show `n` chunks at the controller's pace, advancing the clock by each chunk's display time. */
function read(ctl, clock, n, words) {
  for (let i = 0; i < n; i++) {
    const w = words || ctl.chunk || 3;
    const ms = (w / ctl.pace) * 60000;
    ctl.chunkShown({ words: w, text: 'lorem ipsum dolor'.slice(0, w * 5), displayMs: ms });
    clock.tick(ms);
  }
}

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('no friction: +increaseStep every cleanStreakChunks chunks, up to maxPace', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 300 });
  for (let k = 1; k <= 5; k++) {
    read(ctl, clock, cfg.cleanStreakChunks - 1);
    assert.equal(ctl.pace, 300 + (k - 1) * cfg.increaseStep);
    read(ctl, clock, 1);
    assert.equal(ctl.pace, 300 + k * cfg.increaseStep);
  }
  read(ctl, clock, 8 * 200);
  assert.equal(ctl.pace, cfg.maxPace);
});

test('one regression cuts pace to 85%; a back-tap within 300 ms of a chunk change does not', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  ctl.chunkShown({ words: 3 });
  clock.tick(250);
  ctl.event('regression');
  assert.equal(ctl.pace, 400);

  ctl.chunkShown({ words: 3 });
  clock.tick(350);
  ctl.event('regression');
  assert.equal(ctl.pace, 340);
  assert.equal(ctl.cleanStreak, 0);
});

test('three regressions inside 5 s cause one cut, not three', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  for (let i = 0; i < 3; i++) {
    ctl.chunkShown({ words: 3 });
    clock.tick(1000);
    ctl.event('regression');
  }
  assert.equal(ctl.pace, 340);
  const s = ctl.end({});
  assert.equal(s.events.regression, 3);

  // After the window has passed, a new regression cuts again.
  const ctl2 = P.createController({ clock, startPace: 400 });
  ctl2.chunkShown({}); clock.tick(400); ctl2.event('regression');
  clock.tick(5000);
  ctl2.chunkShown({}); clock.tick(400); ctl2.event('regression');
  assert.equal(Math.round(ctl2.pace * 100) / 100, 289);
});

test('long pause (>2 s, by the user) cuts to 90%; short or automatic pauses do not', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  ctl.pause(true); clock.tick(1900); ctl.resume();
  assert.equal(ctl.pace, 400);
  ctl.pause(false); clock.tick(10000); ctl.resume();
  assert.equal(ctl.pace, 400);
  ctl.pause(true); clock.tick(2500); ctl.resume();
  assert.equal(ctl.pace, 360);
  assert.equal(ctl.end({}).events.long_pause, 1);
});

test('skip ahead raises pace 5% and keeps the clean streak', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  read(ctl, clock, 3);
  ctl.event('skip_ahead');
  assert.equal(ctl.pace, 420);
  assert.equal(ctl.cleanStreak, 3);
});

test('manual changes apply instantly and are never overridden; slow-down holds auto-increase for 60 s', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  ctl.event('manual_slow_down', 350);
  assert.equal(ctl.pace, 350);

  // 59 s of clean reading: no increase.
  const until = clock() + 59000;
  while (clock() < until) read(ctl, clock, 1);
  assert.equal(ctl.pace, 350);
  // Friction during the hold can't push below 98% of the user's value.
  ctl.chunkShown({}); clock.tick(400);
  ctl.event('regression');
  assert.equal(ctl.pace, 343);

  clock.tick(2000);
  read(ctl, clock, cfg.cleanStreakChunks);
  assert.equal(ctl.pace, 353);

  // Speed-up above maxPace raises the session ceiling instead of being clamped.
  ctl.event('manual_speed_up', 1200);
  assert.equal(ctl.pace, 1200);
  read(ctl, clock, cfg.cleanStreakChunks);
  assert.equal(ctl.pace, 1200);
  // …and below minPace lowers the floor.
  ctl.event('manual_slow_down', 100);
  assert.equal(ctl.pace, 100);
});

test('chunk size: at most ±1 word per 30 s, no flicker around a threshold', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 290 });
  assert.equal(ctl.chunk, 2);
  // Hover around 300 (inside the 275–325 hysteresis band): no change.
  for (const p of [305, 295, 310, 290, 320, 280]) {
    ctl.event(p > ctl.pace ? 'manual_speed_up' : 'manual_slow_down', p);
    clock.tick(31000);
    ctl.chunkShown({});
    assert.equal(ctl.chunk, 2, `pace ${p}`);
  }
  // Jump to 700: chunk climbs 2 → 3 → 4, one word at a time, 30 s apart.
  ctl.event('manual_speed_up', 700);
  clock.tick(31000);
  ctl.chunkShown({});
  assert.equal(ctl.chunk, 3);
  clock.tick(29000);
  ctl.chunkShown({});
  assert.equal(ctl.chunk, 3);
  clock.tick(1000);
  ctl.chunkShown({});
  assert.equal(ctl.chunk, 4);

  // Track every change during a noisy run.
  const ctl2 = P.createController({ clock, startPace: 200 });
  const rnd = mulberry32(7);
  let last = ctl2.chunk;
  let lastAt = -Infinity;
  let changes = 0;
  for (let i = 0; i < 4000; i++) {
    const ms = (ctl2.chunk / ctl2.pace) * 60000;
    ctl2.chunkShown({ words: ctl2.chunk });
    if (ctl2.chunk !== last) {
      assert.equal(Math.abs(ctl2.chunk - last), 1);
      assert.ok(clock() - lastAt >= 30000);
      last = ctl2.chunk;
      lastAt = clock();
      changes++;
    }
    clock.tick(ms);
    if (rnd() < 0.03) { clock.tick(400); ctl2.event('regression'); }
  }
  assert.ok(changes > 0);
});

test('a manual chunk size pins the chunk for the session', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 600 });
  assert.equal(ctl.chunk, 4);
  ctl.manualChunk(2);
  clock.tick(60000);
  read(ctl, clock, 50);
  assert.equal(ctl.chunk, 2);
});

test('pacer mode: no chunk size is adapted or logged', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 600, useChunks: false });
  assert.equal(ctl.chunk, null);
  read(ctl, clock, 20, 10);
  assert.equal(ctl.end({}).chunks[0].chunkSize, null);
});

/** Run a session of `ms` clean active reading through the controller and store it. */
function session(data, clock, { ms = 120000, domain = 'example.com', paceFn, logText = true } = {}) {
  const ctl = P.createController({ clock, config: data.config, baseline: data.baseline, domain, logText });
  const start = ctl.pace;
  const t0 = clock();
  while (clock() - t0 < ms) read(ctl, clock, 1);
  const summary = ctl.end({ wordsRead: 500, completed: true });
  if (paceFn) summary.stablePace = paceFn(summary);
  const res = P.recordSession(data, summary);
  return { start, summary, res };
}

test('session 2 starts at 88% of the baseline written by session 1; short sessions leave it alone', () => {
  const clock = fakeClock();
  const data = P.emptyData();
  const s1 = session(data, clock);
  assert.equal(s1.start, cfg.defaultPace * cfg.startFactor);
  assert.ok(s1.res.qualified);
  const written = data.baseline.global;
  assert.equal(written, s1.summary.stablePace);

  const s2 = session(data, clock, { ms: 59000 });
  assert.ok(Math.abs(s2.start - written * 0.88) < 1e-9);
  assert.equal(s2.res.qualified, false);
  assert.equal(data.baseline.global, written);

  const s3 = session(data, clock, { ms: 61000, paceFn: () => 500 });
  assert.ok(s3.res.qualified);
  assert.equal(data.baseline.global, Math.round((0.7 * written + 0.3 * 500) * 10) / 10);
});

test('a clean session never lowers the baseline; one with friction can', () => {
  const clock = fakeClock();
  const data = P.emptyData();
  data.baseline.global = 330;
  data.baseline.byDomain['example.com'] = { pace: 330, sessions: 3 };

  // One clean minute that warmed up from 290 and steadied around 310, under the 330 baseline.
  const clean = session(data, clock, { ms: 61000, paceFn: () => 310 });
  assert.ok(clean.res.qualified);
  assert.ok(clean.summary.stablePace < 330);
  assert.equal(P.struggled(clean.summary), false);
  assert.equal(clean.res.held, true);
  assert.equal(data.baseline.global, 330);
  assert.equal(data.baseline.byDomain['example.com'].pace, 330);
  assert.equal(data.baseline.byDomain['example.com'].sessions, 4);

  // A clean session above the baseline still raises it.
  const fast = session(data, clock, { ms: 61000, paceFn: () => 400 });
  assert.equal(fast.res.held, false);
  assert.equal(data.baseline.global, 351);

  // A session with a re-read may lower it.
  const ctl = P.createController({ clock, baseline: data.baseline, domain: 'example.com' });
  read(ctl, clock, 20);
  clock.tick(1000);
  ctl.event('regression');
  while (ctl.activeReadingMs() < 61000) read(ctl, clock, 1);
  const summary = ctl.end({ wordsRead: 300 });
  assert.equal(P.struggled(summary), true);
  const res = P.recordSession(data, summary);
  assert.equal(res.held, false);
  assert.ok(data.baseline.global < 351);
});

test('domain baseline is used only after 3 qualifying sessions on that domain', () => {
  const clock = fakeClock();
  const data = P.emptyData();
  data.baseline.global = 300;
  const paceFn = () => 500;
  session(data, clock, { domain: 'a.com', paceFn });
  session(data, clock, { domain: 'a.com', paceFn, ms: 30000 }); // too short: doesn't count
  session(data, clock, { domain: 'a.com', paceFn });
  assert.equal(data.baseline.byDomain['a.com'].sessions, 2);
  assert.equal(P.baselineFor(data.baseline, 'a.com'), data.baseline.global);
  session(data, clock, { domain: 'a.com', paceFn });
  assert.equal(data.baseline.byDomain['a.com'].sessions, 3);
  assert.equal(P.baselineFor(data.baseline, 'a.com'), 500);
  assert.equal(P.baselineFor(data.baseline, 'b.com'), data.baseline.global);
  const ctl = P.createController({ clock, baseline: data.baseline, domain: 'a.com' });
  assert.equal(ctl.pace, 440);
});

test('focus loss pauses the controller clock; returning changes nothing', () => {
  const clock = fakeClock();
  const ctl = P.createController({ clock, startPace: 400 });
  ctl.event('manual_slow_down', 380); // starts a 60 s hold
  clock.tick(10000);
  ctl.event('focus_lost');
  clock.tick(10 * 60000);
  ctl.event('focus_gained');
  assert.equal(ctl.pace, 380);
  assert.ok(ctl.holding, 'the hold must not expire while the tab was away');
  assert.ok(Math.abs(ctl.activeReadingMs() - 10000) < 1);
  // A user pause that spans the time away isn't a long pause either.
  ctl.pause(true);
  ctl.event('focus_lost'); clock.tick(60000); ctl.event('focus_gained');
  clock.tick(500);
  ctl.resume();
  assert.equal(ctl.pace, 380);
});

test('storage stays under 2 MB after 100 sessions; old raw logs are trimmed; incognito logs no text', () => {
  const clock = fakeClock();
  const data = P.emptyData();
  for (let i = 0; i < 100; i++) session(data, clock, { ms: 20 * 60000, domain: `site${i % 7}.com` });
  const bytes = P.byteSize(data);
  assert.ok(bytes < 2_000_000, `${bytes} bytes`);
  assert.equal(data.sessions.length, cfg.maxSessions);
  const withRaw = data.sessions.filter((s) => s.chunks.length).length;
  assert.ok(withRaw <= cfg.rawChunkSessions && withRaw >= 1);
  for (const s of data.sessions) assert.ok(s.stablePace > 0 && s.events);

  const inc = session(P.emptyData(), clock, { logText: false });
  assert.ok(inc.summary.chunks.length > 0);
  assert.ok(inc.summary.chunks.every((c) => !('text' in c)));
});

test('simulation: a reader with a 450 wpm comfort limit settles to 400–470 wpm within 3 minutes', () => {
  const COMFORT = 450;
  for (let seed = 1; seed <= 30; seed++) {
    const rnd = mulberry32(seed);
    const clock = fakeClock();
    const ctl = P.createController({ clock }); // no baseline: starts at 264 wpm
    const t0 = clock();
    const window = []; // pace samples (time-weighted by chunk) between 2 and 3 min
    while (clock() - t0 < 180000) {
      const words = ctl.chunk;
      const ms = (words / ctl.pace) * 60000;
      ctl.chunkShown({ words, displayMs: ms });
      if (clock() - t0 >= 120000) window.push(ctl.pace);
      // Regression probability rises with pace above the comfort limit.
      const p = 0.002 + Math.max(0, ctl.pace - COMFORT) / 100 * 0.25;
      if (rnd() < p) {
        clock.tick(Math.max(ms, 350)); // notices after the chunk, then taps back
        ctl.event('regression');
        clock.tick(350); // reader's post-jump beat
      } else {
        clock.tick(ms);
      }
    }
    const m = P.median(window);
    assert.ok(m >= 400 && m <= 470, `seed ${seed}: median pace ${m.toFixed(0)} in minute 3`);
  }
});
