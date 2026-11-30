import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { ManagedPool } = require("../../lib/pool.js");
const { ParameterError, ResultSetCountError } = require("../../lib/errors.js");
const { resultSetSupport } = require("../../lib/result-sets.js");
const { PRODUCTS } = require("../../lib/sql/dialect.js");

/**
 * The third set's SELECT on its own: a BIGINT past 2^53 (text), a small BIGINT
 * (a number), four bytes of binary and a timestamp with milliseconds. The
 * same SELECT runs once inside the procedure and once as a plain query — the
 * two must read back identically, which is the claim that every set goes
 * through the single result's normalisation.
 */
const TYPED = {
  mssql:
    "SELECT CAST(9007199254740993 AS BIGINT) AS big, CAST(42 AS BIGINT) AS small, 0xDEADBEEF AS bin, " +
    "CAST('2026-01-02T03:04:05.678' AS DATETIME2(3)) AS ts",
  mysql:
    "SELECT CAST(9007199254740993 AS SIGNED) AS big, CAST(42 AS SIGNED) AS small, X'DEADBEEF' AS bin, " +
    "TIMESTAMP('2026-01-02 03:04:05.678') AS ts",
  postgres:
    "SELECT 9007199254740993::int8 AS big, 42::int8 AS small, '\\xdeadbeef'::bytea AS bin, " +
    "'2026-01-02 03:04:05.678'::timestamp AS ts",
  oracle:
    "SELECT 9007199254740993 AS big, 42 AS small, HEXTORAW('DEADBEEF') AS bin, " +
    "TIMESTAMP '2026-01-02 03:04:05.678' AS ts FROM dual",
};

/**
 * Per engine: how the three-set routine is created, called and dropped. Set 1
 * echoes the bound parameter, set 2 is empty, set 3 is TYPED.
 * `raw` statements cannot go through a prepared statement (MySQL's CREATE
 * PROCEDURE), so the suite sends them with the driver's plain query.
 */
const ROUTINE = {
  mssql: {
    setup: [
      "IF OBJECT_ID('dbo.fcdb_three', 'P') IS NOT NULL DROP PROCEDURE dbo.fcdb_three",
      `CREATE PROCEDURE dbo.fcdb_three @p INT AS BEGIN
         SET NOCOUNT ON;
         SELECT @p AS a, N'x' AS b;
         SELECT 1 AS empty_col WHERE 1 = 0;
         ${TYPED.mssql};
       END`,
    ],
    call: "EXEC dbo.fcdb_three @p = :p",
    teardown: ["IF OBJECT_ID('dbo.fcdb_three', 'P') IS NOT NULL DROP PROCEDURE dbo.fcdb_three"],
  },
  mysql: {
    raw: true,
    setup: [
      "DROP PROCEDURE IF EXISTS fcdb_three",
      `CREATE PROCEDURE fcdb_three(IN p INT)
       BEGIN
         SELECT p AS a, 'x' AS b;
         SELECT 1 AS empty_col FROM DUAL WHERE 1 = 0;
         ${TYPED.mysql};
       END`,
    ],
    call: "CALL fcdb_three(:p)",
    teardown: ["DROP PROCEDURE IF EXISTS fcdb_three"],
  },
  postgres: {
    setup: [
      `CREATE OR REPLACE FUNCTION fcdb_three(p int) RETURNS SETOF refcursor LANGUAGE plpgsql AS $$
       DECLARE c1 refcursor; c2 refcursor; c3 refcursor;
       BEGIN
         OPEN c1 FOR SELECT p AS a, 'x'::text AS b; RETURN NEXT c1;
         OPEN c2 FOR SELECT 1 AS empty_col WHERE false; RETURN NEXT c2;
         OPEN c3 FOR ${TYPED.postgres}; RETURN NEXT c3;
       END $$`,
      // The other shape: a procedure handing its cursors back as INOUT parameters.
      `CREATE OR REPLACE PROCEDURE fcdb_three_proc(p int, INOUT r1 refcursor DEFAULT NULL,
         INOUT r2 refcursor DEFAULT NULL, INOUT r3 refcursor DEFAULT NULL) LANGUAGE plpgsql AS $$
       BEGIN
         OPEN r1 FOR SELECT p AS a, 'x'::text AS b;
         OPEN r2 FOR SELECT 1 AS empty_col WHERE false;
         OPEN r3 FOR ${TYPED.postgres};
       END $$`,
    ],
    call: "SELECT * FROM fcdb_three(:p)",
    procedureCall: "CALL fcdb_three_proc(:p)",
    teardown: ["DROP FUNCTION IF EXISTS fcdb_three(int)", "DROP PROCEDURE IF EXISTS fcdb_three_proc"],
  },
  oracle: {
    setup: [
      `CREATE OR REPLACE PROCEDURE fcdb_three(p IN NUMBER) AS
         c1 SYS_REFCURSOR; c2 SYS_REFCURSOR; c3 SYS_REFCURSOR;
       BEGIN
         OPEN c1 FOR SELECT p AS a, 'x' AS b FROM dual; DBMS_SQL.RETURN_RESULT(c1);
         OPEN c2 FOR SELECT 1 AS empty_col FROM dual WHERE 1 = 0; DBMS_SQL.RETURN_RESULT(c2);
         OPEN c3 FOR ${TYPED.oracle}; DBMS_SQL.RETURN_RESULT(c3);
       END;`,
    ],
    call: "BEGIN fcdb_three(:p); END;",
    teardown: ["DROP PROCEDURE fcdb_three"],
  },
};

