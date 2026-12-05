"use strict";

const {
  DbError,
  ConnectionError,
  QueryError,
  TimeoutError,
  ParameterError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require("../errors");

const { Bound } = require("../bound");
const { prepareDatabase } = require("../sqlite-files");
const { exactNumber, column } = require("./read");
const { utcWallClock } = require("./time");

const DIALECT = "duckdb";
const MEMORY = ":memory:";

/*
 * @duckdb/node-api runs DuckDB in this process through a prebuilt binary,
 * shipped as one optional package per platform (@duckdb/node-bindings-<os>-<cpu>).
 * There is none for 32-bit ARM, and `npm install --omit=optional` leaves it out
 * everywhere. So the driver is required on the first connect and never at
 * load: without it only DuckDB connections fail, with a sentence that says
 * why, and the package, the palette and every other database keep working.
 */
const DEFAULT_LOADER = () => require("@duckdb/node-api");
let loader = DEFAULT_LOADER;
let driver = null;

function loadDriver() {
  if (driver) return driver;
  try {
    driver = loader();
  } catch (err) {
    const reason = String((err && err.message) || err).split("\n")[0];
    throw new ConnectionError(
      `DuckDB is not available on this platform (${process.platform}-${process.arch}: ${reason})`,
      { dialect: DIALECT, cause: err },
    );
  }
  return driver;
}

/** Whether the driver loads here, without opening anything. */
function availability() {
  try {
    loadDriver();
    return { available: true };
  } catch (err) {
    return { available: false, reason: err.message };
  }
}

/** Test hook: replace how the driver is required (null restores the real one). */
function setDriverLoader(fn) {
  loader = fn || DEFAULT_LOADER;
  driver = null;
}

/*
 * One DuckDB instance per database file in this process, shared by every
 * connection node that names it. DuckDB lets one process hold a file for
 * writing; a second instance on the same file — two connection nodes, or a
 * redeploy overlapping the old pool — would be refused its lock. Every pool
 * opens its own connections from the shared instance, and the instance closes
 * when the last pool using it does. `:memory:` is private to its pool.
 */
const shared = new Map();

async function openInstance(api, file, options, readOnly) {
  if (file === MEMORY) return { instance: await api.DuckDBInstance.create(MEMORY, options), key: null };
  let entry = shared.get(file);
  if (!entry) {
    entry = { refs: 0, readOnly, ready: api.DuckDBInstance.create(file, options) };
    shared.set(file, entry);
    entry.ready.catch(() => {
      if (shared.get(file) === entry) shared.delete(file);
    });
  } else if (entry.readOnly !== readOnly) {
    throw new ConnectionError(
      `DuckDB database ${file} is already open ${entry.readOnly ? "read only" : "for writing"} in this Node-RED — every connection naming it must agree`,
      { dialect: DIALECT },
    );
  }
  entry.refs++;
  try {
    return { instance: await entry.ready, key: file };
  } catch (err) {
    entry.refs--;
    throw err;
  }
}

function releaseInstance(pool) {
  if (pool.key === null) {
    pool.instance.closeSync();
    return;
  }
  const entry = shared.get(pool.key);
  if (!entry) return;
  entry.refs--;
  if (entry.refs <= 0) {
    shared.delete(pool.key);
    pool.instance.closeSync();
  }
}

async function createPool(config) {
  const api = loadDriver();
  const file = config.file || config.database;
  if (!file) throw new ConnectionError("DuckDB needs a database file (or :memory:)", { dialect: DIALECT });
  // From a connection node: create <userDir>/fromcubes-db if it is missing,
  // and refuse a database that has been replaced by a link.
  if (config.directory) prepareDatabase({ file, directory: config.directory }, "duckdb");

  const readOnly = config.readOnly === true;
  // DuckDB's configuration takes strings only. TimeZone UTC: a TIMESTAMPTZ
  // read from naive text, and its text form, are UTC like everywhere else.
  const options = { TimeZone: "UTC" };
  if (readOnly) options.access_mode = "READ_ONLY";
  for (const [key, value] of Object.entries(config.options || {})) options[key] = String(value);

  const { instance, key } = await openInstance(api, file, options, readOnly);
  const pool = { api, instance, key, idle: [], open: new Set(), timeoutMs: Number(config.queryTimeoutMs) || 0 };
  try {
    const conn = await acquire(pool);
    await conn.run("SELECT 1");
    release(pool, conn);
  } catch (err) {
    closeConnections(pool);
    releaseInstance(pool);
    throw err;
  }
  return pool;
}

async function acquire(pool) {
  const idle = pool.idle.pop();
  if (idle) return idle;
  const conn = await pool.instance.connect();
  pool.open.add(conn);
  return conn;
}

function release(pool, conn) {
  if (pool.closed) {
    pool.open.delete(conn);
    conn.closeSync();
  } else pool.idle.push(conn);
}

function closeConnections(pool) {
  for (const conn of pool.open) {
    try {
      conn.closeSync();
    } catch {
      // Closing anyway.
    }
  }
  pool.open.clear();
  pool.idle.length = 0;
}

async function closePool(pool) {
  pool.closed = true;
  closeConnections(pool);
  releaseInstance(pool);
}

// --- binding ---------------------------------------------------------------

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const INT128_MIN = -(2n ** 127n);
const INT128_MAX = 2n ** 127n - 1n;

/** JSON text of a list, struct or json value; BigInts as their digits, which DuckDB casts exactly. */
function jsonText(value) {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? String(v) : v));
}

