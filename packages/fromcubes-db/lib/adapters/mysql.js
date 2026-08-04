'use strict';

const {
  ConnectionError,
  QueryError,
  TimeoutError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require('../errors');

const DIALECT = 'mysql';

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
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ECONNRESET',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ER_ACCESS_DENIED_ERROR',
  'ER_BAD_DB_ERROR',
  'ER_CON_COUNT_ERROR',
]);

async function createPool(config) {
  const mysql = require('mysql2/promise');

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
    ...config.options,
  });

  const probe = await pool.getConnection();
  probe.release();

  return pool;
}

async function execute(pool, compiled) {
  const [result] = await pool.execute(compiled.text, compiled.values);

  // SELECT gives an array of rows; DML gives a ResultSetHeader.
  if (Array.isArray(result)) {
    return { rows: result, rowCount: result.length };
  }
  return {
    rows: [],
    rowCount: typeof result.affectedRows === 'number' ? result.affectedRows : 0,
    // 0 is what an UPDATE or DELETE reports, not an id — leave it out rather
    // than handing the flow a plausible-looking zero.
    insertId: result.insertId > 0 ? result.insertId : undefined,
  };
}

async function closePool(pool) {
  await pool.end();
}

function translateError(err) {
  if (!err || typeof err !== 'object') {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const options = { dialect: DIALECT, driverCode: err.errno ?? err.code, cause: err };

  const Specific = ERROR_NUMBERS[err.errno];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_CODES.has(err.code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError };
