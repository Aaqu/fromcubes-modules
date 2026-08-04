'use strict';

/**
 * Public entry point. The Node-RED nodes are thin wrappers over this, so the
 * same safe query path is available from a function node or plain Node.js:
 *
 *   const { ManagedPool } = require('node-red-contrib-fromcubes-db');
 *   const pool = new ManagedPool({ dialect: 'postgres', host: 'localhost', ... });
 *   const { rows } = await pool.query('SELECT * FROM t WHERE id = :id', { id: 5 });
 *   await pool.close();
 */

const { ManagedPool, STATES, DEFAULTS } = require('./lib/pool');
const { compile, unusedValueKeys } = require('./lib/sql/compile');
const { parseSql } = require('./lib/sql/parse');
const { DIALECTS, isDialect } = require('./lib/sql/dialect');
const { coerceParam, PARAM_TYPES } = require('./lib/params');
const errors = require('./lib/errors');

module.exports = {
  ManagedPool,
  STATES,
  DEFAULTS,
  DIALECTS,
  isDialect,
  parseSql,
  compile,
  unusedValueKeys,
  coerceParam,
  PARAM_TYPES,
  ...errors,
};
