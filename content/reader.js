/*
 * FastRead in-page reader.
 *   Pacer  (meta-guiding): a guide sweeps under each line at the target wpm.
 *   Chunks (word chunking): groups of N words are highlighted in turn.
 *
 * The page DOM is never modified: words are located with Range objects and the
 * visuals are drawn in a fixed overlay inside a shadow root, re-measured every
 * frame so scrolling and layout shifts are tracked.
 */
(function () {
  'use strict';
  // Re-injection (e.g. after the extension reloads) replaces any previous instance.
  try { if (globalThis.__fastread) globalThis.__fastread.stop(); } catch (e) { /* stale instance */ }

  const Store = globalThis.FRStore;
  const Pacing = globalThis.FRPacing;
  const SKIP = [
    'script', 'style', 'noscript', 'template', 'textarea', 'input', 'select', 'button',
    'svg', 'math', 'nav', 'aside', 'footer', 'pre', '[hidden]', '[aria-hidden="true"]',
    '[role="navigation"]', '[role="complementary"]', 'fastread-ui',
  ].join(',');
  const MIN_WORDS = 20;
  const SENTENCE_END = /[.!?;:…][)"'”’\]]*$/;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  let S = null; // the active session
  const R = document.createRange();

  // ---- finding the text --------------------------------------------------

  function selectionRange() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    return sel.getRangeAt(0).cloneRange();
  }

  /** Readability-lite: the element whose paragraphs hold the most text. */
  function findRoot() {
    const scores = new Map();
    for (const p of document.querySelectorAll('p')) {
      const len = p.textContent.trim().length;
      if (len < 40 || p.closest(SKIP)) continue;
      let el = p.parentElement;
      let w = 1;
      for (let d = 0; el && d < 3; d++, el = el.parentElement, w /= 2) {
        scores.set(el, (scores.get(el) || 0) + len * w);
      }
    }
    let best = null;
    let top = 0;
    for (const [el, score] of scores) {
      if (score > top && el.getClientRects().length) { best = el; top = score; }
    }
    return best || document.querySelector('article, main, [role="main"]') || document.body;
  }

  function collectWords(root, range) {
    const words = [];
    const byNode = new Map();
    const okCache = new Map();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const text = n.nodeValue;
      if (!/\S/.test(text)) continue;
      const el = n.parentElement;
      if (!el) continue;
      let ok = okCache.get(el);
      if (ok === undefined) {
        const skip = el.closest(SKIP);
        ok = !(skip && skip !== root && root.contains(skip)) &&
          el.getClientRects().length > 0 &&
          getComputedStyle(el).visibility !== 'hidden';
        okCache.set(el, ok);
      }
      if (!ok) continue;
      if (range && !range.intersectsNode(n)) continue;

      const re = /\S+/g;
      let m;
      while ((m = re.exec(text))) {
        const start = m.index;
        const end = start + m[0].length;
        if (range) {
          if (n === range.startContainer && end <= range.startOffset) continue;
          if (n === range.endContainer && start >= range.endOffset) continue;
        }
        if (!byNode.has(n)) byNode.set(n, []);
        byNode.get(n).push(words.length);
        words.push({ node: n, start, end, text: m[0] });
      }
    }
    return { words, byNode };
  }

  // ---- geometry ----------------------------------------------------------

  function rect(i) {
    const w = S.words[i];
    try {
      R.setStart(w.node, w.start);
      R.setEnd(w.node, w.end);
    } catch (e) {
      return null; // the page changed under us
    }
    const r = R.getBoundingClientRect();
    return r.width || r.height ? r : null;
  }

  function sameLine(p, r) {
    const pm = (p.top + p.bottom) / 2;
    const rm = (r.top + r.bottom) / 2;
    return r.left >= p.left - 2 && Math.abs(pm - rm) < Math.max(p.height, r.height) * 0.6;
  }

  /** The visual line starting at word i: { a, b, last } (last = last word with a box). */
  function lineAt(i) {
    const W = S.words;
    let r = null;
    while (i < W.length && !(r = rect(i))) i++;
    if (!r) return null;
    let j = i;
    let last = i;
    let prev = r;
    while (j + 1 < W.length && j - i < 80) {
      const q = rect(j + 1);
      if (q) {
        if (!sameLine(prev, q)) break;
        prev = q;
        last = j + 1;
      }
      j++;
    }
    return { a: i, b: j, last };
  }

  /** Up to S.size words on the current line, stopping at sentence punctuation. */
  function chunkAt(i) {
    if (!S.line || i < S.line.a || i > S.line.b) S.line = lineAt(i);
    const L = S.line;
    if (!L) return null;
    const a = Math.max(i, L.a);
    let b = a;
    while (b < L.b && b - a + 1 < S.size && !SENTENCE_END.test(S.words[b].text)) b++;
    let last = Math.min(b, L.last);
    while (last > a && !rect(last)) last--;
    return { a, b, last, line: L };
  }

  function nextUnit(i) {
    if (i >= S.words.length) return null;
    if (S.mode === 'chunk') return chunkAt(i);
    S.line = lineAt(i);
    return S.line;
  }

  function boxOf(a, b) {
    const r1 = rect(a);
    const r2 = rect(b);
    if (!r1 || !r2) return null;
    const left = r1.left;
    const right = Math.max(r1.right, r2.right);
    const top = Math.min(r1.top, r2.top);
    const bottom = Math.max(r1.bottom, r2.bottom);
    return { left, right, top, bottom, width: right - left, height: bottom - top };
  }

  function firstVisibleWord() {
    // Words are in document order, so binary-search for the first one below the top edge.
    const W = S.words;
    let lo = 0;
    let hi = W.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      let k = mid;
      let r = null;
      while (k <= hi && k < mid + 20 && !(r = rect(k))) k++;
      if (!r) { lo = mid + 1; continue; }
      if (r.bottom > 48) { ans = k; hi = mid - 1; } else { lo = k + 1; }
    }
    return ans < 0 ? 0 : ans;
  }

  // ---- loop --------------------------------------------------------------

  // In adaptive mode each unit keeps the pace it was shown at (u.wpm), so
  // automatic changes apply from the next unit on.
  const unitDuration = (u) => ((u.b - u.a + 1) / (u.wpm || S.wpm)) * 60000;

  /** Make u the current unit and, in adaptive mode, report it to the controller. */
  function showUnit(u) {
    S.unit = u;
    if (!u || !S.ctl) return;
    u.wpm = S.wpm;
    const text = S.words.slice(u.a, u.b + 1).map((w) => w.text).join(' ');
    S.ctl.chunkShown({ words: u.b - u.a + 1, text, displayMs: unitDuration(u) });
    syncCtl(false);
  }

  /** Rebuild the current unit from word i after a layout or size change, keeping its pace. */
  function remeasure(i) {
    const old = S.unit;
    S.unit = nextUnit(i);
    if (S.unit && old && old.wpm) S.unit.wpm = old.wpm;
  }

  function frame(ts) {
    if (!S || S.ended) return;
    const dt = S.lastTs == null ? 0 : Math.min(100, ts - S.lastTs);
    S.lastTs = ts;
    if (!S.paused) {
      if (S.delay > 0) S.delay -= dt;
      else {
        S.active += dt;
        S.t += dt;
        advance();
      }
    }
    if (S && !S.ended) {
      if (S.ctl) tickDisplay(ts);
      draw();
      S.raf = requestAnimationFrame(frame);
    }
  }

  function advance() {
    while (S.unit) {
      const d = unitDuration(S.unit);
      if (S.t < d) return;
      S.t -= d;
      S.read += S.unit.b - S.unit.a + 1;
      showUnit(nextUnit(S.unit.b + 1));
    }
    finish('end');
  }

  function place(el, x, y, w, h) {
    el.style.transform = `translate(${x}px, ${y}px)`;
    el.style.width = `${Math.max(0, w)}px`;
    el.style.height = `${h}px`;
    el.style.display = 'block';
  }

  function draw() {
    const u = S.unit;
    if (!u) return;
    const ui = S.ui;
    const L = S.mode === 'chunk' ? u.line : u;
    const lb = boxOf(L.a, L.last);
    if (!lb) {
      // Layout changed: re-measure from where we are.
      S.line = null;
      remeasure(u.a);
      return;
    }
    place(ui.band, lb.left - 6, lb.top - 3, lb.width + 12, lb.height + 6);

    if (S.mode === 'pacer') {
      const p = S.delay > 0 ? 0 : clamp(S.t / unitDuration(u), 0, 1);
      const x = lb.left + lb.width * p;
      place(ui.track, lb.left, lb.bottom + 1, x - lb.left, 3);
      place(ui.dot, x - 4.5, lb.bottom - 1.5, 9, 9);
    } else {
      const cb = boxOf(u.a, u.last);
      if (cb) place(ui.hl, cb.left - 4, cb.top - 2, cb.width + 8, cb.height + 4);
    }
    if (!S.paused) autoscroll(lb);
  }

  /** Keep the active line in the upper third of the viewport. */
  function autoscroll(box) {
    const vh = window.innerHeight;
    const now = performance.now();
    if (now - S.scrollAt < 450) return;
    if (box.bottom <= vh * 0.7 && box.top >= vh * 0.08) return;
    S.scrollAt = now;
    const se = document.scrollingElement || document.documentElement;
    if (se.scrollHeight > vh + 1) {
      window.scrollBy({ top: box.top - vh * 0.33, behavior: 'smooth' });
    } else {
      // The page scrolls inside a container rather than the window.
      const el = S.words[S.unit.a].node.parentElement;
      if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  // ---- controls ----------------------------------------------------------

  /** `byUser` pauses count as a strain signal; auto-pauses (tab hidden) don't. */
  function setPaused(p, byUser) {
    if (p === S.paused) return;
    S.paused = p;
    S.lastTs = null;
    if (p) S.userPaused = !!byUser;
    if (p && byUser) S.stats.pauses++;
    if (S.ctl) {
      if (p) S.ctl.pause(!!byUser);
      else { S.ctl.resume(); syncCtl(false); } // a long user pause eases the pace
    }
    S.ui.hud.classList.toggle('paused', p);
    S.ui.pause.title = p ? 'Resume (Space)' : 'Pause (Space)';
  }

  function setWpm(v) {
    const prev = S.wpm;
    S.wpm = clamp(Store.round5(v), Store.WPM_MIN, Store.WPM_MAX);
    if (S.ctl && S.wpm !== prev) {
      // Manual changes win, apply to the current unit too, and teach the controller.
      S.ctl.event(S.wpm < prev ? 'manual_slow_down' : 'manual_speed_up', S.wpm);
      if (S.unit) S.unit.wpm = S.wpm;
      syncCtl(true, prev);
      return;
    }
    renderHud();
  }

  function setSize(v) {
    if (S.mode !== 'chunk') return;
    S.size = clamp(v, Store.SIZE_MIN, Store.SIZE_MAX);
    S.sizeManual = true;
    if (S.ctl) S.ctl.manualChunk(S.size);
    const old = S.unit;
    S.unit = chunkAt(old ? old.a : 0);
    if (S.unit && old && old.wpm) S.unit.wpm = old.wpm;
    renderHud();
  }

  // ---- adaptive pace -----------------------------------------------------

  function makeController(extra) {
    const d = S.adaptiveData;
    return Pacing.createController(Object.assign({
      config: d.config,
      baseline: d.baseline,
      domain: S.domain,
      seedPace: S.seedPace,
      useChunks: S.mode === 'chunk',
      logText: !S.incognito,
    }, extra));
  }

  /** Take pace and chunk size from the controller. Chunk size applies from the next chunk. */
  function syncCtl(manual, prev = S.wpm) {
    S.wpm = S.ctl.pace;
    if (S.mode === 'chunk') S.size = S.ctl.chunk;
    if (manual) S.disp.samples = []; // show the user's own change at once, unsmoothed
    if (Math.round(S.wpm) !== Math.round(prev)) {
      S.disp.arrow = S.wpm > prev ? '↑' : '↓';
      S.disp.arrowUntil = performance.now() + 1500;
    }
    if (S.ui) renderHud();
  }

  function ctlEvent(type) {
    if (!S.ctl) return;
    const prev = S.wpm;
    S.ctl.event(type);
    syncCtl(false, prev);
  }

  /** Pace label: averaged over the last 5 s so it doesn't flicker; arrow for 1.5 s after a change. */
  function tickDisplay(ts) {
    const d = S.disp;
    d.samples.push([ts, S.wpm]);
    while (d.samples.length > 1 && ts - d.samples[0][0] > 5000) d.samples.shift();
    const v = Math.round(d.samples.reduce((a, x) => a + x[1], 0) / d.samples.length);
    const arrow = ts < d.arrowUntil ? d.arrow : '';
    if (v === d.shown && arrow === d.shownArrow) return;
    d.shown = v;
    d.shownArrow = arrow;
    S.ui.wpm.textContent = v;
    S.ui.arrow.textContent = arrow;
  }

  function onFocusChange() {
    if (!S || S.ended || !S.ctl) return;
    S.ctl.event(document.hidden || !document.hasFocus() ? 'focus_lost' : 'focus_gained');
  }

  /** The toolbar switch. Off means MVP behaviour from here on; the choice is remembered. */
  function toggleAdaptive() {
    const on = !S.ctl;
    if (on) {
      S.ctl = makeController({
        startPace: S.wpm,
        startChunk: S.mode === 'chunk' ? S.size : undefined,
        chunkPinned: !!S.sizeManual,
      });
      if (S.paused) S.ctl.pause(S.userPaused);
    } else {
      S.ctl = null;
      S.wpm = clamp(Store.round5(S.wpm), Store.WPM_MIN, Store.WPM_MAX);
      if (S.unit) delete S.unit.wpm;
      // The per-session auto-adjust judges manual changes from here on.
      S.startWpm = S.wpm;
      S.startSize = S.size;
    }
    S.disp.samples = [];
    renderHud();
    Store.updateAdaptive((d) => { d.enabled = on; }).catch((e) => console.warn('FastRead: saving adaptive setting failed', e));
  }

  /** Index of the word the guide is on right now. */
  function position() {
    const u = S.unit;
    if (!u) return S.words.length;
    if (S.mode === 'pacer' && S.delay <= 0) {
      return u.a + Math.floor(clamp(S.t / unitDuration(u), 0, 1) * (u.b - u.a + 1));
    }
    return u.a;
  }

  /**
   * Move the guide to word i. Going back counts as a re-read and those words
   * aren't counted twice; going forward counts as a skip and the skipped words
   * aren't counted as read.
   */
  function jumpTo(i) {
    if (S.unit) {
      const pos = position();
      S.read += pos - S.unit.a; // words already passed in the current unit
      if (i < pos) S.read = Math.max(0, S.read - (pos - i));
      if (i < pos - 1) { S.stats.regressions++; ctlEvent('regression'); }
      else if (i > pos + 1) { S.stats.skips++; ctlEvent('skip_ahead'); }
    }
    S.line = null;
    showUnit(nextUnit(i));
    S.t = 0;
    S.delay = 350;
    if (!S.unit) finish('end');
  }

  /** First word of the visual line that contains word i. */
  function lineStartOf(i) {
    let cur = null;
    while (i > 0 && !(cur = rect(i))) i--;
    if (!cur) return 0;
    let start = i;
    for (let k = i - 1; k >= 0 && i - k < 80; k--) {
      const q = rect(k);
      if (!q) continue;
      if (!sameLine(q, cur)) break;
      cur = q;
      start = k;
    }
    return start;
  }

  /** Back to the start of this line, or to the previous line if we just started this one. */
  function rewind() {
    if (!S.unit) return;
    const here = lineStartOf(S.unit.a);
    jumpTo(position() - here > 2 || here === 0 ? here : lineStartOf(here - 1));
  }

  function renderHud() {
    const ui = S.ui;
    const auto = !!S.ctl;
    ui.hud.classList.toggle('auto', auto);
    ui.autoBtn.setAttribute('aria-pressed', String(auto));
    ui.autoBtn.title = auto ? 'Adaptive pace is on: click to set the pace yourself' : 'Adaptive pace is off: click to let FastRead tune the pace';
    ui.wpmUnit.textContent = auto ? 'WPM' : 'wpm';
    if (auto) {
      S.disp.shown = null;
      tickDisplay(performance.now());
    } else {
      ui.wpm.textContent = S.wpm;
      ui.arrow.textContent = '';
    }
    ui.size.textContent = S.size;
  }

  function onKey(e) {
    if (!S) return;
    if (S.ended) {
      if (e.key === 'Escape') { e.preventDefault(); teardown(); }
      return;
    }
    const t = e.target;
    if (t && t !== S.ui.host && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case ' ': setPaused(!S.paused, true); break;
      case 'Backspace': rewind(); break;
      case 'Escape': finish('user'); break;
      case 'ArrowRight': case '+': case '=': setWpm(S.wpm + 10); break;
      case 'ArrowLeft': case '-': setWpm(S.wpm - 10); break;
      case 'ArrowUp': if (S.mode !== 'chunk') return; setSize(S.size + 1); break;
      case 'ArrowDown': if (S.mode !== 'chunk') return; setSize(S.size - 1); break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  /** Click a word on the page to move the guide there. */
  function onPageClick(e) {
    if (!S || S.ended || e.button !== 0) return;
    if (e.composedPath().includes(S.ui.host)) return;
    if (e.target.closest && e.target.closest('a, button, input, textarea, select, label, summary')) return;
    if (!document.caretPositionFromPoint) return;
    const pos = document.caretPositionFromPoint(e.clientX, e.clientY);
    const list = pos && S.byNode.get(pos.offsetNode);
    if (!list) return;
    const hit = list.find((k) => S.words[k].end >= pos.offset);
    jumpTo(hit != null ? hit : list[list.length - 1]);
  }

  function onVisibility() {
    if (S && !S.ended && document.hidden && !S.paused) setPaused(true, false);
  }

  function onResize() {
    if (!S || !S.unit) return;
    S.line = null;
    remeasure(S.unit.a);
  }

  function onUiClick(e) {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    switch (el.dataset.act) {
      case 'pause': setPaused(!S.paused, true); break;
      case 'back': rewind(); break;
      case 'slower': setWpm(S.wpm - 10); break;
      case 'faster': setWpm(S.wpm + 10); break;
      case 'smaller': setSize(S.size - 1); break;
      case 'bigger': setSize(S.size + 1); break;
      case 'auto': toggleAdaptive(); break;
      case 'finish': finish('user'); break;
      case 'close': teardown(); break;
      case 'keep': keepSessionSettings(); break;
    }
  }

  // ---- session end -------------------------------------------------------

  function fmtTime(sec) {
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function finish(reason) {
    if (!S || S.ended) return;
    if (S.unit) S.read += position() - S.unit.a;
    // Pausing and then pressing Finish is just stopping, not a struggle.
    if (S.paused && S.userPaused) S.stats.pauses--;
    S.ended = true;
    cancelAnimationFrame(S.raf);
    const ui = S.ui;
    for (const el of [ui.band, ui.hl, ui.track, ui.dot]) el.style.display = 'none';
    ui.hud.hidden = true;

    const seconds = S.active / 1000;
    const words = S.read;
    const summary = S.ctl ? S.ctl.end({ wordsRead: words, completed: reason === 'end' }) : null;
    const wpm = seconds > 0 ? Math.round(words / (seconds / 60)) : 0;
    ui.cTitle.textContent = reason === 'end' ? 'You reached the end' : 'Session complete';
    ui.cWords.textContent = words;
    ui.cTime.textContent = fmtTime(seconds);
    ui.cWpm.textContent = wpm;
    ui.reason.textContent = '';
    ui.next.textContent = 'Saving…';
    ui.keep.hidden = true;
    ui.scrim.hidden = false;
    ui.closeBtn.focus();

    const sess = S;
    save(words, seconds, summary).then(
      (res) => { if (S === sess) showOutcome(res); },
      (e) => { if (S === sess) ui.next.textContent = `Couldn't save this session (${e.message}).`; }
    );
  }

  async function save(words, seconds, summary) {
    const sess = S; // the card can be closed while we're saving
    const state = await Store.load();
    const res = Store.recordSession(state, {
      mode: sess.mode,
      words,
      seconds,
      startWpm: sess.startWpm,
      endWpm: Math.round(sess.wpm),
      startSize: sess.startSize,
      chunkSize: sess.size,
      regressions: sess.stats.regressions,
      pauses: Math.max(0, sess.stats.pauses),
      skips: sess.stats.skips,
      adaptive: !!summary,
    });
    await Store.save(state);
    let adaptive = null;
    if (summary) {
      const data = await Store.loadAdaptive();
      adaptive = Pacing.recordSession(data, summary, sess.seedPace);
      adaptive.summary = summary;
      await Store.saveAdaptive(data);
    }
    return { state, ...res, adaptive };
  }

  function showAdaptiveOutcome(a) {
    const ui = S.ui;
    const s = a.summary;
    const w = (v) => Math.round(v);
    ui.reason.textContent = w(s.startPace) === w(s.endPace)
      ? `Adaptive pace held at ${w(s.endPace)} WPM.`
      : `Adaptive pace went from ${w(s.startPace)} to ${w(s.endPace)} WPM, steady around ${w(s.stablePace)}.`;
    const next = `Next session starts at ${w(a.nextStartPace)} WPM.`;
    if (a.qualified && a.held) ui.next.textContent = `No re-reads or long pauses, so your baseline stays at ${w(a.baseline)} WPM. ${next}`;
    else if (a.qualified) ui.next.textContent = `Your baseline is now ${w(a.baseline)} WPM. ${next}`;
    else if (a.baseline != null) ui.next.textContent = `Under a minute of active reading, so your baseline stays at ${w(a.baseline)} WPM. ${next}`;
    else ui.next.textContent = `Read for at least a minute to set your baseline. ${next}`;
  }

  function nextText(t) {
    const delta = (n) => (n > 0 ? ` (+${n})` : n < 0 ? ` (${n})` : '');
    if (S.mode === 'chunk') {
      return `Next session: ${t.chunk.size} words per jump${delta(t.chunk.size - S.size)}, ${t.chunk.wpm} wpm${delta(t.chunk.wpm - S.wpm)}.`;
    }
    return `Next session: ${t.pacer.wpm} wpm${delta(t.pacer.wpm - S.wpm)}.`;
  }

  function showOutcome({ state, entry, reason, adjusted, adaptive }) {
    const ui = S.ui;
    const t = state.training;
    if (adaptive) { showAdaptiveOutcome(adaptive); return; }
    if (!entry.counted) {
      ui.next.textContent = `Too short to count toward your progress. Read for at least ${Store.MIN_SECONDS} seconds and ${Store.MIN_WORDS} words.`;
      return;
    }
    if (!state.profile) {
      ui.next.textContent = 'Take the speed test from the toolbar icon to get a personal plan.';
      return;
    }
    ui.reason.textContent = reason;
    ui.next.textContent = adjusted ? nextText(t) : `Auto-adjust is off, so the next session stays at ${S.wpm} wpm${S.mode === 'chunk' ? `, ${S.size} words per jump` : ''}.`;
    const cur = S.mode === 'chunk' ? t.chunk : { wpm: t.pacer.wpm, size: S.size };
    ui.keep.hidden = cur.wpm === S.wpm && cur.size === S.size;
  }

  /** Override the automatic change: next session uses exactly this session's settings. */
  async function keepSessionSettings() {
    const sess = S;
    const state = await Store.load();
    if (sess.mode === 'chunk') state.training.chunk = { size: sess.size, wpm: sess.wpm };
    else state.training.pacer.wpm = sess.wpm;
    await Store.save(state);
    if (S !== sess) return;
    S.ui.next.textContent = nextText(state.training);
    S.ui.keep.hidden = true;
    S.ui.closeBtn.focus();
  }

  // ---- UI ----------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .band, .hl, .track, .dot { position: fixed; left: 0; top: 0; display: none; pointer-events: none; will-change: transform; }
    .band { background: rgba(76, 110, 245, .08); border-radius: 6px; }
    .hl { background: rgba(76, 110, 245, .2); border-radius: 6px; box-shadow: inset 0 0 0 1.5px rgba(76, 110, 245, .5); }
    .track { background: #4c6ef5; border-radius: 2px; }
    .dot { border-radius: 50%; background: #4c6ef5; box-shadow: 0 0 0 4px rgba(76, 110, 245, .22); }

    .hud {
      position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 2px; padding: 5px;
      border-radius: 999px; background: rgba(22, 22, 26, .92); color: #f4f4f6;
      font: 500 13px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      box-shadow: 0 10px 30px rgba(0, 0, 0, .22); pointer-events: auto; user-select: none;
      opacity: .55; transition: opacity .2s;
    }
    .hud:hover, .hud:focus-within, .hud.paused { opacity: 1; }
    .hud button {
      all: unset; cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
      height: 30px; min-width: 30px; border-radius: 999px; color: inherit; font: inherit;
    }
    .hud button:hover { background: rgba(255, 255, 255, .12); }
    .hud button:focus-visible { outline: 2px solid #91a7ff; }
    .sep { width: 1px; height: 18px; background: rgba(255, 255, 255, .16); margin: 0 6px; }
    .ctl { display: flex; align-items: center; }
    .val { min-width: 70px; text-align: center; font-variant-numeric: tabular-nums; color: rgba(255,255,255,.65); }
    .val b { color: #fff; font-weight: 650; }
    .hud .done { padding: 0 14px; background: #4c6ef5; color: #fff; font-weight: 600; margin-left: 4px; }
    .hud .done:hover { background: #5c7cfa; }
    .hud .pace { min-width: 64px; }
    .auto-tag { display: none; color: #91a7ff; }
    .hud.auto .auto-tag { display: inline; }
    .arrow { display: inline-block; width: 0; color: #91a7ff; font-weight: 700; }
    .hud.auto .arrow { width: 12px; text-align: right; }
    .hud .auto-btn { padding: 0 10px; font-size: 12px; color: rgba(255,255,255,.65); box-shadow: inset 0 0 0 1px rgba(255,255,255,.2); }
    .hud .auto-btn[aria-pressed="true"] { color: #fff; background: rgba(76, 110, 245, .45); box-shadow: none; }
    .hud .auto-btn[aria-pressed="true"]:hover { background: rgba(76, 110, 245, .6); }
    .ic-play { display: none; } .paused .ic-play { display: block; } .paused .ic-pause { display: none; }

    .scrim {
      --bg: #fff; --text: #18181b; --muted: #6e6e78; --line: #e6e6ea; --soft: #f5f5f7; --accent: #3b5bdb; --ink: #fff;
      position: fixed; inset: 0; display: grid; place-items: center; padding: 16px;
      background: rgba(10, 10, 14, .35); pointer-events: auto;
      font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      animation: fade .18s ease-out;
    }
    @media (prefers-color-scheme: dark) {
      .scrim { --bg: #1f1f23; --text: #ededf0; --muted: #9b9ba6; --line: #34343b; --soft: #2a2a30; --accent: #7b91ff; --ink: #0e1120; }
    }
    @keyframes fade { from { opacity: 0; } }
    .card {
      width: min(380px, 100%); background: var(--bg); color: var(--text);
      border-radius: 16px; padding: 24px; text-align: center;
      box-shadow: 0 24px 60px rgba(0, 0, 0, .25);
    }
    h2 { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: -.01em; }
    .stats { display: flex; justify-content: center; gap: 28px; margin: 16px 0 22px; color: var(--muted); font-size: 12px; }
    .stats b { display: block; font-size: 22px; font-weight: 700; color: var(--text); letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
    p { margin: 0 0 12px; }
    .reason:empty { display: none; }
    .card button {
      all: unset; cursor: pointer; box-sizing: border-box; flex: 1; height: 40px; padding: 0 12px;
      display: inline-flex; align-items: center; justify-content: center;
      border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--text);
      font: 600 13.5px/1 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    }
    .card button:hover { background: var(--soft); }
    .card button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .card button.primary { background: var(--accent); border-color: transparent; color: var(--ink); }
    .card button.link { border: 0; height: 32px; margin-top: 10px; color: var(--muted); font-weight: 500; }
    .card button.link:hover { background: none; color: var(--text); }
    .next { color: var(--text); font-weight: 600; }
    .reason { color: var(--muted); }
    .after button { width: 100%; }
  `;

  const HTML = `
    <div class="band"></div><div class="hl"></div><div class="track"></div><div class="dot"></div>
    <div class="hud" role="toolbar" aria-label="FastRead controls">
      <button data-act="pause" title="Pause (Space)" aria-label="Pause or resume">
        <svg class="ic-pause" width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><rect x="3" y="2" width="3" height="10" rx="1"/><rect x="8" y="2" width="3" height="10" rx="1"/></svg>
        <svg class="ic-play" width="14" height="14" viewBox="0 0 14 14" fill="currentColor"><path d="M4 2.2v9.6a.6.6 0 0 0 .9.5l7.4-4.8a.6.6 0 0 0 0-1L4.9 1.7a.6.6 0 0 0-.9.5z"/></svg>
      </button>
      <button data-act="back" title="Back a line (Backspace)" aria-label="Back a line">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 4.5H8.5a3 3 0 0 1 0 6H5"/><path d="M5.5 2.5l-2 2 2 2"/></svg>
      </button>
      <span class="sep"></span>
      <div class="ctl">
        <button data-act="slower" title="Slower (←)" aria-label="Slower">−</button>
        <span class="val pace" aria-live="off"><span class="auto-tag">Auto · </span><b class="wpm"></b> <span class="wpm-unit">wpm</span><span class="arrow" aria-hidden="true"></span></span>
        <button data-act="faster" title="Faster (→)" aria-label="Faster">+</button>
      </div>
      <span class="sep size-ctl"></span>
      <div class="ctl size-ctl">
        <button data-act="smaller" title="Fewer words (↓)" aria-label="Fewer words per chunk">−</button>
        <span class="val"><b class="size"></b> words</span>
        <button data-act="bigger" title="More words (↑)" aria-label="More words per chunk">+</button>
      </div>
      <span class="sep"></span>
      <button class="auto-btn" data-act="auto" aria-pressed="false" aria-label="Adaptive pace">Auto</button>
      <button class="done" data-act="finish" title="Finish (Esc)">Finish</button>
    </div>
    <div class="scrim" hidden>
      <div class="card" role="dialog" aria-modal="true" aria-labelledby="fr-title">
        <h2 id="fr-title"></h2>
        <div class="stats">
          <span><b class="c-words"></b>words</span>
          <span><b class="c-time"></b>time</span>
          <span><b class="c-wpm"></b>wpm</span>
        </div>
        <div class="after">
          <p class="reason"></p>
          <p class="next"></p>
          <button class="primary" data-act="close">Close</button>
          <button class="link" data-act="keep" hidden>Keep this session's settings instead</button>
        </div>
      </div>
    </div>
  `;

  function buildUI() {
    const host = document.createElement('fastread-ui');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;
    // Static markup only (no page or user data), parsed in an inert document.
    const parsed = new DOMParser().parseFromString(`<body>${HTML}</body>`, 'text/html');
    root.append(style, ...Array.from(parsed.body.childNodes, (n) => document.importNode(n, true)));
    document.documentElement.appendChild(host);

    const q = (sel) => root.querySelector(sel);
    S.ui = {
      host,
      band: q('.band'), hl: q('.hl'), track: q('.track'), dot: q('.dot'),
      hud: q('.hud'), pause: q('[data-act="pause"]'), wpm: q('.wpm'), size: q('.size'),
      wpmUnit: q('.wpm-unit'), arrow: q('.arrow'), autoBtn: q('[data-act="auto"]'),
      scrim: q('.scrim'), cTitle: q('#fr-title'), cWords: q('.c-words'), cTime: q('.c-time'), cWpm: q('.c-wpm'),
      reason: q('.reason'), next: q('.next'), keep: q('[data-act="keep"]'),
      closeBtn: q('[data-act="close"]'),
    };
    for (const el of root.querySelectorAll('.size-ctl')) el.hidden = S.mode !== 'chunk';
    root.addEventListener('click', onUiClick);
  }

  // ---- lifecycle ---------------------------------------------------------

  function teardown() {
    if (!S) return;
    cancelAnimationFrame(S.raf);
    window.removeEventListener('keydown', onKey, true);
    document.removeEventListener('click', onPageClick, true);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('visibilitychange', onFocusChange);
    window.removeEventListener('blur', onFocusChange);
    window.removeEventListener('focus', onFocusChange);
    window.removeEventListener('resize', onResize);
    if (S.ui) S.ui.host.remove();
    S = null;
  }

  async function start(mode) {
    teardown();
    mode = mode === 'chunk' ? 'chunk' : 'pacer';
    const [state, adaptiveData] = await Promise.all([Store.load(), Store.loadAdaptive()]);
    const t = state.training;
    let incognito = false;
    try { incognito = !!browser.extension.inIncognitoContext; } catch (e) { /* not exposed here */ }

    let found = null;
    const range = selectionRange();
    if (range) {
      const c = range.commonAncestorContainer;
      const root = c.nodeType === 1 ? c : c.parentElement;
      found = collectWords(root, range);
      if (found.words.length < 5) found = null;
    }
    if (!found) {
      found = collectWords(findRoot(), null);
      if (found.words.length < MIN_WORDS) found = collectWords(document.body, null);
    }
    if (found.words.length < MIN_WORDS) {
      return { ok: false, error: "Couldn't find enough text on this page. Select the text you want to read and try again." };
    }

    S = {
      mode,
      words: found.words,
      byNode: found.byNode,
      wpm: mode === 'chunk' ? t.chunk.wpm : t.pacer.wpm,
      size: t.chunk.size,
      startWpm: mode === 'chunk' ? t.chunk.wpm : t.pacer.wpm,
      startSize: t.chunk.size,
      stats: { regressions: 0, pauses: 0, skips: 0 },
      userPaused: false,
      unit: null,
      line: null,
      t: 0,
      read: 0,
      active: 0,
      delay: 900, // a short beat to find the first line before the guide moves
      paused: false,
      lastTs: null,
      scrollAt: 0,
      ended: false,
      // adaptive pace (lib/pacing.js); ctl is null when it's off
      ctl: null,
      adaptiveData,
      domain: location.hostname || null,
      seedPace: state.profile ? state.profile.baselineWpm : null,
      incognito,
      disp: { samples: [], arrow: '', arrowUntil: 0, shown: null, shownArrow: '' },
    };
    if (adaptiveData.enabled) {
      S.ctl = makeController({});
      S.wpm = S.startWpm = S.ctl.pace;
      if (mode === 'chunk') S.size = S.startSize = S.ctl.chunk;
    }
    if (range) window.getSelection().removeAllRanges();

    S.unit = nextUnit(range ? 0 : firstVisibleWord());
    if (!S.unit) {
      S = null;
      return { ok: false, error: "Couldn't find visible text to read on this page." };
    }
    buildUI();
    showUnit(S.unit);
    renderHud();

    window.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onPageClick, true);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('visibilitychange', onFocusChange);
    window.addEventListener('blur', onFocusChange);
    window.addEventListener('focus', onFocusChange);
    window.addEventListener('resize', onResize);
    S.raf = requestAnimationFrame(frame);
    return { ok: true, words: S.words.length };
  }

  globalThis.__fastread = { start, stop: teardown };
})();
