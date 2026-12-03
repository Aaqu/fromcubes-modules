"use strict";

/**
 * Where file databases live when Node-RED runs them — SQLite and DuckDB: one
 * folder, `<userDir>/fromcubes-db/`, created on first use. A connection names
 * a database — `sensors` — and never a path, so the same flow opens the same
 * file whether Node-RED was started from a shell, systemd or Docker, and no
 * connection can reach a file outside that folder.
 *
 * Each engine has its own extensions (`KINDS`), so `sensors` is `sensors.db`
 * for SQLite and `sensors.duckdb` for DuckDB, side by side in one folder.
 *
 * The adapters themselves still take a plain `file`: used as a library,
 * outside Node-RED, the caller decides where its database is.
 */

const fs = require("node:fs");
const path = require("node:path");
const { ParameterError } = require("./errors");

const DIRECTORY = "fromcubes-db";
const MEMORY = ":memory:";

/**
 * Per engine: its name in messages, the extensions a database file may have,
 * and the one a bare name gets. Keyed by engine id; `sqlite` is the default
 * of every function below, which is what SQLite callers have always used.
 */
const KINDS = {
  sqlite: { label: "SQLite", extensions: [".db", ".sqlite", ".sqlite3"], defaultExtension: ".db" },
  duckdb: { label: "DuckDB", extensions: [".duckdb"], defaultExtension: ".duckdb" },
};

function kindOf(kind) {
  const entry = KINDS[kind];
  if (!entry) throw new Error(`Unknown file database: ${kind}`);
  return entry;
}

// Letters, digits, and . _ - inside; no separator, no leading dot (hidden
// files, `..`), nothing a filesystem would read as something else.
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
// Windows refuses these as file names whatever the extension.
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** The folder every database of this Node-RED instance lives in. */
function databaseDirectory(userDir, kind = "sqlite") {
  if (typeof userDir !== "string" || userDir.trim() === "") {
    throw new ParameterError(`${kindOf(kind).label} needs Node-RED's userDir to know where its databases live`, {
      dialect: kind,
    });
  }
  return path.join(userDir, DIRECTORY);
}

/**
 * The file name for a database name: `sensors` -> `sensors.db`, while
 * `sensors.sqlite` keeps its own extension (DuckDB: `sensors.duckdb`). Throws
 * on anything that is not a plain name, so a path never gets as far as
 * path.join.
 *
 * @param {string} name
 * @param {string} [kind]  engine id in KINDS, `sqlite` by default
 * @returns {string}
 */
function fileNameFor(name, kind = "sqlite") {
  const { label, extensions, defaultExtension } = kindOf(kind);
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!NAME.test(trimmed) || trimmed.includes("..") || RESERVED.test(trimmed)) {
    throw new ParameterError(
      `${label} database "${trimmed}" is not a plain name — use letters, digits, . _ - (e.g. sensors), not a path`,
      { dialect: kind },
    );
  }
  const hasExtension = extensions.includes(path.extname(trimmed).toLowerCase());
  return hasExtension ? trimmed : trimmed + defaultExtension;
}

/**
 * Database name -> absolute file inside the folder, or `:memory:`.
 *
 * @param {string} name
 * @param {string} userDir
 * @param {string} [kind]  engine id in KINDS, `sqlite` by default
 * @returns {{ file: string, directory?: string }}
 */
function resolveDatabase(name, userDir, kind = "sqlite") {
  if (typeof name === "string" && name.trim() === MEMORY) return { file: MEMORY };
  const directory = databaseDirectory(userDir, kind);
  const file = path.join(directory, fileNameFor(name, kind));
  // Belt and braces: the name check already rules this out.
  if (path.dirname(file) !== directory) {
    throw new ParameterError(`${kindOf(kind).label} database "${name}" would land outside ${directory}`, {
      dialect: kind,
    });
  }
  return { file, directory };
}

/**
 * Creates the folder if it is missing (owner-only, it holds data) and refuses
 * a database file that is a symbolic link — the one way left to point a name
 * at a file elsewhere.
 */
function prepareDatabase({ file, directory }, kind = "sqlite") {
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let stat = null;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (stat && !stat.isFile()) {
    throw new ParameterError(`${kindOf(kind).label} database ${path.basename(file)} is not a regular file`, {
      dialect: kind,
    });
  }
}

/**
 * The databases already in the folder, for the edit dialog's picker. Regular
 * files with one of the engine's extensions only: no links, no `-wal`/`-shm`
 * or `.wal` siblings.
 *
 * @param {string} userDir
 * @param {string} [kind]  engine id in KINDS, `sqlite` by default
 * @returns {{ directory: string, databases: { name: string, file: string, size: number, modified: string }[] }}
 */
function listDatabases(userDir, kind = "sqlite") {
  const { extensions, defaultExtension } = kindOf(kind);
  const directory = databaseDirectory(userDir, kind);
  let entries = [];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const databases = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!extensions.includes(ext) || !NAME.test(entry.name)) continue;
    const stat = fs.statSync(path.join(directory, entry.name));
    databases.push({
      // The name a connection uses: the default extension is left off.
      name: ext === defaultExtension ? entry.name.slice(0, -ext.length) : entry.name,
      file: entry.name,
      size: stat.size,
      modified: stat.mtime.toISOString(),
    });
  }
  databases.sort((a, b) => a.name.localeCompare(b.name));
  return { directory, databases };
}

module.exports = {
  DIRECTORY,
  MEMORY,
  KINDS,
  databaseDirectory,
  fileNameFor,
  resolveDatabase,
  prepareDatabase,
  listDatabases,
};
