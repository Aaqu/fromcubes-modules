import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { ManagedPool } = require("../../lib/pool.js");
const { ParameterError } = require("../../lib/errors.js");
const { outputSupport, outParam } = require("../../lib/output-params.js");
const { bindParam } = require("../../lib/params.js");
const { PRODUCTS } = require("../../lib/sql/dialect.js");

const ENGINE = (product) => PRODUCTS[product].engine;

/** Reads a column whatever case the server gave it (Oracle: upper). */
function col(row, name) {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  return row[name.toUpperCase()];
}

/**
 * Per engine: a procedure that sets every kind of output once — an integer,
 * text with non-ASCII, a timestamp with milliseconds, a BIGINT past 2^53 and a
 * small one, four bytes, a decimal — and leaves one unset. `typed` is the
 * same values as a plain SELECT, so the outputs can be compared with how a row
 * reads them.
 */
const ROUTINE = {
  mssql: {
    setup: [
      "IF OBJECT_ID('dbo.fcdb_out', 'P') IS NOT NULL DROP PROCEDURE dbo.fcdb_out",
      `CREATE PROCEDURE dbo.fcdb_out @a INT, @total INT OUTPUT, @label NVARCHAR(20) OUTPUT,
         @ts DATETIME2(3) OUTPUT, @big BIGINT OUTPUT, @small BIGINT OUTPUT, @bin VARBINARY(4) OUTPUT,
         @dec DECIMAL(10,2) OUTPUT, @nothing INT OUTPUT AS
       BEGIN
         SET NOCOUNT ON;
         SET @total = @a * 2;
         SET @label = N'zażółć';
         SET @ts = '2026-01-02T03:04:05.678';
         SET @big = 9007199254740993;
         SET @small = 42;
         SET @bin = 0xDEADBEEF;
         SET @dec = 12.34;
         SELECT @a AS echoed;
         RETURN 7;
       END`,
    ],
    teardown: ["IF OBJECT_ID('dbo.fcdb_out', 'P') IS NOT NULL DROP PROCEDURE dbo.fcdb_out"],
    call:
      "EXEC :rc = dbo.fcdb_out @a = :a, @total = :total OUTPUT, @label = :label OUTPUT, @ts = :ts OUTPUT, " +
      "@big = :big OUTPUT, @small = :small OUTPUT, @bin = :bin OUTPUT, @dec = :dec OUTPUT, @nothing = :nothing OUTPUT",
    types: {
      rc: "int",
      total: "int",
      label: "nvarchar(20)",
      ts: "datetime2(3)",
      big: "bigint",
      small: "bigint",
      bin: "varbinary(4)",
      dec: "decimal(10,2)",
      nothing: "int",
    },
    typed:
      "SELECT CAST(9007199254740993 AS BIGINT) AS big, CAST(42 AS BIGINT) AS small, 0xDEADBEEF AS bin, " +
      "CAST('2026-01-02T03:04:05.678' AS DATETIME2(3)) AS ts",
  },
  oracle: {
    setup: [
      `CREATE OR REPLACE PROCEDURE fcdb_out(a IN NUMBER, total OUT NUMBER, label OUT VARCHAR2, ts OUT TIMESTAMP,
         big OUT NUMBER, small OUT NUMBER, bin OUT RAW, dec OUT NUMBER, nothing OUT NUMBER) AS
       BEGIN
         total := a * 2;
         label := 'zażółć';
         ts := TIMESTAMP '2026-01-02 03:04:05.678';
         big := 9007199254740993;
         small := 42;
         bin := HEXTORAW('DEADBEEF');
         dec := 12.34;
       END;`,
      "CREATE OR REPLACE FUNCTION fcdb_rc(a IN NUMBER) RETURN NUMBER AS BEGIN RETURN 7; END;",
    ],
    teardown: ["DROP PROCEDURE fcdb_out", "DROP FUNCTION fcdb_rc"],
    call: "BEGIN fcdb_out(:a, :total, :label, :ts, :big, :small, :bin, :dec, :nothing); :rc := fcdb_rc(:a); END;",
    types: {
      rc: "integer",
      total: "number",
      label: "varchar2(20)",
      ts: "timestamp",
      big: "number",
      small: "number",
      bin: "raw(4)",
      dec: "number(10,2)",
      nothing: "number",
    },
    typed:
      "SELECT 9007199254740993 AS big, 42 AS small, HEXTORAW('DEADBEEF') AS bin, " +
      "TIMESTAMP '2026-01-02 03:04:05.678' AS ts FROM dual",
  },
};

