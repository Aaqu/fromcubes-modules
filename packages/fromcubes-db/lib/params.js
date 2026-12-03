"use strict";

const net = require("node:net");

const { ParameterError } = require("./errors");
const { resolveType } = require("./sql/types");
const { Bound } = require("./bound");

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
 *
 * A parameter can also be declared as one of the database's own column types —
 * `varchar(50)`, `numeric(10,2)`, `varchar2(50 char)`. Then the value is
 * checked against that type's category *and* its length or range, using
 * `lib/sql/types.js` for the limits. None of it ever reaches the SQL text: the
 * declaration is read here, before binding, and nowhere else.
 */

const PARAM_TYPES = ["auto", "string", "number", "integer", "boolean", "date", "json", "buffer"];

const BOOL_WORDS = new Map([
  ["true", true],
  ["false", false],
  ["1", true],
  ["0", false],
  ["yes", true],
  ["no", false],
  ["on", true],
  ["off", false],
]);

function describe(value) {
  if (value === null) return "null";
  if (Buffer.isBuffer(value)) return "a Buffer";
  if (value instanceof Date) return "a Date";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "object") return "an object";
  return `${typeof value} ${JSON.stringify(value)}`;
}

function fail(name, expected, value) {
  throw new ParameterError(`Parameter :${name} — expected ${expected}, got ${describe(value)}`);
}

function toString_(name, value) {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return String(value);
  if (value instanceof Date) return value.toISOString();
  // Objects would stringify to "[object Object]", which is never what anyone
  // meant to store. Use the json type for those.
  return fail(name, "a string", value);
}

function toNumber_(name, value, integer) {
  let n;
  if (typeof value === "number") n = value;
  else if (typeof value === "bigint") n = Number(value);
  else if (typeof value === "string" && value.trim() !== "") n = Number(value);
  else return fail(name, integer ? "an integer" : "a number", value);

  if (!Number.isFinite(n)) return fail(name, integer ? "an integer" : "a number", value);
  if (integer && !Number.isInteger(n)) return fail(name, "an integer", value);
  return n;
}

const INTEGER_TEXT = /^[-+]?\d+$/;
const DECIMAL_TEXT = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

/**
 * A double carries 15 reliable digits, and every one of these databases has a
 * type that carries more: bigint is 19, Oracle's NUMBER is 38, PostgreSQL's
 * numeric is 1000. Sending such a value through `Number` does not fail — it
 * rounds, and the row lands with a number the flow never had.
 *
 * So an exact type keeps its value in whatever form arrived without loss: a
 * BigInt stays a BigInt, and a numeric string stays a string. Every driver here
 * binds both. Values that a double does hold exactly stay plain numbers, which
 * is what nearly every flow sends and what nearly every flow expects back.
 */
function toExactInteger_(name, value) {
  // A BigInt that a double holds exactly is narrowed: nothing is lost, and a
  // flow doing arithmetic on the result should not have to think about it.
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return fail(name, "an integer", value);
    return Number.isSafeInteger(value) ? value : BigInt(value);
  }
  if (typeof value === "string" && INTEGER_TEXT.test(value.trim())) {
    const text = value.trim();
    const big = BigInt(text);
    // Below the safe ceiling a plain number is the friendlier value to hand a
    // flow, and it is exactly equal — nothing is lost by narrowing it.
    return Number.isSafeInteger(Number(big)) ? Number(big) : big;
  }
  return fail(name, "an integer", value);
}

/** The same idea for the exact decimals: text in, text out, never a double. */
function toExactDecimal_(name, value) {
  if (typeof value === "bigint") return value;
  // Text stays text. Narrowing "1.25" to a double because this one happens to
  // fit would make the rule depend on the value: the same column would keep its
  // digits for one row and lose them for the next.
  if (typeof value === "string" && DECIMAL_TEXT.test(value.trim())) return value.trim();
  return toNumber_(name, value, false);
}

/**
 * The digits of a value, without going near a double. Returns the digits left
 * and right of the point, so a precision check can be made on the text of a
 * 38-digit value that no JS number could hold.
 */
function digitsOf(value) {
  let text = typeof value === "string" ? value.trim() : String(value);
  if (!DECIMAL_TEXT.test(text)) return undefined;
  text = text.replace(/^[-+]/, "");

  // Exponent notation has to be expanded, or `1e25` looks like two digits.
  const exponent = /[eE]([-+]?\d+)/.exec(text);
  let shift = 0;
  if (exponent) {
    shift = Number(exponent[1]);
    text = text.slice(0, exponent.index);
  }
  let [whole = "", fraction = ""] = text.split(".");
  if (shift > 0) {
    const moved = Math.min(shift, fraction.length);
    whole += fraction.slice(0, moved) + "0".repeat(shift - moved);
    fraction = fraction.slice(moved);
  } else if (shift < 0) {
    const moved = Math.min(-shift, whole.length);
    fraction = whole.slice(whole.length - moved) + fraction;
    whole = whole.slice(0, whole.length - moved);
    if (moved < -shift) fraction = "0".repeat(-shift - moved) + fraction;
  }

  whole = whole.replace(/^0+/, "");
  fraction = fraction.replace(/0+$/, "");
  return { whole, fraction };
}

