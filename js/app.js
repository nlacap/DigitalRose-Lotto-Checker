// Controller: owns the state, builds the page, wires events, runs the comparison.

import { APP_VERSION, GAMES, BET_SLOTS, PICK_COUNT, STORAGE_KEY, RESULTS_KEY } from './config.js';
import {
  sanitizeInput, validateSet, liveCheck, validateDrawDate, notDrawnMessage, resultsAvailable,
  matchNumbers, prizeTier, findDuplicateBets, nextDrawDate,
} from './validation.js';
import {
  loadState, saveState, blankBets, blankRow, blankEntry, blankGame, entryOf, entryHasBets, entryHasData, countEntryBets,
  savedDraws, gameHasData, countBets, clearAllGames, loadResults, saveResults, mergeResults, findResult, latestResult,
} from './storage.js';
import { parseResults } from './resultsParser.js';
import { makeBackup, parseBackup, resultsToList } from './backup.js';
import { luckyPick } from './luckyPick.js';
import { $, $$, el } from './dom.js';
import { setStatus } from './status.js';
import { createPicker } from './picker.js';
import { splitNumbers, parseTicket } from './ticketParser.js';

// ---------------------------------------------------------------- state

const initial = loadState();
let state = initial.state;
const picker = createPicker();
let results = loadResults(); // official winning numbers saved on this device

const game = () => GAMES[state.game];
const slot = () => state.byGame[state.game]; // the selected game: its selected date and all its saved draws
const draw = () => entryOf(slot());          // the bets and winning numbers of the selected game AND date

/** Cells for a row key: 'w' = winning numbers, 0..5 = bet index. */
const rowCells = key => (key === 'w' ? draw().wins : draw().bets[key]);
const rowInputs = key => $$(`.cell[data-row="${key}"]`);
const rowHint = key => $(key === 'w' ? '#winHint' : `#hint${key}`);

let unsaved = false; // the last save failed, so what is on screen is newer than what is stored

function persist() {
  movedDraft = null; // anything that saves is a deliberate edit of the draw on screen
  const r = saveState(state);
  unsaved = !r.ok;
  const label = $('#saveState');
  label.classList.toggle('warn', !r.ok);
  label.textContent = r.ok
    ? 'Saved on this device • ' + new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : '⚠ ' + r.error;
}

// ---------------------------------------------------------------- build

function cellInputs(rowKey, labelPrefix) {
  return Array.from({ length: PICK_COUNT }, (_, j) => el('input', {
    class: 'cell ' + (rowKey === 'w' ? 'winnum' : 'betnum'),
    'data-row': rowKey,
    'data-j': j,
    type: 'text',
    inputmode: 'numeric',
    pattern: '[0-9]*',
    autocomplete: 'off',
    placeholder: j + 1,
    'aria-label': `${labelPrefix} number ${j + 1}`,
  }));
}

function build() {
  $('#bets').replaceChildren(...Array.from({ length: BET_SLOTS }, (_, i) =>
    el('div', { class: 'bet' }, [
      el('div', { class: 'betHead' }, [
        el('strong', {}, `Bet ${i + 1}`),
        el('div', { class: 'betBtns' }, [
          el('button', { class: 'luckyBet', type: 'button', 'data-i': i, 'aria-label': `Lucky Pick for Bet ${i + 1}` }, '🎲 LUCKY PICK'),
          el('button', { class: 'pickBet', type: 'button', 'data-i': i }, 'NUMBER BOARD'),
        ]),
      ]),
      el('div', { class: 'six' }, cellInputs(i, `Bet ${i + 1}`)),
      el('div', { class: 'hint', id: `hint${i}`, 'aria-live': 'polite' }),
      el('div', { class: 'result', id: `r${i}` }),
    ]),
  ));
  $('#wins').replaceChildren(...cellInputs('w', 'Winning'));
  $('#version').textContent = 'v' + APP_VERSION;
  wire();
}

// ---------------------------------------------------------------- render

function render() {
  const g = game();
  $$('.tab').forEach((t, i) => {
    t.classList.toggle('active', i === state.game);
    t.setAttribute('aria-pressed', String(i === state.game));
  });
  $('#gameLabel').textContent = `${g.name} • Valid numbers 1–${g.max}`;
  $('#drawDate').value = slot().date;
  $$('.cell').forEach(x => {
    const key = x.dataset.row === 'w' ? 'w' : Number(x.dataset.row);
    x.value = rowCells(key)[Number(x.dataset.j)];
  });
  clearResults();
  ['w', ...Array.from({ length: BET_SLOTS }, (_, i) => i)].forEach(liveValidate);
  showDateHint();
  applyDrawLock();
  showConflict();
  renderDraws();
}

/** What is on screen, in words: "Lotto 6/42 • Sat, Dec 26, 2026 • 2 bets". */
function drawLabel() {
  const n = countEntryBets(draw());
  return `${game().name} • ${slot().date ? fmtDate(slot().date) : 'no draw date yet'} • ${n ? plural(n, 'bet') : 'no bets yet'}`;
}

/** Everything that depends on which draws are saved: the labels, the copy buttons and the list of draws. */
function renderDraws() {
  $$('.drawContext').forEach(x => { x.textContent = drawLabel(); });

  const source = entryHasBets(draw()) ? null : copySource();
  $('#copyBox').hidden = !source;
  if (source) {
    $('#copyText').textContent = `No bets for this draw yet. Playing the same numbers as ${fmtDate(source)}?`;
    $('#copyBets').textContent = `COPY BETS FROM ${fmtDate(source)}`;
    $('#moveBets').hidden = source !== cameFrom?.date;
  }

  const saved = savedDraws(slot());
  $('#drawHistory').hidden = !saved.length;
  $('#drawHistoryTitle').textContent = `🗂 Saved draws for ${game().id} (${saved.length})`;
  $('#drawList').replaceChildren(...saved.map(d => el('button', {
    class: 'savedItem' + (d.date === slot().date ? ' current' : ''), type: 'button', 'data-date': d.date,
    'aria-current': d.date === slot().date ? 'true' : null,
  }, [
    el('span', { class: 'savedDate' }, fmtDate(d.date)),
    el('span', { class: 'savedNums' }, plural(d.bets, 'bet') + (d.hasWins ? ' • results in' : '')),
  ])));
}

