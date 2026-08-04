import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContract } from './contract.js';

// No container: SQLite is a file. A temp directory per run keeps it isolated.
let dir = null;

runContract({
  dialect: 'sqlite',
  async start() {
    if (!dir) dir = mkdtempSync(join(tmpdir(), 'fromcubes-sqlite-'));
    return { file: join(dir, 'contract.db'), busyTimeoutMs: 2000 };
  },
  async stop() {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  },
  createTable: `CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      full_name TEXT,
      age INTEGER
    )`,
  dropTable: 'DROP TABLE IF EXISTS users',
});
