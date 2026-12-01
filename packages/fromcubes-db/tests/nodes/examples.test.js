import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");
const { parseSql } = require("../../lib/sql/parse.js");
const { engineFor } = require("../../lib/sql/dialect.js");
const { resolveType } = require("../../lib/sql/types.js");
const { parseTypeSpec, PARAM_TYPES } = require("../../lib/params.js");
const { driverConfigFor } = require("../../lib/settings.js");

helper.init(require.resolve("node-red"));

/**
 * The example flows ship in the package and land in Import → Examples, where a
 * broken one is the first thing a new user meets. Nothing else runs them, so
 * this suite checks each file the way Node-RED and our nodes will read it, and
 * deploys the SQLite and DuckDB ones' statements against a real database.
 */
const DIR = join(import.meta.dirname, "../../examples");
// Sub-folders are sub-menus in Import → Examples ("Quick Start/PostgreSQL.json").
const FILES = readdirSync(DIR, { recursive: true })
  .filter((f) => f.endsWith(".json"))
  .sort();
const load = (file) => JSON.parse(readFileSync(join(DIR, file), "utf8"));

describe("the Quick Start examples", () => {
  it("are exactly what tools/build-examples.mjs builds — edit the script, then run it", async () => {
    const { buildExamples, serialize } = await import("../../tools/build-examples.mjs");
    const built = buildExamples();
    const shipped = FILES.filter((f) => f.startsWith("Quick Start")).map((f) => f.slice("Quick Start/".length));
    expect(shipped.sort()).toEqual(Object.keys(built).sort());
    for (const [name, nodes] of Object.entries(built)) {
      expect(readFileSync(join(DIR, "Quick Start", name), "utf8"), name).toBe(serialize(nodes));
    }
  });

  it("has one per database, and the combined one runs each database's own statements", () => {
    const { PRODUCT_IDS } = require("../../lib/sql/dialect.js");
    const all = load("Quick Start/All Databases.json");
    const dialects = (nodes) => nodes.filter((n) => n.type === "fromcubes-db-connection").map((n) => n.dialect);
    expect(dialects(all).sort()).toEqual([...PRODUCT_IDS].sort());
    for (const file of FILES.filter((f) => f.startsWith("Quick Start/") && !f.endsWith("All Databases.json"))) {
      const single = load(file);
      const [dialect] = dialects(single);
      const conn = all.find((n) => n.type === "fromcubes-db-connection" && n.dialect === dialect);
      const sqlOf = (nodes, connection) =>
        nodes
          .filter((n) => n.type === "fromcubes-db-query" && n.connection === connection)
          .map((n) => [n.name, n.sql, n.params])
          .sort();
      const own = single.find((n) => n.type === "fromcubes-db-connection").id;
      expect(sqlOf(all, conn.id), file).toEqual(sqlOf(single, own));
    }
  });
});

describe.each(FILES)("example %s", (file) => {
  const nodes = load(file);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const queries = nodes.filter((n) => n.type === "fromcubes-db-query");
  const connections = nodes.filter((n) => n.type === "fromcubes-db-connection");

  it("has unique ids, and every wire and link lands on a node in the file", () => {
    expect(byId.size).toBe(nodes.length);
    for (const node of nodes) {
      for (const target of (node.wires || []).flat()) expect(byId.has(target), `${node.id} → ${target}`).toBe(true);
      for (const target of node.links || []) {
        expect(byId.has(target), `${node.id} ⇢ ${target}`).toBe(true);
        // Node-RED draws a link only when both ends name each other.
        expect(byId.get(target).links, `${target} does not link back to ${node.id}`).toContain(node.id);
      }
    }
  });

  it("puts every node on a tab of its own file, except config nodes", () => {
    const tabs = new Set(nodes.filter((n) => n.type === "tab").map((n) => n.id));
    for (const node of nodes) {
      if (node.type === "tab" || node.type === "fromcubes-db-connection") continue;
      expect(tabs.has(node.z), node.id).toBe(true);
    }
  });

  it("gives each connection settings the driver accepts", () => {
    expect(connections.length).toBeGreaterThan(0);
    for (const c of connections) {
      expect(() => driverConfigFor(c.dialect, c, {}, { userDir: tmpdir() })).not.toThrow();
    }
  });

  it.each(queries.map((q) => [q.name || q.id, q]))(
    "query %s: names its connection, binds every placeholder, declares known types",
    (_name, q) => {
      const connection = byId.get(q.connection);
      expect(connection?.type).toBe("fromcubes-db-connection");
      const { names } = parseSql(q.sql, engineFor(connection.dialect));
      expect(q.params.map((p) => p.name).sort()).toEqual([...names].sort());
      for (const p of q.params) {
        if (!p.as) continue;
        // What bindParam accepts: a column type of this database, or a generic one.
        const known = PARAM_TYPES.includes(p.as) || resolveType(connection.dialect, parseTypeSpec(p.as).name);
        expect(known, `${p.name} as ${p.as}`).toBeTruthy();
      }
    },
  );
});