/**
 * Output parameters against a real server: what the driver hands back, read
 * as a row of the same types would be, and the query node delivering it in
 * msg.output. Products without them must refuse plainly.
 *
 * @param {{ dialect: string, name?: string, start: () => Promise<object> }} spec
 */
export function describeOutputParams(spec) {
  const product = spec.name || spec.dialect;
  const supported = outputSupport(product).supported;
  const routine = ROUTINE[ENGINE(product)] || {};

  describe.skipIf(!supported)("output parameters", () => {
    let pool;
    let config;

    const values = (a) => ({
      a: bindParam("a", a, ENGINE(product) === "oracle" ? "number" : "int", product),
      ...Object.fromEntries(Object.entries(routine.types).map(([name, type]) => [name, outParam(name, type, product)])),
    });

    beforeAll(async () => {
      config = await spec.start();
      pool = new ManagedPool({ dialect: spec.dialect, ...config });
      for (const sql of routine.setup) await pool.query(sql, {});
    });

    afterAll(async () => {
      if (pool) {
        for (const sql of routine.teardown) await pool.query(sql, {}).catch(() => {});
        await pool.close();
      }
    });

    it("hands every output back by name, the unset one as null", async () => {
      const { output } = await pool.query(routine.call, values(21));
      expect(output.rc).toBe(7);
      expect(output.total).toBe(42);
      expect(output.label).toBe("zażółć");
      expect(output.dec).toBe(12.34);
      expect(output.nothing).toBeNull();
      expect(Object.keys(output).sort()).toEqual(Object.keys(routine.types).sort());
    });

    it("reads each value as a row of the same type reads it", async () => {
      const { output } = await pool.query(routine.call, values(1));
      const { rows } = await pool.query(routine.typed, {});
      const row = rows[0];
      expect(output.big).toBe("9007199254740993");
      expect(output.big).toEqual(col(row, "big"));
      expect(output.small).toBe(42);
      expect(output.small).toEqual(col(row, "small"));
      expect(Buffer.from(output.bin).toString("hex")).toBe("deadbeef");
      expect(output.ts).toBeInstanceOf(Date);
      expect(output.ts.toISOString()).toBe("2026-01-02T03:04:05.678Z");
      expect(output.ts.toISOString()).toBe(col(row, "ts").toISOString());
    });

    it.runIf(ENGINE(product) === "mssql")(
      "SQL Server: an argument without OUTPUT comes back NULL — the reason the SQL Editor warns",
      async () => {
        const call = routine.call.replace("@total = :total OUTPUT", "@total = :total");
        const { output } = await pool.query(call, values(1));
        expect(output.total).toBeNull();
        expect(output.label).toBe("zażółć");
      },
    );

    it.runIf(ENGINE(product) === "mssql")("SQL Server: next to result sets, in the same call", async () => {
      const result = await pool.query(routine.call, values(5), { resultSets: true });
      expect(result.rowCounts).toEqual([1]);
      expect(col(result.sets[0][0], "echoed")).toBe(5);
      expect(result.output.total).toBe(10);
      expect(result.output.rc).toBe(7);
    });

    describe("through the query node", () => {
      const helper = require("node-red-node-test-helper");
      const connectionNode = require("../../nodes/connection.js");
      const queryNode = require("../../nodes/query.js");
      const quickStart = JSON.parse(
        readFileSync(
          join(import.meta.dirname, "../../examples/Quick Start", `${PRODUCTS[product].label}.json`),
          "utf8",
        ),
      );
      const conn = quickStart.find((n) => n.type === "fromcubes-db-connection");

      beforeAll(async () => {
        helper.init(require.resolve("node-red"));
        await helper.startServer();
      });
      afterAll(async () => {
        await helper.unload();
        await helper.stopServer();
      });

      it("puts them in msg.output", async () => {
        await helper.load(
          [connectionNode, queryNode],
          [
            { ...conn, host: config.host, port: config.port, database: config.database },
            {
              id: "q",
              type: "fromcubes-db-query",
              connection: conn.id,
              sql: routine.call,
              params: [
                { name: "a", type: "msg", value: "payload" },
                ...Object.entries(routine.types).map(([name, t]) => {
                  const m = /^([^(]+)(?:\((.*)\))?$/.exec(t);
                  return { name, type: "out", value: "", as: m[1], asArgs: m[2] || "" };
                }),
              ],
              output: "rows",
              target: "payload",
              wires: [["out"]],
            },
            { id: "out", type: "helper" },
          ],
          { [conn.id]: { user: config.user, password: config.password || "" } },
        );
        const msg = await new Promise((resolve, reject) => {
          const out = helper.getNode("out");
          out.once("input", resolve);
          const node = helper.getNode("q");
          node.error = (err, m) => {
            if (m) reject(err);
          };
          node.receive({ payload: 3 });
        });
        expect(msg.output.total).toBe(6);
        expect(msg.output.rc).toBe(7);
        expect(msg.output.big).toBe("9007199254740993");
        expect(msg.output.nothing).toBeNull();
      });

      it.runIf(ENGINE(product) === "mssql")("the SQL Server Output Parameters example runs as shipped", async () => {
        const example = JSON.parse(
          readFileSync(join(import.meta.dirname, "../../examples/SQL Server Output Parameters.json"), "utf8"),
        );
        const exConn = example.find((n) => n.type === "fromcubes-db-connection");
        const pick = (name) => {
          const node = { ...example.find((n) => n.name === name) };
          node.wires = [["out"]];
          // Without a tab to sit on, a node keeping x/y is not started by the helper.
          delete node.z;
          delete node.x;
          delete node.y;
          return node;
        };
        const create = pick("create procedure");
        const ports = pick("ports");
        await helper.unload();
        await helper.load(
          [connectionNode, queryNode],
          [
            { ...exConn, host: config.host, port: config.port, database: config.database },
            create,
            ports,
            { id: "out", type: "helper" },
          ],
          { [exConn.id]: { user: config.user, password: config.password || "" } },
        );
        const run = (id, msg) =>
          new Promise((resolve, reject) => {
            const out = helper.getNode("out");
            out.once("input", resolve);
            const node = helper.getNode(id);
            node.error = (err, m) => {
              if (m) reject(err);
            };
            node.receive(msg);
          });
        try {
          await run(create.id, {});
          const one = await run(ports.id, { payload: { siteId: 1 } });
          expect(JSON.parse(JSON.stringify(one.payload))).toEqual([
            { cabinet_id: 1, port: 1, in_use: true },
            { cabinet_id: 1, port: 2, in_use: false },
            { cabinet_id: 2, port: 1, in_use: false },
          ]);
          expect(one.output).toEqual({ status: 0, total: 3, inUse: 1 });
          const two = await run(ports.id, { payload: { siteId: 2 } });
          expect(two.payload).toEqual([]);
          expect(two.output).toEqual({ status: 1, total: 0, inUse: 0 });
        } finally {
          await pool.query(
            "IF OBJECT_ID('dbo.fromcubes_ports', 'P') IS NOT NULL DROP PROCEDURE dbo.fromcubes_ports",
            {},
          );
        }
      });
    });
  });

  describe.skipIf(supported)("output parameters — not supported here", () => {
    it("refuses before running anything, saying why", async () => {
      const pool = new ManagedPool({ dialect: spec.dialect, ...(await spec.start()) });
      try {
        const { Out } = require("../../lib/bound.js");
        const err = await pool.query("SELECT :x", { x: new Out("int", { category: "integer" }, {}) }).then(
          () => null,
          (e) => e,
        );
        expect(err).toBeInstanceOf(ParameterError);
        expect(err.message).toMatch(/^Output parameters are not supported: /);
      } finally {
        await pool.close();
      }
    });

    it.runIf(product === "postgres")(
      "PostgreSQL returns a procedure's INOUT parameters as the row of CALL (the reason given)",
      async () => {
        const pool = new ManagedPool({ dialect: spec.dialect, ...(await spec.start()) });
        try {
          await pool.query(
            "CREATE OR REPLACE PROCEDURE fcdb_inout(a int, INOUT total int DEFAULT NULL) LANGUAGE plpgsql AS $$ BEGIN total := a * 2; END $$",
            {},
          );
          const { rows } = await pool.query("CALL fcdb_inout(:a)", { a: 21 });
          expect(rows).toEqual([{ total: 42 }]);
          await pool.query("DROP PROCEDURE fcdb_inout", {});
        } finally {
          await pool.close();
        }
      },
    );
  });
}
