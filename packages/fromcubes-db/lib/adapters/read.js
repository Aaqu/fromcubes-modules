"use strict";

/**
 * The read side's one rule: a value comes back as the driver reported it
 * unless that loses something. Drivers turn exact numbers into doubles
 * (MySQL's BIGINT, Oracle's NUMBER), so 9007199254740993 arrives as
 * …992 and the flow never learns. Here an exact number becomes a JS number
 * only when the double *is* that number, and otherwise stays text — the shape
 * pg has always used for BIGINT and NUMERIC.
 */

// A double holds every decimal of up to 15 significant digits exactly enough
// to print back the same digits.
const MAX_EXACT_DIGITS = 15;

/**
 * @param {string|number|bigint|null} value  as the driver produced it, ideally text
 * @returns {number|string|null}
 */
function exactNumber(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : String(value);
  }
  if (typeof value === "number") return value;
  const text = String(value).trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!m || (m[2] === "" && (m[3] === undefined || m[3] === ""))) return text;
  const whole = m[2].replace(/^0+/, "");
  const fraction = (m[3] || "").replace(/0+$/, "");
  if (fraction === "") {
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
  }
  const significant = (whole + fraction).replace(/^0+/, "").length;
  return significant <= MAX_EXACT_DIGITS ? Number(text) : text;
}

/** A vector as a plain array of numbers, whatever the driver handed over. */
function vectorArray(value) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value;
  if (ArrayBuffer.isView(value) && !Buffer.isBuffer(value)) return Array.from(value);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not the text form after all — hand it on untouched.
    }
  }
  return value;
}

/**
 * One column of a result: its name as the driver reports it (the same key the
 * rows use) and the database's own name for its type, spelled as that database
 * spells it, or null where the driver cannot name it. Read from the result's
 * metadata, so a SELECT that matched nothing still has its columns.
 *
 * @param {unknown} name
 * @param {unknown} [type]
 * @returns {{name: string, type: string|null}}
 */
function column(name, type) {
  return { name: String(name), type: type === null || type === undefined || type === "" ? null : String(type) };
}

module.exports = { exactNumber, vectorArray, column, MAX_EXACT_DIGITS };