// ---------------------------------------------------------------- moving between draws

let cameFrom = null;   // {game, date}: the last draw with bets that was on screen before the date was changed
let movedDraft = null; // {game, date, draft}: undated entries just moved to a date, until the date is settled

/** Date of the draw whose bets are offered for copying: the one just left, else the newest other one. */
function copySource() {
  if (cameFrom?.game === state.game && cameFrom.date !== slot().date && entryHasBets(slot().draws[cameFrom.date])) return cameFrom.date;
  cameFrom = null;
  return savedDraws(slot()).find(d => d.date !== slot().date)?.date ?? null;
}

/**
 * Show another draw of the selected game. Each date has its own bets and winning numbers, so nothing is
 * carried over. The exception is entries that have no date yet: they get the date being picked.
 * @returns {string} what happened, for the status box
 */
function goToDate(iso) {
  const s = slot();
  const from = s.date;

  // The iPhone date wheel reports every date it passes. If undated entries were moved to one of those,
  // take them back first so they end up under the date that is finally chosen.
  const undo = movedDraft?.game === state.game && movedDraft.date === from ? movedDraft.draft : null;
  if (undo) { delete s.draws[from]; s.draws[''] = undo; }
  else if (from && from !== iso && entryHasBets(s.draws[from])) cameFrom = { game: state.game, date: from };

  s.date = iso;
  let moved = null;
  let note = '';
  const draft = s.draws[''];
  if (iso && (!from || undo) && entryHasData(draft)) {
    if (entryHasData(s.draws[iso])) {
      note = ' The entries you made without a draw date are kept — clear the date to see them.';
    } else {
      moved = { game: state.game, date: iso, draft: structuredClone(draft) };
      if (resultsAvailable(iso)) { s.draws[iso] = draft; delete s.draws['']; }
      else { // a draw that hasn't been held has no winning numbers, so those stay behind
        s.draws[iso] = { bets: draft.bets, wins: blankRow() };
        // and must be confirmed before they are used: nothing says which draw they belong to
        s.draws[''] = { bets: blankBets(), wins: draft.wins, ...(draft.wins.some(Boolean) ? { unverified: true } : {}) };
      }
      note = ' Your entries were saved under this date.';
    }
  }
  persist();
  render();
  const filled = autoFillWinning() === 'filled';
  movedDraft = moved;
  return `Showing ${drawLabel()}.${note}` + (filled ? ' Winning numbers filled from saved official results.' : '');
}

/** Copy (or move) bets from another draw of this game into the one on screen, which has none. */
function takeBets(move) {
  const from = copySource();
  if (!from || entryHasBets(draw())) return;
  const source = slot().draws[from];
  draw().bets = structuredClone(source.bets);
  if (move) source.bets = blankBets();
  afterEdit(`${plural(countEntryBets(draw()), 'bet')} ${move ? 'moved' : 'copied'} from ${fmtDate(from)}.` +
    (move ? '' : ' The original draw was not changed.'));
}

// ---------------------------------------------------------------- draw not held yet

/** Message when the selected draw hasn't happened yet (today before 9 PM or a later day), else null. */
const waitingForDraw = () => (slot().date ? notDrawnMessage(slot().date) : null);
let drawLocked = false;

/**
 * Bets can always be entered. Winning numbers stay locked until the draw has
 * taken place, because there are no official results before that.
 */
function applyDrawLock() {
  const msg = waitingForDraw();
  const wasLocked = drawLocked;
  drawLocked = !!msg;
  rowInputs('w').forEach(x => { x.disabled = drawLocked; });
  $('#pickWin').disabled = drawLocked;
  const box = $('#drawWait');
  box.hidden = !drawLocked;
  box.textContent = drawLocked ? `⏳ ${msg} Your bets are saved — come back after the draw.` : '';
  return { wasLocked, locked: drawLocked };
}

/** Re-check every so often so the lock lifts by itself at draw time. */
function refreshDrawLock() {
  const { wasLocked, locked } = applyDrawLock();
  if (wasLocked && !locked) {
    const auto = autoFillWinning();
    setStatus('success', 'The draw has taken place — you can now enter the winning numbers.' +
      (auto === 'filled' ? ' They were filled from your saved official results.' : ''));
  }
}

function liveValidate(key) {
  const { badIndexes, errors } = liveCheck(rowCells(key), game().max);
  rowInputs(key).forEach((x, j) => x.classList.toggle('invalid', badIndexes.includes(j)));
  const hint = rowHint(key);
  hint.className = 'hint';
  hint.textContent = errors.join(' ');
}

/** validateDrawDate, but a saved official PCSO result for that date overrides the draw-day guess. */
function checkDate(iso) {
  const r = validateDrawDate(iso, game());
  if (r.ok && findResult(results, state.game, iso)) r.warnings = r.warnings.filter(w => !w.includes('normally drawn'));
  return r;
}

function showDateHint() {
  const hint = $('#dateHint');
  const d = slot().date;
  const r = d ? checkDate(d) : { ok: true, warnings: [] };
  hint.className = 'hint' + (r.ok ? ' warn' : '');
  hint.textContent = r.ok ? r.warnings.join(' ') : r.error;
}

let compared = false; // the status box is showing the outcome of Compare

