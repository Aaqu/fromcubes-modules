'use strict';

/**
 * Oracle hands back column names in UPPER CASE, the others preserve whatever the
 * server reported. Flows break when the same query yields `id` on Postgres and
 * `ID` on Oracle, so the case is normalised in one place.
 */

const STYLES = ['preserve', 'lower', 'camel'];

function toCamel(name) {
  const lower = name.toLowerCase();
  return lower.replace(/[_\s]+(.)/g, (_, c) => c.toUpperCase());
}

function convertKey(key, style) {
  if (style === 'lower') return key.toLowerCase();
  if (style === 'camel') return toCamel(key);
  return key;
}

/**
 * @param {Array<Record<string, unknown>>} rows
 * @param {'preserve'|'lower'|'camel'} style
 */
function applyCase(rows, style) {
  if (style === 'preserve' || !Array.isArray(rows) || rows.length === 0) return rows;

  // Column names repeat for every row, so the mapping is computed once.
  const first = rows[0];
  if (first === null || typeof first !== 'object') return rows;

  const keys = Object.keys(first);
  const mapped = keys.map((k) => convertKey(k, style));
  if (keys.every((k, i) => k === mapped[i])) return rows;

  return rows.map((row) => {
    const out = {};
    for (let i = 0; i < keys.length; i++) out[mapped[i]] = row[keys[i]];
    return out;
  });
}

module.exports = { applyCase, STYLES };