function toBoolean_(name, value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && (value === 0 || value === 1)) return value === 1;
  if (typeof value === "string") {
    const word = BOOL_WORDS.get(value.trim().toLowerCase());
    if (word !== undefined) return word;
  }
  return fail(name, "a boolean", value);
}

function toDate_(name, value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return fail(name, "a valid date", value);
    return value;
  }
  if (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) {
    const date = new Date(typeof value === "string" ? parseUtc(value) : value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return fail(name, "a date", value);
}

/**
 * A date and time written without a zone means that wall clock in UTC — the
 * zone every adapter writes in — not in whatever zone Node-RED happens to run
 * in, which is how JavaScript reads it. "2026-11-28 10:20" is stored as 10:20.
 */
function parseUtc(text) {
  const trimmed = text.trim();
  const naive = /^[+-]?\d{4,6}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/i.test(trimmed);
  return Date.parse(naive ? `${trimmed.replace(/\s+/, "T")}Z` : trimmed);
}

function toJson_(name, value) {
  if (typeof value === "object") return value; // arrays and plain objects pass through
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return fail(name, "valid JSON", value);
    }
  }
  return fail(name, "an object, an array or a JSON string", value);
}

function toBuffer_(name, value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  // Binary arriving through a flow is usually base64 by the time it is a string.
  if (typeof value === "string") return Buffer.from(value, "base64");
  return fail(name, "a buffer or a base64 string", value);
}

function coerceOne(name, value, type) {
  switch (type) {
    case "string":
      return toString_(name, value);
    case "number":
      return toNumber_(name, value, false);
    case "integer":
      return toNumber_(name, value, true);
    case "boolean":
      return toBoolean_(name, value);
    case "date":
      return toDate_(name, value);
    case "json":
      return toJson_(name, value);
    case "buffer":
      return toBuffer_(name, value);
    default:
      throw new ParameterError(
        `Parameter :${name} — unknown type "${type}". Expected one of: ${PARAM_TYPES.join(", ")}`,
      );
  }
}

/**
 * Splits `varchar(50)`, `numeric(10,2)`, `varchar2(50 char)`, `varchar(max)`
 * or `int unsigned` into its parts. Purely textual — it neither knows nor
 * cares whether the type exists.
 *
 * @param {string} spec
 * @returns {{name: string, length?: number, precision?: number, scale?: number,
 *            charSemantics?: 'char'|'byte', unsigned: boolean, isMax: boolean}}
 */
function readTypeSpec(spec) {
  const raw = String(spec).trim();
  const open = raw.indexOf("(");

  let head = raw;
  let args = "";
  let tail = "";
  if (open !== -1) {
    const close = matchingBracket(raw, open);
    if (close === -1) throw new ParameterError(`Type "${raw}" is missing its closing bracket`);
    head = raw.slice(0, open);
    args = raw.slice(open + 1, close).trim();
    tail = raw.slice(close + 1);
  }

  const modifier = /\s+(unsigned|signed)\s*$/i;
  let unsigned = /unsigned/i.test(tail);
  const headModifier = modifier.exec(head);
  if (headModifier) {
    unsigned = unsigned || headModifier[1].toLowerCase() === "unsigned";
    head = head.slice(0, headModifier.index);
  }

  const parsed = { name: head.trim().toLowerCase().replace(/\s+/g, " "), unsigned, isMax: false };
  if (args === "") return parsed;

  if (/^max$/i.test(args)) {
    parsed.isMax = true;
    return parsed;
  }

  // What is inside the brackets, as written. A type whose argument is itself a
  // type or a list — ClickHouse's Array(Int32), Enum8('a' = 1),
  // DateTime64(3, 'UTC') — takes it as it is (`args: "type"`); for any other
  // type the reason it is not a size is reported by checkDeclaration.
  parsed.inner = args;

  const parts = args.split(",").map((part) => part.trim());
  if (parts.length > 2) {
    parsed.problem = `Type "${raw}" takes at most two arguments`;
    return parsed;
  }

  // Oracle writes the length semantics inside the brackets: VARCHAR2(50 CHAR),
  // and leaves a vector's dimension open with a star: VECTOR(*, FLOAT32).
  const first = /^(?:(-?\d+)(?:\s+(char|byte))?|\*)$/i.exec(parts[0]);
  if (!first) {
    parsed.problem = `Type "${raw}" has a length that is not a number`;
    return parsed;
  }
  if (first[1] !== undefined) {
    parsed.length = Number(first[1]);
    parsed.precision = parsed.length;
  }
  if (first[2]) parsed.charSemantics = first[2].toLowerCase();

  if (parts.length === 2) {
    // A word in second place is a storage format — VECTOR(3, FLOAT32) — not a
    // scale. Whether the type takes one is checkDeclaration's question.
    if (/^[a-z][a-z0-9_]*$/i.test(parts[1])) parsed.format = parts[1].toLowerCase();
    else if (!/^-?\d+$/.test(parts[1])) {
      parsed.problem = `Type "${raw}" has a scale that is not a number`;
      return parsed;
    } else parsed.scale = Number(parts[1]);
  }
  return parsed;
}

