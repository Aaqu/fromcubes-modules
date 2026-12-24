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
const { exactNumber, column } = require("./read");

// The driver's names for Firebird's wire types, as the SQL spells them.
const FIREBIRD_TYPES = {
  TEXT: "CHAR",
  VARYING: "VARCHAR",
  SHORT: "SMALLINT",
  LONG: "INTEGER",
  INT64: "BIGINT",
  INT128: "INT128",
  FLOAT: "FLOAT",
  DOUBLE: "DOUBLE PRECISION",
  D_FLOAT: "DOUBLE PRECISION",
  TIMESTAMP: "TIMESTAMP",
  TIME: "TIME",
  DATE: "DATE",
  TIMESTAMP_TZ: "TIMESTAMP WITH TIME ZONE",
  TIMESTAMP_TZ_EX: "TIMESTAMP WITH TIME ZONE",
  TIME_TZ: "TIME WITH TIME ZONE",
  TIME_TZ_EX: "TIME WITH TIME ZONE",
  DEC16: "DECFLOAT(16)",
  DEC34: "DECFLOAT(34)",
  BOOLEAN: "BOOLEAN",
  ARRAY: "ARRAY",
  NULL: "NULL",
};
const SCALED = new Set(["SHORT", "LONG", "INT64", "INT128"]);

function firebirdTypeName(field) {
  const name = field.typeName;
  // NUMERIC and DECIMAL travel as integers with a negative scale.
  if (SCALED.has(name) && field.scale < 0) return "NUMERIC";
  if (name === "BLOB") return field.subType === 1 ? "BLOB SUB_TYPE TEXT" : "BLOB";
  return FIREBIRD_TYPES[name] || null;
}

const DIALECT = "firebird";

// Firebird status vector codes (gds codes), as node-firebird reports them on
// `err.gdscode`. https://www.firebirdsql.org/file/documentation/html/en/refdocs/fblangref50/firebird-50-language-reference.html#fblangref50-appx02-sqlcodes
const GDS = {
  335544665: UniqueViolationError, // unique_key_violation (PRIMARY KEY / UNIQUE constraint)
  335544349: UniqueViolationError, // no_dup (unique index)
  335544466: ForeignKeyViolationError, // foreign_key
  335544838: ForeignKeyViolationError, // foreign_key_target_doesnt_exist
  335544839: ForeignKeyViolationError, // foreign_key_references_present
  335544347: NotNullViolationError, // not_valid — "validation error for column …, value "*** null ***""
  335544558: CheckViolationError, // check_constraint
  335545294: TimeoutError, // cfg_stmt_timeout
  335545295: TimeoutError, // att_stmt_timeout
  335545296: TimeoutError, // req_stmt_timeout
};

const CONNECTION_GDS = new Set([
  335544721, // network_error
  335544472, // login
  335544344, // io_error (database file cannot be opened)
  335544375, // unavailable
  335544648, // conn_lost
  335544741, // lost_db_connection
  335544856, // att_shutdown
]);

const CONNECTION_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET", "EPIPE"]);

// ---------------------------------------------------------------------------
// Dates as UTC, on this package's connections only.
//
// node-firebird reads DATE and TIMESTAMP into the process's local time, and
// writes every date, time and timestamp parameter the same way: through a JS
// Date (milliseconds only, local wall clock, the zone dropped), sent as a
// plain TIMESTAMP. Firebird keeps a fourth fractional digit and a zone. So:
//
//  - reading: DATE and TIMESTAMP decode as UTC;
//  - writing: once the statement is prepared, the driver knows each
//    parameter's type; a value for a date/time parameter is encoded here,
//    exactly, as that type (blr_sql_date, blr_sql_time, blr_timestamp and
//    their WITH TIME ZONE forms, zone as a displacement or UTC).
//
// Both act only for connections whose options carry `fromcubesUtc`; every
// other node-firebird user in the process gets the driver's own behaviour.
// ---------------------------------------------------------------------------
const DAYS_1858_TO_1970 = 40587; // Firebird counts days from 1858-11-17
const MS_PER_DAY = 86400000;
const TICKS_PER_DAY = MS_PER_DAY * 10; // 1/10000 s
const UTC_ZONE = 65535; // Firebird's id for the UTC region
const ONE_DAY_MINUTES = 1439; // displacement zone id = 1439 + offset in minutes
const WIRE = Symbol("fromcubes-db firebird wire value");

const T = {
  TIMESTAMP: 510,
  TIME: 560,
  DATE: 570,
  TIMESTAMP_TZ: 32754,
  TIMESTAMP_TZ_EX: 32748,
  TIME_TZ: 32756,
  TIME_TZ_EX: 32750,
};
const BLR = { date: 12, time: 13, timestamp: 35, time_tz: 28, timestamp_tz: 29 };