/** Remove the outcome of the last Compare. Called on every change, so it never describes other numbers. */
function clearResults() {
  if (compared) {
    compared = false;
    document.body.classList.remove('flash');
    setStatus('info', 'Something changed — tap COMPARE ALL BETS to check again.');
  }
  $$('.cell').forEach(x => x.classList.remove('match'));
  $$('.result').forEach(x => { x.textContent = ''; x.className = 'result'; });
}

// ---------------------------------------------------------------- events

/** Several numbers pasted/scanned into one box: spread them across the row. */
function spreadAcrossRow(x) {
  const parts = splitNumbers(x.value, { expandRuns: true });
  if (parts.length < 2) return false;
  const key = x.dataset.row === 'w' ? 'w' : Number(x.dataset.row);
  const start = parts.length >= PICK_COUNT ? 0 : Number(x.dataset.j);
  const cells = rowCells(key);
  const inputs = rowInputs(key);
  parts.slice(0, PICK_COUNT - start).forEach((v, k) => {
    cells[start + k] = v;
    inputs[start + k].value = v;
  });
  if (start === 0 && parts.length >= PICK_COUNT) inputs.forEach((inp, j) => { if (j >= parts.length) { cells[j] = ''; inp.value = ''; } });
  persist();
  clearResults();
  liveValidate(key);
  if (key === 'w') {
    if (cells.every(Boolean) && parts.length >= PICK_COUNT) delete draw().unverified; // all six replaced
    persist();
    showConflict();
  }
  renderDraws();
  const dated = key !== 'w' ? syncAutoDate({ quiet: true }) : null;
  const extra = parts.length - (PICK_COUNT - start);
  setStatus(extra > 0 ? 'warn' : 'info',
    `Filled ${Math.min(parts.length, PICK_COUNT - start)} numbers into ${key === 'w' ? 'the winning numbers' : 'Bet ' + (key + 1)}.` +
    (extra > 0 ? ` ${extra} extra number${extra > 1 ? 's were' : ' was'} ignored.` : '') +
    (dated ? ' ' + dated : ''));
  inputs[Math.min(start + parts.length, PICK_COUNT) - 1]?.blur();
  return true;
}

function onCellInput(e) {
  const x = e.target;
  if (spreadAcrossRow(x)) return;
  const clean = sanitizeInput(x.value);
  if (clean !== x.value) x.value = clean;

  const key = x.dataset.row === 'w' ? 'w' : Number(x.dataset.row);
  rowCells(key)[Number(x.dataset.j)] = clean;
  if (key === 'w' && !rowCells(key).some(Boolean)) delete draw().unverified; // emptied: starting over
  persist();
  clearResults();
  liveValidate(key);
  if (key === 'w') showConflict();
  renderDraws();
  // a finished bet row with no draw date yet → fill in the next draw date
  if (key !== 'w' && rowCells(key).every(Boolean)) syncAutoDate();

  // jump to the next box once the number can't get any longer
  const typing = !e.inputType || e.inputType.startsWith('insert');
  if (typing && (clean.length === 2 || (clean.length === 1 && Number(clean) * 10 > game().max))) {
    const inputs = rowInputs(key);
    inputs[Number(x.dataset.j) + 1]?.focus();
  }
}

const hasAnyBet = () => entryHasBets(draw());

/**
 * Bets without a draw date get the game's next draw date. A date you already set is never changed, and
 * neither are bets already saved for that next draw. Does not save or redraw — callers do.
 * @returns {string|null} a sentence for the status box, or null if there was nothing to do
 */
function autoSetDate() {
  const s = slot();
  // winning numbers already typed in: these bets are for a past draw, so the next one would be wrong
  if (s.date || !hasAnyBet() || draw().wins.some(Boolean)) return null;
  const next = nextDrawDate(game());
  if (entryHasData(s.draws[next])) return `You already have bets for the next draw (${fmtDate(next)}), so please choose the draw date for these.`;
  s.draws[next] = s.draws[''];
  delete s.draws[''];
  s.date = next;
  return `Draw date set to ${fmtDate(next)} — the next ${game().name} draw. If your ticket is for a different draw, change the date and tap MOVE BETS HERE.`;
}

/**
 * Used while typing, where there is no full redraw: set the date and refresh only what depends on it.
 * `quiet` skips the status message when the caller shows its own.
 * @returns {string|null} the note from autoSetDate
 */
function syncAutoDate({ quiet = false } = {}) {
  const note = autoSetDate();
  if (!note) return null;
  persist();
  $('#drawDate').value = slot().date;
  showDateHint();
  applyDrawLock();
  renderDraws();
  if (!quiet) setStatus('info', note);
  return note;
}

