"use strict";

const { MbusError } = require("./errors");

// 251 and 252 are reserved, 253 is how a selected secondary address is reached,
// 255 is a broadcast nobody answers. 254 is answered by every meter: useful
// with exactly one on the bus.
const isPrimary = (n) => Number.isInteger(n) && ((n >= 0 && n <= 250) || n === 254);

function invalid(value) {
  const shown = typeof value === "string" ? `"${value}"` : JSON.stringify(value);
  return new MbusError(
    "INVALID_ADDRESS",
    `Invalid M-Bus address ${shown}: use a primary address (0-250, or 254), a 16-character secondary address, ` +
      "or an 8-character meter number as text",
  );
}

/**
 * One address as it is kept and reported: a number for a primary address, 16
 * upper-case hex characters for a secondary one (8 digits of meter number, 4 of
 * manufacturer, 2 of version, 2 of medium; F in any place matches anything).
 */
function parseAddress(value) {
  if (typeof value === "number") {
    // Never guess a meter number from a number: its leading zeros are gone.
    if (isPrimary(value)) return value;
    throw invalid(value);
  }
  if (typeof value !== "string") throw invalid(value);
  const text = value.trim().toUpperCase();
  if (/^\d{1,3}$/.test(text) && isPrimary(Number(text))) return Number(text);
  if (/^[0-9A-F]{8}$/.test(text)) return text + "FFFFFFFF";
  if (/^[0-9A-F]{16}$/.test(text)) return text;
  throw invalid(value);
}

/** The list a node was given: an array, one address, or text separated by commas, semicolons or whitespace. */
function parseAddressList(value) {
  let items = value;
  if (typeof value === "string") items = value.split(/[\s,;]+/).filter((s) => s !== "");
  else if (typeof value === "number") items = [value];
  if (!Array.isArray(items)) {
    throw new MbusError("INVALID_ADDRESS", "The list of addresses must be an array, a number or text");
  }
  if (items.length === 0) throw new MbusError("INVALID_ADDRESS", "The list of addresses is empty");
  return items.map(parseAddress);
}

const isSecondary = (address) => typeof address === "string";

/** Does this secondary address leave anything open, so that two meters could answer to it? */
const hasWildcard = (address) =>
  /F/.test(address.slice(0, 8)) || address.slice(8, 12) === "FFFF" || /FF$/.test(address) || /^.{12}FF/.test(address);

/** Does a meter's own secondary address fit the one that was asked for? */
function matchesSecondary(wanted, actual) {
  for (let i = 0; i < 8; i++) if (wanted[i] !== "F" && wanted[i] !== actual[i]) return false;
  // A fixed-structure reply carries the meter number only.
  if (actual.length === 8) return true;
  // The rest is binary: a whole field is a wildcard, not one digit of it.
  for (const [from, to] of [
    [8, 12],
    [12, 14],
    [14, 16],
  ]) {
    const want = wanted.slice(from, to);
    if (!/^F+$/.test(want) && want !== actual.slice(from, to)) return false;
  }
  return true;
}

module.exports = { parseAddress, parseAddressList, isSecondary, hasWildcard, matchesSecondary };
