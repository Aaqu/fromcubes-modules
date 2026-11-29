"use strict";

/**
 * Where SQLite databases live when Node-RED runs them: one folder,
 * `<userDir>/fromcubes-db/`, created on first use. A connection names a
 * database — `sensors` — and never a path, so the same flow opens the same
 * file whether Node-RED was started from a shell, systemd or Docker, and no
 * connection can reach a file outside that folder.
 *
 * The adapter itself still takes a plain `file`: used as a library, outside
 * Node-RED, the caller decides where its database is.
 */

const fs = require("node:fs");
const path = require("node:path");
const { ParameterError } = require("./errors");

const DIRECTORY = "fromcubes-db";
const EXTENSIONS = [".db", ".sqlite", ".sqlite3"];
const DEFAULT_EXTENSION = ".db";
const MEMORY = ":memory:";

// Letters, digits, and . _ - inside; no separator, no leading dot (hidden
// files, `..`), nothing a filesystem would read as something else.
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
// Windows refuses these as file names whatever the extension.
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i;

/** The folder every database of this Node-RED instance lives in. */
function databaseDirectory(userDir) {
  if (typeof userDir !== "string" || userDir.trim() === "") {
    throw new ParameterError("SQLite needs Node-RED's userDir to know where its databases live", {
      dialect: "sqlite",
    });
  }
  return path.join(userDir, DIRECTORY);
}

/**
 * The file name for a database name: `sensors` -> `sensors.db`, while
 * `sensors.sqlite` keeps its own extension. Throws on anything that is not a
 * plain name, so a path never gets as far as path.join.
 *
 * @param {string} name
 * @returns {string}
 */
function fileNameFor(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!NAME.test(trimmed) || trimmed.includes("..") || RESERVED.test(trimmed)) {
    throw new ParameterError(
      `SQLite database "${trimmed}" is not a plain name — use letters, digits, . _ - (e.g. sensors), not a path`,
      { dialect: "sqlite" },
    );
  }
  const hasExtension = EXTENSIONS.includes(path.extname(trimmed).toLowerCase());
  return hasExtension ? trimmed : trimmed + DEFAULT_EXTENSION;
}

/**
 * Database name -> absolute file inside the folder, or `:memory:`.
 *
 * @param {string} name
 * @param {string} userDir
 * @returns {{ file: string, directory?: string }}
 */
function resolveDatabase(name, userDir) {
  if (typeof name === "string" && name.trim() === MEMORY) return { file: MEMORY };
  const directory = databaseDirectory(userDir);
  const file = path.join(directory, fileNameFor(name));
  // Belt and braces: the name check already rules this out.
  if (path.dirname(file) !== directory) {
    throw new ParameterError(`SQLite database "${name}" would land outside ${directory}`, { dialect: "sqlite" });
  }
  return { file, directory };
}

/**
 * Creates the folder if it is missing (owner-only, it holds data) and refuses
 * a database file that is a symbolic link — the one way left to point a name
 * at a file elsewhere.
 */
function prepareDatabase({ file, directory }) {
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  let stat = null;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (stat && !stat.isFile()) {
    throw new ParameterError(`SQLite database ${path.basename(file)} is not a regular file`, { dialect: "sqlite" });
  }
}

/**
 * The databases already in the folder, for the edit dialog's picker. Regular
 * files with a database extension only: no links, no `-wal`/`-shm` siblings.
 *
 * @param {string} userDir
 * @returns {{ directory: string, databases: { name: string, file: string, size: number, modified: string }[] }}
 */
function listDatabases(userDir) {
  const directory = databaseDirectory(userDir);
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
    if (!EXTENSIONS.includes(ext) || !NAME.test(entry.name)) continue;
    const stat = fs.statSync(path.join(directory, entry.name));
    databases.push({
      // The name a connection uses: the default extension is left off.
      name: ext === DEFAULT_EXTENSION ? entry.name.slice(0, -ext.length) : entry.name,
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
  databaseDirectory,
  fileNameFor,
  resolveDatabase,
  prepareDatabase,
  listDatabases,
};
