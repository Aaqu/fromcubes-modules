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
const { utcWallClock } = require("./time");
const { column } = require("./read");
const { byDatabase } = require("../sql/dialect");

const DIALECT = "mysql";

const ERROR_NUMBERS = {
  1062: UniqueViolationError, // ER_DUP_ENTRY
  1169: UniqueViolationError, // ER_DUP_UNIQUE
  1451: ForeignKeyViolationError, // row is referenced
  1452: ForeignKeyViolationError, // no referenced row
  1048: NotNullViolationError,
  3819: CheckViolationError,
  3024: TimeoutError, // max_execution_time exceeded
};

const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_SEQUENCE_TIMEOUT",
  "ER_ACCESS_DENIED_ERROR",
  "ER_BAD_DB_ERROR",
  "ER_CON_COUNT_ERROR",
  "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED", // caching_sha2_password without TLS
]);

/**
 * The session time_zone matching mysql2's `timezone` option, or null to leave
 * the server's. Only "Z" and ±HH:MM qualify; the result is a fixed shape, never
 * the user's text, because it is spliced into a SET statement.
 */
function sessionTimeZone(timezone) {
  if (/^z$/i.test(timezone)) return "+00:00";
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(timezone));
  return m ? `${m[1]}${m[2]}:${m[3]}` : null;
}

/**
 * How many prepared statements mysql2 keeps open per connection (its LRU
 * closes the oldest past this). Every value is bound through a prepared
 * statement, so a connection serving many query nodes collects one per
 * distinct SQL text. OceanBase refuses the 51st on a session ("maximum open
 * prepared statement handles exceeded" — its `open_cursors`, default 50,
 * measured); mysql2's own default is 16000.
 */
const PREPARED_PER_CONNECTION = { oceanbase: 32 };

async function createPool(config) {
  const mysql = require("mysql2/promise");
  const prepared = config.dialect ? byDatabase(PREPARED_PER_CONNECTION, config.dialect) : undefined;

  const pool = mysql.createPool({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    connectionLimit: config.poolMax,
    connectTimeout: config.connectTimeoutMs,
    idleTimeout: config.idleTimeoutMs,
    waitForConnections: true,
    // A bounded queue: under overload callers get an error instead of piling up
    // messages in memory until the process dies.
    queueLimit: config.queueMax,
    enableKeepAlive: true,
    // Values are bound as parameters, so multi-statement SQL is never needed and
    // leaving it off removes a whole class of injection escalation.
    multipleStatements: false,
    // Dates travel as UTC, like on every other product (see ./time.js) …
    timezone: "Z",
    // A BIGINT past 2^53 as text instead of a double that is a different
    // number; DECIMAL is text already.
    supportBigNumbers: true,
    ...(prepared ? { maxPreparedStatements: prepared } : {}),
    ...config.options,
  });

  // … and the session reads them in the same zone, so a TIMESTAMP column —
  // which the server converts from the session zone — stores the instant that
  // was sent, not one shifted by the server's own zone. NOW() is UTC in these
  // sessions. The connection's Timezone field still wins; "local" leaves the
  // session on the server's default, as before this policy.
  const sessionZone = sessionTimeZone((config.options && config.options.timezone) || "Z");
  if (sessionZone) {
    pool.pool.on("connection", (connection) => {
      connection.query(`SET time_zone = '${sessionZone}'`);
    });
  }

  const probe = await pool.getConnection();
  probe.release();

  return pool;
}

/**
 * The value mysql2 should send. JSON goes as text: mysql2 sends an object with
 * the binary character set, which a JSON column refuses. A bit string becomes
 * the bytes it spells — sent as text, '101' is three bytes, not three bits. A
 * vector is its float32 bytes, which a VECTOR column takes as they are — or,
 * where the catalogue says `bindAs: "text"` (TiDB), its `[1,2.5]` text.
 */