function wire() {
  $$('.tab').forEach((t, i) => t.addEventListener('click', () => {
    if (i === state.game) return;
    state.game = i;
    const dated = autoSetDate(); // saved bets but no date yet → next draw date
    persist();
    render();
    const auto = autoFillWinning();
    setStatus('info', `Showing ${drawLabel()}.` +
      (hasAnyBet() && slot().date && !waitingForDraw() ? ' This draw has already been held — change the date for a new ticket.' : '') +
      (dated ? ' ' + dated : '') +
      (auto === 'filled' ? ' Winning numbers filled from saved official results.' : ''));
  }));

  $('#drawDate').addEventListener('change', e => { if (e.target.value !== slot().date) setStatus('info', goToDate(e.target.value)); });
  $('#drawDate').addEventListener('blur', () => { movedDraft = null; });
  $('#nextDraw').addEventListener('click', () => setStatus('info', goToDate(nextDrawDate(game()))));
  $('#drawList').addEventListener('click', e => {
    const b = e.target.closest('.savedItem');
    if (b) setStatus('info', goToDate(b.dataset.date));
  });
  $('#copyBets').addEventListener('click', () => takeBets(false));
  $('#moveBets').addEventListener('click', () => takeBets(true));
  $('#deleteDraws').addEventListener('click', () => {
    const n = savedDraws(slot()).length;
    if (!confirm(`Delete ALL saved draws for ${game().name}?\n\n${plural(n, 'draw')} with ${plural(countBets(slot()), 'bet')}. This cannot be undone. Other games and saved official results are kept.`)) return;
    state.byGame[state.game] = blankGame();
    afterEdit(`All saved draws for ${game().name} were deleted.`);
  });

  $('#saveResults').addEventListener('click', importResults);
  $('#resultsText').addEventListener('input', () => { $('#resultsHint').textContent = ''; setPending([]); });
  $('#savePending').addEventListener('click', () => storeResults(pending, [], true));
  $('#dropPending').addEventListener('click', () => {
    setPending([]);
    $('#resultsHint').textContent = '';
    setStatus('info', 'Those results were not saved.');
  });
  $('#clearResultsText').addEventListener('click', () => {
    $('#resultsText').value = '';
    $('#resultsHint').textContent = '';
    setPending([]);
    $('#resultsText').focus();
  });
  $('#savedList').addEventListener('click', e => {
    const b = e.target.closest('.savedItem');
    if (!b) return;
    state.game = Number(b.dataset.game);
    setStatus('info', goToDate(b.dataset.date));
  });
  $('#useSaved').addEventListener('click', () => {
    const saved = findResult(results, state.game, slot().date);
    if (!saved) return;
    setWins(saved);
    afterEdit('Winning numbers replaced with the saved official result.');
  });
  $('#confirmWins').addEventListener('click', () => {
    if (validateSet(draw().wins, game().max).status !== 'ok') return;
    delete draw().unverified;
    afterEdit(`Winning numbers confirmed for ${fmtDate(slot().date)}.`);
  });
  $('#keepMine').addEventListener('click', () => {
    const mine = validateSet(draw().wins, game().max);
    const saved = findResult(results, state.game, slot().date);
    if (!saved || mine.status !== 'ok') return;
    if (!confirm(`Replace the saved result for ${game().name}, ${fmtDate(slot().date)}?\n\nSaved: ${fmtNums(saved)}\nYours: ${fmtNums(mine.numbers)}\n\nOnly do this if you checked yours against the official results.`)) return;
    if (storeResults([{ gameIndex: state.game, date: slot().date, numbers: mine.numbers }])) {
      delete draw().unverified;
      persist();
      render();
    }
  });

  document.addEventListener('input', e => { if (e.target.classList?.contains('cell')) onCellInput(e); });
  document.addEventListener('focusin', e => { if (e.target.classList?.contains('cell')) e.target.select?.(); });

  $('#bets').addEventListener('click', e => {
    const lucky = e.target.closest('.luckyBet');
    if (lucky) { luckyBet(Number(lucky.dataset.i)); return; }
    const b = e.target.closest('.pickBet');
    if (!b) return;
    const i = Number(b.dataset.i);
    picker.open({
      heading: `Select Numbers for Bet ${i + 1}`,
      numbers: draw().bets[i].filter(Boolean),
      max: game().max,
      onSave: nums => { draw().bets[i] = nums.map(String); afterEdit(`Bet ${i + 1} saved.`); },
    });
  });

  $('#pickWin').addEventListener('click', () => picker.open({
    heading: 'Select Winning Numbers',
    numbers: draw().wins.filter(Boolean),
    max: game().max,
    // The board opens with the current numbers selected, so saving it does not confirm unverified ones.
    onSave: nums => {
      draw().wins = nums.map(String);
      afterEdit('Winning numbers saved.' + (winsUnverified() ? ' Please confirm them below the boxes before comparing.' : ''));
    },
  }));

  $('#luckyEmpty').addEventListener('click', luckyEmptyBets);

  $('#clearBets').addEventListener('click', () => {
    if (hasAnyBet() && !confirm(`Clear the bets for this draw?\n\n${drawLabel()}`)) return;
    draw().bets = blankBets();
    afterEdit('Bets cleared for this draw.');
  });

  $('#clearSaved').addEventListener('click', () => {
    const saved = saveResults({});
    if (saved.ok) results = {};
    renderSavedList();
    render();
    setStatus(saved.ok ? 'info' : 'warn', saved.ok ? 'Saved official results cleared for all games.' : saved.error);
  });

  // Clears only the draw on screen — other dates and other games keep everything.
  $('#newDraw').addEventListener('click', () => {
    if (!entryHasData(draw())) { setStatus('info', 'Nothing to clear — this draw has no bets or winning numbers.'); return; }
    if (!confirm(`Clear the bets and winning numbers for this draw?\n\n${drawLabel()}\n\nOther dates and other games are not affected.`)) return;
    slot().draws[slot().date] = blankEntry();
    afterEdit(`Cleared ${game().name}${slot().date ? ', ' + fmtDate(slot().date) : ''}. Nothing else was changed.`);
  });

  // Clears every game's date, bets and winning numbers. Saved official results have their own button.
  $('#clearAllGames').addEventListener('click', () => {
    const used = GAMES.filter((_, i) => gameHasData(state.byGame[i]));
    if (!used.length) { setStatus('info', 'Nothing to clear — no game has a draw date, bets or winning numbers.'); return; }
    const bets = state.byGame.reduce((n, g) => n + countBets(g), 0);
    const names = used.map(g => g.id).join(', ');
    if (!confirm(`Clear every saved draw — dates, bets and winning numbers — for ALL games?\n\nGames with entries: ${names} (${plural(bets, 'bet')}).\nThis cannot be undone. Saved official results are kept.`)) return;
    state = clearAllGames(state);
    afterEdit(`Cleared all games (${names}). Saved official results were kept.`);
  });

  $('#copyBackup').addEventListener('click', copyBackup);
  $('#restoreBackup').addEventListener('click', restoreBackup);
  $('#backupText').addEventListener('input', () => { $('#backupHint').textContent = ''; });

  $('#compare').addEventListener('click', compare);

  $('#fillBets').addEventListener('click', fillFromTicket);
  $('#ticketText').addEventListener('input', () => { $('#ticketHint').textContent = ''; });
  $('#clearTicket').addEventListener('click', () => {
    $('#ticketText').value = '';
    $('#ticketHint').textContent = '';
    $('#ticketText').focus();
  });

  // Keep two open tabs in sync. A tab in the background may miss the event, so check again on return.
  window.addEventListener('storage', e => { if (e.key === STORAGE_KEY || e.key === RESULTS_KEY || e.key === null) syncFromStorage(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFromStorage(); });
}

/** Take over what another tab saved, but stay on the game and dates this tab is showing. */
function syncFromStorage() {
  if (unsaved) return;
  const stored = loadState();
  if (stored.warning) return;
  const next = stored.state;
  next.game = state.game;
  next.byGame.forEach((g, i) => { g.date = state.byGame[i].date; });
  const nextResults = loadResults();
  const data = (st, res) => JSON.stringify([st.byGame.map(g => Object.entries(g.draws).filter(([, e]) => entryHasData(e)).sort()), res]);
  if (data(next, nextResults) === data(state, results)) return;
  state = next;
  results = nextResults;
  movedDraft = null;
  render();
  renderSavedList();
  setStatus('info', 'Updated with changes made in another tab.');
}

function fillFromTicket() {
  const text = $('#ticketText').value;
  const hint = $('#ticketHint');
  hint.className = 'hint';
  if (!text.trim()) { hint.textContent = 'Scan or paste your ticket first.'; return; }

  const r = parseTicket(text, state.game);
  if (!r.bets.length) {
    hint.textContent = 'No complete bets found. Each bet needs six numbers on one line.' +
      (r.rejected.length ? ' Problems: ' + r.rejected.join(' ') : '');
    return;
  }

  // Which draw is this ticket for? The date printed on it; without one, the draw on screen,
  // or no date at all when it is for another game (that game's last date may be long past).
  const gi = r.gameIndex;
  const date = r.date ?? (gi === state.game ? slot().date : '');
  const name = GAMES[gi].name;
  const otherGame = gi !== state.game;
  const otherDate = r.date && r.date !== slot().date && (slot().date || !r.dateSure);
  if (r.dateProblem === 'invalid' || r.dateProblem === 'several') {
    // The ticket has a draw date but it can't be used, so nothing is saved without a clear yes.
    const why = TICKET_DATE_NOTES[r.dateProblem];
    if (otherGame || !date) {
      hint.textContent = `${why} Nothing was saved. Select ${name} and the draw date above, then tap FILL BETS again.`;
      return;
    }
    if (!confirm(`${why}\n\nIs the ticket for the draw on screen?\n${name}\n${fmtDate(date)}\n\nCancel changes nothing.`)) {
      hint.textContent = 'Nothing was changed. Set the draw date above, then tap FILL BETS again.';
      return;
    }
  } else if (otherGame || otherDate) {
    const lines = [`This ticket looks like:\n${name}${r.date ? '\n' + fmtDate(r.date) + (r.dateSure ? '' : ' (this could be the date you bought it)') : ' (no draw date found)'}`];
    lines.push(...validateDrawDate(date, GAMES[gi]).warnings);
    if (!confirm(lines.join('\n\n') + '\n\nSave the bets there? Cancel changes nothing.')) {
      hint.textContent = 'Nothing was changed. If the ticket was read wrongly, correct the game or date in the box and try again.';
      return;
    }
  }
  if (entryHasBets(state.byGame[gi].draws[date]) &&
    !confirm(`Replace the bets saved for ${name}, ${date ? fmtDate(date) : 'no draw date'} with the ${r.bets.length} from the ticket?`)) {
    hint.textContent = 'Nothing was changed.';
    return;
  }
  applyBets(r, hint, gi, date);
}

const TICKET_DATE_NOTES = {
  none: 'No draw date was found on the ticket.',
  several: 'The ticket shows more than one draw date.',
  invalid: 'The date on the ticket could not be read.',
};

function applyBets(r, hint, gameIndex, date) {
  state.game = gameIndex;
  slot().date = date;
  draw().bets = blankBets();
  r.bets.forEach((nums, i) => { draw().bets[i] = nums.map(String); });
  const dated = autoSetDate();
  persist();
  render();
  autoFillWinning();
  const skipped = [...r.rejected];
  if (r.overflow) skipped.push(`${plural(r.overflow, 'more bet')} did not fit (6 slots).`);
  const notes = [...skipped];
  if (r.dateProblem) notes.push(TICKET_DATE_NOTES[r.dateProblem] + (dated ? '' : ` The bets were saved under ${slot().date ? fmtDate(slot().date) : 'no draw date'} — please check the date.`));
  hint.className = skipped.length ? 'hint warn' : 'hint';
  hint.textContent = skipped.length ? 'Skipped: ' + skipped.join(' ') : '';
  setStatus(notes.length ? 'warn' : 'success',
    `Filled ${plural(r.bets.length, 'bet')}: ${drawLabel()}. Please check them against your ticket.`,
    dated ? [...notes, dated] : notes);
}

// ---------------------------------------------------------------- saved PCSO results

const fmtNums = nums => nums.map(n => String(n).padStart(2, '0')).join('-');
const fmtDate = iso => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
};
const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** The saved official result for the draw on screen, if the winning numbers entered are different. */
function conflictingResult() {
  if (!slot().date || waitingForDraw()) return null;
  const saved = findResult(results, state.game, slot().date);
  if (!saved || draw().wins.every(v => !v)) return null;
  const typed = validateSet(draw().wins, game().max);
  return typed.status === 'ok' && typed.numbers.join() === saved.join() ? null : saved;
}

