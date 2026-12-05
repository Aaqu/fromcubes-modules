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
const { utcWallClock, hasOffset, fromUtcText } = require("./time");
const { exactNumber, vectorArray, column } = require("./read");

const DIALECT = "oracle";

const ORA_NUMBERS = {
  1: UniqueViolationError, // ORA-00001 unique constraint violated
  1400: NotNullViolationError, // cannot insert NULL
  1407: NotNullViolationError,
  2290: CheckViolationError,
  2291: ForeignKeyViolationError, // parent key not found
  2292: ForeignKeyViolationError, // child record found
  3156: TimeoutError, // call timeout
};

const CONNECTION_ORA = new Set([
  1017, // invalid credential
  12154, // TNS could not resolve connect identifier
  12505,
  12514, // listener does not know of service
  12541, // no listener
  12545,
  28000, // account locked
]);

async function createPool(config) {
  const oracledb = require("oracledb");

  // Thin mode (the default since node-oracledb 6) needs no Oracle Client
  // libraries, which keeps the Node-RED install a plain npm install.
  oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
  oracledb.fetchAsString = [oracledb.CLOB];

  const userSessionCallback = config.options && config.options.sessionCallback;
  const pool = await oracledb.createPool({
    user: config.user,
    password: config.password,
    connectString: connectStringFor(config),
    poolMin: config.poolMin,
    poolMax: config.poolMax,
    poolTimeout: Math.ceil(config.idleTimeoutMs / 1000),
    queueTimeout: config.connectTimeoutMs,
    // Bounded queue — see the MySQL adapter for the reasoning.
    queueMax: config.queueMax,
    ...config.options,
    sessionCallback: (connection, requestedTag, callback) => {
      connection
        .execute(SESSION_SETUP)
        .then(() =>
          typeof userSessionCallback === "function"
            ? userSessionCallback(connection, requestedTag, callback)
            : callback(),
        )
        .catch((err) => callback(err));
    },
  });

  pool.__queryTimeoutMs = config.queryTimeoutMs;
  return pool;
}

/**
 * Every session reads dates the way the adapter writes them: UTC, and ISO 8601
 * with a signed year (Oracle starts in 4712 BC). The NLS formats are what an
 * implicit conversion from text uses — so a timestamp kept as text for its
 * nine fractional digits lands in the column instead of failing with ORA-01843
 * — and `.` is the decimal point for an exact number sent as text whatever
 * territory the database was created with. CURRENT_TIMESTAMP and SYSDATE-free
 * defaults that depend on the session zone are therefore UTC.
 */
const SESSION_SETUP = `ALTER SESSION SET
  TIME_ZONE = '+00:00'
  NLS_DATE_FORMAT = 'SYYYY-MM-DD"T"HH24:MI:SS'
  NLS_TIMESTAMP_FORMAT = 'SYYYY-MM-DD"T"HH24:MI:SS.FF9'
  NLS_TIMESTAMP_TZ_FORMAT = 'SYYYY-MM-DD"T"HH24:MI:SS.FF9TZH:TZM'
  NLS_NUMERIC_CHARACTERS = '.,'`;

/** A year the way SYYYY reads it. Oracle has no year zero: astronomical 0 is 1 BC, -0001. */
const oracleYear = (y) => (y <= 0 ? `-${String(1 - y).padStart(4, "0")}` : String(y).padStart(4, "0"));

/**
 * What oracledb should bind. Two things make Oracle different from the other
 * drivers. oracledb reads any plain object as a bind *definition* — `{val,
 * dir, type}` — so an object from a flow either fails (NJS-044) or, worse,
 * is obeyed; every object is therefore wrapped as `{ val }` with an explicit
 * type. And a Date is bound as a local-time timestamp, so it is sent as UTC
 * text in the session's NLS format instead.
 */
