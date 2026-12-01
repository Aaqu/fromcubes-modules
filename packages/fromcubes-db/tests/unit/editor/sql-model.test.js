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
    expect(M.groupByFlow(all, "").map((g) => g.flowLabel)).toEqual(["Archive", "Sensors"]);
    expect(M.groupByFlow(all, "plant").flatMap((g) => g.items.map((q) => q.id))).toEqual(["q3", "q2"]);
    expect(M.groupByFlow(all, "archive")[0].disabled).toBe(true);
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
