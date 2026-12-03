"use strict";

const { ParameterError } = require("../errors");
const { parseSql } = require("./parse");
const { byDatabase } = require("./dialect");
const { Out } = require("../bound");

// All three tables are keyed by engine, and looked up through byDatabase, so a
// product that ever needs its own binding rule can be added by id without
// touching the code below.

const BINDING = {
  postgres: "positional",
  mysql: "positional",
  sqlite: "positional",
  mssql: "named",
  oracle: "named",
  firebird: "positional",
  clickhouse: "named",
  duckdb: "positional",
  spanner: "named",
};

/** Whether one bound value can be referenced by several placeholders. */
const REUSABLE = {
  postgres: true,
  mysql: false, // `?` is strictly positional
  sqlite: false, // same
  mssql: true,
  oracle: true,
  firebird: false, // `?` is strictly positional
  clickhouse: true,
  duckdb: true, // `$1` may appear more than once, as on PostgreSQL
  spanner: true,
};

/** How a bound value is spelled: index for positional, key for named. */
const PLACEHOLDER = {
  postgres: (index) => `$${index}`,
  mysql: () => "?",
  sqlite: () => "?",
  mssql: (key) => `@${key}`,
  oracle: (key) => `:${key}`,
  firebird: () => "?",
  // One fixed type for every value, so the text depends on the SQL alone: the
  // server converts the string to the column's type. Never the declared type —
  // that is a check, not SQL.
  clickhouse: (key) => `{${key}:Nullable(String)}`,
  duckdb: (index) => `$${index}`,
  // GoogleSQL query parameters: @p1, its value under `p1` in `params`.
  spanner: (key) => `@${key}`,
};

/**
 * Turns SQL with `:name` placeholders into what the driver expects, binding
 * every value as a parameter. The emitted text depends only on the SQL, never
 * on the values.
 *
 * @param {string|import('./parse').ParsedSql} sql
 * @param {Record<string, unknown>} values
 * @param {string} dialect
 * @param {{ undefinedAsNull?: boolean }} [options]
 * @returns {{ dialect: string, binding: 'positional'|'named', text: string, values: unknown[]|Record<string, unknown> }}
 */
function compile(sql, values, dialect, options = {}) {
  const parsed = typeof sql === "string" ? parseSql(sql, dialect) : sql;
  if (parsed.dialect !== dialect) {
    throw new ParameterError(`SQL was parsed for "${parsed.dialect}" but compiled for "${dialect}"`, { dialect });
  }

  assertAllPresent(parsed, values, dialect, options);

  const binding = byDatabase(BINDING, dialect);
  const reusable = byDatabase(REUSABLE, dialect);
  const spell = byDatabase(PLACEHOLDER, dialect);
  if (!binding || !spell) throw new ParameterError(`Unknown dialect: ${dialect}`, { dialect });

  const positional = [];
  const named = {};
  /** name -> placeholder text already emitted, for dialects that allow reuse */
  const emitted = new Map();
  /** name -> bind key of an output placeholder, read back after the statement */
  const outputs = {};

  let text = "";

  const bind = (value) => {
    if (binding === "positional") {
      positional.push(value);
      return spell(positional.length);
    }
    const key = `p${Object.keys(named).length + 1}`;
    named[key] = value;
    return spell(key);
  };

  for (const token of parsed.tokens) {
    if (token.kind === "text") {
      text += token.text;
      continue;
    }

    const cached = reusable ? emitted.get(token.name) : undefined;
    if (cached !== undefined) {
      text += cached;
      continue;
    }

    const raw = values[token.name];
    const value = raw === undefined ? null : raw;

    let placeholder;
    if (value instanceof Out) {
      // A value the statement writes back is found again by its bind key, so
      // it needs one: positional binding has no key, and a list has many.
      if (token.spread || binding !== "named") {
        throw new ParameterError(
          `Parameter :${token.name} is an output, which ${token.spread ? "a :... list" : dialect} cannot be`,
          { dialect },
        );
      }
      placeholder = bind(value);
      // Both dialects that take outputs reuse a name's placeholder, so this
      // runs once per name.
      outputs[token.name] = Object.keys(named).at(-1);
    } else if (token.spread) {
      const list = Array.isArray(value) ? value : [];
      // `IN ()` is a syntax error everywhere, and an empty list should match
      // nothing. NULL is a constant, so this stays injection-free.
      placeholder = list.length === 0 ? "NULL" : list.map(bind).join(", ");
    } else {
      placeholder = bind(value);
    }

    if (reusable) emitted.set(token.name, placeholder);
    text += placeholder;
  }

  if (binding === "positional") return { dialect, binding, text, values: positional };
  const compiled = { dialect, binding, text, values: named };
  if (Object.keys(outputs).length > 0) compiled.outputs = outputs;
  return compiled;
}

function assertAllPresent(parsed, values, dialect, options) {
  const missing = [];
  const notArray = [];

  for (const name of parsed.names) {
    const present = Object.prototype.hasOwnProperty.call(values, name);
    const value = values[name];

    if (!present || value === undefined) {
      if (options.undefinedAsNull !== true) missing.push(name);
      continue;
    }
    if (parsed.spreadNames.has(name) && !Array.isArray(value)) {
      notArray.push(name);
    }
  }

  if (missing.length > 0) {
    throw new ParameterError(
      `Missing value for parameter${missing.length > 1 ? "s" : ""}: ${missing.map((n) => `:${n}`).join(", ")}`,
      { dialect },
    );
  }
  if (notArray.length > 0) {
    throw new ParameterError(
      `Spread parameter${notArray.length > 1 ? "s" : ""} ${notArray
        .map((n) => `:...${n}`)
        .join(", ")} must be given an array`,
      { dialect },
    );
  }
}

/** Supplied values that no placeholder references — used for node warnings. */
function unusedValueKeys(parsed, values) {
  const used = new Set(parsed.names);
  return Object.keys(values).filter((k) => !used.has(k));
}

module.exports = { compile, unusedValueKeys };