/** Replace all six winning numbers with ones known to be for the draw on screen. */
function setWins(nums) {
  draw().wins = nums.map(String);
  delete draw().unverified;
}

/** Winning numbers that could belong to another draw (see `unverified` in storage.js) and nobody has confirmed. A matching saved result is confirmation. */
function winsUnverified() {
  if (!draw().unverified || waitingForDraw()) return false;
  const saved = slot().date && findResult(results, state.game, slot().date);
  return !(saved && !conflictingResult());
}

/** Show or hide the message and buttons for settling a conflict, or for confirming older numbers. Call after liveValidate('w'), which resets the hint. */
function showConflict() {
  const saved = conflictingResult();
  $('#useSaved').hidden = !saved;
  $('#keepMine').hidden = !saved || validateSet(draw().wins, game().max).status !== 'ok';
  const unverified = !saved && winsUnverified();
  $('#confirmWins').hidden = !unverified || !slot().date || validateSet(draw().wins, game().max).status !== 'ok';
  const hint = $('#winHint');
  if (unverified) {
    hint.className = 'hint warn';
    hint.textContent = `${hint.textContent} These numbers were saved by an older version or without a draw date, so they could be from another draw. Check them against the official results for this draw.`.trim();
  }
  if (!saved) return;
  hint.className = 'hint warn';
  hint.textContent = `${hint.textContent.trim()} The saved official result for this draw is ${fmtNums(saved)}, which is different from the numbers entered.`.trim();
}

