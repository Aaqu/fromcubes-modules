"use strict";

const {
  ConnectionError,
  ParameterError,
  QueryError,
  TimeoutError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require("../errors");

const { Bound, Out, InOut } = require("../bound");
const { instant, utcWallClock, hasOffset } = require("./time");
const { exactNumber, column } = require("./read");

const DIALECT = "mssql";

const ERROR_NUMBERS = {
  2601: UniqueViolationError, // duplicate key in unique index
  2627: UniqueViolationError, // unique constraint
  547: ForeignKeyViolationError, // also raised for CHECK, refined below
  515: NotNullViolationError,
  1205: QueryError, // deadlock victim
};

const CONNECTION_CODES = new Set(["ELOGIN", "ESOCKET", "ECONNCLOSED", "ENOTOPEN", "ENOCONN", "EINSTLOOKUP"]);

async function createPool(config) {
  const sql = require("mssql");

  const pool = new sql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    connectionTimeout: config.connectTimeoutMs,
    requestTimeout: config.queryTimeoutMs,
    pool: {
      max: config.poolMax,
      min: config.poolMin,
      idleTimeoutMillis: config.idleTimeoutMs,
      acquireTimeoutMillis: config.connectTimeoutMs,
    },
    options: {
      // Azure and SQL Server 2022 default to encrypted connections; the
      // self-signed certificate case has to be opted into explicitly.
      encrypt: true,
      trustServerCertificate: false,
      ...(config.options && config.options.options),
    },
    ...stripOptions(config.options),
  });

  const onError = (err) => config.onPoolError(translateError(err));
  pool.on("error", onError);
  pool.__onError = onError;

  await pool.connect();
  return pool;
}

/**
 * The type and value to hand `request.input()`. Left to itself, mssql infers
 * the type from the JS value, and the inference is wrong in ways that corrupt
 * data rather than fail: every Date becomes the legacy DATETIME (1753 onwards,
 * 1/300 s — so datetime2 receives .1233333 for .123), an object is refused,
 * and a NULL is an nvarchar NULL that a varbinary column will not take.
 *
 * A declared column type decides instead. Text the server converts itself —
 * an exact decimal, a time of day, a timestamp with more digits than a Date —
 * goes as nvarchar, which SQL Server converts without loss.
 *
 * @returns {[unknown, unknown] | [unknown]} `[type, value]`, or `[value]` to let mssql infer
 */
/** A whole double mssql would infer as bigint although bigint cannot hold it. */
function beyondInt64(v) {
  return typeof v === "number" && Number.isInteger(v) && (v < -(2 ** 63) || v >= 2 ** 63);
}

function mssqlInput(sql, value) {
  if (!(value instanceof Bound)) {
    if (value instanceof Date) return [sql.DateTime2(7), value];
    if (typeof value === "bigint") return [sql.NVarChar(40), String(value)];
    if (value !== null && typeof value === "object" && !Buffer.isBuffer(value)) {
      return [sql.NVarChar(sql.MAX), JSON.stringify(value)];
    }
    if (beyondInt64(value)) return [sql.Float, value];
    return [value];
  }

  const v = value.value;
  const { category } = value.spec;
  const isNull = v === null || v === undefined;

  if (category === "json" || category === "vector") return [sql.NVarChar(sql.MAX), isNull ? null : JSON.stringify(v)];
  if (category === "binary" || value.type === "rowversion") return [sql.VarBinary(sql.MAX), isNull ? null : v];
  if (category === "boolean") return [sql.Bit, isNull ? null : v];
  if (category === "date") {
    // As text, converted by the server into the column's own type. tedious's
    // typed dates validate against their own idea of the range (9999-12-31
    // 23:59:59.999 is "out of range" for date) and shift by the local zone.
    if (isNull) return [sql.NVarChar(64), null];
    // datetimeoffset keeps the offset it was given; everything else is the UTC
    // wall clock, in the ISO 8601 form SQL Server reads regardless of
    // DATEFORMAT or language.
    if (value.type === "datetimeoffset") {
      return [sql.NVarChar(64), hasOffset(v) ? v : `${utcWallClock(v, { separator: "T" })}Z`];
    }
    const wall = utcWallClock(v, { separator: "T" });
    return [sql.NVarChar(64), value.type === "date" ? wall.slice(0, wall.indexOf("T")) : wall];
  }
  if (category === "integer" && !isNull) {
    if (typeof v === "bigint") return [sql.NVarChar(40), String(v)];
    const INT_TYPES = { tinyint: sql.TinyInt, smallint: sql.SmallInt, int: sql.Int, bigint: sql.BigInt };
    return [INT_TYPES[value.type] || sql.BigInt, v];
  }
  // mssql calls a whole double an int or a bigint, and 1e30 is neither: the row
  // was refused. float and real are doubles, so they bind as one.
  if ((value.type === "float" || value.type === "real") && (isNull || typeof v === "number")) {
    return [sql.Float, isNull ? null : v];
  }
  if (beyondInt64(v)) return [sql.Float, v];
  // nvarchar(max) is refused where a value must fit in a row (sql_variant).
  if (typeof v === "string") return [sql.NVarChar(v.length <= 4000 ? 4000 : sql.MAX), v];
  if (typeof v === "bigint") return [sql.NVarChar(40), String(v)];
  if (isNull) return [sql.NVarChar(sql.MAX), null];
  return [v];
}