function toOracle(oracledb, value) {
  if (value instanceof Bound) {
    const v = value.value;
    const isNull = v === null || v === undefined;
    switch (value.spec.category) {
      case "json":
        return { val: isNull ? null : v, type: oracledb.DB_TYPE_JSON };
      case "vector": {
        if (isNull) return { val: null, type: oracledb.DB_TYPE_VECTOR };
        const format = value.declared.format;
        const Typed = format === "float32" ? Float32Array : format === "int8" ? Int8Array : Float64Array;
        return { val: Typed.from(v), type: oracledb.DB_TYPE_VECTOR };
      }
      case "boolean":
        return { val: isNull ? null : v, type: oracledb.DB_TYPE_BOOLEAN };
      case "date":
        if (isNull) return null;
        if (v instanceof Date && inDriverRange(v)) return { val: v, type: oracledb.DB_TYPE_TIMESTAMP_TZ };
        return oracleTimestamp(v, value.type);
    }
    return toOracle(oracledb, v);
  }
  // As TIMESTAMP WITH TIME ZONE a Date names its instant, and the server turns
  // it into the session's zone — UTC — for a DATE or TIMESTAMP column.
  // Outside years 1..9999 the driver encodes whatever it is given (year 10000
  // is stored), so such a Date goes as text, which the server range-checks.
  if (value instanceof Date) {
    if (inDriverRange(value)) return { val: value, type: oracledb.DB_TYPE_TIMESTAMP_TZ };
    // The column type is unknown: whole seconds read into DATE and TIMESTAMP alike.
    return oracleTimestamp(value, value.getUTCMilliseconds() === 0 ? "date" : "timestamp");
  }
  if (typeof value === "bigint") return String(value);
  if (value !== null && typeof value === "object" && !Buffer.isBuffer(value)) {
    return { val: value, type: oracledb.DB_TYPE_JSON };
  }
  return value;
}

const inDriverRange = (date) => date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;

/** A point in time as text in the session's NLS format for that column type. */
function oracleTimestamp(value, type) {
  const wall = utcWallClock(value, { separator: "T", year: oracleYear });
  if (type === "date") return wall.slice(0, wall.indexOf("."));
  if (type === "timestamp with time zone") {
    // The offset the value was written with survives; a Date is UTC.
    if (hasOffset(value)) return keepOffset(String(value).trim());
    return `${wall}+00:00`;
  }
  return wall;
}

/** ISO text with its own offset, rewritten into NLS_TIMESTAMP_TZ_FORMAT. */
function keepOffset(text) {
  const m =
    /^([+-]?\d{4,})-(\d{2})-(\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)$/i.exec(
      text,
    );
  if (!m) return text;
  const [, y, mo, d, h, mi, sec = "00", frac = "0", zone] = m;
  const offset = /^z$/i.test(zone)
    ? "+00:00"
    : zone.length === 3
      ? `${zone}:00`
      : zone.replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  return `${y}-${mo}-${d}T${h.padStart(2, "0")}:${mi}:${sec}.${frac}${offset}`;
}

/**
 * The read side: oracledb (Thin) decodes DATE and TIMESTAMP into a Date whose
 * *local* fields hold the stored wall clock. Here that wall clock is UTC, so
 * the same fields are read back as UTC. Oracle's year is signed with no year
 * zero (-4712 is 4712 BC), a Date's is astronomical (-4711). TIMESTAMP WITH
 * TIME ZONE already names its instant and is left to the driver.
 */
function utcFetch(oracledb) {
  const asUtc = new Set([oracledb.DB_TYPE_DATE, oracledb.DB_TYPE_TIMESTAMP, oracledb.DB_TYPE_TIMESTAMP_LTZ]);
  return (metadata) => {
    if (asUtc.has(metadata.dbType)) return { converter: localFieldsAsUtc };
    switch (metadata.dbType) {
      // NUMBER is fetched as text and becomes a number only when the double is
      // exactly it: oracledb's own conversion turned 9007199254740993 into
      // …992 and 38-digit values into their first 17 digits.
      case oracledb.DB_TYPE_NUMBER:
        return { type: oracledb.STRING, converter: exactNumber };
      // A LOB arrives as a Lob stream object otherwise — nothing a flow can
      // use, and the debug sidebar chokes on it.
      case oracledb.DB_TYPE_CLOB:
      case oracledb.DB_TYPE_NCLOB:
        return { type: oracledb.STRING };
      case oracledb.DB_TYPE_BLOB:
        return { type: oracledb.BUFFER };
      case oracledb.DB_TYPE_VECTOR:
        return { converter: vectorArray };
    }
    return undefined;
  };
}

function localFieldsAsUtc(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return d;
  const utc = new Date(
    Date.UTC(2000, d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()),
  );
  const year = d.getFullYear();
  utc.setUTCFullYear(year < 0 ? year + 1 : year);
  return utc;
}

