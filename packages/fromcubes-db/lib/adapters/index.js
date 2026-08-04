'use strict';

const { ParameterError } = require('../errors');

// Required lazily: loading four database drivers when a flow uses one of them
// wastes memory and startup time in a Node-RED process.
const LOADERS = {
  postgres: () => require('./postgres'),
  mysql: () => require('./mysql'),
  mssql: () => require('./mssql'),
  oracle: () => require('./oracle'),
  sqlite: () => require('./sqlite'),
};

const cache = new Map();

function adapterFor(dialect) {
  const cached = cache.get(dialect);
  if (cached) return cached;

  const load = LOADERS[dialect];
  if (!load) {
    throw new ParameterError(
      `Unknown dialect "${dialect}". Expected one of: ${Object.keys(LOADERS).join(', ')}`,
    );
  }

  const adapter = load();
  cache.set(dialect, adapter);
  return adapter;
}

module.exports = { adapterFor };