const ENGINE = (product) => PRODUCTS[product].engine;

/**
 * The rows alone. SQL Server's recordsets are arrays that also carry a
 * `columns` property, which toEqual would compare too.
 */
const plain = (value) => JSON.parse(JSON.stringify(value));
const rowsOf = (set) => [...set];

/** Reads a column whatever case the server gave it (Oracle: upper). */
function col(row, name) {
  if (Object.prototype.hasOwnProperty.call(row, name)) return row[name];
  const upper = name.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(row, upper)) return row[upper];
  throw new Error(`No column ${name} in row: ${JSON.stringify(row)}`);
}

async function rawExec(config, statements) {
  const mysql = require("mysql2/promise");
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
  });
  try {
    for (const sql of statements) await connection.query(sql);
  } finally {
    await connection.end();
  }
}

/**
 * The "result sets" shape against a real server: what the driver hands back,
 * read the same way as a single result, and the query node delivering it.
 * Products that cannot return several sets must refuse it plainly.
 *
 * @param {{ dialect: string, name?: string, start: () => Promise<object> }} spec
 */
export function describeResultSets(spec) {
  const product = spec.name || spec.dialect;
  const supported = resultSetSupport(product).supported;
  // Unsupported engines have no routine; their block below only checks the refusal.
  const routine = ROUTINE[ENGINE(product)] || {};

  describe.skipIf(!supported)("result sets", () => {
    let pool;
    let config;

    async function run(statements) {
      if (routine.raw) await rawExec(config, statements);
      else for (const sql of statements) await pool.query(sql, {});
    }

    beforeAll(async () => {
      config = await spec.start();
      pool = new ManagedPool({ dialect: spec.dialect, ...config });
      await run(routine.setup);
    });

    afterAll(async () => {
      if (pool) {
        await run(routine.teardown).catch(() => {});
        await pool.close();
      }
    });

    async function checkThreeSets(result) {
      expect(result.sets).toHaveLength(3);
      expect(result.rowCounts).toEqual([1, 0, 1]);
      expect(result.rowCount).toBe(2);

      const [first, empty, typed] = result.sets;
      expect(first).toHaveLength(1);
      // The bound value came back: it was a parameter, not text.
      expect(col(first[0], "a")).toBe(7);
      expect(col(first[0], "b")).toBe("x");
      expect(rowsOf(empty)).toEqual([]);

      const row = typed[0];
      expect(col(row, "big")).toBe("9007199254740993");
      expect(col(row, "small")).toBe(42);
      expect(Buffer.isBuffer(col(row, "bin"))).toBe(true);
      expect(col(row, "bin").toString("hex")).toBe("deadbeef");
      expect(col(row, "ts")).toBeInstanceOf(Date);
      expect(col(row, "ts").toISOString()).toBe("2026-01-02T03:04:05.678Z");

      // The same SELECT as a plain query reads back identically.
      const single = await pool.query(TYPED[ENGINE(product)], {});
      expect(rowsOf(typed)).toEqual(rowsOf(single.rows));
    }

    it("returns every set — empty ones in place — read exactly like a single result", async () => {
      await checkThreeSets(await pool.query(routine.call, { p: 7 }, { resultSets: true }));
    });

    it.runIf(routine.procedureCall)("also from a procedure's INOUT refcursor parameters", async () => {
      await checkThreeSets(await pool.query(routine.procedureCall, { p: 7 }, { resultSets: true }));
    });

    it("a plain SELECT is one set", async () => {
      const result = await pool.query(TYPED[ENGINE(product)], {}, { resultSets: true });
      expect(result.sets).toHaveLength(1);
      expect(result.rowCounts).toEqual([1]);
    });

    it("leaves the other shapes alone: rows is still the first set or the driver's own answer", async () => {
      const result = await pool.query(routine.call, { p: 7 }, {});
      expect(result.sets).toBeUndefined();
      expect(Array.isArray(result.rows)).toBe(true);
    });

    it.runIf(ENGINE(product) === "mssql")("SQL Server: a batch of SELECTs is several sets too", async () => {
      const result = await pool.query("SELECT :p AS a; SELECT 2 AS b", { p: 1 }, { resultSets: true });
      expect(result.sets.map((set) => set.map((r) => Object.values(r)[0]))).toEqual([[1], [2]]);
    });

    it.runIf(ENGINE(product) === "mysql")("MySQL: several statements stay refused — only CALL", async () => {
      await expect(pool.query("SELECT 1; SELECT 2", {}, { resultSets: true })).rejects.toThrow();
    });

    it.runIf(ENGINE(product) === "postgres")(
      "PostgreSQL: several statements with a bound value stay refused by the protocol",
      async () => {
        await expect(pool.query("SELECT :p::int; SELECT 2", { p: 1 }, { resultSets: true })).rejects.toThrow();
      },
    );

    it.runIf(ENGINE(product) === "postgres")(
      "PostgreSQL: a function that writes and returns cursors keeps what it wrote",
      async () => {
        await pool.query("DROP TABLE IF EXISTS fcdb_sets_log", {});
        await pool.query("CREATE TABLE fcdb_sets_log (n int)", {});
        await pool.query(
          `CREATE OR REPLACE FUNCTION fcdb_write_three(p int) RETURNS SETOF refcursor LANGUAGE plpgsql AS $$
           DECLARE c1 refcursor;
           BEGIN
             INSERT INTO fcdb_sets_log VALUES (p);
             OPEN c1 FOR SELECT n FROM fcdb_sets_log; RETURN NEXT c1;
           END $$`,
          {},
        );
        try {
          const result = await pool.query("SELECT * FROM fcdb_write_three(:p)", { p: 5 }, { resultSets: true });
          expect(result.sets.map(rowsOf)).toEqual([[{ n: 5 }]]);
          const after = await pool.query("SELECT n FROM fcdb_sets_log", {});
          expect(after.rows).toEqual([{ n: 5 }]);
        } finally {
          await pool.query("DROP FUNCTION IF EXISTS fcdb_write_three(int)", {});
          await pool.query("DROP TABLE IF EXISTS fcdb_sets_log", {});
        }
      },
    );

    it.runIf(ENGINE(product) === "postgres")(
      "PostgreSQL: a failing call rolls back and the pool still works",
      async () => {
        await expect(pool.query("SELECT * FROM fcdb_missing(:p)", { p: 1 }, { resultSets: true })).rejects.toThrow();
        const again = await pool.query(routine.call, { p: 7 }, { resultSets: true });
        expect(again.sets).toHaveLength(3);
      },
    );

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

      async function deploy(setNames) {
        const live = { ...conn, host: config.host, port: config.port, database: config.database };
        await helper.unload();
        await helper.load(
          [connectionNode, queryNode],
          [
            live,
            {
              id: "q",
              type: "fromcubes-db-query",
              connection: conn.id,
              sql: routine.call,
              params: [{ name: "p", type: "msg", value: "payload" }],
              output: "resultSets",
              setNames,
              target: "payload",
              wires: [["out"]],
            },
            { id: "out", type: "helper" },
          ],
          { [conn.id]: { user: config.user, password: config.password || "" } },
        );
      }

      function send(msg) {
        return new Promise((resolve, reject) => {
          const node = helper.getNode("q");
          const out = helper.getNode("out");
          const onOut = (m) => {
            out.removeListener("input", onOut);
            resolve(m);
          };
          out.on("input", onOut);
          node.error = (err, m) => {
            if (!m) return; // a start-up log line
            out.removeListener("input", onOut);
            reject(err);
          };
          node.receive(msg);
        });
      }

      it("names the sets", async () => {
        await deploy("first, nothing, typed");
        const msg = await send({ payload: 7 });
        expect(Object.keys(msg.payload)).toEqual(["first", "nothing", "typed"]);
        expect(col(msg.payload.first[0], "a")).toBe(7);
        expect(rowsOf(msg.payload.nothing)).toEqual([]);
        expect(col(msg.payload.typed[0], "big")).toBe("9007199254740993");
        expect(msg.rowCounts).toEqual([1, 0, 1]);
        expect(msg.rowCount).toBe(2);
      });

      it("without names: an array of arrays", async () => {
        await deploy("");
        const msg = await send({ payload: 7 });
        expect(msg.payload).toHaveLength(3);
        expect(rowsOf(msg.payload[1])).toEqual([]);
      });

      // The shipped example, deployed as it is: it creates its procedure, then
      // reads three named sets. Only its server address and login are ours.
      it.runIf(ENGINE(product) === "mssql")("the SQL Server Result Sets example runs as shipped", async () => {
        const example = JSON.parse(
          readFileSync(join(import.meta.dirname, "../../examples/SQL Server Result Sets.json"), "utf8"),
        );
        const exConn = example.find((n) => n.type === "fromcubes-db-connection");
        const pick = (name) => {
          const node = { ...example.find((n) => n.name === name), wires: [["out"]] };
          delete node.z;
          delete node.x;
          delete node.y;
          return node;
        };
        const create = pick("create procedure");
        const load = pick("load");
        await helper.unload();
        await helper.load(
          [connectionNode, queryNode],
          [
            { ...exConn, host: config.host, port: config.port, database: config.database },
            create,
            load,
            { id: "out", type: "helper" },
          ],
          { [exConn.id]: { user: config.user, password: config.password || "" } },
        );
        const run = (id, msg) =>
          new Promise((resolve, reject) => {
            const out = helper.getNode("out");
            const onOut = (m) => {
              out.removeListener("input", onOut);
              resolve(m);
            };
            out.on("input", onOut);
            const node = helper.getNode(id);
            node.error = (err, m) => {
              if (!m) return;
              out.removeListener("input", onOut);
              reject(err);
            };
            node.receive(msg);
          });
        try {
          await run(create.id, {});
          const msg = await run(load.id, { payload: { siteId: 1 } });
          expect(plain(msg.payload)).toEqual({
            site: [{ id: 1, name: "Site 1" }],
            cabinets: [
              { id: 1, label: "A-01" },
              { id: 2, label: "A-02" },
            ],
            ports: [
              { cabinet_id: 1, port: 1, in_use: true },
              { cabinet_id: 1, port: 2, in_use: false },
              { cabinet_id: 2, port: 1, in_use: false },
            ],
          });
          expect(msg.rowCounts).toEqual([1, 2, 3]);
          expect(msg.rowCount).toBe(6);
        } finally {
          await pool.query("IF OBJECT_ID('dbo.fromcubes_load', 'P') IS NOT NULL DROP PROCEDURE dbo.fromcubes_load", {});
        }
      });

      it("fails through done() when the server returns a different number of sets", async () => {
        await deploy("a, b, c, d");
        const err = await send({ payload: 7 }).then(
          () => null,
          (e) => e,
        );
        expect(err).toBeInstanceOf(ResultSetCountError);
        expect(err.message).toBe("expected 4 result sets (a…d), got 3");
      });
    });
  });

  describe.skipIf(supported)("result sets — not supported here", () => {
    it("refuses before running anything, saying why", async () => {
      const pool = new ManagedPool({ dialect: spec.dialect, ...(await spec.start()) });
      try {
        const err = await pool.query("SELECT 1", {}, { resultSets: true }).then(
          () => null,
          (e) => e,
        );
        expect(err).toBeInstanceOf(ParameterError);
        expect(err.message).toMatch(/^Result sets are not supported: /);
      } finally {
        await pool.close();
      }
    });

    it.runIf(product === "tidb")("TiDB really has no stored procedures (the reason given)", async () => {
      const config = await spec.start();
      await expect(rawExec(config, ["CREATE PROCEDURE fcdb_three() BEGIN SELECT 1; END"])).rejects.toThrow();
    });
  });
}