/**
 * Fill the winning boxes from a saved result for the current game and date.
 * Never overwrites numbers that are already there — showConflict handles those.
 * @returns {'filled'|'none'}
 */
function autoFillWinning() {
  if (!slot().date || waitingForDraw() || draw().wins.some(Boolean)) return 'none';
  const saved = findResult(results, state.game, slot().date);
  if (!saved) return 'none';
  setWins(saved);
  persist();
  render();
  return 'filled';
}

function renderSavedList() {
  const items = GAMES.map((g, gi) => ({ g, gi, r: latestResult(results, gi) })).filter(x => x.r);
  const box = $('#savedList');
  $('#clearSaved').hidden = !items.length;
  if (!items.length) { box.replaceChildren(); return; }
  box.replaceChildren(
    el('div', { class: 'savedTitle' }, 'Latest saved results (tap to use):'),
    ...items.map(({ g, gi, r }) => el('button', { class: 'savedItem', type: 'button', 'data-game': gi, 'data-date': r.date }, [
      el('span', { class: 'savedGame' }, g.id),
      el('span', { class: 'savedDate' }, fmtDate(r.date)),
      el('span', { class: 'savedNums' }, fmtNums(r.numbers)),
    ])),
  );
}

function importResults() {
  const text = $('#resultsText').value;
  const hint = $('#resultsHint');
  hint.className = 'hint';
  setPending([]);
  if (!text.trim()) { hint.textContent = 'Paste or scan the official results first.'; return; }

  const parsed = parseResults(text, { fallbackDate: slot().date || null });
  // results can't exist for a draw that hasn't happened — almost always a wrong date
  parsed.results = parsed.results.filter(r => {
    if (resultsAvailable(r.date)) return true;
    parsed.rejected.push(`${GAMES[r.gameIndex].name} ${r.date}: that draw hasn't happened yet — check the draw date.`);
    return false;
  });
  if (!parsed.results.length) {
    hint.textContent = 'No 6-number lotto results found.' + (parsed.rejected.length ? ' ' + parsed.rejected.join(' ') : ' Copy the rows that show the game, combination and draw date.');
    return;
  }

  // Only rows that are clear are saved straight away. A row whose date had to be assumed, or that
  // would replace a different saved result, waits until it is confirmed.
  results = loadResults(); // include anything another tab saved
  const needsOk = r => r.dateGuessed || (findResult(results, r.gameIndex, r.date) ?? r.numbers).join() !== r.numbers.join();
  const waiting = parsed.results.filter(needsOk);
  storeResults(parsed.results.filter(r => !needsOk(r)), parsed.rejected);
  setPending(waiting);
  if (waiting.length) $('#pendingBox').scrollIntoView({ block: 'nearest' });
}

// Results waiting for a yes or no.
let pending = [];

function setPending(list) {
  pending = list;
  $('#pendingBox').hidden = !list.length;
  $('#pendingList').replaceChildren(...list.map(r => {
    const old = findResult(results, r.gameIndex, r.date);
    const why = [];
    if (r.dateGuessed) why.push('no draw date in the text — this is the Draw Date selected above; the date in PCSO\'s search box is not always the draw date');
    if (old && old.join() !== r.numbers.join()) why.push(`replaces the saved ${fmtNums(old)}`);
    return el('li', {}, `${GAMES[r.gameIndex].id}, ${fmtDate(r.date)}: ${fmtNums(r.numbers)} (${why.join('; ')})`);
  }));
}

/**
 * Save results and show what happened. `confirmed` = these are the ones that were waiting.
 * @returns {boolean} false when the device could not store them; nothing has changed then
 */
function storeResults(list, rejected = [], confirmed = false) {
  const hint = $('#resultsHint');
  const notes = [...rejected];
  if (list.length) {
    // start from what is stored now, so results saved in another tab are never lost
    const merged = mergeResults(loadResults(), list);
    const saved = saveResults(merged.db);
    if (!saved.ok) {
      hint.className = 'hint warn';
      hint.textContent = saved.error;
      setStatus('error', 'The official results were NOT saved. ' + saved.error);
      return false;
    }
    results = merged.db;
    if (merged.changed) notes.push(`${plural(merged.changed, 'saved result')} replaced with the new numbers.`);
  }
  if (confirmed) setPending([]);

  // no date chosen yet and nothing entered: show the newest of these draws
  const mine = list.filter(r => r.gameIndex === state.game).map(r => r.date).sort();
  if (!slot().date && mine.length && !entryHasData(draw())) { slot().date = mine[mine.length - 1]; persist(); }
  render();
  const auto = autoFillWinning();
  renderSavedList();

  hint.className = notes.length ? 'hint warn' : 'hint';
  hint.textContent = notes.join(' ');
  if (!list.length) {
    setStatus('warn', 'Nothing was saved yet. Check the notes under the paste box.', notes);
    return true;
  }
  setStatus(notes.length ? 'warn' : 'success',
    `Saved ${plural(list.length, 'official result')}` +
    (auto === 'filled' ? ' and filled the winning numbers.' : '.') + ' Please check them against the official results.',
    [...list.map(r => `${GAMES[r.gameIndex].id} ${fmtDate(r.date)}: ${fmtNums(r.numbers)}`), ...notes]);
  return true;
}

