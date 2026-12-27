// Reads PCSO "Search Lotto" results that were copied from pcso.gov.ph or
// scanned from a screenshot with Live Text. Pure — no DOM.
// Covered by tests/resultsParser.test.js.
//
// Handles two layouts:
//  • row by row   – "Ultra Lotto 6/58  29-38-33-14-02-30  10/7/2026  49,500,000.00  0"
//  • column by column (Live Text often reads tables this way) – all game names,
//    then all combinations, then all dates. These are paired up in order.

import { GAMES } from './config.js';
import { validateSet, parseIsoDate } from './validation.js';

// Any game PCSO lists (including 2D/3D/4D/6D) so columns stay aligned.
const GAME_LINE = /(ultra\s*lotto|grand\s*lotto|super\s*lotto|mega\s*lotto|lotto\s*6\s*\/\s*42|\b6\s*\/\s*(?:42|45|49|55|58)\b|\b[2346]\s*d\b|swertres|ez\s*2|\blotto\b)/i;
const COMBO = /\b\d{1,2}(?:\s*-\s*\d{1,2}){1,5}\b/g;
const NOT_A_GAME = /search|select|lotto\s*game|results?\b|combination|jackpot|winners/i;
const DATE = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/g;

/** Map a PCSO game label to an index in GAMES, or null for non 6-number games. */
export function gameFromLabel(label) {
  const s = String(label ?? '');
  if (/\b[2346]\s*d\b|swertres|ez\s*2/i.test(s)) return null;
  const m = /6\s*\/\s*(42|45|49|55|58)/.exec(s);
  if (m) return GAMES.findIndex(g => g.max === Number(m[1]));
  if (/ultra/i.test(s)) return 4;
  if (/grand/i.test(s)) return 3;
  if (/super/i.test(s)) return 2;
  if (/mega/i.test(s)) return 1;
  return null;
}

/** "10/7/2026" (month/day/year, as PCSO shows it) -> "2026-10-07", or null. */
export function toIsoDate(m, d, y) {
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return parseIsoDate(iso) ? iso : null;
}

const combosIn = s => (String(s).match(COMBO) || []).map(c => c.split('-').map(x => x.trim()));
const datesIn = s => [...String(s).matchAll(DATE)].map(m => toIsoDate(m[1], m[2], m[3]));

/**
 * @param {string} text
 * @param {{fallbackDate?:string}} [opts] suggested when the text has no draw dates
 *   (e.g. a screenshot that cuts off the DRAW DATE column)
 * @returns {{results: {gameIndex:number, date:string, numbers:number[], dateGuessed:boolean}[], rejected:string[]}}
 *   dateGuessed is true when the date came from fallbackDate, not from the text — ask before saving those.
 *   numbers are sorted ascending. Identical rows are collapsed; rows that contradict each other are rejected.
 */
export function parseResults(text, { fallbackDate = null } = {}) {
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  const rejected = [];

  // 1) row by row: game and combination (and normally the date) on one line
  lines.forEach(line => {
    const combos = combosIn(line);
    if (!GAME_LINE.test(line) || !combos.length) return;
    const dates = datesIn(line);
    // more than one draw on a line: there is no telling which date goes with which numbers
    const sixes = new Set(combos.filter(c => c.length === 6).map(c => c.join('-')));
    if (gameFromLabel(line) != null && (new Set(dates).size > 1 || sixes.size > 1)) {
      rejected.push(`${GAMES[gameFromLabel(line)].name}: found more than one ${sixes.size > 1 ? 'combination' : 'draw date'} on the same line. Not saved — paste one result per line.`);
      return;
    }
    rows.push({ label: line, combo: combos[0], date: dates.length ? dates[0] : fallbackDate, guessed: !dates.length, badDate: dates.length > 0 && !dates[0] });
  });

  // 2) column by column fallback. Columns are only paired when they line up exactly: with an entry
  //    missing there is no telling which one, and every row after it would get the wrong value.
  if (!rows.length && !rejected.length) {
    const labels = lines.filter(l => GAME_LINE.test(l) && !NOT_A_GAME.test(l) && l.length < 40 && !combosIn(l).length);
    const combos = lines.flatMap(combosIn);
    const dates = lines.flatMap(datesIn);
    const oneDate = dates.length > labels.length && new Set(dates).size === 1; // e.g. the search box date as well
    if (labels.length && combos.length) {
      if (labels.length !== combos.length) {
        rejected.push(`Found ${labels.length} game name${labels.length > 1 ? 's' : ''} but ${combos.length} combination${combos.length > 1 ? 's' : ''}, so they could not be matched up safely. Copy complete rows and try again.`);
      } else if (dates.length && dates.length !== labels.length && !oneDate) {
        rejected.push(`Found ${labels.length} results but ${dates.length} draw date${dates.length > 1 ? 's' : ''}, so the dates could not be matched up safely. Copy complete rows and try again.`);
      } else {
        labels.forEach((label, i) => rows.push({ label, combo: combos[i], date: dates.length ? dates[i] : fallbackDate, guessed: !dates.length, badDate: dates.length > 0 && !dates[i] }));
      }
    }
  }

  const byDraw = new Map();
  rows.forEach(({ label, combo, date, guessed, badDate }) => {
    const gameIndex = gameFromLabel(label);
    if (gameIndex == null) return; // 2D/3D/4D/6D — not supported, skip quietly
    const name = GAMES[gameIndex].name;
    if (badDate) { rejected.push(`${name}: the draw date in the text is not a real date.`); return; }
    if (!date) { rejected.push(`${name}: draw date not found — set the Draw Date above, then paste again.`); return; }
    const v = validateSet(combo, GAMES[gameIndex].max);
    if (v.status !== 'ok') { rejected.push(`${name} ${date}: ${v.errors.join(' ')}`); return; }
    const key = gameIndex + '|' + date;
    if (!byDraw.has(key)) byDraw.set(key, []);
    const same = byDraw.get(key).find(r => r.numbers.join() === v.numbers.join());
    if (same) same.dateGuessed &&= guessed;
    else byDraw.get(key).push({ gameIndex, date, numbers: v.numbers, dateGuessed: guessed });
  });

  const results = [];
  for (const found of byDraw.values()) {
    if (found.length === 1) { results.push(found[0]); continue; }
    const { gameIndex, date } = found[0];
    rejected.push(`${GAMES[gameIndex].name} ${date}: conflicting results in the pasted text (${found.map(r => r.numbers.join('-')).join(' and ')}). None was saved — keep only the correct row.`);
  }
  return { results, rejected };
}
