'use strict';

/**
 * Stands in for the real connection node so the query node can be tested
 * without a database. It uses the real ManagedPool with a fake driver, so pool
 * lifecycle behaviour (retain/release/close) is exercised for real.
 *
 * It registers the production type name on purpose: at runtime the query node
 * only cares that the referenced node exposes acquire().
 */

const { ManagedPool } = require('../../../lib/pool');
const { QueryError, ConnectionError, UniqueViolationError } = require('../../../lib/errors');

const state = {
  created: 0,
  closed: 0,
  executed: [],
  behavior: 'ok',
  rows: [
    { ID: 1, FIRST_NAME: 'ann' },
    { ID: 2, FIRST_NAME: 'bob' },
  ],
};

function reset() {
  state.created = 0;
  state.closed = 0;
  state.executed = [];
  state.behavior = 'ok';
  state.rows = [
    { ID: 1, FIRST_NAME: 'ann' },
    { ID: 2, FIRST_NAME: 'bob' },
  ];
}

function makeAdapter() {
  return {
    dialect: 'postgres',
    async createPool() {
      state.created++;
      if (state.behavior === 'connectFail') throw new ConnectionError('connection refused');
      return {};
    },
    async execute(pool, compiled) {
      state.executed.push(compiled);
      if (state.behavior === 'queryFail') throw new QueryError('syntax error');
      if (state.behavior === 'duplicate') throw new UniqueViolationError('duplicate key');
      if (state.behavior === 'hang') return new Promise(() => {});
      return { rows: state.rows.slice(), rowCount: state.rows.length };
    },
    async closePool() {
      state.closed++;
    },
    translateError(err) {
      return err instanceof Error ? err : new QueryError(String(err));
    },
  };
}

module.exports = function (RED) {
  function FakeConnectionNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;

    node.pool = new ManagedPool({
      dialect: 'postgres',
      adapter: makeAdapter(),
      caseStyle: config.caseStyle || 'preserve',
      queryTimeoutMs: config.queryTimeoutMs === undefined ? 30000 : config.queryTimeoutMs,
    });

    node.acquire = function () {
      node.pool.retain();
      return node.pool;
    };

    node.on('close', function (removed, done) {
      const finish = typeof done === 'function' ? done : removed;
      node.pool.close({ drainMs: 50 }).then(() => finish());
    });
  }

  RED.nodes.registerType('fromcubes-db-connection', FakeConnectionNode);
};

module.exports.state = state;
module.exports.reset = reset;
