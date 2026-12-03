"use strict";

/**
 * Engines: the SQL behaviours this package actually implements — lexis,
 * placeholder binding, driver, settings builder.
 */
const DIALECTS = ["postgres", "mssql", "oracle", "mysql", "sqlite", "firebird", "clickhouse", "duckdb", "spanner"];

/**
 * Products: what the user picks in the dialog. Each one is its own choice with
 * its own name, port and saved value, even where two of them currently run on
 * the same engine and the same npm driver — MariaDB is not MySQL, and
 * CockroachDB is not PostgreSQL, they merely behave alike today.
 *
 * Keeping them apart is what leaves the door open: the day MariaDB needs its
 * own settings builder, adapter or binding rule, it gets an entry keyed by
 * `mariadb` in that table and nothing else has to move. Merging them into one
 * option would mean unpicking the choice from every saved flow first.
 *
 * This table is the only list of products. The edit dialog builds its picker
 * from it over `GET fromcubes-db/products` rather than holding a second copy.
 *
 * @typedef {Object} Product
 * @property {string} engine       which entry in DIALECTS drives it
 * @property {string} label        shown in the picker and above query nodes
 * @property {number} [defaultPort]
 */

/** @type {Record<string, Product>} */
const PRODUCTS = {
  postgres: { engine: "postgres", label: "PostgreSQL", defaultPort: 5432 },
  cockroachdb: { engine: "postgres", label: "CockroachDB", defaultPort: 26257 },
  yugabytedb: { engine: "postgres", label: "YugabyteDB", defaultPort: 5433 },
  timescaledb: { engine: "postgres", label: "TimescaleDB", defaultPort: 5432 },
  cratedb: { engine: "postgres", label: "CrateDB", defaultPort: 5432 },
  mysql: { engine: "mysql", label: "MySQL", defaultPort: 3306 },
  mariadb: { engine: "mysql", label: "MariaDB", defaultPort: 3306 },
  tidb: { engine: "mysql", label: "TiDB", defaultPort: 4000 },
  vitess: { engine: "mysql", label: "Vitess", defaultPort: 3306 },
  oceanbase: { engine: "mysql", label: "OceanBase", defaultPort: 2881 },
  mssql: { engine: "mssql", label: "SQL Server", defaultPort: 1433 },
  oracle: { engine: "oracle", label: "Oracle", defaultPort: 1521 },
  sqlite: { engine: "sqlite", label: "SQLite" },
  firebird: { engine: "firebird", label: "Firebird", defaultPort: 3050 },
  clickhouse: { engine: "clickhouse", label: "ClickHouse", defaultPort: 8123 },
  duckdb: { engine: "duckdb", label: "DuckDB" },
  spanner: { engine: "spanner", label: "Spanner" },
};

const PRODUCT_IDS = Object.keys(PRODUCTS);

function isProduct(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PRODUCTS, value);
}

function isDialect(value) {
  return typeof value === "string" && DIALECTS.includes(value);
}

/**
 * The engine behind a product. Engine ids pass through unchanged, so every
 * lookup below accepts either and a caller never has to know which it holds.
 */
function engineFor(value) {
  if (isProduct(value)) return PRODUCTS[value].engine;
  if (isDialect(value)) return value;
  throw new Error(`Unknown database: ${value}`);
}

/**
 * Looks `value` up in a per-database table, preferring an entry keyed by the
 * product over the one keyed by its engine. That preference is the escape
 * hatch: give `mariadb` its own entry and it stops sharing MySQL's.
 */
function byDatabase(table, value) {
  if (Object.prototype.hasOwnProperty.call(table, value)) return table[value];
  // Deliberately does not throw on an unknown value: every caller already has a
  // better error to give than this helper would.
  const engine = isProduct(value) ? PRODUCTS[value].engine : value;
  return Object.prototype.hasOwnProperty.call(table, engine) ? table[engine] : undefined;
}