// PL/SQL's own ceiling for a VARCHAR2 or RAW variable.
const PLSQL_MAX = 32767;

/**
 * An OUT bind: what the driver receives, and how that becomes the value a row
 * of the same type would have held. Numbers arrive as text and become numbers
 * only when that is exact; DATE and TIMESTAMP carry UTC wall-clock fields,
 * exactly as utcFetch reads them in a row.
 */
function outBind(oracledb, out) {
  const d = out.declared || {};
  const size = d.length !== undefined ? d.length : PLSQL_MAX;
  switch (out.spec.category) {
    case "integer":
    case "number":
      if (out.type === "binary_float" || out.type === "binary_double") {
        return { bind: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }, read: (v) => v };
      }
      return { bind: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: 200 }, read: exactNumber };
    case "date":
      if (out.type === "timestamp with time zone") {
        return { bind: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_TIMESTAMP_TZ }, read: (v) => v };
      }
      return { bind: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_TIMESTAMP }, read: localFieldsAsUtc };
    case "binary":
      return { bind: { dir: oracledb.BIND_OUT, type: oracledb.BUFFER, maxSize: size }, read: (v) => v };
    case "boolean":
      return { bind: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_BOOLEAN }, read: (v) => v };
    case "json":
      return { bind: { dir: oracledb.BIND_OUT, type: oracledb.DB_TYPE_JSON }, read: (v) => v };
    default:
      // Text, and everything Oracle spells as text: intervals, rowids. Sized in
      // bytes, so a varchar2(10 CHAR) of four-byte characters still fits.
      return {
        bind: { dir: oracledb.BIND_OUT, type: oracledb.STRING, maxSize: Math.min(size * 4, PLSQL_MAX) },
        read: (v) => v,
      };
  }
}

/** Oracle's NLS text for a point in time (SESSION_SETUP's formats) read back as the instant it names. */
function fromNlsText(text) {
  const t = String(text).trim();
  const date = fromUtcText(t);
  const zone = /([+-])(\d{2}):(\d{2})$/.exec(t);
  if (!zone || Number.isNaN(date.getTime())) return date;
  const minutes = (zone[1] === "-" ? -1 : 1) * (Number(zone[2]) * 60 + Number(zone[3]));
  return new Date(date.getTime() - minutes * 60000);
}

/**
 * An IN OUT bind: the OUT bind of the declared type (outBind), carrying the
 * message's value in the form that bind type takes. One type serves both
 * directions, so:
 *
 * - numbers travel as text, both ways — exact on the way in (never through a
 *   double), exactNumber on the way back, as for OUT;
 * - points in time travel as text in the session's NLS formats, both ways.
 *   A Date bind is read through the process's local fields by the driver, and
 *   text keeps the nine fractional digits, the offset and the years outside
 *   1..9999 that a Date would lose. Back, the text is read as UTC — the same
 *   instant a row of that type gives;
 * - text and RAW are capped by PL/SQL at 32767 bytes, so a longer value is
 *   refused here rather than by the driver mid-call.
 *
 * @param {object} oracledb
 * @param {InOut} inout
 * @param {string} name   the placeholder's name, for the error
 */
function inOutBind(oracledb, inout, name) {
  const v = inout.value;
  const isNull = v === null || v === undefined;
  const { bind, read } = outBind(oracledb, inout);
  const both = { ...bind, dir: oracledb.BIND_INOUT };
  const tooLong = (bytes) => {
    if (bytes > PLSQL_MAX) {
      throw new ParameterError(
        `Parameter :${name} — Oracle returns at most ${PLSQL_MAX} bytes through an IN OUT parameter, got ${bytes}`,
        { dialect: DIALECT },
      );
    }
  };
  switch (inout.spec.category) {
    case "integer":
    case "number":
      if (both.type === oracledb.NUMBER) return { bind: { ...both, val: isNull ? null : Number(v) }, read };
      return { bind: { ...both, val: isNull ? null : String(v) }, read };
    case "date":
      return {
        bind: {
          dir: oracledb.BIND_INOUT,
          type: oracledb.STRING,
          maxSize: 64,
          val: isNull ? null : oracleTimestamp(v, inout.type),
        },
        read: fromNlsText,
      };
    case "binary":
      if (!isNull) tooLong(v.length);
      return {
        bind: { ...both, maxSize: Math.max(both.maxSize, isNull ? 0 : v.length), val: isNull ? null : v },
        read,
      };
    case "boolean":
    case "json":
      return { bind: { ...both, val: isNull ? null : v }, read };
    default: {
      const text = isNull ? null : typeof v === "string" ? v : JSON.stringify(v);
      const bytes = text === null ? 0 : Buffer.byteLength(text);
      tooLong(bytes);
      return { bind: { ...both, maxSize: Math.max(both.maxSize, bytes), val: text }, read };
    }
  }
}