/** Reads a declaration such as `varchar(50)`; throws on one that is not a size where a size belongs. */
function parseTypeSpec(spec) {
  const parsed = readTypeSpec(spec);
  if (parsed.problem) throw new ParameterError(parsed.problem);
  return parsed;
}

/** Index of the bracket closing the one at `open`, skipping nested ones and quoted text; -1 if none. */
function matchingBracket(text, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

/** How long the value is, in whatever unit the type counts. */
function measure(value, unit) {
  if (Buffer.isBuffer(value)) return value.length;
  const text = String(value);
  if (unit === "bytes") return Buffer.byteLength(text, "utf8");
  if (unit === "utf16units") return text.length; // what nchar/nvarchar count

  // Code points, counted without materialising them: `[...text]` builds an
  // array as long as the string, and these columns run to megabytes.
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) i++;
    count++;
  }
  return count;
}

const UNIT_NAMES = { bytes: "bytes", utf16units: "byte-pairs", chars: "characters", elements: "elements" };

/**
 * What the declaration itself is allowed to say. A type that takes no argument
 * must reject one outright: `text(10)` is a syntax error on PostgreSQL, and
 * `sysname(10)` silently narrowed the type before this check existed.
 */
function checkDeclaration(name, type, declared) {
  const { spec } = type;

  // A type or a list in the brackets is the server's to read, not a size.
  if (spec.args === "type") return;
  if (declared.problem) throw new ParameterError(`Parameter :${name} — ${declared.problem}`);

  if (declared.format !== undefined && !(spec.formats || []).includes(declared.format)) {
    throw new ParameterError(
      spec.formats
        ? `Parameter :${name} — ${type.name} stores ${spec.formats.join(", ")}, not ${declared.format}`
        : `Parameter :${name} — ${type.name} takes no storage format`,
    );
  }

  if (declared.isMax) {
    if (!spec.allowsMax) throw new ParameterError(`Parameter :${name} — ${type.name} has no (max) form`);
    return;
  }
  // MySQL still parses `int(11)`. The number is a display width with no effect
  // on what the column holds, so it is accepted and ignored rather than read as
  // a length that would narrow the type.
  if (spec.displayWidth && declared.scale === undefined) return;
  if (spec.args === "none" && (declared.length !== undefined || declared.scale !== undefined)) {
    throw new ParameterError(`Parameter :${name} — ${type.name} takes no argument`);
  }
  if (declared.length === undefined) return;

  if (spec.args === "length") {
    if (spec.maxLength !== undefined && declared.length > spec.maxLength) {
      throw new ParameterError(
        `Parameter :${name} — ${type.name}(${declared.length}) exceeds the maximum of ${spec.maxLength}`,
      );
    }
    if (declared.length < (spec.minLength === undefined ? 0 : spec.minLength)) {
      throw new ParameterError(`Parameter :${name} — ${type.name}(${declared.length}) is not a usable length`);
    }
    return;
  }

  // args === 'precision'
  const { precision, scale } = declared;
  if (spec.maxPrecision !== undefined && precision > spec.maxPrecision) {
    throw new ParameterError(`Parameter :${name} — ${type.name} allows a precision of at most ${spec.maxPrecision}`);
  }
  // Firebird's DECFLOAT takes 16 or 34 and nothing in between.
  if (spec.precisions && !spec.precisions.includes(precision)) {
    throw new ParameterError(`Parameter :${name} — ${type.name} takes a precision of ${spec.precisions.join(" or ")}`);
  }
  // A fractional-second precision of 0 is legal — `datetime(0)` is a datetime
  // with whole seconds. A numeric precision of 0 is not.
  const floor = spec.minPrecision === undefined ? (spec.category === "number" ? 1 : 0) : spec.minPrecision;
  if (precision < floor) {
    throw new ParameterError(`Parameter :${name} — ${type.name} allows a precision of at least ${floor}`);
  }
  if (scale === undefined) return;
  if (spec.maxScale !== undefined && scale > spec.maxScale) {
    throw new ParameterError(`Parameter :${name} — ${type.name} allows a scale of at most ${spec.maxScale}`);
  }
  if (spec.minScale !== undefined && scale < spec.minScale) {
    throw new ParameterError(`Parameter :${name} — ${type.name} allows a scale of at least ${spec.minScale}`);
  }
  // Everywhere but Oracle the scale may not exceed the precision: decimal(10,12)
  // is a declaration error, not a value that happens to have no room left.
  if (spec.scaleAtMostPrecision && scale > precision) {
    throw new ParameterError(
      `Parameter :${name} — ${type.name}(${precision},${scale}) needs a scale of at most ${precision}`,
    );
  }
}