function toMysql(value) {
  if (value instanceof Bound) {
    const v = value.value;
    if (v === null || v === undefined) return v;
    switch (value.spec.category) {
      case "json":
        return JSON.stringify(v);
      case "vector": {
        if (value.spec.bindAs === "text") return JSON.stringify(Array.from(v));
        const bytes = Buffer.alloc(v.length * 4);
        v.forEach((n, i) => bytes.writeFloatLE(n, i * 4));
        return bytes;
      }
      case "date": {
        // Written out here rather than by mysql2, which would hand a DATE
        // column 23:59:59.999 and let the server round it into the next day.
        const wall = utcWallClock(v);
        return value.type === "date" ? wall.slice(0, wall.indexOf(" ")) : wall;
      }
    }
    if (value.type === "bit" && typeof v === "string") return bitBytes(v);
    return toMysql(v);
  }
  return value;
}

function bitBytes(bits) {
  const padded = bits.padStart(Math.max(8, Math.ceil(bits.length / 8) * 8), "0");
  const bytes = Buffer.alloc(padded.length / 8);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(padded.slice(i * 8, i * 8 + 8), 2);
  return bytes;
}

/**
 * What mysql2 hands back for a CALL: one array of rows per SELECT the
 * procedure ran, then the CALL's own ResultSetHeader. A plain SELECT is a
 * single array of row objects; DML is a lone ResultSetHeader.
 */
const isHeader = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && value.constructor.name === "ResultSetHeader";

function setsOf(result) {
  if (!Array.isArray(result)) return [];
  if (result.length > 0 && isHeader(result[result.length - 1])) {
    return result.filter((element) => Array.isArray(element));
  }
  return [result];
}

// The wire protocol's column types under the names the SQL uses (what
// information_schema.COLUMNS.DATA_TYPE says). Blob types carry text columns
// too; the character set tells them apart (63 = binary).
const MYSQL_TYPES = {
  0: "decimal",
  1: "tinyint",
  2: "smallint",
  3: "int",
  4: "float",
  5: "double",
  6: "null",
  7: "timestamp",
  8: "bigint",
  9: "mediumint",
  10: "date",
  11: "time",
  12: "datetime",
  13: "year",
  14: "date",
  15: "varchar",
  16: "bit",
  242: "vector",
  245: "json",
  246: "decimal",
  247: "enum",
  248: "set",
  253: "varchar",
  254: "char",
  255: "geometry",
};
const BLOBS = { 249: "tiny", 250: "medium", 251: "long", 252: "" };
const BINARY_CHARSET = 63;

function mysqlTypeName(field) {
  const code = field.columnType;
  if (code in BLOBS) return `${BLOBS[code]}${field.characterSet === BINARY_CHARSET ? "blob" : "text"}`;
  if ((code === 253 || code === 254) && field.characterSet === BINARY_CHARSET) {
    return code === 253 ? "varbinary" : "binary";
  }
  return MYSQL_TYPES[code] || null;
}

function mysqlColumns(fields) {
  // A CALL answers with one field list per set: the columns of the first, as
  // its rows are what a plain shape reads.
  const list = Array.isArray(fields) && Array.isArray(fields[0]) ? fields[0] : fields;
  return (Array.isArray(list) ? list : []).filter(Boolean).map((field) => column(field.name, mysqlTypeName(field)));
}

async function execute(pool, compiled, options = {}) {
  const [result, fields] = await pool.execute(compiled.text, compiled.values.map(toMysql));

  // Values are read by the pool's own settings (supportBigNumbers, UTC), the
  // same for every set as for a single result.
  if (options.resultSets) return { sets: setsOf(result) };

  // SELECT gives an array of rows; DML gives a ResultSetHeader.
  if (Array.isArray(result)) {
    return { rows: result, rowCount: result.length, columns: mysqlColumns(fields) };
  }
  return {
    rows: [],
    columns: [],
    rowCount: typeof result.affectedRows === "number" ? result.affectedRows : 0,
    // 0 is what an UPDATE or DELETE reports, not an id — leave it out rather
    // than handing the flow a plausible-looking zero.
    insertId: result.insertId > 0 ? result.insertId : undefined,
  };
}

async function closePool(pool) {
  await pool.end();
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const options = { dialect: DIALECT, driverCode: err.errno ?? err.code, cause: err };

  const Specific = ERROR_NUMBERS[err.errno];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_CODES.has(err.code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = {
  dialect: DIALECT,
  PREPARED_PER_CONNECTION,
  createPool,
  execute,
  closePool,
  translateError,
  toMysql,
  sessionTimeZone,
  setsOf,
};
