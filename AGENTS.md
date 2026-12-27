# DigitalRose Lotto Checker: guide for AI agents

Offline iPhone web app that checks Philippine 6-number lotto bets against winning numbers.
Plain HTML, CSS and JavaScript modules: no framework, build step or server. All user data is in
`localStorage` on the phone. See `README.md` for behavior, project structure and release steps.

**Merging to `main` publishes to the live app.** Work on a branch, open a pull request, and leave the
merge to the owner.

## Tests

```
npm test                               # unit tests
python3 tests/browser/draws_test.py    # browser tests (needs Playwright + Chromium)
```

Run both for every code change. A bug fix needs a test that fails without the fix. Use made-up numbers,
never real tickets or serial numbers.

## Code Review Rules

Report a finding only with the exact steps, the expected result and the actual result. Say what was
run and what was only read. A real iPhone is needed for Safari, the Home Screen icon, Scan Text, the
date picker and the clipboard, so never describe those as tested otherwise.

### False wins (P0)

- Compare must never use winning numbers from another draw date or lotto type.
- Winning numbers marked `unverified` must not become trusted until the user confirms or replaces them,
  or they match the saved official result. Check every place that sets, moves, copies or restores them.
- Compare must stop while the entered winning numbers differ from the saved official result.
- Any change to the game, date, bets or winning numbers must clear the previous Compare result.
- Winning numbers cannot exist before a draw is held: 9:00 PM Philippine time, whatever the phone's
  time zone. Check behavior when the app is opened before the draw and again after it.

### Lost or mixed-up entries (P0)

- Entries belong to one lotto type and one draw date. Changing either must not carry entries over,
  overwrite another draw or lose anything. The iPhone date wheel can report dates it only passes.
- Nothing saved may be replaced or deleted without a yes. Cancel must change nothing.
- A failed save must be reported as a failure, never as success. Restoring a backup is all or nothing.
- Two open tabs must not overwrite each other's draws or results.

### Updates and old data (P0)

- Data and backups from every earlier version must still load. Never modify `pcso-lotto-checker-v1`.
- Migrated data must be saved on first open, because what is kept depends on the time.
- The first open after a release can combine the new `index.html` with the old cached JavaScript, so do
  not remove or rename element ids that the previous version uses.
- A pull request that changes app files (`index.html`, `manifest.webmanifest`, `sw.js`, or anything in
  `css/`, `js/` or `icons/`) needs a new `APP_VERSION` in `js/config.js` and a new `CACHE` in `sw.js`,
  with every new app file listed in `ASSETS`. The app must still open offline.
- A pull request that changes only documentation, tests or GitHub workflows needs no version or cache
  bump. Do not report a missing one.

### Tickets and pasted results (P1)

- Never guess. An unclear, impossible or conflicting date, or rows that do not line up, must be
  rejected or confirmed before saving.
- Dates, times, prices and serial numbers must never be read as bets.

### Not worth reporting

- Style preferences, or suggestions to add a framework, build step, server or tracking.