/**
 * Binds one value. What the statement expects at that position
 * (`parameterTypeId`, decided by DuckDB from the SQL text) and the declared
 * type pick the bind call; the value is never spliced into SQL. Where a JS
 * value would lose digits on the way (a number into DECIMAL or HUGEINT) it
 * goes as text, and DuckDB's own cast — strict, refusing what does not fit —
 * makes it the column's type.
 */
function bindOne(api, prepared, index, raw) {
  const T = api.DuckDBTypeId;
  const bound = raw instanceof Bound ? raw : null;
  const v = bound ? raw.value : raw;
  if (v === null || v === undefined) return prepared.bindNull(index);
  const target = prepared.parameterTypeId(index);

  if (bound && bound.spec.category === "json" && typeof v !== "string") return prepared.bindVarchar(index, jsonText(v));
  // Text a declared date kept for its digits or its offset: rewritten as the
  // UTC wall clock, since DuckDB's TIMESTAMP drops an offset without applying it.
  if (bound && bound.spec.category === "date" && typeof v === "string") {
    return prepared.bindVarchar(index, utcWallClock(v));
  }
  if (typeof v === "boolean") return prepared.bindBoolean(index, v);
  if (typeof v === "bigint") {
    if (v >= INT64_MIN && v <= INT64_MAX) return prepared.bindBigInt(index, v);
    if (v >= INT128_MIN && v <= INT128_MAX) return prepared.bindHugeInt(index, v);
    return prepared.bindVarchar(index, String(v));
  }
  if (typeof v === "number") {
    if (target === T.DECIMAL || target === T.HUGEINT || target === T.UHUGEINT || target === T.BIGNUM) {
      return prepared.bindVarchar(index, String(v));
    }
    // A UNION takes only an implicit cast to one of its members; BIGINT has
    // none to INTEGER, the number's own digits as text pick a member that fits.
    if (target === T.UNION) return prepared.bindVarchar(index, String(v));
    if (Number.isSafeInteger(v)) return prepared.bindBigInt(index, BigInt(v));
    return prepared.bindDouble(index, v);
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new ParameterError("Invalid Date", { dialect: DIALECT });
    const micros = BigInt(v.getTime()) * 1000n;
    if (target === T.TIMESTAMP_TZ) return prepared.bindTimestampTZ(index, new api.DuckDBTimestampTZValue(micros));
    // A naive TIMESTAMP holding the UTC wall clock; DuckDB casts it to DATE,
    // TIMESTAMP_NS or text from there.
    return prepared.bindTimestamp(index, new api.DuckDBTimestampValue(micros));
  }
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return prepared.bindBlob(index, new Uint8Array(v));
  if (typeof v === "object") {
    // No JSON text casts to a MAP, nor a JSON array to a TUPLE (a STRUCT
    // with unnamed fields): those are built as DuckDB values of the type the
    // statement expects.
    const isTuple = target === T.STRUCT && Array.isArray(v);
    if (target === T.MAP || isTuple) {
      const entries =
        target === T.MAP && !Array.isArray(v) ? Object.entries(v).map(([key, value]) => ({ key, value })) : v;
      try {
        const type = prepared.parameterType(index);
        return prepared.bindValue(index, api.jsToDuckDBValue(entries, type), type);
      } catch (err) {
        throw new ParameterError(`Cannot bind this value as a DuckDB ${isTuple ? "TUPLE" : "MAP"}: ${err.message}`, {
          dialect: DIALECT,
          cause: err,
        });
      }
    }
    // A list, an array, a struct, json: JSON text, which DuckDB casts.
    return prepared.bindVarchar(index, jsonText(v));
  }
  return prepared.bindVarchar(index, String(v));
}

