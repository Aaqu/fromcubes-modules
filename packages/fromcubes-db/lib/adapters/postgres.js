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

const DIALECT = 'postgres';

// https://www.postgresql.org/docs/current/errcodes-appendix.html
const SQLSTATE = {
  23505: UniqueViolationError,
  23503: ForeignKeyViolationError,
  23502: NotNullViolationError,
  23514: CheckViolationError,
  57014: TimeoutError, // query_canceled — what statement_timeout raises
};

const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ECONNRESET',
  'EPIPE',
  '28P01', // invalid_password
  '28000', // invalid_authorization_specification
  '3D000', // invalid_catalog_name
  '53300', // too_many_connections
]);

async function createPool(config) {
  const { Pool } = require('pg');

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
    application_name: 'node-red-fromcubes-db',
    ...config.options,
  });

  // Without this listener an error on an idle client is an unhandled 'error'
  // event, which takes the whole Node-RED process down.
  const onError = (err) => config.onPoolError(translateError(err));
  pool.on('error', onError);
  pool.__onError = onError;

  // Fail fast on bad credentials/host instead of surfacing it on first message.
  const probe = await pool.connect();
  probe.release();

  return pool;
}

async function execute(pool, compiled) {
  const result = await pool.query({ text: compiled.text, values: compiled.values });
  return {
    rows: Array.isArray(result.rows) ? result.rows : [],
    rowCount: typeof result.rowCount === 'number' ? result.rowCount : 0,
    command: result.command,
  };
}

async function closePool(pool) {
  if (pool.__onError) pool.off('error', pool.__onError);
  await pool.end();
}

function translateError(err) {
  if (!err || typeof err !== 'object') {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const code = err.code;
  const options = { dialect: DIALECT, driverCode: code, cause: err };

  const Specific = SQLSTATE[code];
  if (Specific) return new Specific(err.message, options);
  if (CONNECTION_CODES.has(code)) return new ConnectionError(err.message, options);
  return new QueryError(err.message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError };
