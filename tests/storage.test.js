import test from 'node:test';
import assert from 'node:assert/strict';
import { loadState, saveState, sanitizeState, defaultState, sanitizeResults, mergeResults, findResult, latestResult, loadResults, saveResults, gameHasData, countBets, clearAllGames, entryOf, savedDraws } from '../js/storage.js';
import { STORAGE_KEY, LEGACY_KEY, BACKUP_KEY, GAMES } from '../js/config.js';

const memStore = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
};

test('empty storage gives default state', () => {
  const { state, warning } = loadState(memStore());
  assert.deepEqual(state, defaultState());
  assert.equal(warning, null);
});

test('round trip', () => {
  const s = memStore();
  const st = defaultState();
  st.game = 2;
  entryOf(st.byGame[2]).bets[0] = ['1', '2', '3', '4', '5', '6'];
  assert.equal(saveState(st, s).ok, true);
  assert.deepEqual(loadState(s).state, st);
});

test('damaged JSON is reset and backed up', () => {
  const s = memStore({ [STORAGE_KEY]: '{oops' });
  const { state, warning } = loadState(s);
  assert.deepEqual(state, defaultState());
  assert.ok(warning);
  assert.equal(s.m.get(BACKUP_KEY), '{oops');
});

test('migrates the original single-game format', () => {
  const st = sanitizeState({ game: 1, date: '2026-10-08', bets: [['1', '2', '3', '4', '5', '6']], wins: ['7', '8', '9', '10', '11', '12'] });
  assert.equal(st.game, 1);
  assert.equal(st.byGame[1].date, '2026-10-08');
  assert.deepEqual(entryOf(st.byGame[1]).bets[0], ['1', '2', '3', '4', '5', '6']);
  assert.equal(entryOf(st.byGame[1]).bets.length, 6);
});

test('repairs bad shapes and values', () => {
  const st = sanitizeState({ game: 99, byGame: [{ date: 'yesterday', bets: 'x', wins: ['1', 'abc', 7, null] }] });
  assert.equal(st.game, 0);
  assert.equal(st.byGame.length, GAMES.length);
  assert.equal(st.byGame[0].date, '');
  assert.deepEqual(entryOf(st.byGame[0]).wins, ['1', '', '7', '', '', '']);
  assert.equal(entryOf(st.byGame[0]).bets.length, 6);
});

test('save failure is reported, not thrown', () => {
  const s = { getItem: () => null, setItem: () => { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; } };
  const r = saveState(defaultState(), s);
  assert.equal(r.ok, false);
  assert.match(r.error, /full/);
});

test('missing storage is reported', () => {
  assert.ok(loadState(null).warning);
  assert.equal(saveState(defaultState(), null).ok, false);
});

test('results: merge, find, latest, round trip', () => {
  let { db, added } = mergeResults({}, [
    { gameIndex: 4, date: '2026-10-07', numbers: [2, 14, 29, 30, 33, 38] },
    { gameIndex: 4, date: '2026-10-05', numbers: [1, 2, 3, 4, 5, 6] },
  ]);
  assert.equal(added, 2);
  assert.deepEqual(findResult(db, 4, '2026-10-05'), [1, 2, 3, 4, 5, 6]);
  assert.equal(findResult(db, 4, '2026-10-06'), null);
  assert.equal(latestResult(db, 4).date, '2026-10-07');
  const again = mergeResults(db, [{ gameIndex: 4, date: '2026-10-07', numbers: [2, 14, 29, 30, 33, 38] }]);
  assert.equal(again.same, 1);
  const s = memStore();
  assert.equal(saveResults(again.db, s).ok, true);
  assert.deepEqual(loadResults(s), again.db);
});

test('results: damaged entries are dropped', () => {
  const db = sanitizeResults({ 0: { '2026-10-08': [1, 2, 3, 4, 5, 99], 'bad': [1, 2, 3, 4, 5, 6], '2026-10-06': [6, 5, 4, 3, 2, 1] }, 9: {} });
  assert.deepEqual(db, { 0: { '2026-10-06': [1, 2, 3, 4, 5, 6] } });
  assert.deepEqual(loadResults(memStore({ 'pcso-lotto-results-v1': '{oops' })), {});
});

test('gameHasData and countBets', () => {
  const st = defaultState();
  assert.equal(st.byGame.some(gameHasData), false);
  st.byGame[1].date = '2026-11-02';
  assert.equal(gameHasData(st.byGame[1]), true);   // a date alone counts
  entryOf(st.byGame[2]).wins[0] = '7';
  assert.equal(gameHasData(st.byGame[2]), true);   // winning numbers alone count
  entryOf(st.byGame[3], '2026-11-02').bets[4][2] = '9';
  assert.equal(gameHasData(st.byGame[3]), true);   // a partly filled bet counts
  assert.equal(countBets(st.byGame[3]), 1);
  assert.equal(countBets(st.byGame[0]), 0);
  assert.equal(gameHasData(null), false);
});