// --- reading ---------------------------------------------------------------

const MAX_DATE_MS = 8.64e15;
const DATE_INFINITY = 2147483647;
const TIMESTAMP_INFINITY = 2n ** 63n - 1n;

function floorDiv(a, b) {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}

/** A Date for epoch milliseconds a Date can hold, the database's text otherwise. */
function dateOr(ms, value) {
  return ms >= -MAX_DATE_MS && ms <= MAX_DATE_MS ? new Date(ms) : String(value);
}

function infinite(count) {
  if (count === TIMESTAMP_INFINITY) return Infinity;
  if (count === -TIMESTAMP_INFINITY) return -Infinity;
  return null;
}

/** Nanoseconds since the epoch as ISO text in UTC with all nine digits — a Date would cut six. */
function nanosText(nanos, value) {
  const ms = floorDiv(nanos, 1000000n);
  const rest = nanos - ms * 1000000n;
  const n = Number(ms);
  if (n < -MAX_DATE_MS || n > MAX_DATE_MS) return String(value);
  return new Date(n).toISOString().replace(/Z$/, `${String(rest).padStart(6, "0")}Z`);
}

/** The value converter handed to the reader: see lib/adapters/read.js for the rules. */
function readConverter(api) {
  const T = api.DuckDBTypeId;
  const exact = (value) => exactNumber(typeof value === "bigint" ? value : String(value));
  const table = {
    [T.BOOLEAN]: (v) => Boolean(v),
    [T.TINYINT]: Number,
    [T.SMALLINT]: Number,
    [T.INTEGER]: Number,
    [T.UTINYINT]: Number,
    [T.USMALLINT]: Number,
    [T.UINTEGER]: Number,
    [T.FLOAT]: Number,
    [T.DOUBLE]: Number,
    [T.BIGINT]: exact,
    [T.UBIGINT]: exact,
    [T.HUGEINT]: exact,
    [T.UHUGEINT]: exact,
    [T.BIGNUM]: exact,
    // DuckDBDecimalValue prints its exact digits at the column's scale.
    [T.DECIMAL]: exact,
    [T.VARCHAR]: (v, type) => {
      if (type.alias !== "JSON") return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    },
    [T.DATE]: (v) => {
      if (v.days === DATE_INFINITY) return Infinity;
      if (v.days === -DATE_INFINITY) return -Infinity;
      return dateOr(v.days * 86400000, v);
    },
    [T.TIMESTAMP]: (v) => infinite(v.micros) ?? dateOr(Number(floorDiv(v.micros, 1000n)), v),
    [T.TIMESTAMP_TZ]: (v) => infinite(v.micros) ?? dateOr(Number(floorDiv(v.micros, 1000n)), v),
    [T.TIMESTAMP_S]: (v) => infinite(v.seconds) ?? dateOr(Number(v.seconds) * 1000, v),
    [T.TIMESTAMP_MS]: (v) => infinite(v.millis) ?? dateOr(Number(v.millis), v),
    [T.TIMESTAMP_NS]: (v) => infinite(v.nanos) ?? nanosText(v.nanos, v),
    [T.TIMESTAMP_TZ_NS]: (v) => infinite(v.nanos) ?? nanosText(v.nanos, v),
    [T.BLOB]: (v) => Buffer.from(v.bytes),
    [T.GEOMETRY]: (v) => Buffer.from(v.bytes),
    // Text as DuckDB writes it: a time of day, an interval, a bit string.
    [T.TIME]: String,
    [T.TIME_NS]: String,
    [T.TIME_TZ]: String,
    [T.INTERVAL]: String,
    [T.BIT]: String,
    [T.UUID]: String,
    [T.ENUM]: String,
    [T.LIST]: api.arrayFromListValue,
    [T.ARRAY]: api.arrayFromArrayValue,
    [T.STRUCT]: api.objectOrArrayFromStructValue,
    [T.MAP]: api.objectArrayFromMapValue,
    [T.UNION]: api.objectFromUnionValue,
    [T.VARIANT]: api.fromVariantValue,
    [T.SQLNULL]: () => null,
  };
  const convert = (value, type, converter) => {
    if (value === null || value === undefined) return null;
    const fn = table[type.typeId];
    return fn ? fn(value, type, converter) : String(value);
  };
  return convert;
}