// ---------------------------------------------------------------- back up / restore

async function copyBackup() {
  const text = makeBackup(state, results);
  const box = $('#backupText');
  const hint = $('#backupHint');
  box.value = text;
  hint.className = 'hint';
  try {
    await navigator.clipboard.writeText(text);
    hint.textContent = 'Backup copied. Open the other copy of the app, open this section, touch and hold the box, choose Paste, then tap RESTORE FROM BOX.';
  } catch {
    // clipboard blocked: leave the text selected so it can be copied by hand
    box.focus();
    box.select();
    box.setSelectionRange(0, text.length);
    hint.className = 'hint warn';
    hint.textContent = 'Could not copy automatically. The backup is selected in the box — touch and hold it and choose Copy.';
  }
}

function restoreBackup() {
  const hint = $('#backupHint');
  hint.className = 'hint';
  const r = parseBackup($('#backupText').value);
  if (!r.ok) { hint.className = 'hint warn'; hint.textContent = r.error; return; }

  const games = r.state.byGame.filter(gameHasData).length;
  const bets = r.state.byGame.reduce((n, g) => n + countBets(g), 0);
  const when = r.exportedAt && !Number.isNaN(Date.parse(r.exportedAt))
    ? ' made ' + new Date(r.exportedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
  const hasData = state.byGame.some(gameHasData);
  // nothing here to lose (e.g. a fresh Home Screen copy) → no need to ask
  if (hasData && !confirm(`Restore the backup${when}?\n\nIt has ${bets} bet${bets === 1 ? '' : 's'} in ${games} game${games === 1 ? '' : 's'}. All saved draws on this device — dates, bets and winning numbers — will be replaced. Saved official results from the backup are added to the ones here; any that differ from yours are shown for you to decide.`)) return;

  // Results that contradict ones saved here are never replaced silently: they go to the confirm list.
  const mine = loadResults();
  const list = resultsToList(r.results);
  const clash = list.filter(x => (findResult(mine, x.gameIndex, x.date) ?? x.numbers).join() !== x.numbers.join());
  const merged = mergeResults(mine, list.filter(x => !clash.includes(x)));

  // Store both parts before showing anything. If either fails, put things back and keep the backup text.
  let saved = saveState(r.state);
  if (saved.ok) {
    saved = saveResults(merged.db);
    if (!saved.ok) saveState(state);
  }
  if (!saved.ok) {
    hint.className = 'hint warn';
    hint.textContent = 'Nothing was changed. Your backup text is still in the box — copy it somewhere safe, free some storage, then try again.';
    setStatus('error', 'The backup could NOT be used. ' + saved.error);
    return;
  }

  state = r.state;
  results = merged.db;
  persist();
  render();
  renderSavedList();
  autoFillWinning();
  $('#backupText').value = '';
  setPending(clash);
  if (clash.length) {
    $('#resultsFill').open = true;
    $('#resultsHint').className = 'hint warn';
    $('#resultsHint').textContent = 'The backup has different numbers for the draws below. Your saved results were kept.';
  }
  setStatus(clash.length ? 'warn' : 'success',
    `Backup restored: ${plural(bets, 'bet')} in ${plural(games, 'game')}` +
    (merged.added ? `, ${plural(merged.added, 'saved official result')} added` : '') + '.',
    clash.length ? [`${plural(clash.length, 'official result')} in the backup differ from yours and were not used. Decide under “Scan or paste official results”.`] : []);
}

// ---------------------------------------------------------------- Lucky Pick

const fmtPick = nums => nums.map(n => String(n).padStart(2, '0')).join('-');

function flashBet(i) {
  const row = $('#bets').children[i];
  row?.classList.remove('lucky');
  void row?.offsetWidth; // restart the animation
  row?.classList.add('lucky');
}

function makePick() {
  try { return luckyPick(game().max); }
  catch (e) { setStatus('error', 'Lucky Pick is not available: ' + e.message); return null; }
}

function luckyBet(i) {
  const has = draw().bets[i].some(Boolean);
  if (has && !confirm(`Replace Bet ${i + 1} with a Lucky Pick?`)) return;
  const nums = makePick();
  if (!nums) return;
  draw().bets[i] = nums.map(String);
  afterEdit(`🎲 Bet ${i + 1} Lucky Pick: ${fmtPick(nums)}`);
  flashBet(i);
}

function luckyEmptyBets() {
  const empty = draw().bets.map((b, i) => (b.some(Boolean) ? -1 : i)).filter(i => i >= 0);
  if (!empty.length) { setStatus('info', 'All six bets already have numbers. Use 🎲 on a bet to replace it.'); return; }
  const lines = [];
  for (const i of empty) {
    const nums = makePick();
    if (!nums) return;
    draw().bets[i] = nums.map(String);
    lines.push(`Bet ${i + 1}: ${fmtPick(nums)}`);
  }
  const dated = autoSetDate();
  persist();
  render();
  empty.forEach(flashBet);
  setStatus('success', `🎲 Lucky Pick filled ${empty.length} empty bet${empty.length > 1 ? 's' : ''}.`,
    dated ? [...lines, dated] : lines);
}

function afterEdit(message) {
  const dated = autoSetDate();
  persist();
  render();
  const text = dated ? `${message} ${dated}` : message;
  if (unsaved) setStatus('error', `${text} But it could NOT be saved on this device — see the message at the top.`);
  else setStatus('info', text);
}

// ---------------------------------------------------------------- compare

function markBad(key, indexes) {
  rowInputs(key).forEach((x, j) => x.classList.toggle('invalid', indexes.includes(j)));
}

function compare() {
  clearResults();
  runCompare();
  compared = true;
}

function runCompare() {
  const g = game();
  const d = draw();
  const problems = [];
  const warnings = [];

  const date = checkDate(slot().date);
  if (!date.ok) problems.push(date.error);
  else warnings.push(...date.warnings);

  const bets = d.bets.map(b => validateSet(b, g.max, { allowEmpty: true }));
  const badBets = [];
  bets.forEach((r, i) => {
    if (r.status !== 'invalid') return;
    badBets.push(`Bet ${i + 1}: ${r.errors.join(' ')}`);
    markBad(i, r.badIndexes);
    const res = $(`#r${i}`);
    res.textContent = 'Not checked — fix this bet first.';
    res.className = 'result error';
  });

  // Draw not held yet: bets are fine to keep, but there is nothing to compare with.
  if (date.ok && !date.resultsReady) {
    const okBets = bets.filter(r => r.status === 'ok').length;
    setStatus(badBets.length ? 'warn' : 'info',
      `⏳ ${date.waiting} ${okBets ? `Your ${okBets} bet${okBets > 1 ? 's are' : ' is'} saved.` : ''}`.trim(),
      badBets);
    return;
  }

  const win = validateSet(d.wins, g.max);
  if (win.status !== 'ok') {
    problems.push('Winning numbers: ' + win.errors.join(' '));
    markBad('w', win.badIndexes);
  } else if (conflictingResult()) {
    problems.push(`Winning numbers: you entered ${fmtNums(win.numbers)}, but the saved official result for this draw is ${fmtNums(conflictingResult())}. Choose which one is correct above, then compare again.`);
  } else if (winsUnverified()) {
    problems.push('Winning numbers: these were saved by an older version or without a draw date, so they could be from another draw. Check them against the official results, then tap YES, THESE ARE CORRECT above (or enter the right ones).');
  }

  const validBets = bets.map(r => (r.status === 'ok' ? r.numbers : null));
  const validCount = validBets.filter(Boolean).length;
  if (validCount === 0 && badBets.length === 0) problems.push('Enter at least one complete bet.');

  // Cannot compare at all: stop and list everything that is wrong.
  if (problems.length || validCount === 0) {
    setStatus('error', 'Please fix the following:', [...problems, ...badBets]);
    $('.cell.invalid')?.focus();
    return;
  }

  findDuplicateBets(validBets).forEach(group =>
    warnings.push(`Bets ${group.map(i => i + 1).join(' and ')} have the same numbers.`));

  let best = 0;
  let winners = 0;
  let jackpot = false;
  const matchedWinning = new Set();

  validBets.forEach((nums, i) => {
    if (!nums) return;
    const hits = matchNumbers(nums, win.numbers);
    hits.forEach(n => matchedWinning.add(n));
    best = Math.max(best, hits.length);

    rowInputs(i).forEach(x => x.classList.toggle('match', hits.includes(Number(x.value))));

    const tier = prizeTier(hits.length);
    const res = $(`#r${i}`);
    if (hits.length === PICK_COUNT) {
      res.textContent = '🎉 JACKPOT! 6/6 MATCH 🎉';
      res.className = 'result jackpot';
      jackpot = true;
    } else if (tier) {
      res.textContent = `${hits.length}/6 matches • ${tier}`;
      res.className = 'result prize';
    } else {
      res.textContent = `${hits.length}/6 matches • No prize`;
      res.className = 'result none';
    }
    if (tier) winners++;
  });

  rowInputs('w').forEach(x => x.classList.toggle('match', matchedWinning.has(Number(x.value))));

  const summary = jackpot
    ? `JACKPOT! A bet matched all six winning numbers. ${game().name}, ${fmtDate(slot().date)}.`
    : `${game().name}, ${fmtDate(slot().date)}: checked ${plural(validCount, 'bet')}. Best result: ${best}/6. ` +
      (winners ? `${winners} winning bet${winners > 1 ? 's' : ''}.` : 'No winning bets.');

  const notes = [...badBets, ...warnings];
  setStatus(jackpot || winners ? (notes.length ? 'warn' : 'success') : (notes.length ? 'warn' : 'info'), summary, notes);
  if (jackpot) celebrate();
}

function celebrate() {
  document.body.classList.add('flash');
  setTimeout(() => document.body.classList.remove('flash'), 2600);
}

// ---------------------------------------------------------------- start

window.addEventListener('error', e => setStatus('error', 'Unexpected error: ' + (e.message || 'unknown') + '. Please reload the page.'));
window.addEventListener('unhandledrejection', e => setStatus('error', 'Unexpected error: ' + (e.reason?.message || e.reason || 'unknown') + '.'));

build();
const datedAtStart = autoSetDate(); // bets saved without a date (e.g. from an older version) → next draw date
if (datedAtStart || initial.migrated) persist(); // migrated data is stored at once, see loadState
render();
renderSavedList();
if (autoFillWinning() === 'filled') setStatus('info', 'Winning numbers filled from saved official results.');
if (initial.migrated && unsaved) setStatus('error', 'Your data from the older version was loaded but could NOT be saved in the new form. Free some storage on this device, then reopen the app. The original data is still there.');
if (initial.warning) {
  setStatus('warn', initial.warning);
  $('#saveState').textContent = '⚠ ' + initial.warning;
  $('#saveState').classList.add('warn');
}

setInterval(refreshDrawLock, 30 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshDrawLock(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