/**
 * One result set as every product reads it back. tedious hands every BIGINT
 * over as text, even 42; here it is a number when that is exactly the value,
 * else text. Each recordset carries its own column list, so a procedure's
 * third SELECT is read by its own columns, not the first one's.
 */
/** Columns of a recordset in the server's order; `declaration` is the T-SQL name (int, nvarchar …). */
function mssqlColumns(recordset) {
  const columns = Object.values((recordset && recordset.columns) || {});
  return columns
    .sort((a, b) => a.index - b.index)
    .map((c) => column(c.name, c.type && c.type.declaration ? c.type.declaration : null));
}

function readSet(sql, recordset) {
  const rows = recordset || [];
  const bigints = Object.values((recordset && recordset.columns) || {})
    .filter((column) => column.type === sql.BigInt)
    .map((column) => column.name);
  if (bigints.length) {
    for (const row of rows) for (const name of bigints) row[name] = exactNumber(row[name]);
  }
  return rows;
}

// Types whose size is a length (or MAX), and the ones whose size is a scale.
const LENGTH_TYPES = new Set(["varchar", "nvarchar", "char", "nchar", "binary", "varbinary"]);
const VARIABLE_LENGTH = new Set(["varchar", "nvarchar", "varbinary"]);
const SCALE_TYPES = new Set(["time", "datetime2", "datetimeoffset"]);
// SQL Server has no OUTPUT of these: the closest type that holds the value.
const OUTPUT_STANDS_IN = {
  text: ["VarChar", "max"],
  ntext: ["NVarChar", "max"],
  xml: ["NVarChar", "max"],
  image: ["VarBinary", "max"],
  json: ["NVarChar", "max"],
  vector: ["NVarChar", "max"],
  sysname: ["NVarChar", 128],
  rowversion: ["Binary", 8],
  sql_variant: ["Variant"],
};

/**
 * The driver type an OUTPUT parameter is received as: the declared type
 * itself, sized as declared. Unlike input there is no sending it as text — the
 * server would hand an int back as '42' and a datetime2 as text in its own
 * format (both measured).
 */
function mssqlOutputType(sql, out) {
  const d = out.declared || {};
  const byName = (name) => Object.keys(sql.TYPES).find((key) => key.toLowerCase() === name);
  const standIn = OUTPUT_STANDS_IN[out.type];
  if (standIn) {
    const [name, size] = standIn;
    if (size === undefined) return sql[name];
    return sql[name](size === "max" ? sql.MAX : size);
  }
  const key = byName(out.type);
  if (!key) {
    throw new QueryError(`SQL Server cannot return a ${out.type} as an output parameter`, { dialect: DIALECT });
  }
  const type = sql[key];
  if (LENGTH_TYPES.has(out.type)) {
    if (d.isMax || (d.length === undefined && VARIABLE_LENGTH.has(out.type))) return type(sql.MAX);
    return type(d.length ?? 1);
  }
  if (out.type === "decimal" || out.type === "numeric") return type(d.precision ?? 18, d.scale ?? 0);
  if (SCALE_TYPES.has(out.type)) return type(d.precision ?? 7);
  return type;
}

// A double holds fifteen significant digits; tedious sends decimal, numeric
// and money through one (`parseFloat`), so more would arrive changed.
const DOUBLE_DIGITS = 15;
const MONEY = new Set(["money", "smallmoney"]);

function significantDigits(text) {
  const [whole, fraction = ""] = String(text).trim().replace(/^[+-]/, "").split(/e/i)[0].split(".");
  return (whole + fraction).replace(/^0+/, "").replace(/0+$/, "").length;
}

/** A Date for tedious, carrying the digits past the millisecond it would otherwise drop. */
function temporal(date, extra) {
  const copy = new Date(date.getTime());
  // tedious adds `nanosecondDelta` seconds on top of the milliseconds.
  if (extra) copy.nanosecondDelta = Number(`0.000${extra}`);
  return copy;
}

/**
 * The value an INOUT parameter sends, in the form the driver type that also
 * receives it (mssqlOutputType) accepts. Input alone goes as text where the
 * server converts better than tedious (dates, exact decimals — mssqlInput);
 * here the declared type is fixed both ways, so each value is made fit for it:
 *
 * - dates: a Date read through its UTC fields (the pool's `useUTC`), with
 *   `nanosecondDelta` for the digits past the millisecond, and for
 *   datetimeoffset the offset it was written with (tedious takes it from
 *   `getTimezoneOffset` — the process's zone — unless told otherwise);
 * - time: the same, on 1970-01-01;
 * - decimal, numeric, money: tedious makes a double of them, so a value with
 *   more than fifteen significant digits is refused rather than changed.
 *
 * @param {InOut} inout
 * @param {string} name   the placeholder's name, for the error
 */