function checkLength(name, value, type, declared) {
  const { spec } = type;
  // (max) is the whole point of (max): 2 GB, not the 8000 a declared n may ask.
  if (declared.isMax) return;
  // Two different limits share one field name today. A declared length is the
  // user's; `maxLength` on a type that takes no argument — uuid, sysname — is
  // the type's own. A type that takes a length but was written without one
  // (bare `varchar` on PostgreSQL) is unlimited, and `defaultLength` covers the
  // types where the bare form means something narrower (`char` is `char(1)`).
  let limit = declared.length;
  if (limit === undefined) {
    // Written without a length, a type falls back to its own ceiling — TINYTEXT
    // is 255 characters whether or not anyone said so. Two exceptions carry a
    // field each: `char` means `char(1)`, and a bare PostgreSQL `varchar` is
    // unlimited rather than the 10 MB a declared one may ask for.
    limit = spec.unboundedWhenBare ? undefined : spec.defaultLength;
    if (limit === undefined && !spec.unboundedWhenBare) limit = spec.maxLength;
  }
  if (limit === undefined) return;

  const unit = declared.charSemantics
    ? declared.charSemantics === "char"
      ? "chars"
      : "bytes"
    : spec.lengthIn || "chars";

  const actual = measure(value, unit);
  const shown = declared.length === undefined ? type.name : `${type.name}(${limit})`;

  if (spec.exactLength && actual !== limit) {
    throw new ParameterError(`Parameter :${name} — ${shown} needs exactly ${limit} ${UNIT_NAMES[unit]}, got ${actual}`);
  }
  if (actual > limit) {
    throw new ParameterError(
      `Parameter :${name} — expected at most ${limit} ${UNIT_NAMES[unit]} for ${shown}, got ${actual}`,
    );
  }
}

function checkIntegerRange(name, value, type, declared) {
  const unsignedWanted = declared.unsigned && type.spec.unsignedMax !== undefined;
  const min = unsignedWanted ? type.spec.unsignedMin : type.spec.min;
  const max = unsignedWanted ? type.spec.unsignedMax : type.spec.max;
  if (min === undefined || max === undefined) return;

  // Always in BigInt. The double comparison this replaced could not tell
  // 2^63-1 from 2^63, so it waved through the one value it existed to catch.
  const exact = typeof value === "bigint" ? value : BigInt(value);
  if ((exact < min || exact > max) && !(type.spec.alsoAllowed || []).some((allowed) => allowed === exact)) {
    throw new ParameterError(`Parameter :${name} — ${value} is outside ${type.name} (${min} to ${max})`);
  }
}

/** The magnitude bound of an approximate type: real overflows where float does not. */
function checkMagnitude(name, value, type) {
  const { maxAbs } = type.spec;
  if (maxAbs === undefined) return;
  const size = Math.abs(typeof value === "number" ? value : Number(value));
  // Oracle's NUMBER stops *below* 1.0e126, so the bound is exclusive there.
  if (type.spec.magnitudeExclusive ? size >= maxAbs : size > maxAbs) {
    throw new ParameterError(`Parameter :${name} — ${value} is larger than ${type.name} can hold (${maxAbs})`);
  }
}

/**
 * How many digits the value needs, against how many the declaration left it.
 * Counted on the text, because the values this exists for — 38 digits on
 * Oracle, 65 on MySQL — are exactly the ones a double cannot carry.
 */
function checkDigits(name, value, type, declared) {
  // Written without one, decimal on SQL Server means decimal(18,0) — a default
  // that decides whether a 19-digit value fits.
  const precision = declared.precision === undefined ? type.spec.defaultPrecision : declared.precision;
  const scale = declared.precision === undefined ? type.spec.defaultScale : declared.scale;
  if (precision === undefined) return;
  declared = { ...declared, precision, scale };
  // FLOAT(p) counts binary digits of mantissa on SQL Server and Oracle. Reading
  // it as a decimal budget made float(1) reject 123.5.
  if (type.spec.precisionIn === "binary") return;

  const digits = digitsOf(value);
  if (!digits) return;
  const room = declared.precision - (declared.scale || 0);

  // Oracle allows a scale larger than the precision, and then the column holds
  // nothing but fractions: NUMBER(38,127) tops out at 10^-89, so the question
  // is how far below the point the first digit is, not how many sit above it.
  if (room <= 0) {
    const leadingZeros = digits.fraction.length - digits.fraction.replace(/^0+/, "").length;
    if (digits.whole !== "" || (digits.fraction !== "" && leadingZeros < -room)) {
      throw new ParameterError(
        `Parameter :${name} — ${value} is larger than ${type.name}(${declared.precision},${declared.scale}) holds (10^${room})`,
      );
    }
    return;
  }
  if (digits.whole.length > room) {
    const shown = `${type.name}(${declared.precision}${declared.scale === undefined ? "" : `,${declared.scale}`})`;
    throw new ParameterError(
      `Parameter :${name} — ${value} needs ${digits.whole.length} digits before the point, ${shown} allows ${room}`,
    );
  }
}