test('clearAllGames blanks every game, keeps the selected game, and does not mutate', () => {
  const st = defaultState();
  st.game = 3;
  entryOf(st.byGame[0]).bets[0] = ['1', '2', '3', '4', '5', '6'];
  st.byGame[3].date = '2026-11-02';
  entryOf(st.byGame[4]).wins = ['1', '2', '3', '4', '5', '6'];
  const next = clearAllGames(st);
  assert.equal(next.game, 3);
  assert.deepEqual(next, { ...defaultState(), game: 3 }); // fully blank, only the selection is kept
  assert.equal(next.byGame.length, GAMES.length);
  assert.equal(next.byGame.some(gameHasData), false);
  assert.equal(entryOf(st.byGame[0]).bets[0][0], '1'); // original untouched
  assert.notEqual(next.byGame[0].draws, next.byGame[1].draws); // no shared arrays between games
});

// ---- one entry per game AND draw date

const six = n => Array.from({ length: 6 }, (_, i) => String(n + i));

test('each draw date keeps its own bets and winning numbers', () => {
  const s = memStore();
  const st = defaultState();
  entryOf(st.byGame[0], '2026-12-22').bets[0] = six(1);
  entryOf(st.byGame[0], '2026-12-22').wins = six(1);
  entryOf(st.byGame[0], '2026-12-26').bets[0] = six(11);
  entryOf(st.byGame[0], '2026-12-24'); // only looked at
  saveState(st, s);
  const g = loadState(s).state.byGame[0];
  assert.deepEqual(g.draws['2026-12-22'].bets[0], six(1));
  assert.deepEqual(g.draws['2026-12-26'].bets[0], six(11));
  assert.deepEqual(g.draws['2026-12-26'].wins, Array(6).fill(''));
  assert.deepEqual(Object.keys(g.draws).sort(), ['2026-12-22', '2026-12-26']); // blank draws are not stored
  assert.deepEqual(savedDraws(g), [
    { date: '2026-12-26', bets: 1, hasWins: false },
    { date: '2026-12-22', bets: 1, hasWins: true },
  ]);
  assert.equal(countBets(g), 2);
});

test('2.7.0 data moves under the date it has, and the old copy is left alone', () => {
  const old = JSON.stringify({ v: 2, game: 4, byGame: [
    { date: '2026-12-22', bets: [six(1)], wins: six(1) },
    { date: '', bets: [['7', '', '', '', '', '']], wins: [] },
  ] });
  const s = memStore({ [LEGACY_KEY]: old });
  const { state, warning } = loadState(s);
  assert.equal(warning, null);
  assert.equal(loadState(s).migrated, true); // must be saved by the caller
  assert.equal(state.byGame[0].draws['2026-12-22'].unverified, true); // could be from another date
  assert.equal(state.game, 4);
  assert.equal(state.byGame[0].date, '2026-12-22');
  assert.deepEqual(state.byGame[0].draws['2026-12-22'].wins, six(1));
  assert.equal(state.byGame[1].draws[''].bets[0][0], '7'); // undated bets stay undated
  saveState(state, s);
  assert.equal(s.m.get(LEGACY_KEY), old);
  assert.equal(loadState(s).migrated, false); // the new copy is used from now on
  assert.deepEqual(loadState(s).state, state);
});

test('2.7.0 winning numbers on a draw not held yet are left out; the bets stay', () => {
  const st = sanitizeState({ v: 2, byGame: [{ date: '2026-12-29', bets: [six(1)], wins: six(1) }] }, new Date('2026-12-27T03:00:00Z'));
  assert.deepEqual(st.byGame[0].draws['2026-12-29'].bets[0], six(1));
  assert.deepEqual(st.byGame[0].draws['2026-12-29'].wins, Array(6).fill(''));
});

test('draws under something that is not a date are dropped', () => {
  const st = sanitizeState({ v: 3, byGame: [{ date: '2026-02-30', draws: { '2026-02-30': { bets: [six(1)] }, nope: { bets: [six(1)] }, '2026-12-22': { bets: [six(1)] } } }] });
  assert.equal(st.byGame[0].date, '');
  assert.deepEqual(Object.keys(st.byGame[0].draws), ['2026-12-22']);
});
