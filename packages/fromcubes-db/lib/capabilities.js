"use strict";

const { ParameterError } = require("./errors");
const { parseSql } = require("./sql/parse");
const { isProduct, PRODUCTS } = require("./sql/dialect");

/**
 * What each database can do that a flow might count on, decided per product.
 *
 * Two products on one engine can differ here: TiDB speaks MySQL but has no
 * stored procedures, CrateDB and QuestDB speak PostgreSQL's wire protocol but
 * have no transactions. A capability a product lacks is refused before
 * anything runs — at deploy on the node (red status, every message refused
 * through done()), in the SQL Editor's preview, and in `ManagedPool.query` —
 * instead of failing in the middle of a flow, or worse, "succeeding": CrateDB
 * takes BEGIN and COMMIT and ignores them.
 *
 * Lookup prefers the product's own entry for a capability and falls back to
 * its engine's, one capability at a time — a product lists only where it
 * differs. Every value is `true` or the reason it is not supported, in words
 * a user can act on.
 *
 *   resultSets    the "result sets" output shape (lib/result-sets.js)
 *   outputs       output parameters (lib/output-params.js)
 *   transactions  BEGIN … COMMIT / ROLLBACK mean what they say
 *   delete        DELETE removes rows
 *   update        UPDATE changes rows
 *   returning     INSERT/UPDATE/DELETE … RETURNING hands rows back
 *
 * Result sets and output parameters were measured on real servers (see the
 * integration suites); the statement capabilities are what a statement's own
 * text says it needs, so they are checked from the SQL text and never from a
 * value. A product only says `false` for a statement capability where the
 * contract suite measured it; the rest leave it to the server's own error.
 */
const CAPABILITIES = {
  // --- engines ---------------------------------------------------------
  postgres: {
    resultSets: true,
    outputs:
      "PostgreSQL returns a procedure's INOUT and OUT parameters as the row of CALL, and a function's OUT parameters as its columns — bind the value as a plain input and read the row",
  },
  mysql: {
    resultSets: true,
    outputs:
      "MySQL puts OUT parameters into session variables, which the next pooled statement may not see — SELECT the values inside the procedure instead",
  },
  mssql: { resultSets: true, outputs: true },
  oracle: { resultSets: true, outputs: true },
  sqlite: {
    resultSets:
      "SQLite has no stored procedures and runs one statement at a time, so it returns one result set at most",
    outputs: "SQLite has no stored procedures, so nothing returns output parameters",
  },
  firebird: {
    resultSets: "Firebird returns one result set per statement — a selectable procedure is still one set",
    outputs: "Firebird returns a procedure's output parameters as a row — EXECUTE PROCEDURE reads as rows",
  },
  clickhouse: {
    resultSets: "ClickHouse has no stored procedures and returns one result set per query",
    outputs: "ClickHouse has no stored procedures, so nothing returns output parameters",
  },
  duckdb: {
    resultSets: "DuckDB has no stored procedures and returns one result set per statement",
    outputs: "DuckDB has no stored procedures (a macro is an expression), so nothing returns output parameters",
  },
  spanner: {
    resultSets: "Spanner has no stored procedures and returns one result set per statement",
    outputs: "Spanner has no stored procedures, so nothing returns output parameters",
  },

  // --- products that differ from their engine ---------------------------
  tidb: {
    resultSets: "TiDB has no stored procedures, so a statement returns one result set at most",
    outputs: "TiDB has no stored procedures, so nothing returns output parameters",
  },
  cratedb: {
    resultSets: "CrateDB has no stored procedures or cursors, so a statement returns one result set at most",
    outputs: "CrateDB has no stored procedures, so nothing returns output parameters",
    transactions:
      "CrateDB has no transactions — it takes BEGIN and COMMIT and ignores them, and ROLLBACK is a syntax error; every statement is applied on its own",
  },
  vitess: {
    resultSets:
      "Vitess cannot run CALL as a prepared statement, which is how this node binds every value — so no procedure hands back its result sets",
    outputs:
      "Vitess cannot run CALL as a prepared statement, which is how this node binds every value — so no procedure hands back output parameters",
  },
};