/** TIME on MySQL runs to ±838 hours, which no pattern can express. */
function checkDuration(name, value, type) {
  const { maxSeconds } = type.spec;
  if (maxSeconds === undefined) return;
  const parts = /^([-+]?)(\d{1,3}):([0-5]\d):([0-5]\d)/.exec(String(value).trim());
  if (!parts) return;
  const seconds = Number(parts[2]) * 3600 + Number(parts[3]) * 60 + Number(parts[4]);
  if (seconds > maxSeconds) {
    throw new ParameterError(`Parameter :${name} — ${value} is outside ${type.name} (±${maxSeconds} seconds)`);
  }
}

function checkDateRange(name, value, type, declared = {}) {
  const { minDate, maxDate } = type.spec;
  const sent = value.getTime();
  let at = sent;
  // MySQL rounds a fraction the column has no room for: 03:14:07.999 into a
  // TIMESTAMP(0) is 03:14:08 — past the end of the range — so the check has to
  // see the value the server will store, not the one that was sent.
  if (type.spec.roundsFraction) {
    const digits = declared.precision === undefined ? type.spec.defaultPrecision || 0 : declared.precision;
    if (digits < 3) {
      const step = 10 ** (3 - digits);
      at = Math.round(at / step) * step;
    }
  }
  if ((minDate !== undefined && at < Date.parse(minDate)) || (maxDate !== undefined && at > Date.parse(maxDate))) {
    throw new ParameterError(
      `Parameter :${name} — ${value.toISOString()}${at === sent ? "" : ` (stored rounded as ${new Date(at).toISOString()})`}` +
        ` is outside ${type.name} (${minDate || "any"} to ${maxDate || "any"})`,
    );
  }
}