describe("the SQLite example, deployed against a real database", () => {
  const nodes = load("SQLite Sensor Log With Portal.json");
  // Off its tab, wired to the helper. Without `z` the canvas position has to go
  // too: Node-RED reads a node that has `x`/`y` as a flow node and skips one
  // whose tab it was not given — silently.
  const pick = (id) => {
    const node = { ...nodes.find((n) => n.id === id), wires: [["out"]] };
    delete node.z;
    delete node.x;
    delete node.y;
    return node;
  };
  const conn = nodes.find((n) => n.type === "fromcubes-db-connection");
  const ids = {
    create: "fcdb-portal-create",
    insert: "fcdb-portal-insert",
    latest: "fcdb-portal-sel-one",
    add: "fcdb-portal-add",
    clear: "fcdb-portal-clear",
  };
  let dir;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fromcubes-examples-"));
    helper.settings({ userDir: dir });
    await helper.startServer();
  });
  afterAll(async () => {
    await helper.stopServer();
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => helper.unload());

  /** Sends msg into one query node; resolves with what it emits, or rejects with what it reports. */
  function run(id, msg) {
    return new Promise((resolve, reject) => {
      const node = helper.getNode(id);
      const out = helper.getNode("out");
      const done = (m) => {
        out.removeListener("input", done);
        resolve(m);
      };
      out.on("input", done);
      node.error = (err) => {
        out.removeListener("input", done);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      node.receive(msg);
    });
  }

  it("creates the table, logs readings, adds a typed one, refuses text, clears", async () => {
    await helper.load(
      [connectionNode, queryNode],
      [{ ...conn }, ...Object.values(ids).map(pick), { id: "out", type: "helper" }],
    );

    await run(ids.create, {});
    await run(ids.create, {}); // IF NOT EXISTS: every deploy runs it again
    await run(ids.insert, { payload: { sensor: "t1", value: 21.25 } });
    await run(ids.add, { payload: { action: "add", value: "42" } });

    let { payload: rows } = await run(ids.latest, {});
    expect(rows.map((r) => [r.sensor, r.value])).toEqual([
      ["manual", 42],
      ["t1", 21.25],
    ]);
    expect(rows[0].at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    await expect(run(ids.add, { payload: { action: "add", value: "abc" } })).rejects.toThrow(
      /:value — expected a number, got string "abc"/,
    );

    await run(ids.clear, {});
    ({ payload: rows } = await run(ids.latest, {}));
    expect(rows).toEqual([]);
  });
});

// Both run in this process on a file in the userDir; no container.
describe.each(["SQLite", "DuckDB"])("the %s Quick Start, deployed against a real database", (product) => {
  const nodes = load(`Quick Start/${product}.json`);
  const conn = nodes.find((n) => n.type === "fromcubes-db-connection");
  const byName = (name) => nodes.find((n) => n.type === "fromcubes-db-query" && n.name === name);
  const pick = (node) => {
    const copy = { ...node, wires: [["out"]] };
    delete copy.z;
    delete copy.x;
    delete copy.y;
    return copy;
  };
  let dir;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fromcubes-quick-start-"));
    helper.settings({ userDir: dir });
    await helper.startServer();
  });
  afterAll(async () => {
    await helper.stopServer();
    rmSync(dir, { recursive: true, force: true });
  });
  afterEach(() => helper.unload());

  function run(id, msg) {
    return new Promise((resolve, reject) => {
      const node = helper.getNode(id);
      const out = helper.getNode("out");
      const done = (m) => {
        out.removeListener("input", done);
        resolve(m);
      };
      out.on("input", done);
      node.error = (err) => {
        out.removeListener("input", done);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      node.receive(msg);
    });
  }

  it("creates, inserts the inject's own payload, reads it back, refuses text as a reading, clears", async () => {
    const [create, insert, select, clear] = ["create table", "insert", "latest 10", "clear table"].map(byName);
    await helper.load(
      [connectionNode, queryNode],
      [{ ...conn }, ...[create, insert, select, clear].map(pick), { id: "out", type: "helper" }],
    );
    const sample = JSON.parse(nodes.find((n) => n.name === "insert a row").payload);

    await run(create.id, {});
    await run(create.id, {}); // every deploy runs it again
    await run(insert.id, { payload: sample });
    let { payload: rows } = await run(select.id, {});
    expect(rows.map((r) => [r.note, r.reading])).toEqual([[sample.note, sample.reading]]);
    // SQLite keeps ISO text, DuckDB a TIMESTAMPTZ read as a Date.
    const created = rows[0].created_at;
    expect(created instanceof Date ? created.toISOString() : created).toMatch(/^\d{4}-\d\d-\d\dT/);

    await expect(run(insert.id, { payload: { note: "x", reading: "abc" } })).rejects.toThrow(/:reading/);

    await run(clear.id, {});
    ({ payload: rows } = await run(select.id, {}));
    expect(rows).toEqual([]);
  });
});
