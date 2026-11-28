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

const DIALECT = 'oracle';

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
  const oracledb = require('oracledb');

  // Thin mode (the default since node-oracledb 6) needs no Oracle Client
  // libraries, which keeps the Node-RED install a plain npm install.
  oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
  oracledb.fetchAsString = [oracledb.CLOB];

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
  });

  pool.__queryTimeoutMs = config.queryTimeoutMs;
  return pool;
}

async function execute(pool, compiled) {
  const oracledb = require('oracledb');
  const connection = await pool.getConnection();

  // callTimeout aborts the round trip driver-side, so a hung statement releases
  // its pool slot instead of holding it until the server gives up.
  if (pool.__queryTimeoutMs) connection.callTimeout = pool.__queryTimeoutMs;

  try {
    const result = await connection.execute(compiled.text, compiled.values, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      autoCommit: true,
    });
    return {
      rows: result.rows || [],
      rowCount:
        typeof result.rowsAffected === 'number' ? result.rowsAffected : (result.rows || []).length,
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
  if (!err || typeof err !== 'object') {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const num = err.errorNum;
  const options = { dialect: DIALECT, driverCode: num ?? err.code, cause: err };
  const message = err.message || String(err);

  if (typeof err.code === 'string' && /DPI-1067|NJS-05\d\d/.test(err.code)) {
    return new TimeoutError(message, options);
  }
  const Specific = ORA_NUMBERS[num];
  if (Specific) return new Specific(message, options);
  if (CONNECTION_ORA.has(num)) return new ConnectionError(message, options);
  if (typeof err.code === 'string' && /^NJS-04[0-9]/.test(err.code)) {
    return new ConnectionError(message, options);
  }
  return new QueryError(message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError };
