"use strict";

const {
  ConnectionError,
  QueryError,
  TimeoutError,
  UniqueViolationError,
  ForeignKeyViolationError,
  NotNullViolationError,
  CheckViolationError,
} = require("../errors");

const { Bound } = require("../bound");
const { prepareDatabase } = require("../sqlite-files");
const { exactNumber, column } = require("./read");

const DIALECT = "sqlite";

// Built on node:sqlite, part of Node itself since 22.5. That keeps the package
// free of a native build step, which is what makes it installable through the
// Node-RED palette manager on a Raspberry Pi.
const MIN_NODE = "22.5.0";

// node:sqlite always reports code "ERR_SQLITE_ERROR"; the extended result code
// in `errcode` is what tells the failures apart.
// https://www.sqlite.org/rescode.html
const RESULT_CODES = {
  2067: UniqueViolationError, // SQLITE_CONSTRAINT_UNIQUE
  1555: UniqueViolationError, // SQLITE_CONSTRAINT_PRIMARYKEY
  787: ForeignKeyViolationError, // SQLITE_CONSTRAINT_FOREIGNKEY
  1299: NotNullViolationError, // SQLITE_CONSTRAINT_NOTNULL
  275: CheckViolationError, // SQLITE_CONSTRAINT_CHECK
  5: TimeoutError, // SQLITE_BUSY
  773: TimeoutError, // SQLITE_BUSY_TIMEOUT
  6: TimeoutError, // SQLITE_LOCKED
  14: ConnectionError, // SQLITE_CANTOPEN
};

/** Statements that hand back rows. Anything else reports a row count instead. */
const RETURNS_ROWS = /^\s*(?:WITH\b[\s\S]*?\b(?:SELECT|VALUES)|SELECT|VALUES|PRAGMA|EXPLAIN)\b/i;
const HAS_RETURNING = /\bRETURNING\b/i;
const INSERTS = /^\s*(?:INSERT|REPLACE)\b/i;

function requireSqlite() {
  try {
    return require("node:sqlite");
  } catch (err) {
    throw new ConnectionError(`SQLite needs Node ${MIN_NODE} or newer (running ${process.version})`, {
      dialect: DIALECT,
      cause: err,
    });
  }
}

async function createPool(config) {
  const { DatabaseSync } = requireSqlite();

  const file = config.file || config.database;
  if (!file) {
    throw new ConnectionError("SQLite needs a database file (or :memory:)", { dialect: DIALECT });
  }
  // From a connection node: create <userDir>/fromcubes-db if it is missing,
  // and refuse a database that has been replaced by a link.
  if (config.directory) prepareDatabase({ file, directory: config.directory });

  const db = new DatabaseSync(file, {
    readOnly: config.readOnly === true,
    ...config.options,
  });

  // WAL lets readers work while a writer holds the file, which is what a flow
  // with several query nodes actually does.
  if (config.readOnly !== true && config.wal !== false) {
    db.exec("PRAGMA journal_mode = WAL");
  }
  if (config.foreignKeys !== false) {
    db.exec("PRAGMA foreign_keys = ON");
  }
  // Without this a second writer fails instantly with SQLITE_BUSY.
  const busyMs = Number(config.busyTimeoutMs);
  db.exec(`PRAGMA busy_timeout = ${Number.isFinite(busyMs) && busyMs >= 0 ? busyMs : 5000}`);

  return db;
}

/**
 * node:sqlite binds null, numbers, bigints, strings and Uint8Arrays. Booleans
 * and Dates are ordinary values in a flow, so they are mapped to what SQLite
 * stores them as, rather than failing at the driver.
 */
