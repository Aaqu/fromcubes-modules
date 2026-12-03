"use strict";

const { ParameterError } = require("../errors");
const { byDatabase, PRODUCT_IDS } = require("../sql/dialect");

// Required lazily: loading four database drivers when a flow uses one of them
// wastes memory and startup time in a Node-RED process.
//
// Keyed by engine. A product that needs its own driver — say MariaDB moving off
// mysql2 — gets an entry under its own id here and byDatabase prefers it.
const LOADERS = {
  postgres: () => require("./postgres"),
  mysql: () => require("./mysql"),
  mssql: () => require("./mssql"),
  oracle: () => require("./oracle"),
  sqlite: () => require("./sqlite"),
  firebird: () => require("./firebird"),
  clickhouse: () => require("./clickhouse"),
  // Loads nothing native by itself: @duckdb/node-api is required on the first
  // connect, so a platform without its binary fails only DuckDB connections.
  duckdb: () => require("./duckdb"),
  // The client library is required on the first connect too: it loads a few
  // hundred protobuf definitions nobody else needs.
  spanner: () => require("./spanner"),
};

const cache = new Map();

function adapterFor(dialect) {
  const cached = cache.get(dialect);
  if (cached) return cached;

  const load = byDatabase(LOADERS, dialect);
  if (!load) {
    throw new ParameterError(`Unknown dialect "${dialect}". Expected one of: ${PRODUCT_IDS.join(", ")}`);
  }

  const adapter = load();
  cache.set(dialect, adapter);
  return adapter;
}

module.exports = { adapterFor };