function mssqlInOutValue(inout, name) {
  const v = inout.value;
  if (v === null || v === undefined) return null;
  const { category } = inout.spec;
  if (category === "json" || category === "vector") return JSON.stringify(v);
  if (category === "date") {
    const { date, extra } = instant(v);
    const value = temporal(date, extra);
    if (inout.type === "datetimeoffset") {
      const m = hasOffset(v) ? /(?:Z|([+-])(\d{2}):?(\d{2})?)\s*$/i.exec(String(v).trim()) : null;
      const minutes = m && m[1] ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
      Object.defineProperty(value, "getTimezoneOffset", { value: () => (minutes === 0 ? 0 : -minutes) });
    }
    return value;
  }
  if (inout.type === "time" && typeof v === "string") {
    const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(v.trim());
    if (m) {
      const [, h, mi, sec = "0", frac = ""] = m;
      const ms = Number(frac.padEnd(3, "0").slice(0, 3));
      return temporal(new Date(Date.UTC(1970, 0, 1, Number(h), Number(mi), Number(sec), ms)), frac.slice(3));
    }
  }
  const exact = (category === "number" && inout.spec.exact) || MONEY.has(inout.type);
  if (exact && significantDigits(v) > DOUBLE_DIGITS) {
    throw new ParameterError(
      `Parameter :${name} — SQL Server's driver sends a ${inout.type} returned as output as a double, which holds ` +
        `${DOUBLE_DIGITS} significant digits; bind this value as a plain input and return the result through an output`,
      { dialect: DIALECT },
    );
  }
  if (category === "integer" && typeof v === "bigint" && inout.type !== "bigint") return Number(v);
  return v;
}

/** The placeholder name behind a bind key, for an error the flow can act on. */
function nameOf(compiled, key) {
  const entry = Object.entries(compiled.outputs || {}).find(([, k]) => k === key);
  return entry ? entry[0] : key;
}

/** One OUTPUT value read back the way a row's column of that type is. */
function readOutput(out, value) {
  if (value === undefined || value === null) return null;
  if (out.type === "bigint") return exactNumber(value);
  return value;
}

async function execute(pool, compiled, options = {}) {
  const sql = require("mssql");
  const request = pool.request();
  const outs = {};
  // Every value goes through request.input(), never into the statement text.
  for (const [key, value] of Object.entries(compiled.values)) {
    if (value instanceof InOut) {
      // Output and input at once: the declared type both ways, with the value.
      outs[key] = value;
      request.output(key, mssqlOutputType(sql, value), mssqlInOutValue(value, nameOf(compiled, key)));
    } else if (value instanceof Out) {
      outs[key] = value;
      request.output(key, mssqlOutputType(sql, value));
    } else {
      request.input(key, ...mssqlInput(sql, value));
    }
  }

  const result = await request.query(compiled.text);
  // Only a statement with output placeholders answers with `output`.
  const extra = {};
  if (Object.keys(outs).length > 0) {
    extra.output = Object.fromEntries(
      Object.entries(outs).map(([key, out]) => [key, readOutput(out, result.output && result.output[key])]),
    );
  }

  // Every SELECT the batch or procedure ran, empty ones included — an empty
  // set keeps its place, so names still line up with what the server sent.
  if (options.resultSets) {
    return { sets: (result.recordsets || []).map((recordset) => readSet(sql, recordset)), ...extra };
  }

  const rows = readSet(sql, result.recordset);
  const affected = Array.isArray(result.rowsAffected) ? result.rowsAffected.reduce((a, b) => a + b, 0) : 0;

  return {
    rows,
    rowCount: rows.length > 0 ? rows.length : affected,
    columns: mssqlColumns(result.recordset),
    ...extra,
  };
}

async function closePool(pool) {
  if (pool.__onError) pool.removeListener("error", pool.__onError);
  await pool.close();
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const number = err.number ?? (err.originalError && err.originalError.number);
  const options = { dialect: DIALECT, driverCode: number ?? err.code, cause: err };
  const message = err.message || String(err);

  if (err.code === "ETIMEOUT" || err.code === "ETIMEDOUT") {
    return new TimeoutError(message, options);
  }
  if (number === 547) {
    return /CHECK constraint/i.test(message)
      ? new CheckViolationError(message, options)
      : new ForeignKeyViolationError(message, options);
  }
  const Specific = ERROR_NUMBERS[number];
  if (Specific) return new Specific(message, options);
  if (CONNECTION_CODES.has(err.code)) return new ConnectionError(message, options);
  return new QueryError(message, options);
}

/** `options` is a reserved mssql config key; the nested part is merged separately. */
function stripOptions(extra) {
  if (!extra) return {};
  const copy = { ...extra };
  delete copy.options;
  return copy;
}

module.exports = {
  dialect: DIALECT,
  createPool,
  execute,
  closePool,
  translateError,
  mssqlInput,
  mssqlOutputType,
  mssqlInOutValue,
  readSet,
};