function toSqliteValue(value) {
  // A declared type changes nothing here: SQLite stores by affinity, and the
  // forms below are the ones its own JSON and date functions read.
  if (value instanceof Bound) return toSqliteValue(value.value);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return new Uint8Array(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

/** Columns declared JSON: text in SQLite, an object on every other product. */
function jsonColumns(statement) {
  const names = new Set();
  for (const column of statement.columns()) {
    if (column.type && /^json/i.test(column.type.trim())) names.add(column.name);
  }
  return names;
}

/**
 * A row the way the other products hand one over: an ordinary object (node:sqlite
 * gives null-prototype ones, and row.hasOwnProperty() should not break), exact
 * integers, Buffers rather than Uint8Arrays, and JSON columns parsed.
 */
function fromSqliteRow(row, json) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    let v = value;
    if (typeof v === "bigint") v = exactNumber(v);
    else if (v instanceof Uint8Array) v = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    else if (typeof v === "string" && json.has(key)) {
      try {
        v = JSON.parse(v);
      } catch {
        // Not JSON after all: SQLite never checked. Hand on the text.
      }
    }
    out[key] = v;
  }
  return out;
}

/**
 * SQLite prepares the first statement of a text and quietly drops the rest:
 * `INSERT …; SELECT …` ran the INSERT and lost the SELECT. `sourceSQL` is the
 * text of the statement it prepared; anything after it but comments and empty
 * statements is a second statement, refused before the first one runs.
 */
function assertOneStatement(statement, text) {
  const first = statement.sourceSQL;
  if (typeof first !== "string") return;
  const at = text.indexOf(first);
  const rest = at < 0 ? "" : text.slice(at + first.length);
  const left = rest
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/[;\s]/g, "");
  if (left !== "") {
    throw new QueryError("cannot run several statements in one query — send them one by one", {
      dialect: DIALECT,
    });
  }
}

async function execute(db, compiled) {
  const statement = db.prepare(compiled.text);
  assertOneStatement(statement, compiled.text);
  // An INTEGER past 2^53 otherwise throws and the whole row is unreadable.
  statement.setReadBigInts(true);
  const values = compiled.values.map(toSqliteValue);

  // Whether a statement returns rows is a property of the SQL, never of the
  // values, so reading it off the text keeps the guarantee intact.
  const returnsRows = RETURNS_ROWS.test(compiled.text) || HAS_RETURNING.test(compiled.text);

  if (returnsRows) {
    // node:sqlite hands back null-prototype objects. Every other driver returns
    // ordinary ones, and a function node calling row.hasOwnProperty() should not
    // break just because the flow points at SQLite.
    const json = jsonColumns(statement);
    const rows = statement.all(...values).map((row) => fromSqliteRow(row, json));
    // The declared type, as written in CREATE TABLE; an expression has none.
    const columns = statement.columns().map((c) => column(c.name, c.type));
    return { rows, rowCount: rows.length, columns };
  }

  const result = statement.run(...values);
  return {
    rows: [],
    columns: [],
    rowCount: Number(result.changes || 0),
    // lastInsertRowid keeps whatever this connection inserted last, so after an
    // UPDATE it is a stale id from an earlier statement. Only an INSERT gets to
    // report one — a property of the SQL text, never of the values.
    insertId: INSERTS.test(compiled.text) ? exactNumber(result.lastInsertRowid) : undefined,
  };
}

async function closePool(db) {
  db.close();
}

function translateError(err) {
  if (!err || typeof err !== "object") {
    return new QueryError(String(err), { dialect: DIALECT });
  }
  const options = { dialect: DIALECT, driverCode: err.errcode ?? err.code, cause: err };
  const message = err.message || String(err);

  const Specific = RESULT_CODES[err.errcode];
  if (Specific) return new Specific(message, options);

  // Fallback for paths that carry no result code, e.g. opening the file.
  if (/unable to open database|no such file|not a database/i.test(message)) {
    return new ConnectionError(message, options);
  }
  if (/UNIQUE constraint failed/i.test(message)) return new UniqueViolationError(message, options);
  if (/NOT NULL constraint failed/i.test(message)) {
    return new NotNullViolationError(message, options);
  }
  if (/FOREIGN KEY constraint failed/i.test(message)) {
    return new ForeignKeyViolationError(message, options);
  }
  if (/CHECK constraint failed/i.test(message)) return new CheckViolationError(message, options);
  return new QueryError(message, options);
}

module.exports = { dialect: DIALECT, createPool, execute, closePool, translateError, toSqliteValue };
