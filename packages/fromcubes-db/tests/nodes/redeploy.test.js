import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");
const { adapterFor } = require("../../lib/adapters");

helper.init(require.resolve("node-red"));

/**
 * Every way Node-RED replaces nodes, against the real connection and query
 * nodes and a real SQLite file: deploy of modified nodes, of modified flows,
 * a full deploy, "Restart flows", importing a flow that does not use the
 * connection, deleting query nodes, and changing the connection while a query
 * runs. The SQLite adapter is wrapped (not replaced) so the test can count the
 * driver pools that are open at any moment — the claim is "never two pools for
 * one connection node, and never a closed pool under a running node".
 */
const HAS_SQLITE = (() => {
  try {
    require("node:sqlite");
    return true;
  } catch {
    return false;
  }
})();

const NODES = [connectionNode, queryNode];
const adapter = HAS_SQLITE ? adapterFor("sqlite") : null;
const original = adapter ? { ...adapter } : null;

let dir;
let counter = 0;
let driver; // what the wrapped adapter saw

/** A slow statement: the wrapped execute holds it until the test lets go. */
const SLOW = "SELECT 'slow' AS s";
let releaseSlow = null;

beforeEach(() => {
  if (!adapter) return;
  driver = { open: 0, maxOpen: 0, created: 0, closed: 0, order: [] };
  adapter.createPool = async (config) => {
    const pool = await original.createPool(config);
    driver.created++;
    driver.open++;
    driver.maxOpen = Math.max(driver.maxOpen, driver.open);
    driver.order.push("create");
    return pool;
  };
  adapter.closePool = async (pool) => {
    await original.closePool(pool);
    driver.open--;
    driver.closed++;
    driver.order.push("close");
  };
  adapter.execute = async (pool, compiled, ...rest) => {
    if (compiled.text === SLOW) await new Promise((resolve) => (releaseSlow = resolve));
    return original.execute(pool, compiled, ...rest);
  };
});

afterEach(async () => {
  if (releaseSlow) releaseSlow();
  releaseSlow = null;
  await helper.unload();
  if (adapter) Object.assign(adapter, original);
});

function connection(db, extra = {}) {
  return { id: "c1", type: "fromcubes-db-connection", dialect: "sqlite", sqliteFile: db, ...extra };
}

function query(id, extra = {}) {
  return {
    id,
    type: "fromcubes-db-query",
    z: "tab1",
    connection: "c1",
    sql: "SELECT 1 AS one",
    params: [],
    output: "rows",
    target: "payload",
    wires: [["out"]],
    ...extra,
  };
}

/** Tab 1 uses the connection; tab 2 (when present) has nothing to do with it. */
function flow(db, { queries = [query("q1"), query("q2")], conn = {}, otherTab = false } = {}) {
  return [
    { id: "tab1", type: "tab", label: "Queries" },
    connection(db, conn),
    ...queries,
    { id: "out", type: "helper", z: "tab1" },
    ...(otherTab
      ? [
          { id: "tab2", type: "tab", label: "Other" },
          { id: "other", type: "helper", z: "tab2", name: otherTab },
        ]
      : []),
  ];
}

function nextMessage(node, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no message received")), timeoutMs);
    node.once("input", (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
  });
}

/** Sends one message through query node `id` and resolves with what came out, failing on node.error. */
async function run(id) {
  const node = helper.getNode(id);
  const errors = [];
  const original = node.error;
  node.error = (err) => errors.push(err);
  try {
    const received = nextMessage(helper.getNode("out"));
    node.receive({});
    const msg = await Promise.race([
      received,
      new Promise((_, reject) => {
        const tick = setInterval(() => {
          if (errors.length) {
            clearInterval(tick);
            reject(new Error(`query node ${id} failed: ${errors[0]?.message || errors[0]}`));
          }
        }, 5);
        received.finally(() => clearInterval(tick));
      }),
    ]);
    return msg;
  } finally {
    node.error = original;
  }
}

function db() {
  return `redeploy-${counter++}`;
}

