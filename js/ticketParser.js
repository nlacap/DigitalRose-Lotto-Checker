// Turns pasted or Live-Text-scanned text into lotto numbers. Pure — no DOM.
// Covered by tests/ticketParser.test.js.

import { GAMES, PICK_COUNT, BET_SLOTS } from './config.js';
import { validateSet, parseIsoDate } from './validation.js';

/**
 * Pull 1–2 digit numbers out of free text.
 * Peso amounts (P20.00, ₱20, PHP 20) are ignored. Longer digit runs (serial numbers) are
 * dropped, unless expandRuns is set, in which case an even-length run such as
 * "051223" is read as pairs (05 12 23) — handy when pasting into one row.
 */
export function splitNumbers(text, { expandRuns = false } = {}) {
  const tokens = String(text ?? '').replace(/(?:₱|PHP|\bP)\s?\d[\d,]*(?:\.\d{1,2})?/gi, ' ').split(/\D+/).filter(Boolean);
  const out = [];
  for (const t of tokens) {
    if (t.length <= 2) out.push(t);
    else if (expandRuns && t.length % 2 === 0) out.push(...t.match(/\d\d/g));
  }
  return out;
}

const GAME_NAME_HINTS = [
  [/ULTRA/i, 4],
  [/GRAND/i, 3],
  [/SUPER/i, 2],
  [/MEGA/i, 1],
];

/** Index into GAMES if the text names a game, otherwise null. */
export function detectGame(text) {
  const s = String(text ?? '');
  const m = /6\s*\/\s*(42|45|49|55|58)/.exec(s);
  if (m) return GAMES.findIndex(g => g.max === Number(m[1]));
  for (const [re, idx] of GAME_NAME_HINTS) if (re.test(s)) return idx;
  return null;
}

// ---- dates printed on the ticket

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MONTH = '(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\\.?';
const YEAR = '(\\d{4}|\\d{2})(?!\\d)';
// Dash-separated dates need a four-digit year: "05-12-23 34 40 41" is a bet, not May 12, 2023.
const DATE_FORMS = [
  { re: /(?<![\d\/])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d|\/\d)/g, ymd: m => [m[3], m[1], m[2]] },
  { re: /(?<![\d-])(\d{1,2})-(\d{1,2})-(\d{4})(?!\d)/g, ymd: m => [m[3], m[1], m[2]] },
  { re: /(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/g, ymd: m => [m[1], m[2], m[3]] },
  { re: new RegExp(`\\b${MONTH}[\\s-]*(\\d{1,2})(?:\\s*,\\s*|[\\s/-]+)${YEAR}`, 'gi'), ymd: m => [m[3], MONTHS.indexOf(m[1].toUpperCase()) + 1, m[2]] },
  { re: new RegExp(`(?<!\\d)(\\d{1,2})[\\s-]*${MONTH}[\\s,-]*${YEAR}`, 'gi'), ymd: m => [m[3], MONTHS.indexOf(m[2].toUpperCase()) + 1, m[1]] },
];
const SOLD_LINE = /\b(sold|issued?|purchased?|bought|printed)\b/i;
const TIME = /(?<!\d)\d{1,2}(?::\d{2}){1,2}(?:\s*[AP]\.?M\b\.?)?|(?<!\d)\d{1,2}\s*[AP]\.?M\b\.?/gi;
const GAME_LABEL = /(?<![\d\/])6\s*\/\s*(?:42|45|49|55|58)(?!\d|\s*\/)/g;

function toIso([y, mo, d]) {
  const pad = n => String(n).padStart(2, '0');
  const year = String(y).length === 2 ? '20' + y : y;
  let [month, day] = [Number(mo), Number(d)];
  if (month > 12 && day <= 12) [month, day] = [day, month]; // 27/12/2026 can only be day first
  const iso = `${year}-${pad(month)}-${pad(day)}`;
  return parseIsoDate(iso) ? iso : null;
}

