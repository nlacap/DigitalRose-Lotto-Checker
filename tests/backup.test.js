import test from 'node:test';
import assert from 'node:assert/strict';
import { makeBackup, parseBackup, resultsToList, BACKUP_APP } from '../js/backup.js';
import { defaultState, sanitizeState, entryOf, mergeResults, gameHasData } from '../js/storage.js';

const sample = () => {
  const st = defaultState();
  st.game = 2;
  st.byGame[0].date = '2026-10-31';
  entryOf(st.byGame[0]).bets[0] = ['4', '8', '15', '16', '23', '42'];
  entryOf(st.byGame[0], '2026-10-29').bets[0] = ['1', '2', '3', '4', '5', '6']; // an earlier draw of the same game
  entryOf(st.byGame[2]).bets[1] = ['01', '02', '03', '04', '05', '06'];
  entryOf(st.byGame[2]).wins = ['7', '14', '21', '28', '35', '42'];
  const results = { 0: { '2026-10-29': [3, 9, 14, 22, 31, 40] }, 4: { '2026-10-30': [1, 2, 3, 4, 5, 6] } };
  return { st, results };
};

test('round trip keeps bets, dates, winning numbers, selected game and results', () => {
  const { st, results } = sample();
  const text = makeBackup(st, results, new Date('2026-10-31T12:10:00Z'));
  const r = parseBackup(text);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state, sanitizeState(st));
  assert.deepEqual(r.results, results);
  assert.equal(r.exportedAt, '2026-10-31T12:10:00.000Z');
  assert.equal(r.state.game, 2);
});

test('making a backup does not change what it is given', () => {
  const { st, results } = sample();
  const before = JSON.stringify([st, results]);
  makeBackup(st, results);
  assert.equal(JSON.stringify([st, results]), before);
});

test('survives curly quotes, extra words and stray spaces from Notes/Messages', () => {
  const { st, results } = sample();
  const text = makeBackup(st, results);
  const mangled = '  Here is my backup:\n' + text.replace(/"/g, '“') + '\n\nThanks!  ';
  const r = parseBackup(mangled);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state, sanitizeState(st));
});

test('refuses anything that is not clearly one of our backups', () => {
  const good = makeBackup(sample().st, {});
  const refused = [
    '',
    '   ',
    'hello',
    '{"a":1}',
    good.slice(0, good.length - 40),                      // cut off
    JSON.stringify({ app: 'Something Else', state: {} }), // someone else's JSON
    JSON.stringify({ app: BACKUP_APP }),                  // no state
    JSON.stringify({ app: BACKUP_APP, format: 99, state: {} }), // from the future
  ];
  for (const t of refused) {
    const r = parseBackup(t);
    assert.equal(r.ok, false, `should refuse: ${t.slice(0, 40)}`);
    assert.ok(r.error.length > 10);
  }
});

test('damaged content is repaired, not trusted', () => {
  const text = JSON.stringify({
    app: BACKUP_APP, format: 1,
    state: { game: 99, byGame: [{ date: 'not a date', bets: [['abc', '5', '', '', '', '777']], wins: null }] },
    results: { 0: { '2026-10-29': [1, 2, 3], '2026-10-30': [3, 9, 14, 22, 31, 40] } }, // first is not six numbers
  });
  const r = parseBackup(text);
  assert.equal(r.ok, true);
  assert.equal(r.state.game, 0);
  assert.equal(r.state.byGame[0].date, '');
  assert.deepEqual(entryOf(r.state.byGame[0]).bets[0], ['', '5', '', '', '', '']);
  assert.deepEqual(Object.keys(r.results[0]), ['2026-10-30']);
});

test('a backup with no results restores fine', () => {
  const r = parseBackup(makeBackup(defaultState(), undefined));
  assert.equal(r.ok, true);
  assert.deepEqual(r.results, {});
  assert.equal(r.state.byGame.some(gameHasData), false);
});

test('resultsToList feeds mergeResults', () => {
  const { results } = sample();
  const list = resultsToList(results);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { gameIndex: 0, date: '2026-10-29', numbers: [3, 9, 14, 22, 31, 40] });
  const merged = mergeResults({ 0: { '2026-10-22': [1, 2, 3, 4, 5, 6] } }, list);
  assert.equal(Object.keys(merged.db[0]).length, 2); // existing result kept, backup's added
  assert.equal(merged.db[4]['2026-10-30'].join(), '1,2,3,4,5,6');
  assert.equal(merged.added, 2);
  assert.deepEqual(resultsToList(null), []);
});

test('a backup from 2.7.0 (one entry per game) is still restored', () => {
  const old = JSON.stringify({ app: BACKUP_APP, format: 1, state: { v: 2, game: 0, byGame: [{ date: '2026-10-29', bets: [['1', '2', '3', '4', '5', '6']], wins: ['7', '8', '9', '10', '11', '12'] }] }, results: {} });
  const r = parseBackup(old);
  assert.equal(r.ok, true);
  assert.deepEqual(r.state.byGame[0].draws['2026-10-29'].bets[0], ['1', '2', '3', '4', '5', '6']);
  assert.deepEqual(r.state.byGame[0].draws['2026-10-29'].wins, ['7', '8', '9', '10', '11', '12']);
});

test('an old backup is judged by when it was made, not when it is restored', () => {
  const wins = ['7', '8', '9', '10', '11', '12'];
  const old = exportedAt => JSON.stringify({ app: BACKUP_APP, format: 1, exportedAt, state: { v: 2, game: 0, byGame: [{ date: '2026-10-29', bets: [wins], wins }] }, results: {} });
  const before = parseBackup(old('2026-10-27T03:00:00Z')).state.byGame[0].draws['2026-10-29'];
  assert.deepEqual(before.wins, Array(6).fill('')); // that draw had not been held yet
  assert.deepEqual(before.bets[0], wins);
  const after = parseBackup(old('2026-10-30T03:00:00Z')).state.byGame[0].draws['2026-10-29'];
  assert.deepEqual(after.wins, wins);
  assert.equal(after.unverified, true);
});
