"use strict";

/**
 * Points in time on their way to a driver. Every adapter writes them in UTC:
 * a JS Date is an instant, and a column without a time zone receives that
 * instant's UTC wall clock — on every product, whatever zone Node-RED runs in.
 * Letting each driver use the process's local zone shifted values by the
 * server's offset and, west of UTC, moved a `date` to the day before.
 *
 * A value that `lib/params.js` kept as text (more digits than a Date holds, or
 * an offset a Date would lose) is parsed here only far enough to rewrite it in
 * UTC without dropping a digit.
 */

const FRACTION = /\.(\d+)(?=\s*(?:Z|[+-]\d{2}(?::?\d{2})?)?\s*$)/i;
const OFFSET = /(?:Z|([+-])(\d{2}):?(\d{2})?)\s*$/i;

const { parseUtc } = require("../params");

const pad = (n, width = 2) => String(n).padStart(width, "0");

/**
 * The instant a value names, plus the fractional digits past the millisecond
 * that a Date cannot carry ("4567" of ".1234567").
 *
 * @param {Date|string} value
 * @returns {{ date: Date, extra: string }}
 */
function instant(value) {
  if (value instanceof Date) return { date: value, extra: "" };
  const text = String(value).trim();
  const fraction = FRACTION.exec(text);
  return { date: new Date(parseUtc(text)), extra: fraction && fraction[1].length > 3 ? fraction[1].slice(3) : "" };
}

/** Reads `YYYY-MM-DD[ T]HH:MM:SS[.f…]` with no zone as UTC, a signed year as astronomical. */
function fromUtcText(text, { bcSuffix = false } = {}) {
  let t = String(text).trim();
  if (/^-?infinity$/i.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  let bc = false;
  if (bcSuffix && / BC$/.test(t)) {
    bc = true;
    t = t.slice(0, -3);
  }
  const m = /^([+-]?)(\d{4,6})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?/.exec(t);
  if (!m) return new Date(NaN);
  const [, sign, y, mo, d, h = "0", mi = "0", s = "0", frac = ""] = m;
  let year = Number(y) * (sign === "-" ? -1 : 1);
  // "4713 BC" and Oracle's "-4713" both mean astronomical -4712: no year zero.
  if (bc || sign === "-") year = bc ? 1 - Number(y) : year + 1;
  const date = new Date(
    Date.UTC(
      2000,
      Number(mo) - 1,
      Number(d),
      Number(h),
      Number(mi),
      Number(s),
      Number(frac.padEnd(3, "0").slice(0, 3)),
    ),
  );
  date.setUTCFullYear(year);
  return date;
}

/** Whether a text timestamp says which zone it is in. */
function hasOffset(value) {
  return typeof value === "string" && /[T\s]\d{1,2}:\d{2}/.test(value) && OFFSET.test(value.trim());
}

/**
 * `YYYY-MM-DD HH:MM:SS.fff[extra]` in UTC. `year` decides how a year outside
 * 1..9999 is spelled, which is the one thing the products disagree on.
 *
 * @param {Date|string} value
 * @param {{ separator?: string, year?: (y: number) => string }} [options]
 */
function utcWallClock(value, options = {}) {
  const { date, extra } = instant(value);
  const y = date.getUTCFullYear();
  const year = options.year ? options.year(y) : pad(y, 4);
  return (
    `${year}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}` +
    `${options.separator || " "}${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}` +
    `.${pad(date.getUTCMilliseconds(), 3)}${extra}`
  );
}

module.exports = { instant, hasOffset, utcWallClock, fromUtcText, pad };