/**
 * Lexical rules that decide where a placeholder is *not* a placeholder. Getting
 * these wrong is how `created::text` (Postgres cast) or `[a:b]` (MSSQL
 * identifier) turn into bogus bind variables.
 *
 * @typedef {Object} DialectLexis
 * @property {boolean} bracketQuotedIdentifiers  `[ident]`
 * @property {boolean} backtickQuotedIdentifiers `` `ident` ``
 * @property {boolean} dollarQuotedStrings       `$tag$ ... $tag$`
 * @property {boolean} backslashEscapes          `\'` inside string literals
 * @property {boolean} hashLineComments          `#` starts a comment
 * @property {boolean} nestedBlockComments       block comments nest
 * @property {boolean} doubleColonCast           `::` is an operator (a cast, a T-SQL
 *                                               static call), never a placeholder
 * @property {boolean} [googleSqlStrings]        "double" quotes a string, not a name;
 *                                               '''triple''' and """triple""" strings;
 *                                               a backslash escapes in every one of them
 * @property {[string, string]} identifierQuote
 */

/** @type {Record<string, DialectLexis>} */
const LEXIS = {
  postgres: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: true,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: true,
    doubleColonCast: true,
    identifierQuote: ['"', '"'],
  },
  mssql: {
    bracketQuotedIdentifiers: true,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: true,
    // Not a cast here, but `::` is just as much an operator: a static method
    // call (geography::STGeomFromText) or a scope (GRANT ... ON SCHEMA::dbo).
    // Read as a placeholder it became a parameter named STGeomFromText.
    doubleColonCast: true,
    identifierQuote: ["[", "]"],
  },
  oracle: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['"', '"'],
  },
  mysql: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: false,
    backslashEscapes: true,
    hashLineComments: true,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ["`", "`"],
  },
  sqlite: {
    // SQLite accepts [brackets] and `backticks` as identifier quotes for
    // compatibility with SQL Server and MySQL.
    bracketQuotedIdentifiers: true,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['"', '"'],
  },
  // Firebird: SQL-standard quoting, `--` and non-nesting block comments, no
  // backslash escapes, no `::`. `:name` exists only inside PSQL bodies, which
  // a DSQL statement from this node is not.
  firebird: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: false,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: false,
    doubleColonCast: false,
    identifierQuote: ['"', '"'],
  },
  // ClickHouse: "double" or `backtick` identifiers, 'strings' with backslash
  // escapes, `--` and `#` line comments, nesting block comments (measured:
  // `/* a /* b */ c */` is one comment), $$heredoc$$ strings and `::` casts.
  clickhouse: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: true,
    backslashEscapes: true,
    hashLineComments: true,
    nestedBlockComments: true,
    doubleColonCast: true,
    identifierQuote: ["`", "`"],
  },
  // DuckDB: PostgreSQL's grammar — "double" identifiers, 'strings' without
  // backslash escapes (E'…' aside), $$dollar$$ strings, nesting block comments
  // and `::` casts (measured on 2.0).
  duckdb: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: false,
    dollarQuotedStrings: true,
    backslashEscapes: false,
    hashLineComments: false,
    nestedBlockComments: true,
    doubleColonCast: true,
    identifierQuote: ['"', '"'],
  },
  // Spanner (GoogleSQL): `backtick` identifiers; 'single', "double",
  // '''triple''' and """triple""" strings, each with backslash escapes and
  // optional r/b prefixes (a raw string's backslash still keeps the quote
  // after it inside); `--` and `#` line comments; block comments that do not
  // nest; no `::`. Its own parameters are @name — this package emits @pN.
  spanner: {
    bracketQuotedIdentifiers: false,
    backtickQuotedIdentifiers: true,
    dollarQuotedStrings: false,
    backslashEscapes: true,
    hashLineComments: true,
    nestedBlockComments: false,
    doubleColonCast: false,
    googleSqlStrings: true,
    identifierQuote: ["`", "`"],
  },
};

function lexisFor(dialect) {
  const lexis = byDatabase(LEXIS, dialect);
  if (!lexis) throw new Error(`Unknown dialect: ${dialect}`);
  return lexis;
}

module.exports = {
  DIALECTS,
  PRODUCTS,
  PRODUCT_IDS,
  isDialect,
  isProduct,
  engineFor,
  byDatabase,
  lexisFor,
};
