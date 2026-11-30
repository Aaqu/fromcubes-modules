"use strict";

/**
 * Stands in for the real connection node so the query node can be tested
 * without a database. It uses the real ManagedPool with a fake driver, so pool
 * lifecycle behaviour (retain/release/close) is exercised for real.
 *
 * It registers the production type name on purpose: at runtime the query node
 * only cares that the referenced node exposes acquire().
 */

const { ManagedPool } = require("../../../lib/pool");
const { QueryError, ConnectionError, UniqueViolationError } = require("../../../lib/errors");

const state = {
  created: 0,
  closed: 0,
  executed: [],
  behavior: "ok",
  rows: [
    { id: 1, first_name: "ann" },
    { id: 2, first_name: "bob" },
  ],
  // What the driver returns for the "result sets" shape.
  sets: [[{ id: 1 }], [], [{ id: 2 }, { id: 3 }]],
  // The options each execute() was called with.
  options: [],
  // What the statement writes to its output parameters, by name.
  outputs: { total: 42, rc: 0 },
};

function reset() {
  state.created = 0;
  state.closed = 0;
  state.executed = [];
  state.behavior = "ok";
  state.rows = [
    { id: 1, first_name: "ann" },
    { id: 2, first_name: "bob" },
  ];
  state.sets = [[{ id: 1 }], [], [{ id: 2 }, { id: 3 }]];
  state.options = [];
  state.outputs = { total: 42, rc: 0 };
}

/** The driver's answer for output placeholders: by bind key, as mssql and oracledb give it. */
function outputOf(compiled) {
  if (!compiled.outputs) return {};
  return {
    output: Object.fromEntries(
      Object.entries(compiled.outputs).map(([name, key]) => [key, name in state.outputs ? state.outputs[name] : null]),
    ),
  };
}

function makeAdapter() {
  return {
    dialect: "postgres",
    async createPool() {
      state.created++;
      if (state.behavior === "connectFail") throw new ConnectionError("connection refused");
      return {};
    },
    async execute(pool, compiled, options = {}) {
      state.executed.push(compiled);
      state.options.push(options);
      if (state.behavior === "queryFail") throw new QueryError("syntax error");
      if (state.behavior === "duplicate") throw new UniqueViolationError("duplicate key");
      if (state.behavior === "hang") return new Promise(() => {});
      if (state.behavior === "slow") await new Promise((r) => setTimeout(r, 25));
      if (state.behavior === "insert") return { rows: [], rowCount: 1, insertId: 42 };
      if (options.resultSets) return { sets: state.sets.map((set) => set.slice()), ...outputOf(compiled) };
      return { rows: state.rows.slice(), rowCount: state.rows.length, ...outputOf(compiled) };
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

    // The product decides what the query node may do (result sets), as on the
    // real connection node, which carries it as `dialect`. Left unset unless a
    // test names one: with a product, bindParam returns Bound values, and the
    // older tests here read the plain ones.
    if (config.dialect) node.dialect = config.dialect;
    node.pool = new ManagedPool({
      dialect: config.dialect || "postgres",
      adapter: makeAdapter(),
      queryTimeoutMs: config.queryTimeoutMs === undefined ? 30000 : config.queryTimeoutMs,
    });

    node.acquire = function () {
      node.pool.retain();
      return node.pool;
    };

    node.on("close", function (removed, done) {
      const finish = typeof done === "function" ? done : removed;
      node.pool.close({ drainMs: 50 }).then(() => finish());
    });
  }

  RED.nodes.registerType("fromcubes-db-connection", FakeConnectionNode);
};

module.exports.state = state;
module.exports.reset = reset;
