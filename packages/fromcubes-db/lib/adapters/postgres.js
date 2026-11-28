"use strict";

const {
  ConnectionError,
  QueryError,
  TimeoutError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require("../errors");

const { Bound } = require("../bound");
const { instant, utcWallClock, fromUtcText, pad } = require("./time");
const { exactNumber, vectorArray } = require("./read");

const DIALECT = "postgres";

// https://www.postgresql.org/docs/current/errcodes-appendix.html
const SQLSTATE = {
  23505: UniqueViolationError,
  23503: ForeignKeyViolationError,
  23502: NotNullViolationError,
  23514: CheckViolationError,
  57014: TimeoutError, // query_canceled — what statement_timeout raises
};

const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "EPIPE",
  "28P01", // invalid_password
  "28000", // invalid_authorization_specification
  "3D000", // invalid_catalog_name
  "53300", // too_many_connections
]);

async function createPool(config) {
  const { Pool } = require("pg");

  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: config.poolMax,
    min: config.poolMin,
    idleTimeoutMillis: config.idleTimeoutMs,
    connectionTimeoutMillis: config.connectTimeoutMs,
    // Applied per connection, so a runaway statement cannot pin a pool slot.
    statement_timeout: config.queryTimeoutMs,
    query_timeout: config.queryTimeoutMs,
    application_name: "fromcubes-db",
    // The read side of ./time.js: a timestamp without a zone and a date are UTC
    // wall clocks here, as they were written. For this pool only — pg's global
    // parsers belong to every other pg user in the Node-RED process.
    types: utcTypes(require("pg").types),
    ...config.options,
  });

  // Without this listener an error on an idle client is an unhandled 'error'
  // event, which takes the whole Node-RED process down.
  const onError = (err) => config.onPoolError(translateError(err));
  pool.on("error", onError);
  pool.__onError = onError;

  // Fail fast on bad credentials/host instead of surfacing it on first message.
  const probe = await pool.connect();
  probe.release();

  return pool;
}

/**
 * A timestamp as PostgreSQL and CockroachDB read it, in UTC. pg's own
 * conversion uses the process's local zone (and spells 4713 BC with a local
 * mean time offset, "+01:24 BC", which CockroachDB refuses).
 */
function pgTimestamp(value) {
  const { date } = instant(value);
  const bc = date.getUTCFullYear() <= 0;
  const wall = utcWallClock(value, { year: (y) => pad(y <= 0 ? 1 - y : y, 4) });
  return `${wall}+00${bc ? " BC" : ""}`;
}

const TIMESTAMP_OID = 1114;
const DATE_OID = 1082;
const INT8_OID = 20;
// CockroachDB's built-in VECTOR has a fixed oid; pgvector's is per-database.
const CRDB_VECTOR_OID = 90006;

/**
 * Read-side parsers for this pool. Timestamps without a zone and dates are
 * UTC wall clocks; BIGINT is a number when the double is exactly that number
 * and text otherwise (pg's default is always text, so `SELECT count(*)` was a
 * string); a CockroachDB vector is an array of numbers.
 */
function utcTypes(types) {
  return {
    getTypeParser(oid, format) {
      if (format !== "binary") {
        if (oid === TIMESTAMP_OID) return (text) => fromUtcText(text, { bcSuffix: true });
        if (oid === DATE_OID) return (text) => fromUtcText(text, { bcSuffix: true });
        if (oid === INT8_OID) return exactNumber;
        if (oid === CRDB_VECTOR_OID) return vectorArray;
      }
      return types.getTypeParser(oid, format);
    },
  };
}

/**
 * The value pg should send. A declared json type is sent as JSON text — pg
 * would otherwise write a JS array as a PostgreSQL array literal, `{1,2}`,
 * which no json column takes. A vector is pgvector's text form.
 */
function toPg(value) {
  if (value instanceof Bound) {
    const v = value.value;
    if (v === null || v === undefined) return v;
    if (value.spec.category === "json") return JSON.stringify(v);
    if (value.spec.category === "vector") return `[${v.join(",")}]`;
    if (value.spec.category === "date") return pgTimestamp(v);
    return toPg(v);
  }
  if (value instanceof Date) return pgTimestamp(value);
  return value;
}

async function execute(pool, compiled) {
  const result = await pool.query({ text: compiled.text, values: compiled.values.map(toPg) });
  return {
    rows: Array.isArray(result.rows) ? result.rows : [],
    rowCount: typeof result.rowCount === "number" ? result.rowCount : 0,
    command: result.command,
  };
}

async function closePool(pool) {
  if (pool.__onError) pool.off("error", pool.__onError);
  await pool.end();
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const code = err.code;
  const options = { dialect: DIALECT, driverCode: code, cause: err };

  const Specific = SQLSTATE[code];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_CODES.has(code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError, toPg };
