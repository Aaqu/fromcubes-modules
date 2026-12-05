"use strict";

const {
  ConnectionError,
  QueryError,
  TimeoutError,
  NotNullViolationError,
  CheckViolationError,
  ParameterError,
} = require("../errors");

const { Bound } = require("../bound");
const { utcWallClock } = require("./time");
const { exactNumber, column } = require("./read");
const { parseSql } = require("../sql/parse");

const DIALECT = "clickhouse";

// ClickHouse error codes (`err.code`, a numeric string), from
// https://github.com/ClickHouse/ClickHouse/blob/master/src/Common/ErrorCodes.cpp
const ERROR_CODES = {
  469: CheckViolationError, // VIOLATED_CONSTRAINT — a table CONSTRAINT … CHECK
  159: TimeoutError, // TIMEOUT_EXCEEDED — max_execution_time
};
const CONNECTION_ERROR_CODES = new Set([
  "516", // AUTHENTICATION_FAILED
  "192", // UNKNOWN_USER
  "194", // REQUIRED_PASSWORD
  "81", // UNKNOWN_DATABASE
  "210", // NETWORK_ERROR
  "209", // SOCKET_TIMEOUT
  "497", // ACCESS_DENIED
]);
const CONNECTION_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET", "EPIPE"]);

/**
 * Settings every session runs with. Each one closes a gap where the server's
 * default would hand a flow something other than what was sent or stored:
 *
 * - session_timezone UTC: a DateTime column without a zone, and naive text,
 *   mean UTC wall clock — as on every other product.
 * - input_format_null_as_default 0: NULL into a column that is not Nullable is
 *   refused; the default silently stores 0 or '' instead (measured).
 * - output_format_json_quote_*: 64-bit and wider integers, decimals and
 *   nan/inf arrive as text, not as JSON numbers a double would round.
 * - date_time_output_format iso: DateTime as `…Z` in UTC whatever the column's
 *   own zone, so it is one instant, not a wall clock in some zone.
 * - async_insert 0: an INSERT is written when the node reports it, and its
 *   error is the statement's, not a batch's.
 * - mutations_sync 1: ALTER … UPDATE/DELETE has finished when it returns.
 */
const SESSION_SETTINGS = {
  session_timezone: "UTC",
  input_format_null_as_default: 0,
  output_format_json_quote_64bit_integers: 1,
  output_format_json_quote_decimals: 1,
  output_format_json_quote_denormals: 1,
  date_time_output_format: "iso",
  // Text into DateTime read as ISO 8601 — `T`, fractions, `Z`, offsets —
  // on every version; the basic format of older servers refuses `.000` (26.3).
  date_time_input_format: "best_effort",
  // Decimal(12,2) 1.10 as "1.10", not "1.1": the scale the column has.
  output_format_decimal_trailing_zeros: 1,
  async_insert: 0,
  mutations_sync: "1",
};

// Statements that answer with rows — decided from the SQL text, never a value.
const RETURNS_ROWS = /^(?:\(|WITH|SELECT|SHOW|DESC|DESCRIBE|EXISTS|EXPLAIN|VALUES)\b/i;
const INSERTS = /^INSERT\b/i;

/** The statement with leading comments and whitespace removed, for the two checks above. */
function head(text) {
  let s = text;
  for (;;) {
    const t = s.replace(/^\s+/, "");
    if (t.startsWith("--") || t.startsWith("#")) {
      const nl = t.indexOf("\n");
      s = nl === -1 ? "" : t.slice(nl + 1);
    } else if (t.startsWith("/*")) {
      const end = t.indexOf("*/");
      s = end === -1 ? "" : t.slice(end + 2);
    } else return t;
  }
}

/** A ClickHouse literal for a value inside an array, tuple or map. */
function literal(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (value === Infinity) return "inf";
    if (value === -Infinity) return "-inf";
    return String(value);
  }
  if (typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(literal).join(",")}]`;
  if (typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return `{${Object.entries(value)
      .map(([k, v]) => `${literal(k)}:${literal(v)}`)
      .join(",")}}`;
  }
  const text = scalarText(value);
  return `'${text.replace(/[\\'\n\r\t\0]/g, (c) => ({ "\\": "\\\\", "'": "\\'", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0" })[c])}'`;
}

/** Text for one scalar. A parameter is always `Nullable(String)`; the server converts. */
function scalarText(value) {
  if (value instanceof Date) return utcWallClock(value);
  if (Buffer.isBuffer(value)) {
    // Parameters travel in the URL as UTF-8: bytes that are not UTF-8 cannot
    // arrive as they were. Refused rather than replaced with U+FFFD.
    const text = value.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(value)) {
      throw new ParameterError(
        "ClickHouse takes parameters as UTF-8 text, and these bytes are not UTF-8 — send them as hex and write unhex(:name) in the SQL",
        { dialect: DIALECT },
      );
    }
    return text;
  }
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return literal(value);
  return String(value);
}

/**
 * What goes into query_params. Every placeholder is `{pN:Nullable(String)}`
 * (lib/sql/compile.js) — fixed text that depends on the SQL alone — so every
 * value is text here, and ClickHouse converts it to the column's type. A
 * Tuple takes `(…)`, everything else composite its literal.
 */
function toClickHouse(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Bound) {
    const v = value.value;
    if (v === null || v === undefined) return null;
    if (value.spec.category === "json" && typeof v !== "string") return JSON.stringify(v);
    if (value.spec.tuple && Array.isArray(v)) return `(${v.map(literal).join(",")})`;
    return toClickHouse(v);
  }
  if (Array.isArray(value) || (typeof value === "object" && !(value instanceof Date) && !Buffer.isBuffer(value))) {
    return literal(value);
  }
  return scalarText(value);
}

