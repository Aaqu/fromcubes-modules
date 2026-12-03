import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");

helper.init(require.resolve("node-red"));

/**
 * The edit dialog builds its database picker and its parameter type picker from
 * these two endpoints rather than carrying a second copy of either list. That
 * makes them part of the dialog: if one stops answering, the browser silently
 * falls back to less than it should offer, and no other test would notice.
 */
describe("the admin endpoints the edit dialog reads", () => {
  let userDir;

  beforeAll(async () => {
    userDir = mkdtempSync(join(tmpdir(), "fromcubes-endpoints-"));
    mkdirSync(join(userDir, "fromcubes-db"));
    writeFileSync(join(userDir, "fromcubes-db", "sensors.db"), "");
    helper.settings({ userDir });
    await helper.startServer();
    await helper.load([connectionNode], []);
  });

  afterEach(() => {});

  afterAll(async () => {
    await helper.unload();
    await helper.stopServer();
    rmSync(userDir, { recursive: true, force: true });
  });

  it("lists the SQLite databases in <userDir>/fromcubes-db", async () => {
    const res = await helper.request().get("/fromcubes-db/sqlite/databases").expect(200);
    expect(res.body.directory).toBe(join(userDir, "fromcubes-db"));
    expect(res.body.databases.map((d) => d.name)).toEqual(["sensors"]);
  });

  it("lists every product with its engine and default port", async () => {
    const res = await helper.request().get("/fromcubes-db/products").expect(200);
    const ids = res.body.map((p) => p.id);

    expect(ids).toEqual(
      expect.arrayContaining(["postgres", "cockroachdb", "mysql", "mariadb", "mssql", "oracle", "sqlite"]),
    );
    expect(res.body.find((p) => p.id === "cockroachdb")).toMatchObject({
      engine: "postgres",
      defaultPort: 26257,
    });
  });

  it("hands the SQL Editor each product's lexis, straight from lib/sql/dialect.js", async () => {
    const { lexisFor } = require("../../lib/sql/dialect.js");
    const res = await helper.request().get("/fromcubes-db/products").expect(200);
    for (const p of res.body) expect(p.lexis, p.id).toEqual(lexisFor(p.id));
    expect(res.body.find((p) => p.id === "mssql").lexis.bracketQuotedIdentifiers).toBe(true);
  });

  it("lists the column types of one product, with what the brackets hold", async () => {
    const res = await helper.request().get("/fromcubes-db/types/mssql").expect(200);
    const byName = Object.fromEntries(res.body.map((t) => [t.name, t]));

    expect(byName.varchar).toEqual({
      name: "varchar",
      category: "string",
      args: "length",
      allowsMax: true,
      formats: [],
      since: null,
    });
    expect(byName.json.since).toBe("2025");
    // A vector's second argument, so the field can hint at it.
    expect(byName.vector.formats).toEqual(["float32", "float16"]);
    expect(byName.datetime2.args).toBe("precision");
    expect(byName.bigint.args).toBe("none");
    // Limits stay on this side: the browser only needs to draw the picker.
    expect(byName.varchar.maxLength).toBeUndefined();
  });

  it("answers a product it does not have with a 404, not with an empty list", async () => {
    // An empty list would look to the dialog like a database with no types.
    await helper.request().get("/fromcubes-db/types/mongo").expect(404);
  });

  it("gives MariaDB its own list, not MySQL’s", async () => {
    const maria = await helper.request().get("/fromcubes-db/types/mariadb").expect(200);
    const mysql = await helper.request().get("/fromcubes-db/types/mysql").expect(200);

    const names = (res) => res.body.map((t) => t.name);
    expect(names(maria)).toContain("uuid");
    expect(names(mysql)).not.toContain("uuid");
  });
});
