'use strict';

const { ManagedPool } = require('../lib/pool');
const { isDialect } = require('../lib/sql/dialect');
const { driverConfigFor } = require('../lib/settings');

module.exports = function (RED) {
  /**
   * Holds one connection pool shared by every query node that points at it.
   * The pool itself connects lazily, so an unused connection costs nothing.
   */
  function FromcubesDbConnectionNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.dialect = config.dialect;
    node.label = config.name || `${config.dialect}://${config.host}/${config.database}`;

    if (!isDialect(config.dialect)) {
      node.error(`Unsupported dialect: ${config.dialect}`);
      return;
    }

    let advanced = {};
    if (config.options && String(config.options).trim() !== '') {
      try {
        advanced = JSON.parse(config.options);
      } catch (err) {
        node.error(`Advanced options must be valid JSON: ${err.message}`);
        return;
      }
    }

    // The dialect-specific dialog fields become driver configuration here;
    // Advanced JSON is merged on top for anything no field covers.
    let driverConfig;
    try {
      driverConfig = driverConfigFor(config.dialect, config, advanced);
    } catch (err) {
      node.error(err.message);
      return;
    }

    const credentials = node.credentials || {};

    node.pool = new ManagedPool({
      dialect: config.dialect,
      host: config.host,
      port: config.port === '' || config.port === undefined ? undefined : Number(config.port),
      database: config.database,
      user: credentials.user,
      password: credentials.password,
      poolMin: config.poolMin,
      poolMax: config.poolMax,
      idleTimeoutMs: config.idleTimeoutMs,
      connectTimeoutMs: config.connectTimeoutMs,
      queryTimeoutMs: config.queryTimeoutMs,
      queueMax: config.queueMax,
      undefinedAsNull: config.undefinedAsNull === true,
      ...driverConfig,
    });

    /** Query nodes call this so the pool lives exactly as long as it is used. */
    node.acquire = function acquire() {
      node.pool.retain();
      return node.pool;
    };

    node.on('close', function (removed, done) {
      const finish = typeof done === 'function' ? done : removed;
      // close() always resolves, so done() is never skipped and Node-RED does
      // not have to fall back on its 15 s timeout.
      node.pool
        .close()
        .catch((err) => node.error(`Error closing connection: ${err.message}`))
        .then(() => finish());
    });
  }

  RED.nodes.registerType('fromcubes-db-connection', FromcubesDbConnectionNode, {
    credentials: {
      user: { type: 'text' },
      password: { type: 'password' },
    },
  });
};