async function createPool(config) {
  const { createClient, ClickHouseLogLevel } = require("@clickhouse/client");
  const options = { ...(config.options || {}) };
  const userSettings = options.clickhouse_settings || {};
  delete options.clickhouse_settings;

  const settings = { ...SESSION_SETTINGS };
  // The connection's query timeout is a ceiling, as on PostgreSQL and Oracle.
  if (config.queryTimeoutMs > 0) settings.max_execution_time = Math.ceil(config.queryTimeoutMs / 1000);

  const client = createClient({
    url: config.url || `${config.tls ? "https" : "http"}://${config.host}:${config.port}`,
    username: config.user || "default",
    password: config.password || "",
    database: config.database || "default",
    max_open_connections: config.poolMax || 10,
    request_timeout: Math.max(config.queryTimeoutMs || 0, 30000) + 5000,
    // The client logs every failed request itself; the node reports them.
    log: { level: ClickHouseLogLevel.OFF },
    ...options,
    clickhouse_settings: { ...settings, ...userSettings },
  });

  // ping() resolves {success:false} on a wrong password; a query does not.
  try {
    await (await client.query({ query: "SELECT 1", format: "JSON" })).json();
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
  return client;
}

/** The type a column holds, without the wrappers that do not change its values. */
function baseType(type) {
  let t = String(type);
  for (;;) {
    const m = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(t);
    if (!m) return t;
    t = m[1];
  }
}

const WIDE_INTEGER = /^U?Int(?:64|128|256)$/;
const FLOAT_TEXT = { nan: NaN, "-nan": NaN, inf: Infinity, "+inf": Infinity, "-inf": -Infinity };

/** One value as the other adapters would hand it over (see lib/adapters/read.js). */
function fromClickHouse(value, type) {
  if (value === null || value === undefined) return value;
  const t = baseType(type);
  if (WIDE_INTEGER.test(t) && typeof value === "string") return exactNumber(value);
  if (/^(?:Float32|Float64|BFloat16)$/.test(t) && typeof value === "string" && value in FLOAT_TEXT) {
    return FLOAT_TEXT[value];
  }
  if ((t === "Date" || t === "Date32") && typeof value === "string") return new Date(`${value}T00:00:00.000Z`);
  if (/^DateTime(?:32)?(?:\(|$)/.test(t) && typeof value === "string") return new Date(value);
  const p64 = /^DateTime64\((\d+)/.exec(t);
  // Past milliseconds a Date would cut the value: it stays text, ISO in UTC.
  if (p64 && typeof value === "string") return Number(p64[1]) <= 3 ? new Date(value) : value;
  return value;
}

/**
 * One statement per query. The server refuses `SELECT 1; SELECT 2` itself, but
 * an INSERT reads everything after VALUES as data: `INSERT …; INSERT …` wrote
 * the first row and dropped the rest without a word. A `;` with anything but
 * comments after it, outside strings and comments, is refused before sending.
 */
function assertOneStatement(text) {
  const code = parseSql(text, DIALECT).code;
  const at = code.indexOf(";");
  if (at >= 0 && code.slice(at).replace(/[;\s]/g, "") !== "") {
    throw new QueryError("cannot run several statements in one query — send them one by one", {
      dialect: DIALECT,
    });
  }
}

async function execute(client, compiled) {
  assertOneStatement(compiled.text);
  const params = {};
  for (const [key, value] of Object.entries(compiled.values)) params[key] = toClickHouse(value);
  const statement = head(compiled.text);

  if (RETURNS_ROWS.test(statement)) {
    const result = await client.query({ query: compiled.text, query_params: params, format: "JSON" });
    const { meta = [], data = [] } = await result.json();
    const types = Object.fromEntries(meta.map((m) => [m.name, m.type]));
    const rows = data.map((row) => {
      const out = {};
      for (const [key, value] of Object.entries(row)) out[key] = fromClickHouse(value, types[key]);
      return out;
    });
    // ClickHouse's own type names, case-sensitive: Nullable(String), Int32 …
    return { rows, rowCount: rows.length, columns: meta.map((m) => column(m.name, m.type)) };
  }

  const result = await client.command({ query: compiled.text, query_params: params });
  // Only an INSERT counts what it wrote. ALTER … UPDATE/DELETE and the
  // lightweight UPDATE/DELETE report 0 whatever they changed (measured), so
  // they report no count at all rather than a plausible wrong one.
  const written = result && result.summary ? Number(result.summary.written_rows) : NaN;
  return {
    rows: [],
    rowCount: INSERTS.test(statement) && Number.isFinite(written) ? written : null,
    columns: [],
  };
}

async function closePool(client) {
  await client.close();
}

function translateError(err) {
  if (!err || typeof err !== "object") return new QueryError(String(err), { dialect: DIALECT });
  if (err instanceof ParameterError) return err;
  const code = err.code === undefined ? undefined : String(err.code);
  const options = { dialect: DIALECT, driverCode: code, cause: err };
  // TYPE_MISMATCH covers more than NULLs; only this message is the NOT NULL case.
  if (code === "53" && /Cannot insert NULL value/.test(err.message)) {
    return new NotNullViolationError(err.message, options);
  }
  const Specific = ERROR_CODES[code];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_ERROR_CODES.has(code) || CONNECTION_CODES.has(code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError, toClickHouse, fromClickHouse };