const OFFSET_RE = /\s*(?:(Z|UTC)|([+-])(\d{2}):?(\d{2}))$/i;
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;
const STAMP_RE = /^([+-]?\d{4,6})-(\d{2})-(\d{2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/;

/** Splits a trailing zone off a text value: `{ body, zone }`, zone null when none was written. */
function splitZone(text) {
  const m = OFFSET_RE.exec(text);
  if (!m || !/\d/.test(text.slice(0, m.index))) return { body: text, zone: null };
  const body = text.slice(0, m.index).trim();
  if (m[1]) return { body, zone: { id: UTC_ZONE, minutes: 0 } };
  const minutes = (m[2] === "-" ? -1 : 1) * (Number(m[3]) * 60 + Number(m[4]));
  return { body, zone: { id: ONE_DAY_MINUTES + minutes, minutes } };
}

const ticksOf = (h, mi, s, frac) =>
  ((Number(h) * 60 + Number(mi)) * 60 + Number(s || 0)) * 10000 + Number((frac || "").padEnd(4, "0").slice(0, 4));

/**
 * A text or Date value as `{ days, ticks, zone }` in UTC, or null when it is
 * not one. Naive text is UTC, as on every product; an offset is honoured and
 * kept as the zone.
 */
function wireParts(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) return null;
    const day = Math.floor(ms / MS_PER_DAY);
    return { days: day + DAYS_1858_TO_1970, ticks: (ms - day * MS_PER_DAY) * 10, zone: null, hasDate: true };
  }
  if (typeof value !== "string") return null;
  const { body, zone } = splitZone(value.trim());
  const time = TIME_RE.exec(body);
  if (time) {
    const [, h, mi, s, frac] = time;
    if (Number(h) > 23 || Number(mi) > 59 || Number(s || 0) > 59) return null;
    let ticks = ticksOf(h, mi, s, frac) - (zone ? zone.minutes * 600000 : 0);
    ticks = ((ticks % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
    return { days: null, ticks, zone, hasDate: false };
  }
  const stamp = STAMP_RE.exec(body);
  if (!stamp) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = ""] = stamp;
  const probe = new Date(Date.UTC(2000, Number(mo) - 1, Number(d)));
  probe.setUTCFullYear(Number(y));
  if (probe.getUTCMonth() !== Number(mo) - 1 || probe.getUTCDate() !== Number(d)) return null;
  let days = Math.round(probe.getTime() / MS_PER_DAY) + DAYS_1858_TO_1970;
  let ticks = ticksOf(h, mi, s, frac) - (zone ? zone.minutes * 600000 : 0);
  if (ticks < 0) {
    ticks += TICKS_PER_DAY;
    days -= 1;
  } else if (ticks >= TICKS_PER_DAY) {
    ticks -= TICKS_PER_DAY;
    days += 1;
  }
  return { days, ticks, zone, hasDate: true };
}

/** The exact wire value for a parameter of Firebird type `type`, or null to leave it to the driver. */
function wireValueFor(type, value) {
  const parts = wireParts(value);
  if (!parts) return null;
  const zone = parts.zone ? parts.zone.id : UTC_ZONE;
  let wire;
  switch (type) {
    case T.DATE:
      if (!parts.hasDate) return null;
      wire = { blr: "date", days: parts.days };
      break;
    case T.TIME:
      wire = { blr: "time", ticks: parts.ticks };
      break;
    case T.TIME_TZ:
    case T.TIME_TZ_EX:
      wire = { blr: "time_tz", ticks: parts.ticks, zone };
      break;
    case T.TIMESTAMP:
      if (!parts.hasDate) return null;
      wire = { blr: "timestamp", days: parts.days, ticks: parts.ticks };
      break;
    case T.TIMESTAMP_TZ:
    case T.TIMESTAMP_TZ_EX:
      if (!parts.hasDate) return null;
      wire = { blr: "timestamp_tz", days: parts.days, ticks: parts.ticks, zone };
      break;
    default:
      return null;
  }
  // A Date, because that is what the driver hands to its date encoder as is.
  const carrier = new Date(0);
  carrier[WIRE] = wire;
  return carrier;
}

const pad2 = (n) => String(n).padStart(2, "0");

/** `HH:MM:SS.ffff` from 1/10000 s since midnight. */
function timeText(ticks) {
  const seconds = Math.floor(ticks / 10000);
  const frac = String(ticks % 10000).padStart(4, "0");
  return `${pad2(Math.floor(seconds / 3600))}:${pad2(Math.floor(seconds / 60) % 60)}:${pad2(seconds % 60)}.${frac}`;
}

let driverPatched = false;

function patchDriver() {
  if (driverPatched) return;
  const xsqlvar = require("node-firebird/lib/wire/xsqlvar");
  const Connection = require("node-firebird/lib/wire/connection");
  const date = xsqlvar.SQLVarDate && xsqlvar.SQLVarDate.prototype;
  const stamp = xsqlvar.SQLVarTimeStamp && xsqlvar.SQLVarTimeStamp.prototype;
  // One class per wire shape: a WITH TIME ZONE parameter has its own.
  const params = ["SQLParamDate", "SQLParamTimeTz", "SQLParamTimeStampTz"].map((name) => xsqlvar[name]?.prototype);
  const conn = Connection && Connection.prototype;
  if (
    ![date, stamp, conn, ...params].every(Boolean) ||
    typeof date.decode !== "function" ||
    typeof stamp.decode !== "function" ||
    params.some((param) => typeof param.encode !== "function" || typeof param.calcBlr !== "function") ||
    typeof conn.executeStatement !== "function"
  ) {
    throw new Error("node-firebird changed its internals; fromcubes-db cannot exchange dates as UTC");
  }

  const ownDate = date.decode;
  date.decode = function (data, lowerV13, options) {
    if (!options || !options.fromcubesUtc) return ownDate.call(this, data, lowerV13, options);
    const days = data.readInt();
    if (!lowerV13 || !data.readInt()) return new Date((days - DAYS_1858_TO_1970) * MS_PER_DAY);
    return null;
  };
  const ownStamp = stamp.decode;
  stamp.decode = function (data, lowerV13, options) {
    if (!options || !options.fromcubesUtc) return ownStamp.call(this, data, lowerV13, options);
    const days = data.readInt();
    const ticks = data.readUInt();
    if (!lowerV13 || !data.readInt()) {
      return new Date((days - DAYS_1858_TO_1970) * MS_PER_DAY + Math.floor(ticks / 10));
    }
    return null;
  };

  // TIME is a time of day, not a point in time: text, as PostgreSQL gives it,
  // rather than the driver's Date on 1 January 1970 in the local zone. WITH
  // TIME ZONE keeps its zone as an offset (UTC and named regions as +00:00 —
  // the same instant; the adapter carries no region table).
  const time = xsqlvar.SQLVarTime && xsqlvar.SQLVarTime.prototype;
  const timeTz = xsqlvar.SQLVarTimeTz && xsqlvar.SQLVarTimeTz.prototype;
  if (time && typeof time.decode === "function") {
    const ownTime = time.decode;
    time.decode = function (data, lowerV13, options) {
      if (!options || !options.fromcubesUtc) return ownTime.call(this, data, lowerV13, options);
      const ticks = data.readUInt();
      if (!lowerV13 || !data.readInt()) return timeText(ticks);
      return null;
    };
  }
  if (timeTz && typeof timeTz.decode === "function") {
    const ownTimeTz = timeTz.decode;
    timeTz.decode = function (data, lowerV13, options) {
      if (!options || !options.fromcubesUtc) return ownTimeTz.call(this, data, lowerV13, options);
      const ticks = data.readUInt();
      const zone = data.readInt();
      if (!lowerV13 || !data.readInt()) {
        const minutes = zone >= 0 && zone <= 2 * ONE_DAY_MINUTES ? zone - ONE_DAY_MINUTES : 0;
        const local = (((ticks + minutes * 600000) % TICKS_PER_DAY) + TICKS_PER_DAY) % TICKS_PER_DAY;
        const sign = minutes < 0 ? "-" : "+";
        const abs = Math.abs(minutes);
        return `${timeText(local)}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
      }
      return null;
    };
  }

  // Only a carrier made by wireValueFor has WIRE; any other Date is the driver's.
  for (const param of params) {
    const ownEncode = param.encode;
    param.encode = function (data) {
      const wire = this.value && this.value[WIRE];
      if (!wire) return ownEncode.call(this, data);
      if (wire.days !== undefined) data.addInt(wire.days);
      if (wire.ticks !== undefined) data.addUInt(wire.ticks);
      if (wire.zone !== undefined) data.addInt(wire.zone);
    };
    const ownBlr = param.calcBlr;
    param.calcBlr = function (blr) {
      const wire = this.value && this.value[WIRE];
      if (!wire) return ownBlr.call(this, blr);
      blr.addByte(BLR[wire.blr]);
    };
  }

  const ownExecute = conn.executeStatement;
  conn.executeStatement = function (transaction, statement, params, callback, custom) {
    if (this.options && this.options.fromcubesUtc && Array.isArray(params) && statement && statement.input) {
      params = params.map((value, i) => {
        const meta = statement.input[i];
        return (meta && wireValueFor(meta.type, value)) || value;
      });
    }
    return ownExecute.call(this, transaction, statement, params, callback, custom);
  };

  driverPatched = true;
}

/**
 * The value node-firebird should get. Dates and times stay as they came —
 * text or Date — and are encoded once the parameter's type is known (above).
 * JSON is text: Firebird has no JSON type, it lives in a text BLOB or VARCHAR.
 */
function toFirebird(value) {
  if (value instanceof Bound) {
    const v = value.value;
    if (v === null || v === undefined) return v;
    if (value.spec.category === "json") return JSON.stringify(v);
    return toFirebird(v);
  }
  if (typeof value === "bigint") return value.toString();
  // node-firebird sends every whole number past int32 as an INT64 and throws
  // outside the request (the connection then hangs) when it does not fit: 1e30
  // goes as text, which the server converts to the column's type.
  if (typeof value === "number" && Number.isInteger(value) && (value < -(2 ** 63) || value >= 2 ** 63)) {
    return String(value);
  }
  return value;
}

async function createPool(config) {
  patchDriver();
  const Firebird = require("node-firebird");

  const options = {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    role: config.role || undefined,
    encoding: "UTF8",
    lowercase_keys: false,
    // Exact numbers as text — the default decodes BIGINT, NUMERIC and DECIMAL
    // through a double; exactNumber turns the text back into a number when the
    // double would be that number.
    numericMode: "string",
    // Text BLOBs as strings rather than an asynchronous fetch function nobody
    // downstream can call.
    blobAsText: true,
    retryConnectionInterval: 1000,
    pageSize: 4096,
    fromcubesUtc: true,
    ...config.options,
  };

  const pool = Firebird.pool(Math.max(1, config.poolMax || 1), options);
  pool.__fcOptions = options;

  // Fail now on a wrong host or password, as the other adapters do.
  const probe = await getConnection(pool);
  probe.detach();
  return pool;
}

function getConnection(pool) {
  return new Promise((resolve, reject) => {
    pool.get((err, db) => (err ? reject(err) : resolve(db)));
  });
}

/** Every session runs in UTC, so CURRENT_TIMESTAMP and WITH TIME ZONE casts agree with the values sent. */
async function utcSession(db) {
  if (db.__fcUtc) return;
  try {
    await db.queryAsync("SET TIME ZONE 'UTC'", []);
  } catch {
    // Firebird 3 has no time zones; there is nothing to set.
  }
  db.__fcUtc = true;
}

/** A binary BLOB arrives as a fetch function; this reads it into a Buffer. */
function readBlob(fetch) {
  return new Promise((resolve, reject) => {
    fetch((err, _name, stream) => {
      if (err) return reject(err);
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => resolve(Buffer.concat(chunks)));
      stream.on("error", reject);
    });
  });
}

async function fromFirebirdRow(row, fields) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    const field = fields && fields.find((f) => (f.alias || f.field) === key);
    if (typeof value === "function") out[key] = await readBlob(value);
    else if (typeof value === "string" && field && /^(INT64|INT128|LONG|SHORT)$/.test(field.typeName || "")) {
      out[key] = exactNumber(value);
    } else out[key] = value;
  }
  return out;
}

async function execute(pool, compiled) {
  const db = await getConnection(pool);
  try {
    await utcSession(db);
    const result = await db.queryAsync(compiled.text, compiled.values.map(toFirebird), { withMeta: true });
    const rows = Array.isArray(result.rows) ? result.rows : result.rows ? [result.rows] : [];
    const out = [];
    for (const row of rows) out.push(await fromFirebirdRow(row, result.fields));
    const isSelect = out.length > 0 || (result.fields && result.fields.length > 0);
    return {
      rows: out,
      columns: (result.fields || []).map((f) => column(f.alias || f.field, firebirdTypeName(f))),
      rowCount: isSelect ? out.length : typeof result.affectedRows === "number" ? result.affectedRows : 0,
    };
  } finally {
    db.detach();
  }
}

async function closePool(pool) {
  await new Promise((resolve) => {
    try {
      pool.destroy(() => resolve());
    } catch {
      resolve();
    }
  });
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const code = err.gdscode;
  const options = { dialect: DIALECT, driverCode: code ?? err.code, cause: err };
  const Specific = GDS[code];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_GDS.has(code) || CONNECTION_CODES.has(err.code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = {
  dialect: DIALECT,
  createPool,
  execute,
  closePool,
  translateError,
  toFirebird,
  wireValueFor,
  WIRE,
  patchDriver,
};