async function execute(pool, compiled, options = {}) {
  const oracledb = require("oracledb");
  const outs = {};
  const nameOf = (key) => (Object.entries(compiled.outputs || {}).find(([, k]) => k === key) || [key])[0];
  const values = Object.fromEntries(
    Object.entries(compiled.values).map(([k, v]) => {
      if (!(v instanceof Out)) return [k, toOracle(oracledb, v)];
      outs[k] = v instanceof InOut ? inOutBind(oracledb, v, nameOf(k)) : outBind(oracledb, v);
      return [k, outs[k].bind];
    }),
  );
  const connection = await pool.getConnection();

  // callTimeout aborts the round trip driver-side, so a hung statement releases
  // its pool slot instead of holding it until the server gives up.
  if (pool.__queryTimeoutMs) connection.callTimeout = pool.__queryTimeoutMs;

  try {
    const result = await connection.execute(compiled.text, values, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      fetchTypeHandler: utcFetch(oracledb),
      autoCommit: true,
    });
    // A PL/SQL block hands its DBMS_SQL.RETURN_RESULT cursors back as
    // implicitResults, read through the same fetchTypeHandler as plain rows.
    // A plain SELECT is the one set it produced; a block that returned no
    // cursor produced none.
    // Only a statement with OUT binds answers with `output`.
    const extra = {};
    if (Object.keys(outs).length > 0) {
      const binds = result.outBinds || {};
      extra.output = Object.fromEntries(
        Object.entries(outs).map(([key, out]) => {
          const value = binds[key];
          return [key, value === null || value === undefined ? null : out.read(value)];
        }),
      );
    }
    if (options.resultSets) {
      if (Array.isArray(result.implicitResults)) return { sets: result.implicitResults, ...extra };
      return { sets: Array.isArray(result.rows) ? [result.rows] : [], ...extra };
    }
    return {
      rows: result.rows || [],
      rowCount: typeof result.rowsAffected === "number" ? result.rowsAffected : (result.rows || []).length,
      // Oracle's names: NUMBER, VARCHAR2, TIMESTAMP WITH TIME ZONE …
      columns: (result.metaData || []).map((m) => column(m.name, m.dbTypeName)),
      ...extra,
    };
  } finally {
    // Always returns the session to the pool, including on error and timeout.
    await connection.close().catch(() => {});
  }
}

async function closePool(pool) {
  // 10 s drain, then force. Node-RED gives a node 15 s to close.
  await pool.close(10);
}

function connectStringFor(config) {
  if (config.options && config.options.connectString) return config.options.connectString;
  if (config.connectString) return config.connectString;
  const port = config.port || 1521;
  return `${config.host}:${port}/${config.database}`;
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const num = err.errorNum;
  const options = { dialect: DIALECT, driverCode: num ?? err.code, cause: err };
  const message = err.message || String(err);

  if (typeof err.code === "string" && /DPI-1067|NJS-05\d\d/.test(err.code)) {
    return new TimeoutError(message, options);
  }
  const Specific = ORA_NUMBERS[num];
  if (Specific) return new Specific(message, options);
  if (CONNECTION_ORA.has(num)) return new ConnectionError(message, options);
  // NJS-040 (no free session in time), NJS-047 (no such pool) and NJS-50x
  // (connection closed, lost, TLS) are about reaching the database. The rest of
  // the NJS-04x range is about the statement — NJS-044 is a malformed bind —
  // and must not read as an outage.
  if (typeof err.code === "string" && /^NJS-(?:04[07]|50\d)$/.test(err.code)) {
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
  toOracle,
  outBind,
  inOutBind,
  SESSION_SETUP,
};