/** A text shape: a uuid, a MAC address, a bit string, a time of day. */
function checkPattern(name, value, type) {
  const { pattern, patternName } = type.spec;
  if (!pattern) return;
  // MySQL and MariaDB read a BIT column's value as a number as readily as a
  // string, so there the digits are checked against the width instead.
  if (type.spec.allowsNumber && typeof value === "number") {
    // A BIT(3) column holds 0 through 7, whichever way the value was written.
    const width = type.declaredLength === undefined ? type.spec.defaultLength : type.declaredLength;
    if (width !== undefined && (value < 0 || value > 2 ** width - 1)) {
      throw new ParameterError(`Parameter :${name} — ${value} does not fit ${type.name}(${width})`);
    }
    return;
  }
  // Elsewhere a shape is a property of text: `101` for a bit(3) column looks
  // right only because JS will print it that way; the flow meant a number.
  if (typeof value !== "string") {
    throw new ParameterError(
      `Parameter :${name} — expected ${patternName || type.name} as text, got ${describe(value)}`,
    );
  }
  const text = value.trim();
  if (!pattern.test(normaliseFor(type, text))) {
    throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} is not ${patternName || type.name}`);
  }
}

/** NaN and the infinities are values numeric and the floats genuinely hold. */
function isSpecial(spec, value) {
  return typeof value === "string" && Boolean(spec.special) && spec.special.includes(value.trim());
}

/** uuid is written five different ways; all of them are the same 32 hex digits. */
function normaliseFor(type, text) {
  // MariaDB takes the hyphens anywhere or nowhere but rejects the braces that
  // PostgreSQL accepts, so the two spellings are not one rule.
  if (type.spec.normalise === "hyphens") return text.trim().replace(/-/g, "");
  if (type.spec.normalise !== "uuid") return text;
  return text
    .trim()
    .replace(/^urn:uuid:/i, "")
    .replace(/^\{(.*)\}$/, "$1")
    .replace(/-/g, "");
}

/**
 * Compares two decimals written as text, without a double in the way. Returns
 * -1, 0 or 1. Used for the money bounds, which are exactly the numbers a double
 * cannot hold: PostgreSQL's is 92233720368547758.07.
 */
function decimalCompare(a, b) {
  const left = digitsOf(a);
  const right = digitsOf(b);
  if (!left || !right) return 0;
  const negative = (text) => String(text).trim().startsWith("-");
  const sign = (text, digits) => (digits.whole === "" && digits.fraction === "" ? 0 : negative(text) ? -1 : 1);
  const signA = sign(a, left);
  const signB = sign(b, right);
  if (signA !== signB) return signA < signB ? -1 : 1;

  const width = Math.max(left.fraction.length, right.fraction.length);
  const scaled = (d) => BigInt((d.whole || "0") + d.fraction.padEnd(width, "0"));
  const magnitude = scaled(left) === scaled(right) ? 0 : scaled(left) < scaled(right) ? -1 : 1;
  return signA < 0 ? -magnitude : magnitude;
}

const CURRENCY = /^\s*[-+]?\s*[^\d\s.,+-]?\s*|[^\d]*$/g;

/**
 * The checks that need code rather than a regular expression. An address is the
 * clearest case: no pattern rejects 999.1.1.1, and `node:net` already knows.
 */
function checkSyntax(name, value, type) {
  const { check } = type.spec;
  const text = typeof value === "string" ? value.trim() : String(value);

  if (check === "ipv4" || check === "ipv6") {
    const ok = check === "ipv4" ? net.isIPv4(text) : net.isIPv6(text);
    if (!ok) throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} is not an ${check} address`);
    return;
  }

  if (check === "inet" || check === "cidr") {
    const slash = text.indexOf("/");
    const address = slash === -1 ? text : text.slice(0, slash);
    const family = net.isIP(address);
    if (family === 0) {
      throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} is not an IP address`);
    }
    if (slash === -1) {
      // cidr always carries a netmask; inet without one means a single host.
      if (check === "cidr") return;
      return;
    }
    const bits = text.slice(slash + 1);
    const width = family === 4 ? 32 : 128;
    if (!/^\d+$/.test(bits) || Number(bits) > width) {
      throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} has a netmask outside 0 to ${width}`);
    }
    // "It is an error to specify a network address that has bits set to the
    // right of the specified netmask" — which is the whole difference between
    // cidr and inet, so it is the one rule worth the arithmetic.
    if (check === "cidr" && hostBitsSet(address, Number(bits), family)) {
      throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} has bits set to the right of its netmask`);
    }
    return;
  }

  if (check === "money") {
    const cleaned = text.replace(CURRENCY, "").replace(/,/g, "");
    const signed = /^\s*-/.test(text) ? `-${cleaned}` : cleaned;
    if (!DECIMAL_TEXT.test(signed) || cleaned === "") {
      throw new ParameterError(`Parameter :${name} — ${JSON.stringify(text)} is not an amount`);
    }
    const { min, max } = type.spec;
    if (
      (min !== undefined && decimalCompare(signed, min) < 0) ||
      (max !== undefined && decimalCompare(signed, max) > 0)
    ) {
      throw new ParameterError(`Parameter :${name} — ${text} is outside ${type.name} (${min} to ${max})`);
    }
  }
}

function hostBitsSet(address, prefix, family) {
  const bytes =
    family === 4 ? address.split(".").map(Number) : expandIpv6(address).flatMap((group) => [group >> 8, group & 0xff]);
  for (let i = 0; i < bytes.length; i++) {
    const kept = Math.min(8, Math.max(0, prefix - i * 8));
    if (bytes[i] & (0xff >> kept)) return true;
  }
  return false;
}

function expandIpv6(address) {
  const [head, tail = ""] = address.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const middle = new Array(8 - left.length - right.length).fill("0");
  return [...left, ...(address.includes("::") ? middle : []), ...right].map((g) => parseInt(g || "0", 16));
}

/**
 * Checks one value against a column type of the database it is bound for and
 * returns it in the form the driver should receive.
 *
 * Which checks run is decided by the fields the type carries, not by its
 * category: category says what the value must be in JS, and a `bit` string or
 * an `inet` needs a length or a shape while being neither of those things.
 */
function coerceNative(name, value, type, declared) {
  const { spec } = type;
  checkDeclaration(name, type, declared);
  if (spec.joinsArrays) return joinMembers(name, value, type);

  const coerced = coerceForCategory(name, value, spec);

  if (spec.category === "integer") checkIntegerRange(name, coerced, type, declared);
  if (spec.category === "number" && !isSpecial(spec, coerced)) {
    checkMagnitude(name, coerced, type);
    checkDigits(name, coerced, type, declared);
  }
  if (spec.category === "date") {
    // Text kept for its precision still names a point in time that has to fit.
    const at = coerced instanceof Date ? coerced : new Date(parseUtc(coerced));
    if (!Number.isNaN(at.getTime())) checkDateRange(name, at, type, declared);
  }
  if (spec.category === "vector") checkVector(name, coerced, type, declared);
  if (spec.maxSeconds !== undefined) checkDuration(name, coerced, type);
  // A length, never a precision: `time(6)` says six fractional digits, and
  // reading that as six characters rejected every clock string there is.
  if (
    spec.category !== "vector" &&
    (spec.args === "length" || spec.category === "string" || spec.category === "binary")
  ) {
    checkLength(name, coerced, type, declared);
  }
  checkPattern(name, coerced, { ...type, declaredLength: declared.length });
  if (spec.check) checkSyntax(name, coerced, type);
  return coerced;
}

/**
 * A SET value is one comma-separated string, so an array is the value rather
 * than a spread list — the same exception the json types make.
 */
function joinMembers(name, value, type) {
  const { joinsArrays, maxMembers, maxLength, lengthIn } = type.spec;
  const members = Array.isArray(value) ? value : String(toString_(name, value)).split(joinsArrays);

  if (maxMembers !== undefined && members.length > maxMembers) {
    throw new ParameterError(
      `Parameter :${name} — ${type.name} holds at most ${maxMembers} members, got ${members.length}`,
    );
  }
  for (const [index, member] of members.entries()) {
    if (typeof member !== "string") fail(`${name}[${index}]`, "a string", member);
    if (Array.isArray(value) && member.includes(joinsArrays)) {
      throw new ParameterError(
        `Parameter :${name} — a ${type.name} member may not contain ${JSON.stringify(joinsArrays)}`,
      );
    }
    // The 255 is per member, not for the joined value.
    if (maxLength !== undefined && measure(member, lengthIn || "chars") > maxLength) {
      throw new ParameterError(
        `Parameter :${name} — a ${type.name} member holds at most ${maxLength} ${UNIT_NAMES[lengthIn || "chars"]}`,
      );
    }
  }
  return members.join(joinsArrays);
}

/**
 * A timestamp written with an offset other than UTC. On the types that store
 * the offset (SQL Server's datetimeoffset, Oracle's TIMESTAMP WITH TIME ZONE)
 * a Date would keep the instant and lose the offset, so the text is kept.
 */
function carriesOffset(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return /[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*[+-]\d{2}(?::?\d{2})?$/.test(text) && !Number.isNaN(parseUtc(text));
}

/** A vector is a list of numbers: an array, or the JSON text of one. */
function toVector_(name, value) {
  let list = value;
  if (typeof value === "string") {
    try {
      list = JSON.parse(value);
    } catch {
      return fail(name, "a vector — an array of numbers", value);
    }
  }
  if (ArrayBuffer.isView(list) && !(list instanceof DataView) && !Buffer.isBuffer(list)) list = Array.from(list);
  if (!Array.isArray(list)) return fail(name, "a vector — an array of numbers", value);
  if (list.length === 0) throw new ParameterError(`Parameter :${name} — a vector needs at least one number, got []`);
  // A copy: the array belongs to the message, which other nodes may still read.
  return list.map((n, i) => {
    const number = typeof n === "string" && n.trim() !== "" ? Number(n) : n;
    if (typeof number !== "number" || !Number.isFinite(number)) {
      throw new ParameterError(
        `Parameter :${name}[${i}] — expected a finite number, got ${typeof n === "number" ? String(n) : describe(n)}`,
      );
    }
    return number;
  });
}

/** A declared vector(n) holds exactly n numbers; an undeclared one up to the type's ceiling. */
function checkVector(name, list, type, declared) {
  const { spec } = type;
  if (declared.length !== undefined && list.length !== declared.length) {
    throw new ParameterError(
      `Parameter :${name} — ${type.name}(${declared.length}) needs exactly ${declared.length} numbers, got ${list.length}`,
    );
  }
  if (spec.maxLength !== undefined && list.length > spec.maxLength) {
    throw new ParameterError(
      `Parameter :${name} — ${type.name} holds at most ${spec.maxLength} dimensions, got ${list.length}`,
    );
  }
  if (spec.maxAbs !== undefined) {
    for (const n of list) {
      if (Math.abs(n) > spec.maxAbs) {
        throw new ParameterError(`Parameter :${name} — ${n} is larger than a ${type.name} element can hold`);
      }
    }
  }
}

function carriesSubMilliseconds(value) {
  if (typeof value !== "string") return false;
  const fraction = /\.(\d+)/.exec(value.trim());
  return Boolean(fraction) && fraction[1].length > 3 && !Number.isNaN(parseUtc(value));
}

function coerceForCategory(name, value, spec) {
  switch (spec.category) {
    // Passed on as it arrived: a bit string, an interval literal, a geometry.
    // A pattern still gets to see it, which is what makes the difference
    // between "we do not check this" and "we do not convert this".
    case "other":
    case "literal":
      return typeof value === "string" ? value.trim() : value;
    // Every integer column on every one of these products is at least 16 bits
    // and at most 64, and the 64-bit ones do not fit a double — so the exact
    // path is the only correct one here, not an option a type opts into.
    case "integer":
      return toExactInteger_(name, value);
    // Approximate types are doubles by definition, so there is nothing to keep;
    // the exact ones — numeric, decimal, Oracle's NUMBER — keep their text.
    case "number":
      // Only as text. `Number('1e309')` is Infinity too, but that one is an
      // overflow the flow did not intend, not the documented spelling.
      if (typeof value === "string" && spec.special && spec.special.includes(value.trim())) return value.trim();
      return spec.exact ? toExactDecimal_(name, value) : coerceOne(name, value, "number");
    case "binary":
      return coerceOne(name, value, "buffer");
    // A JS Date carries milliseconds. Handing one to a TIMESTAMP(9) column
    // would drop the six digits the flow asked the column to keep, silently, so
    // a timestamp written with more precision than a Date holds stays text.
    case "date":
      return spec.keepsText && (carriesSubMilliseconds(value) || (spec.keepsOffset && carriesOffset(value)))
        ? value.trim()
        : coerceOne(name, value, "date");
    case "vector":
      return toVector_(name, value);
    default:
      return coerceOne(name, value, spec.category);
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
 * With `database` given, `type` may also be one of that database's own column
 * types. Without it only the eight names in PARAM_TYPES are understood, which
 * is what keeps this callable — and unchanged — from anywhere that has no
 * connection to hand.
 *
 * @param {string} name
 * @param {unknown} value
 * @param {string} [type]
 * @param {string} [database] product or engine id, e.g. 'mariadb'
 * @returns {unknown}
 */
function coerceParam(name, value, type, database) {
  if (!type || type === "auto") return value;
  if (value === null || value === undefined) return value;

  // A column type wins over a plain JS one where both spellings exist: on
  // PostgreSQL `integer` then also checks the range, which the JS check never
  // could. Names the database does not have — 'string', 'buffer' — fall back.
  const native = database ? findNative(type, database, name) : undefined;
  const isJson = native ? isWholeArray(native.type.spec) : type === "json";

  if (Array.isArray(value) && !isJson) {
    return value.map((item, i) =>
      item === null || item === undefined ? item : coerceScalar(`${name}[${i}]`, item, type, native, database),
    );
  }
  return coerceScalar(name, value, type, native, database);
}

/** Types whose value is itself an array: json, MySQL's SET, a vector. */
function isWholeArray(spec) {
  return spec.category === "json" || spec.category === "vector" || Boolean(spec.joinsArrays || spec.wholeValue);
}

/**
 * What the query node binds: the checked value of `coerceParam`, and — when the
 * declared type is one of the database's own — wrapped in a `Bound` that
 * carries that type to the adapter. The adapter then binds it as that type
 * instead of guessing from the JS value: a Date as datetime2 rather than
 * SQL Server's legacy datetime, json as JSON rather than a PostgreSQL array, a
 * vector as a vector. The type still never reaches the SQL text.
 *
 * null is wrapped as well: a typed NULL is what SQL Server needs to put a
 * NULL into a varbinary column.
 *
 * @param {string} name
 * @param {unknown} value
 * @param {string} [type]
 * @param {string} [database]
 */
function bindParam(name, value, type, database) {
  const coerced = coerceParam(name, value, type, database);
  if (!database || !type || type === "auto") return coerced;
  const native = findNative(type, database, name);
  if (!native) return coerced;
  const wrap = (v) => new Bound(v, native.type.name, native.type.spec, native.declared);
  if (Array.isArray(coerced) && !isWholeArray(native.type.spec)) {
    return coerced.map((item) => (item === undefined ? item : wrap(item)));
  }
  return coerced === undefined ? coerced : wrap(coerced);
}

function findNative(spec, database, name) {
  if (name !== undefined) {
    // The declaration's own problems (a missing bracket) are phrased without
    // a parameter; with one to hand, the flow is told which row to fix.
    try {
      return findNative(spec, database);
    } catch (err) {
      if (err instanceof ParameterError && !err.message.startsWith("Parameter :")) {
        throw new ParameterError(`Parameter :${name} — ${err.message}`, { dialect: database });
      }
      throw err;
    }
  }
  // Lenient here: whether the brackets must hold a size is the type's question.
  const declared = readTypeSpec(spec);
  const type = resolveType(database, declared.name);
  if (!type) return undefined;
  // Nullable(Int32) and LowCardinality(String) hold what the inner type holds.
  if (type.spec.wraps && declared.inner) return findNative(declared.inner, database) || { type, declared };
  // A type or a list in the brackets — Decimal32(4) is a scale, not a precision
  // — says nothing this check reads as a size.
  if (type.spec.args === "type") return { type, declared: { name: declared.name, unsigned: false, isMax: false } };
  return { type, declared };
}

function coerceScalar(name, value, spec, native, database) {
  if (native) return coerceNative(name, value, native.type, native.declared);
  if (database && !PARAM_TYPES.includes(spec)) {
    throw new ParameterError(`Parameter :${name} — ${database} has no type "${spec}"`);
  }
  return coerceOne(name, value, spec);
}

module.exports = { coerceParam, bindParam, findNative, parseTypeSpec, parseUtc, PARAM_TYPES };