/** The capabilities, in the order the products endpoint and the docs list them. */
const CAPABILITY_NAMES = ["resultSets", "outputs", "transactions", "delete", "update", "returning"];

/** What the statement capabilities are called in a message. */
const STATEMENT_WORDS = {
  transactions: "Transactions",
  delete: "DELETE",
  update: "UPDATE",
  returning: "RETURNING",
};

function own(table, key) {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/**
 * Whether `product` has capability `name`, and if not why.
 *
 * @returns {{ supported: true } | { supported: false, reason: string }}
 */
function capability(product, name) {
  if (!isProduct(product)) return { supported: false, reason: `Unknown database: ${product}` };
  if (!CAPABILITY_NAMES.includes(name)) throw new Error(`Unknown capability: ${name}`);
  const engine = PRODUCTS[product].engine;
  const sources = [CAPABILITIES[product], CAPABILITIES[engine]].filter(Boolean);
  const entry = sources.find((source) => own(source, name));
  // Statement capabilities default to "yes": the server's own error is the
  // answer there until a run says otherwise. Result sets and output
  // parameters are opt-in, measured per product.
  const value = entry ? entry[name] : STATEMENT_WORDS[name] ? true : undefined;
  if (value === true) return { supported: true };
  return { supported: false, reason: value || `${PRODUCTS[product].label} does not support ${name}` };
}

/** Every capability of one product, for the edit dialogs. */
function capabilitiesOf(product) {
  return Object.fromEntries(CAPABILITY_NAMES.map((name) => [name, capability(product, name)]));
}

// The first word of a statement, and what it needs. Decided from the SQL
// text with comments, strings and quoted names blanked out by the parser, so
// `-- DELETE` or 'ROLLBACK' in a literal never counts.
const TRANSACTION_CONTROL = /^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|END|ABORT)\b/i;
const WRITES = /^(?:INSERT|UPDATE|DELETE|UPSERT|REPLACE|MERGE)\b/i;

/**
 * The capabilities this statement needs, read from its text.
 *
 * @param {string} sql
 * @param {string} product
 * @returns {string[]}
 */
function statementNeeds(sql, product) {
  let code;
  try {
    code = parseSql(String(sql ?? ""), product).code.trim();
  } catch {
    return []; // a syntax error is reported by whoever parses it next
  }
  const needs = [];
  if (TRANSACTION_CONTROL.test(code)) needs.push("transactions");
  if (/^DELETE\b/i.test(code)) needs.push("delete");
  if (/^UPDATE\b/i.test(code)) needs.push("update");
  if (WRITES.test(code) && /\bRETURNING\b/i.test(code)) needs.push("returning");
  return needs;
}

/**
 * What stops this statement on this product before it runs, or null.
 *
 * @returns {{ capability: string, message: string, status: string } | null}
 */
function statementProblem(product, sql) {
  if (!isProduct(product)) return null;
  for (const name of statementNeeds(sql, product)) {
    const support = capability(product, name);
    if (support.supported) continue;
    const word = STATEMENT_WORDS[name];
    return {
      capability: name,
      message: `${word} not supported: ${support.reason}`,
      status: `${word} not supported on ${PRODUCTS[product].label}`,
    };
  }
  return null;
}

/** Refuses a statement whose text needs what the product has not got. */
function assertStatementSupported(product, sql) {
  const problem = statementProblem(product, sql);
  if (problem) throw new ParameterError(problem.message, { dialect: product });
}

module.exports = {
  CAPABILITIES,
  CAPABILITY_NAMES,
  capability,
  capabilitiesOf,
  statementNeeds,
  statementProblem,
  assertStatementSupported,
};