const converters = new WeakMap();
function converterFor(api) {
  let c = converters.get(api);
  if (!c) {
    c = readConverter(api);
    converters.set(api, c);
  }
  return c;
}

async function execute(pool, compiled) {
  const { api } = pool;
  const conn = await acquire(pool);
  let timer = null;
  try {
    const prepared = await conn.prepare(compiled.text);
    try {
      compiled.values.forEach((value, i) => bindOne(api, prepared, i + 1, value));
      // DuckDB has no statement timeout of its own; the connection's query
      // timeout interrupts the statement rather than leaving it running.
      if (pool.timeoutMs > 0) {
        timer = setTimeout(() => conn.interrupt(), pool.timeoutMs);
        if (timer.unref) timer.unref();
      }
      const reader = await prepared.runAndReadAll();
      // Whether rows come back is DuckDB's reading of the statement — the
      // SQL text — never of a value.
      if (reader.returnType === api.ResultReturnType.QUERY_RESULT) {
        // The result's own column types, which keep the JSON alias the
        // vectors inside a chunk drop; names as getRowObjects() gives them.
        const convert = converterFor(api);
        const names = reader.deduplicatedColumnNames();
        const types = reader.columnTypes();
        const rows = reader.getRows().map((values) => {
          const row = {};
          values.forEach((value, i) => {
            row[names[i]] = convert(value, types[i], convert);
          });
          return row;
        });
        // DuckDB's names: INTEGER, DECIMAL(4,2), VARCHAR[] …
        const columns = names.map((name, i) => column(name, types[i] ? types[i].toString() : null));
        return { rows, rowCount: rows.length, columns };
      }
      if (reader.returnType === api.ResultReturnType.CHANGED_ROWS) {
        return { rows: [], rowCount: Number(reader.rowsChanged), columns: [] };
      }
      return { rows: [], rowCount: null, columns: [] };
    } finally {
      prepared.destroySync();
    }
  } finally {
    if (timer) clearTimeout(timer);
    release(pool, conn);
  }
}

// DuckDB raises plain Errors whose message starts with the error class
// ("Constraint Error: …", "INTERRUPT Error: …", "IO Error: …").
function translateError(err) {
  if (err instanceof DbError) return err;
  if (!err || typeof err !== "object") return new QueryError(String(err), { dialect: DIALECT });
  const message = err.message || String(err);
  const options = { dialect: DIALECT, cause: err };
  if (/^Constraint Error/i.test(message)) {
    if (/NOT NULL constraint/i.test(message)) return new NotNullViolationError(message, options);
    if (/CHECK constraint/i.test(message)) return new CheckViolationError(message, options);
    if (/foreign key/i.test(message)) return new ForeignKeyViolationError(message, options);
    if (/Duplicate key|unique|primary key/i.test(message)) return new UniqueViolationError(message, options);
  }
  if (/^INTERRUPT Error/i.test(message)) return new TimeoutError(message, options);
  if (/^IO Error/i.test(message) || /Could not set lock|Cannot open (?:database|file)/i.test(message)) {
    return new ConnectionError(message, options);
  }
  return new QueryError(message, options);
}

module.exports = {
  dialect: DIALECT,
  createPool,
  execute,
  closePool,
  translateError,
  availability,
  setDriverLoader,
  bindOne,
  readConverter,
};
