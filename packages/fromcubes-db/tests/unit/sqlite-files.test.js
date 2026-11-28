import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { listDatabases, prepareDatabase, resolveDatabase } = require("../../lib/sqlite-files.js");
const { ManagedPool } = require("../../lib/pool.js");

let userDir;
beforeEach(() => {
  userDir = mkdtempSync(join(tmpdir(), "fromcubes-sqlite-files-"));
});
afterEach(() => rmSync(userDir, { recursive: true, force: true }));

describe("prepareDatabase", () => {
  it("creates the folder, owner-only, when it is missing", () => {
    const target = resolveDatabase("app", userDir);
    prepareDatabase(target);
    const mode = statSync(target.directory).mode & 0o777;
    expect(mode & 0o077).toBe(0);
  });

  it("refuses a database file replaced by a link to somewhere else", () => {
    const target = resolveDatabase("app", userDir);
    mkdirSync(target.directory);
    writeFileSync(join(userDir, "elsewhere.db"), "");
    symlinkSync(join(userDir, "elsewhere.db"), target.file);
    expect(() => prepareDatabase(target)).toThrow(/not a regular file/);
  });

  it("does nothing for :memory:", () => {
    expect(() => prepareDatabase(resolveDatabase(":memory:", userDir))).not.toThrow();
  });
});

describe("listDatabases", () => {
  it("is empty, not an error, before the folder exists", () => {
    expect(listDatabases(userDir)).toEqual({ directory: join(userDir, "fromcubes-db"), databases: [] });
  });

  it("lists the databases by the name a connection uses, and nothing else", async () => {
    const pool = new ManagedPool({ dialect: "sqlite", ...resolveDatabase("sensors", userDir) });
    await pool.query("CREATE TABLE t (x INTEGER)", {});
    await pool.close();
    const dir = join(userDir, "fromcubes-db");
    writeFileSync(join(dir, "logs.sqlite"), "");
    writeFileSync(join(dir, "notes.txt"), "");
    writeFileSync(join(dir, "sensors.db-wal"), "");
    writeFileSync(join(dir, ".hidden.db"), "");
    mkdirSync(join(dir, "folder.db"));
    symlinkSync(join(dir, "logs.sqlite"), join(dir, "link.db"));

    const { databases } = listDatabases(userDir);
    expect(databases.map((d) => d.name)).toEqual(["logs.sqlite", "sensors"]);
    expect(databases[1]).toMatchObject({ file: "sensors.db" });
    expect(databases[1].size).toBeGreaterThan(0);
  });
});
