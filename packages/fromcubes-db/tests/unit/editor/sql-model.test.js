import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const M = require("../../../nodes/editor/sql-model.js");

describe("SQL Editor model (no DOM)", () => {
  const flows = { f1: { id: "f1", label: "Sensors" }, f2: { id: "f2", label: "Archive", disabled: true } };
  const conns = { c1: { id: "c1", name: "plant", dialect: "postgres" } };
  const nodes = [
    { id: "q2", z: "f1", name: "write", connection: "c1" },
    { id: "q1", z: "f1", name: "", connection: "" },
    { id: "q3", z: "f2", name: "old", connection: "c1", d: false },
    { id: "q4", z: "f1", name: "off", d: true },
  ];
  const all = M.collectQueries(
    nodes,
    (id) => flows[id],
    (id) => conns[id],
  );

  it("lists queries by flow then name, with product and disabled state", () => {
    expect(all.map((q) => q.id)).toEqual(["q3", "q1", "q4", "q2"]);
    expect(all.find((q) => q.id === "q2")).toMatchObject({ product: "postgres", connectionLabel: "plant" });
    expect(all.find((q) => q.id === "q3").disabled).toBe("flow");
    expect(all.find((q) => q.id === "q4").disabled).toBe("node");
    expect(all.find((q) => q.id === "q1").label).toBe("db query");
  });

  it("groups by flow and filters on name, flow and connection", () => {
    expect(M.groupQueries(all).map((g) => g.label)).toEqual(["Archive", "Sensors"]);
    expect(M.groupQueries(all, { filter: "plant" }).flatMap((g) => g.items.map((q) => q.id))).toEqual(["q3", "q2"]);
    expect(M.groupQueries(all, { filter: "archive" })[0].disabled).toBe(true);
    // Flow order is unchanged: collectQueries' order within each tab.
    expect(M.groupQueries(all, { groupBy: "flow" })[1].items.map((q) => q.id)).toEqual(["q1", "q4", "q2"]);
  });

  describe("tree groupings", () => {
    const tabs = {
      fa: { id: "fa111111", label: "Flow 1" },
      fb: { id: "fb222222", label: "Flow 1" },
      fc: { id: "fc333333", label: "Plant", disabled: true },
    };
    const connections = {
      c1: { id: "c1aaaaaa", name: "main", dialect: "mssql" },
      c2: { id: "c2bbbbbb", name: "main", dialect: "postgres" },
      c3: { id: "c3cccccc", name: "", dialect: "mariadb" },
    };
    const qs = M.collectQueries(
      [
        { id: "a", z: "fa", name: "orders", connection: "c1" },
        { id: "b", z: "fb", name: "audit", connection: "c2" },
        { id: "c", z: "fc", name: "batch", connection: "c3" },
        { id: "d", z: "fa", name: "draft", connection: "" },
        { id: "e", z: "fb", name: "zeta", connection: "c1" },
      ],
      (id) => tabs[id],
      (id) => connections[id],
    ).map((q) => ({ ...q, flowId: tabs[q.flowId].id, connection: q.connection && connections[q.connection].id }));
    const productLabels = { mssql: "SQL Server", postgres: "PostgreSQL", mariadb: "MariaDB" };
    const shape = (groups) => groups.map((g) => [g.label, g.items.map((q) => q.id)]);

    it("offers four groupings, flow tab first (the default)", () => {
      expect(M.GROUPINGS).toEqual(["flow", "product", "connection", "none"]);
      expect(M.groupQueries(qs, { groupBy: "bogus" })[0].kind).toBe("flow");
      expect(M.groupQueries(qs, {})[0].kind).toBe("flow");
    });

    it("never merges two flow tabs that share a label", () => {
      expect(shape(M.groupQueries(qs, { groupBy: "flow" }))).toEqual([
        ["Flow 1 #fb2222", ["b", "e"]],
        ["Flow 1 #fa1111", ["d", "a"]],
        ["Plant", ["c"]],
      ]);
      expect(M.groupQueries(qs, { groupBy: "flow" }).map((g) => g.disabled)).toEqual([false, false, true]);
    });

    it("groups by database product, labelled, with no-connection last", () => {
      expect(shape(M.groupQueries(qs, { groupBy: "product", productLabels }))).toEqual([
        ["MariaDB", ["c"]],
        ["PostgreSQL", ["b"]],
        ["SQL Server", ["a", "e"]],
        ["No database", ["d"]],
      ]);
      // Without the labels (products not loaded yet) the id stands in.
      expect(M.groupQueries(qs, { groupBy: "product" })[0].label).toBe("mariadb");
      expect(M.groupQueries(qs, { groupBy: "product" }).every((g) => !g.disabled)).toBe(true);
    });

    it("groups by connection node, disambiguating two called the same", () => {
      expect(shape(M.groupQueries(qs, { groupBy: "connection", productLabels }))).toEqual([
        ["main #c1aaaa", ["a", "e"]],
        ["main #c2bbbb", ["b"]],
        ["mariadb", ["c"]],
        ["No connection", ["d"]],
      ]);
    });

    it("lists flat, by name, under one heading-less group", () => {
      const groups = M.groupQueries(qs, { groupBy: "none" });
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ kind: "none", label: "" });
      expect(groups[0].items.map((q) => q.id)).toEqual(["b", "c", "d", "a", "e"]);
      expect(M.groupQueries(qs, { groupBy: "none", filter: "nothing like it" })).toEqual([]);
    });

    it.each(M.GROUPINGS)("filters on name, flow, connection and product when grouped by %s", (groupBy) => {
      const ids = (filter) =>
        M.groupQueries(qs, { groupBy, filter, productLabels })
          .flatMap((g) => g.items.map((q) => q.id))
          .sort();
      expect(ids("ORDERS")).toEqual(["a"]);
      expect(ids("plant")).toEqual(["c"]);
      expect(ids("main")).toEqual(["a", "b", "e"]);
      expect(ids("sql server")).toEqual(["a", "e"]);
      expect(ids("postgres")).toEqual(["b"]);
      expect(ids("  ")).toEqual(["a", "b", "c", "d", "e"]);
    });

    it("shows on each row what its grouping does not say", () => {
      const a = qs.find((q) => q.id === "a");
      const d = qs.find((q) => q.id === "d");
      expect(M.detailFor(a, "flow", productLabels)).toBe("SQL Server");
      expect(M.detailFor(a, "flow", {})).toBe("mssql");
      expect(M.detailFor(d, "flow", productLabels)).toBe("no connection");
      expect(M.detailFor(a, "product", productLabels)).toBe("main");
      expect(M.detailFor(d, "product", productLabels)).toBe("no connection");
      expect(M.detailFor(a, "connection", productLabels)).toBe("Flow 1");
      expect(M.detailFor(a, "none", productLabels)).toBe("Flow 1");
    });
  });

  it("lines rows up with the preview, then adds the unbound placeholders", () => {
    const rows = M.rowsFor([{ name: "a" }, { name: "gone" }], {
      names: ["a", "b"],
      params: [{ status: "ok", value: { kind: "number", text: "1" } }, { status: "ok" }],
      missing: ["b"],
    });
    expect(rows.map((r) => [r.kind, r.name, r.used])).toEqual([
      ["param", "a", true],
      ["param", "gone", false],
      ["missing", "b", true],
    ]);
  });

  it("flattens a sample message into msg paths, arrays by their first item", () => {
    const fields = M.messageFields({
      _msgid: "x",
      topic: "t",
      payload: { id: 1, "sensor-id": "s", rows: [{ v: 2 }, { v: 3 }] },
    });
    expect(fields.map((f) => f.path)).toEqual([
      "topic",
      "payload",
      "payload.id",
      'payload["sensor-id"]',
      "payload.rows",
      "payload.rows[0]",
      "payload.rows[0].v",
    ]);
    expect(fields.find((f) => f.path === "payload.rows").preview).toBe("[2]");
  });

  it("makes a placeholder name from a field", () => {
    expect(M.nameFor({ key: "sensor-id" })).toBe("sensor_id");
    expect(M.nameFor({ key: "0" })).toBe("item");
    expect(M.nameFor({ key: "1st" })).toBe("p_1st");
  });

  it("binds a new placeholder to the likeliest field, payload first", () => {
    const fields = M.messageFields({ id: 9, req: { id: 1 }, payload: { meta: { id: 2 } } });
    expect(M.suggestPath("id", fields)).toBe("payload.meta.id");
    expect(M.suggestPath("nothing", fields)).toBe("payload.nothing");
    expect(M.newParam("id", fields)).toEqual({
      name: "id",
      type: "msg",
      value: "payload.meta.id",
      as: "auto",
      asArgs: "",
    });
  });

  it("compares parameter lists as the node saves them", () => {
    expect(
      M.sameParams(
        [{ name: " a ", type: "msg", value: "payload" }],
        [{ name: "a", type: "msg", value: "payload", as: "auto", asArgs: "" }],
      ),
    ).toBe(true);
    expect(M.sameParams([{ name: "a" }], [{ name: "b" }])).toBe(false);
  });

  describe("paramsForSave", () => {
    // What the dialog reads back from its rows: always the full shape.
    const row = (name, extra = {}) => ({
      name,
      type: "msg",
      value: "payload." + name,
      as: "auto",
      asArgs: "",
      ...extra,
    });

    it("leaves a list saved before as/asArgs existed byte-identical when nothing was edited", () => {
      const saved = [
        { name: "id", type: "msg", value: "payload.id" },
        { name: "n", type: "msg", value: "payload.n", as: "int" },
      ];
      const out = M.paramsForSave([row("id"), row("n", { as: "int" })], saved);
      expect(JSON.stringify(out)).toBe(JSON.stringify(saved));
    });

    it("leaves a current list identical too", () => {
      const saved = [row("a"), row("b", { as: "varchar", asArgs: "50" })];
      const out = M.paramsForSave([row("a"), row("b", { as: "varchar", asArgs: "50" })], saved);
      expect(JSON.stringify(out)).toBe(JSON.stringify(saved));
    });

    it("writes as/asArgs once they carry meaning", () => {
      const saved = [{ name: "a", type: "msg", value: "payload.a" }];
      expect(M.paramsForSave([row("a", { as: "varchar", asArgs: "50" })], saved)).toEqual([
        { name: "a", type: "msg", value: "payload.a", as: "varchar", asArgs: "50" },
      ]);
      expect(M.paramsForSave([row("a", { as: "int" })], saved)).toEqual([
        { name: "a", type: "msg", value: "payload.a", as: "int" },
      ]);
    });

    it("keeps a key the row had even when it went back to its default", () => {
      const saved = [row("a", { as: "varchar", asArgs: "50" })];
      expect(M.paramsForSave([row("a")], saved)).toEqual([row("a")]);
    });

    it("gives a new or renamed row the full shape", () => {
      const saved = [{ name: "a", type: "msg", value: "payload.a" }];
      expect(M.paramsForSave([row("b")], saved)).toEqual([row("b")]);
      expect(M.paramsForSave([row("b")], undefined)).toEqual([row("b")]);
    });

    it("pairs rows by name, not position", () => {
      const saved = [{ name: "a", type: "msg", value: "payload.a" }, row("b")];
      const out = M.paramsForSave([row("b"), row("a")], saved);
      expect(JSON.stringify(out)).toBe(JSON.stringify([saved[1], saved[0]]));
    });

    it("is what the node dialog and the SQL Editor save with", () => {
      const dir = path.dirname(require.resolve("../../../nodes/editor/sql-model.js"));
      const dialog = fs.readFileSync(path.join(dir, "../query.html"), "utf8");
      expect(dialog).toMatch(/M\.paramsForSave\(params, node\.params\)/);
      const editor = fs.readFileSync(path.join(dir, "sql-editor.js"), "utf8");
      expect(editor).toMatch(/node\.params = M\.paramsForSave\(entry\.params, node\.params\)/);
    });
  });
});
