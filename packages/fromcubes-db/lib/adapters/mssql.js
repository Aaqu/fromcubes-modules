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

const DIALECT = 'mssql';

const ERROR_NUMBERS = {
  2601: UniqueViolationError, // duplicate key in unique index
  2627: UniqueViolationError, // unique constraint
  547: ForeignKeyViolationError, // also raised for CHECK, refined below
  515: NotNullViolationError,
  1205: QueryError, // deadlock victim
};

const CONNECTION_CODES = new Set([
  'ELOGIN',
  'ESOCKET',
  'ECONNCLOSED',
  'ENOTOPEN',
  'ENOCONN',
  'EINSTLOOKUP',
]);

async function createPool(config) {
  const sql = require('mssql');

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
  pool.on('error', onError);
  pool.__onError = onError;

  await pool.connect();
  return pool;
}

async function execute(pool, compiled) {
  const request = pool.request();
  // mssql infers the SQL type from the JS value. Every value goes through
  // request.input(), never into the statement text.
  for (const [key, value] of Object.entries(compiled.values)) {
    request.input(key, value);
  }

  const result = await request.query(compiled.text);
  const rows = result.recordset || [];
  const affected = Array.isArray(result.rowsAffected)
    ? result.rowsAffected.reduce((a, b) => a + b, 0)
    : 0;

  return { rows, rowCount: rows.length > 0 ? rows.length : affected };
}

async function closePool(pool) {
  if (pool.__onError) pool.removeListener('error', pool.__onError);
  await pool.close();
}

function translateError(err) {
  if (!err || typeof err !== 'object') {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const number = err.number ?? (err.originalError && err.originalError.number);
  const options = { dialect: DIALECT, driverCode: number ?? err.code, cause: err };
  const message = err.message || String(err);

  if (err.code === 'ETIMEOUT' || err.code === 'ETIMEDOUT') {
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

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError };
