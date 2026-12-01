# FastRead

A Firefox extension for speed-reading practice on any web page, using two methods:

- **Pacer (meta-guiding).** A guide sweeps under each line at your target speed, and your eyes follow it.
- **Chunks (word chunking).** Groups of words are highlighted in turn, so you learn to take in several words in one glance.

There's no account. Your profile, goal and session history stay in `browser.storage.local`.

## Try it

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on…** and select `manifest.json` in this folder.
3. Click the FastRead toolbar icon. On first run it opens the speed test.

## How it works

| Step | What happens |
| --- | --- |
| First click | Speed test: read a ~390-word story, answer 3 questions. The result becomes your baseline wpm. |
| Goal | Choose a target wpm and a number of weeks. FastRead turns this into a linear plan. |
| Each session | Pick Pacer or Chunks, adjust speed and words per jump if you like, and press **Start reading**. It starts from the first visible line, or from the text you selected. |
| After a session | FastRead judges the session from how you read and sets the next one. It shows why, and you can keep the old settings instead. |

**Progression** (`lib/store.js`), without asking you anything:
- During a session the reader counts **re-reads** (Backspace, the rewind button, or clicking an earlier word), **pauses** you make, and any speed or chunk-size changes you make.
- *Strain* is re-reads + ½ × pauses per 100 words. It's compared with the median of your last 8 sessions in the same mode. Until you have 3, fixed thresholds are used.
- Strain at or below your usual: one step up (two if you're behind plan). Two smooth sessions in a row: two steps. A bit above usual: hold. Well above usual: one step back.
- If you slowed down during the session, the next one starts at your slower pace, or a step lower if you still struggled. If you sped up and read smoothly, it builds on your new pace.
- The step size is `(goal − baseline) / (weeks × 5 sessions)`, kept between 5 and 30 wpm. You can override it in Settings, or turn auto-adjust off.
- In Chunks mode only one thing grows at a time. The chunk widens (2 → 5 words) when it's small for the current speed. Otherwise the speed goes up.
- Sessions under 40 words or 15 seconds don't count. Any speed changes you made during them are still kept.
- "Current speed" is the average of your last 3 sessions that weren't judged too hard.

**Manual settings:** the popup has speed and words-per-jump controls for the selected method. Auto-adjust starts from whatever you set.

**While reading:** <kbd>Space</kbd> pauses, <kbd>Backspace</kbd> goes back a line, <kbd>←</kbd>/<kbd>→</kbd> change speed, <kbd>↑</kbd>/<kbd>↓</kbd> change chunk size, <kbd>Esc</kbd> finishes. Clicking a word moves the guide there.

## Structure

```
manifest.json        MV3, permissions: storage, activeTab, scripting, host <all_urls>
lib/store.js         storage, plan, progression (shared everywhere)
lib/base.css         design tokens (light/dark)
popup/               toolbar popup: progress, method picker, settings
setup/               speed test + goal setup (opens in a tab)
content/reader.js    injected on demand: pacer + chunking overlay
```

The reader never changes the page's DOM. It finds words with `Range` objects and draws a fixed overlay in a shadow root. That overlay is re-measured every frame, so scrolling and reflow are handled.

## Known limits

- Firefox doesn't let extensions run on `about:` pages, Reader View, the PDF viewer or addons.mozilla.org.
- Text inside iframes isn't included.