/** Take dates, times and the "6/58" label out of a line so their digits are never read as bets. */
function stripDates(line) {
  let s = line;
  for (const { re } of DATE_FORMS) s = s.replace(re, ' ');
  return s.replace(TIME, ' ').replace(GAME_LABEL, ' ');
}

/**
 * The draw date printed on a ticket. A ticket can also show when it was bought, so dates on a line
 * that says SOLD, ISSUED and so on are ignored, and dates on a line that says DRAW win. With several different dates left there is no safe choice, so none is made.
 * `sure` is true when the date is on a DRAW line; otherwise it might be the purchase date.
 * @returns {{date:string|null, sure:boolean, problem:'none'|'several'|'invalid'|null}}
 */
export function findTicketDate(text) {
  const found = String(text ?? '').split(/\r?\n/).flatMap(line => {
    if (SOLD_LINE.test(line) && !/draw/i.test(line)) return [];
    let rest = line;
    return DATE_FORMS.flatMap(({ re, ymd }) => {
      const hits = [...rest.matchAll(re)].map(m => ({ iso: toIso(ymd(m)), isDraw: /draw/i.test(line) }));
      rest = rest.replace(re, ' ');
      return hits;
    });
  });
  if (!found.length) return { date: null, sure: false, problem: 'none' };
  const pool = found.some(f => f.isDraw) ? found.filter(f => f.isDraw) : found;
  const dates = [...new Set(pool.map(f => f.iso))];
  if (dates.length > 1) return { date: null, sure: false, problem: 'several' };
  return dates[0] ? { date: dates[0], sure: pool[0].isDraw, problem: null } : { date: null, sure: false, problem: 'invalid' };
}

/**
 * Read bet lines from a ticket.
 * A line counts as a bet when it holds exactly six numbers, or starts with a
 * bet letter (A–F) and holds at least six (extra numbers after the first six
 * are ignored). Falls back to reading all numbers in groups of six when no
 * line qualifies (Live Text sometimes puts each number on its own line).
 *
 * @param {string} text
 * @param {number} fallbackGame index used when the ticket does not name a game
 * @returns {{gameIndex:number, gameDetected:boolean, date:string|null, dateSure:boolean, dateProblem:string|null, bets:number[][], rejected:string[], overflow:number}}
 */
export function parseTicket(text, fallbackGame = 0) {
  const detected = detectGame(text);
  const gameIndex = detected ?? fallbackGame;
  const max = GAMES[gameIndex].max;
  const bets = [];
  const rejected = [];

  const tryAdd = (nums, label) => {
    const r = validateSet(nums, max);
    if (r.status === 'ok') bets.push(r.numbers);
    else rejected.push(`${label}: ${r.errors.join(' ')}`);
  };

  const lines = String(text ?? '').split(/\r?\n/).map(stripDates);
  lines.forEach(line => {
    const nums = splitNumbers(line);
    const lettered = /^\s*[A-F]\s*[.:)\-]?\s+\d/i.test(line) || /^\s*[A-F]\d/i.test(line);
    if (nums.length === PICK_COUNT || (lettered && nums.length > PICK_COUNT)) {
      tryAdd(nums.slice(0, PICK_COUNT), `"${line.trim()}"`);
    }
  });

  if (!bets.length && !rejected.length) {
    const all = splitNumbers(lines.join('\n'));
    if (all.length >= PICK_COUNT && all.length % PICK_COUNT === 0) {
      for (let i = 0; i < all.length; i += PICK_COUNT) tryAdd(all.slice(i, i + PICK_COUNT), `Numbers ${i + 1}–${i + PICK_COUNT}`);
    }
  }

  const overflow = Math.max(0, bets.length - BET_SLOTS);
  const { date, sure: dateSure, problem: dateProblem } = findTicketDate(text);
  return { gameIndex, gameDetected: detected != null, date, dateSure, dateProblem, bets: bets.slice(0, BET_SLOTS), rejected, overflow };
}
