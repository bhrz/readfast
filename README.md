# FastRead

Speed-reading practice for Firefox, on the pages you already read. A guide line or highlighted word groups pace your eyes, and the speed adapts as you read.

![Pacer mode: a guide sweeps under each line of an article](store/screenshots/1-pacer.png)

- **Pacer (meta-guiding).** A guide sweeps under each line at your target speed, and your eyes follow it.
- **Chunks (word chunking).** Groups of 2 to 5 words light up in turn, so you learn to take in several words at a glance.
- **Adaptive pace.** Each session starts a little below your usual speed and speeds up while you read smoothly. When you re-read or pause, it backs off.
- **Speed test and goal plan.** A 2-minute test sets your starting speed. Then pick a target and a timeframe, and FastRead tracks you against the plan.

| | |
| --- | --- |
| ![Chunks mode](store/screenshots/2-chunks.png) | ![Popup with progress and method picker](store/screenshots/3-popup.png) |
| ![Session summary](store/screenshots/4-summary.png) | ![Goal setup](store/screenshots/5-setup.png) |

## Privacy

No account, no analytics, no network requests. Your profile and history stay in `browser.storage.local`. FastRead runs only on the tab where you press **Start reading**, and it never changes the page: it draws its own overlay on top.

## Install from source

Requires Firefox 140 or later (142 on Android).

1. Clone this repository.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on…** and select `manifest.json` in the cloned folder.
4. Click the FastRead toolbar icon. On first run it opens the speed test.

A temporary add-on is removed when Firefox restarts.

## Development

Needs Node.js. There's no build step: the extension is the source as-is.

```sh
npm install
npm test          # unit tests (node --test)
npm start         # launch Firefox with the add-on loaded (auto-reloads on save)
npm run build     # test + lint + zip -> web-ext-artifacts/fastread-<version>.zip
```

Bug reports and pull requests are welcome in [Issues](https://github.com/bhrz/readfast/issues). Please run `npm test` and `npm run lint` before opening a PR.

### Releasing to addons.mozilla.org

1. Bump `version` in `manifest.json` (and `package.json`).
2. `npm run build`.
3. Upload the zip at <https://addons.mozilla.org/developers/addon/submit/>, or from the CLI:
   `WEB_EXT_API_KEY=… WEB_EXT_API_SECRET=… npm run submit`
   (keys: <https://addons.mozilla.org/developers/addon/api/key/>). Listing text and reviewer notes are in `store/amo-metadata.json`.

The package is unminified source, so no separate source upload is needed.

## How it works

| Step | What happens |
| --- | --- |
| First click | Speed test: read a ~390-word story, answer 3 questions. The result becomes your baseline wpm. |
| Goal | Choose a target wpm and a number of weeks. FastRead turns this into a linear plan. |
| Each session | Pick Pacer or Chunks and press **Start reading**. It starts from the first visible line, or from the text you selected. |
| While reading | With **adaptive pace** (on by default) the speed and chunk size adjust as you read. |
| After a session | The card shows where the pace settled and where the next session starts. |

**Adaptive pace** (`lib/pacing.js`, on by default) tunes the pace during the session, AIMD-style:
- A session starts at 88% of your baseline. Without a baseline, it starts at 88% of your speed-test result, or of 300 wpm if you haven't taken the test.
- Every 8 chunks (lines, in Pacer mode) without friction, the pace goes up 10 wpm.
- Friction cuts it: a re-read ×0.85 (at most once per 5 s, and back-taps within 300 ms of a chunk change are ignored), a pause over 2 s ×0.90. Skipping ahead raises it ×1.05.
- Your own speed changes always win. After you slow down, it won't speed up again for 60 s. If you choose a chunk size, it stays for the rest of the session.
- Chunk size follows pace (<300 → 2, <500 → 3, otherwise 4 words), with a 25 wpm margin, at most one word per 30 s.
- Switching tabs or windows pauses the controller's clock.
- After a session with at least 60 s of active reading, the baseline moves 30% toward the pace you held while reading smoothly. It only goes down if the session had a re-read, a long pause or a manual slow-down, so short sessions that end before the warm-up catches up don't pull it down. Once a site has 3 such sessions, it gets its own baseline.
- Data is stored under `adaptive_v1`: baselines, plus the last 50 sessions with per-chunk logs for the last 10, kept under 2 MB. No page text is logged in private windows. Settings → **Reset adaptive pace** clears it.
- All tunables are in `DEFAULTS` in `lib/pacing.js`. They can be overridden per profile through `adaptive_v1.config`.

Turn it off from the **Auto** button on the reader toolbar or in Settings. With it off, FastRead works exactly as before:

**Progression without adaptive pace** (`lib/store.js`), without asking you anything:
- During a session the reader counts **re-reads** (Backspace, the rewind button, or clicking an earlier word), **pauses** you make, and any speed or chunk-size changes you make.
- *Strain* is re-reads + ½ × pauses per 100 words. It's compared with the median of your last 8 sessions in the same mode. Until you have 3, fixed thresholds are used.
- Strain at or below your usual: one step up (two if you're behind plan). Two smooth sessions in a row: two steps. A bit above usual: hold. Well above usual: one step back.
- If you slowed down during the session, the next one starts at your slower pace, or a step lower if you still struggled. If you sped up and read smoothly, it builds on your new pace.
- The step size is `(goal − baseline) / (weeks × 5 sessions)`, kept between 5 and 30 wpm. You can override it in Settings, or turn auto-adjust off.
- In Chunks mode only one thing grows at a time. The chunk widens (2 → 5 words) when it's small for the current speed. Otherwise the speed goes up.
- Sessions under 40 words or 15 seconds don't count. Any speed changes you made during them are still kept.
- "Current speed" is the average of your last 3 sessions that weren't judged too hard.

**Manual settings:** with adaptive pace off, the popup has speed and words-per-jump controls for the selected method. Auto-adjust starts from whatever you set.

**While reading:** <kbd>Space</kbd> pauses, <kbd>Backspace</kbd> goes back a line, <kbd>←</kbd>/<kbd>→</kbd> change speed, <kbd>↑</kbd>/<kbd>↓</kbd> change chunk size, <kbd>Esc</kbd> finishes. Clicking a word moves the guide there. The **Auto** button switches adaptive pace on or off.

## Structure

```
manifest.json        MV3, permissions: storage, activeTab, scripting, host <all_urls>
lib/pacing.js        adaptive pace controller (pure: no DOM/storage, injectable clock)
lib/store.js         storage, plan, progression (shared everywhere)
lib/base.css         design tokens (light/dark)
popup/               toolbar popup: progress, method picker, settings
setup/               speed test + goal setup (opens in a tab)
content/reader.js    injected on demand: pacer + chunking overlay
store/               AMO listing metadata
tests/               unit tests for lib/pacing.js: node --test tests/*.test.js
```

The reader never changes the page's DOM. It finds words with `Range` objects and draws a fixed overlay in a shadow root. That overlay is re-measured every frame, so scrolling and reflow are handled.

## Known limits

- Firefox doesn't let extensions run on `about:` pages, Reader View, the PDF viewer or addons.mozilla.org.
- Text inside iframes isn't included.

## License

[MIT](LICENSE)
