"use strict";

const { ParameterError, ResultSetCountError } = require("./errors");
const { byDatabase, isProduct, PRODUCTS } = require("./sql/dialect");

/**
 * The "result sets" result shape: every result set a statement produced, not
 * only the first. A stored procedure returning several SELECTs is ordinary on
 * SQL Server, and a flow migrating from node-red-contrib-mssql-plus reads them
 * from `payload.recordsets`.
 *
 * How each database hands them over, measured on a real server:
 *
 *   mssql     `EXEC proc` (or several SELECTs) → `result.recordsets`
 *   mysql     `CALL proc()` → one array per SELECT, then a ResultSetHeader
 *   oracle    a PL/SQL block calling DBMS_SQL.RETURN_RESULT → `implicitResults`
 *   postgres  a function returning SETOF refcursor, or a procedure with INOUT
 *             refcursor parameters → each cursor read with FETCH ALL, inside
 *             the one transaction that opened it
 *
 * Supported is a property of the product, not the engine: TiDB runs on the
 * MySQL adapter but has no stored procedures at all.
 */
const SUPPORT = {
  mssql: { supported: true },
  mysql: { supported: true },
  tidb: { supported: false, reason: "TiDB has no stored procedures, so a statement returns one result set at most" },
  oracle: { supported: true },
  postgres: { supported: true },
  sqlite: {
    supported: false,
    reason: "SQLite has no stored procedures and runs one statement at a time, so it returns one result set at most",
  },
  firebird: {
    supported: false,
    reason: "Firebird returns one result set per statement — a selectable procedure is still one set",
  },
  clickhouse: { supported: false, reason: "ClickHouse has no stored procedures and returns one result set per query" },
  duckdb: { supported: false, reason: "DuckDB has no stored procedures and returns one result set per statement" },
  spanner: { supported: false, reason: "Spanner has no stored procedures and returns one result set per statement" },
};

/** Whether the "result sets" shape works for this product, and if not why. */
function resultSetSupport(product) {
  if (!isProduct(product)) return { supported: false, reason: `Unknown database: ${product}` };
  const entry = byDatabase(SUPPORT, product);
  return entry || { supported: false, reason: `${PRODUCTS[product].label} does not return several result sets` };
}

/**
 * A set name becomes a property of msg.payload, read in a function node as
 * `msg.payload.cabinets` — so it is a plain JavaScript identifier. The edit
 * dialog checks the same pattern (nodes/query.html, `SET_NAME`); a test keeps
 * the two equal.
 */
const SET_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// Names that would reach the prototype instead of becoming a key, or that a
// function node cannot tell apart from an object's own machinery.
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

const MAX_NAME_LENGTH = 64;
const MAX_NAMES = 256;

/**
 * The comma-separated names typed into the dialog.
 *
 * An empty field means "no names" — the payload is then an array of arrays.
 * Every other problem is reported, never silently repaired: an empty slot in
 * `a,,b` would shift every later name onto the wrong set.
 *
 * @param {unknown} text
 * @returns {{ names: string[], problems: string[] }}
 */
function parseSetNames(text) {
  const raw = text === undefined || text === null ? "" : String(text);
  if (raw.trim() === "") return { names: [], problems: [] };

  const parts = raw.split(",").map((part) => part.trim());
  const problems = [];
  const seen = new Set();

  if (parts.length > MAX_NAMES) problems.push(`At most ${MAX_NAMES} result set names`);
  parts.forEach((name, index) => {
    if (name === "") {
      problems.push(`Result set name ${index + 1} is empty`);
      return;
    }
    if (name.length > MAX_NAME_LENGTH) {
      problems.push(`Result set name "${name.slice(0, 20)}…" is longer than ${MAX_NAME_LENGTH} characters`);
    } else if (!SET_NAME.test(name)) {
      problems.push(`"${name}" is not a valid name — use letters, digits, _ and $, not starting with a digit`);
    } else if (RESERVED.has(name)) {
      problems.push(`"${name}" cannot be a result set name`);
    }
    if (seen.has(name)) problems.push(`"${name}" is named twice`);
    seen.add(name);
  });

  return { names: parts, problems };
}

/**
 * The checks the node runs once at start: the names are valid and the
 * connection's product returns result sets at all.
 *
 * @returns {{ message: string, status: string } | null} what is wrong — in
 *   full for the log and Catch, and short for the status under the node — or null
 */
function setsConfigProblem(product, namesText) {
  const support = resultSetSupport(product);
  if (!support.supported) {
    const label = isProduct(product) ? PRODUCTS[product].label : String(product);
    return {
      message: `Result sets are not supported: ${support.reason}`,
      status: `result sets not supported on ${label}`,
    };
  }
  const { problems } = parseSetNames(namesText);
  return problems.length ? { message: problems[0], status: problems[0] } : null;
}

/**
 * The value msg.payload receives. Without names, an array with one array of
 * rows per set; with names, an object keyed by them — and then the number of
 * sets must match exactly. A procedure that returns one set fewer would
 * otherwise put every later set under its neighbour's name.
 *
 * @param {object[][]} sets
 * @param {string[]} names
 * @param {string} [dialect]
 */
function shapeResultSets(sets, names, dialect) {
  if (!names.length) return sets;
  if (sets.length !== names.length) {
    const span = names.length === 1 ? names[0] : `${names[0]}…${names[names.length - 1]}`;
    throw new ResultSetCountError(
      `expected ${names.length} result set${names.length === 1 ? "" : "s"} (${span}), got ${sets.length}`,
      { dialect, expected: names.length, actual: sets.length },
    );
  }
  // Object.fromEntries defines each key as an own property; with RESERVED
  // refused above, no name can reach a prototype either way.
  return Object.fromEntries(names.map((name, index) => [name, sets[index]]));
}

/** Refuses the shape before anything runs, on a product that cannot honour it. */
function assertResultSetsSupported(product) {
  const support = resultSetSupport(product);
  if (!support.supported) {
    throw new ParameterError(`Result sets are not supported: ${support.reason}`, { dialect: product });
  }
}

module.exports = {
  SUPPORT,
  SET_NAME,
  RESERVED,
  MAX_NAME_LENGTH,
  resultSetSupport,
  parseSetNames,
  setsConfigProblem,
  shapeResultSets,
  assertResultSetsSupported,
};
