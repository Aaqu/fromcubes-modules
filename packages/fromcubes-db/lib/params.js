'use strict';

const { ParameterError } = require('./errors');

/**
 * Optional per-parameter type checking.
 *
 * A parameter declared as `number` that receives `"abc"` should fail here, with
 * the parameter name in the message, rather than three layers down as a driver
 * error about a column nobody mentioned. Declaring the type also gives the
 * drivers a well-formed JS value to infer their own binding type from — which
 * matters most on SQL Server, where inference is what picks the SQL type.
 *
 * `auto` (the default) passes the value through untouched.
 */

const PARAM_TYPES = ['auto', 'string', 'number', 'integer', 'boolean', 'date', 'json', 'buffer'];

const BOOL_WORDS = new Map([
  ['true', true],
  ['false', false],
  ['1', true],
  ['0', false],
  ['yes', true],
  ['no', false],
  ['on', true],
  ['off', false],
]);

function describe(value) {
  if (value === null) return 'null';
  if (Buffer.isBuffer(value)) return 'a Buffer';
  if (value instanceof Date) return 'a Date';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  return `${typeof value} ${JSON.stringify(value)}`;
}

function fail(name, expected, value) {
  throw new ParameterError(`Parameter :${name} — expected ${expected}, got ${describe(value)}`);
}

function toString_(name, value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  // Objects would stringify to "[object Object]", which is never what anyone
  // meant to store. Use the json type for those.
  return fail(name, 'a string', value);
}

function toNumber_(name, value, integer) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'bigint') n = Number(value);
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  else return fail(name, integer ? 'an integer' : 'a number', value);

  if (!Number.isFinite(n)) return fail(name, integer ? 'an integer' : 'a number', value);
  if (integer && !Number.isInteger(n)) return fail(name, 'an integer', value);
  return n;
}

function toBoolean_(name, value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && (value === 0 || value === 1)) return value === 1;
  if (typeof value === 'string') {
    const word = BOOL_WORDS.get(value.trim().toLowerCase());
    if (word !== undefined) return word;
  }
  return fail(name, 'a boolean', value);
}

function toDate_(name, value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return fail(name, 'a valid date', value);
    return value;
  }
  if (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return fail(name, 'a date', value);
}

function toJson_(name, value) {
  if (typeof value === 'object') return value; // arrays and plain objects pass through
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return fail(name, 'valid JSON', value);
    }
  }
  return fail(name, 'an object, an array or a JSON string', value);
}

function toBuffer_(name, value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  // Binary arriving through a flow is usually base64 by the time it is a string.
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  return fail(name, 'a buffer or a base64 string', value);
}

function coerceOne(name, value, type) {
  switch (type) {
    case 'string':
      return toString_(name, value);
    case 'number':
      return toNumber_(name, value, false);
    case 'integer':
      return toNumber_(name, value, true);
    case 'boolean':
      return toBoolean_(name, value);
    case 'date':
      return toDate_(name, value);
    case 'json':
      return toJson_(name, value);
    case 'buffer':
      return toBuffer_(name, value);
    default:
      throw new ParameterError(
        `Parameter :${name} — unknown type "${type}". Expected one of: ${PARAM_TYPES.join(', ')}`,
      );
  }
}

/**
 * Checks and converts one parameter value.
 *
 * Arrays are handled element by element, so a spread parameter
 * (`IN (:...ids)`) declared as `integer` validates every id. The `json` type is
 * the exception: there an array is the value itself.
 *
 * null and undefined pass straight through — whether a missing value is an
 * error is decided later, by the compiler's undefinedAsNull setting.
 *
 * @param {string} name
 * @param {unknown} value
 * @param {string} [type]
 * @returns {unknown}
 */
function coerceParam(name, value, type) {
  if (!type || type === 'auto') return value;
  if (value === null || value === undefined) return value;

  if (Array.isArray(value) && type !== 'json') {
    return value.map((item, i) =>
      item === null || item === undefined ? item : coerceOne(`${name}[${i}]`, item, type),
    );
  }
  return coerceOne(name, value, type);
}

module.exports = { coerceParam, PARAM_TYPES };
