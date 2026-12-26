---
name: verify-ui
description: Check the Playlist Flow web page in a real (headless) browser — demo flow, chart hover, tuning controls, light/dark — and look at screenshots. Use after any change to index.html, css/style.css or js/app.js, before claiming a UI change works.
---

# Verify the UI

1. Serve: `npm run serve` (background) → http://127.0.0.1:8000/
2. Find Playwright: `find / -path /proc -prune -o -type d -name 'playwright-core*' -print 2>/dev/null | head` and a Chromium (`~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell`).
3. Run `PW_CORE=<dir>/node_modules/playwright-core/index.mjs CHROME=<chrome> node scripts/screenshot.mjs`.
   It exits non-zero on any console or page error.
4. **Look at** `/tmp/playlist-flow-shots/light-full.png` and `dark-full.png` with the Read tool. Check label collisions on the chart, overflow, contrast in dark mode, and that the sets and running order render.
5. Run `PW_CORE=… CHROME=… node scripts/e2e-mock.mjs` for the real (non-demo) path with mocked APIs: analyse → "Save as a new playlist". It must print `E2E OK`.
6. Real Spotify login can't be automated here (OAuth + Premium + allow-list). Say so explicitly, and rely on the mocked API tests (`tests/api.test.mjs`, `tests/apply.test.mjs`) for that path.