describe.skipIf(!HAS_SQLITE)("redeploying the way Node-RED does it", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "fromcubes-redeploy-"));
    helper.settings({ userDir: dir });
    await helper.startServer();
  });

  afterAll(async () => {
    await helper.stopServer();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('"Modified nodes" replacing every query node keeps the pool, without reconnecting', async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    await run("q2");
    const pool = helper.getNode("c1").pool;

    await helper.setFlows(
      flow(name, { queries: [query("q1", { name: "renamed" }), query("q2", { sql: "SELECT 2 AS two" })] }),
      "nodes",
    );

    expect(helper.getNode("c1").pool).toBe(pool);
    expect(pool.state).toBe("ready");
    expect((await run("q1")).payload).toEqual([{ one: 1 }]);
    expect((await run("q2")).payload).toEqual([{ two: 2 }]);
    expect(driver.created).toBe(1);
    expect(driver.closed).toBe(0);
  });

  it('"Modified flows" of the tab holding every query node keeps the pool', async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const pool = helper.getNode("c1").pool;

    await helper.setFlows(flow(name, { queries: [query("q1", { name: "changed" }), query("q2")] }), "flows");

    expect(helper.getNode("c1").pool).toBe(pool);
    await run("q1");
    await run("q2");
    expect(driver.created).toBe(1);
    expect(driver.closed).toBe(0);
  });

  it("importing or deploying another flow that does not use the connection leaves the pool ready", async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const pool = helper.getNode("c1").pool;

    // Import adds a tab; then that tab is changed and deployed in each mode.
    await helper.setFlows(flow(name, { otherTab: "imported" }), "nodes");
    await helper.setFlows(flow(name, { otherTab: "changed" }), "flows");
    await helper.setFlows(flow(name, { otherTab: "again" }), "nodes");

    expect(helper.getNode("c1").pool).toBe(pool);
    expect(pool.state).toBe("ready");
    await run("q2");
    expect(driver.created).toBe(1);
    expect(driver.closed).toBe(0);
  });

  it("deleting every query node and adding new ones keeps the pool", async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const pool = helper.getNode("c1").pool;

    await helper.setFlows(flow(name, { queries: [] }), "nodes");
    expect(pool.state).toBe("ready");
    expect(pool.refs).toBe(0);

    await helper.setFlows(flow(name, { queries: [query("q3")] }), "nodes");
    expect(helper.getNode("c1").pool).toBe(pool);
    await run("q3");
    expect(driver.created).toBe(1);
  });

  it("a full deploy replaces the pool: the old one closes before the new one connects", async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const before = helper.getNode("c1").pool;

    await helper.setFlows(flow(name), "full");

    const after = helper.getNode("c1").pool;
    expect(after).not.toBe(before);
    expect(before.state).toBe("closed");
    await run("q1");
    await run("q2");
    expect(driver.order).toEqual(["create", "close", "create"]);
    expect(driver.maxOpen).toBe(1);
  });

  it('"Restart flows" works like a full deploy: one pool at a time, queries work', async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const before = helper.getNode("c1").pool;

    await helper._redNodes.loadFlows(true);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const after = helper.getNode("c1").pool;
    expect(after).not.toBe(before);
    expect(before.state).toBe("closed");
    await run("q1");
    expect(driver.order).toEqual(["create", "close", "create"]);
    expect(driver.maxOpen).toBe(1);
  });

  it("changing the connection while a query runs: it finishes, then the new pool connects — never two at once", async () => {
    const name = db();
    await helper.load(NODES, flow(name, { queries: [query("slow", { sql: SLOW }), query("q2")] }));
    await run("q2");
    const before = helper.getNode("c1").pool;

    const slowOut = nextMessage(helper.getNode("out"));
    helper.getNode("slow").receive({});
    await new Promise((resolve) => {
      const tick = setInterval(() => releaseSlow && (clearInterval(tick), resolve()), 2);
    });

    // A changed connection node is stopped and rebuilt; the stop waits for
    // the query in flight (drain), which the test lets finish a moment later.
    const deploying = helper.setFlows(
      flow(name, { conn: { name: "changed" }, queries: [query("slow", { sql: SLOW }), query("q2")] }),
      "nodes",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(driver.closed).toBe(0);
    releaseSlow();
    releaseSlow = null;

    expect((await slowOut).payload).toEqual([{ s: "slow" }]);
    await deploying;

    expect(before.state).toBe("closed");
    expect(helper.getNode("c1").pool).not.toBe(before);
    await run("q2");
    expect(driver.order).toEqual(["create", "close", "create"]);
    expect(driver.maxOpen).toBe(1);
  });

  it("removing the connection node closes its pool: nothing more runs on it", async () => {
    const name = db();
    await helper.load(NODES, flow(name));
    await run("q1");
    const pool = helper.getNode("c1").pool;

    await helper.setFlows(
      flow(name, { queries: [] }).filter((n) => n.id !== "c1"),
      "full",
    );

    expect(pool.state).toBe("closed");
    expect(driver.closed).toBe(1);
    await expect(pool.query("SELECT 1", {})).rejects.toMatchObject({ name: "PoolClosedError" });
  });
});
