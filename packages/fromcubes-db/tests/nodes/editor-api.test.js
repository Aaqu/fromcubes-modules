import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const helper = require("node-red-node-test-helper");
const connectionNode = require("../../nodes/connection.js");
const queryNode = require("../../nodes/query.js");
const { ASSET_BASE, MAX_CAPTURE_BYTES } = require("../../lib/editor-api.js");
const { version } = require("../../package.json");

helper.init(require.resolve("node-red"));

/** node.receive hands the message over on a later tick. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const EDITOR_DIR = join(import.meta.dirname, "..", "..", "nodes", "editor");

/** The SQL Editor's server side: its files, Monaco, the preview and capture. */
describe("SQL Editor admin routes", () => {
  const flow = [
    { id: "c1", type: "fromcubes-db-connection", dialect: "sqlite", sqliteFile: "editor_api" },
    { id: "q1", type: "fromcubes-db-query", connection: "c1", sql: "SELECT :a AS a", params: [], wires: [[]] },
  ];

  let userDir;

  beforeAll(async () => {
    userDir = mkdtempSync(join(tmpdir(), "fromcubes-sql-editor-"));
    helper.settings({ userDir });
    await helper.startServer();
    await helper.load([connectionNode, queryNode], flow);
  });

  afterAll(async () => {
    await helper.unload();
    await helper.stopServer();
    rmSync(userDir, { recursive: true, force: true });
  });

  it("serves the editor files on the plain and the versioned path", async () => {
    expect(ASSET_BASE).toBe(`fromcubes-db/${version}/`);
    for (const file of ["sql-editor.js", "sql-model.js", "sql-paste.js", "sql-editor.css"]) {
      await helper.request().get(`/fromcubes-db/editor/${file}`).expect(200);
      await helper.request().get(`/${ASSET_BASE}editor/${file}`).expect(200);
    }
    await helper.request().get(`/${ASSET_BASE}icons/fromcubes-db.svg`).expect(200);
  });

  it("ships the brand lockup with the font's licence beside it", async () => {
    await helper.request().get(`/${ASSET_BASE}editor/mark.svg`).expect(200);
    const font = await helper.request().get(`/${ASSET_BASE}editor/ark-pixel.woff2`).expect(200);
    expect(font.body.length).toBeGreaterThan(10000);
    // The SIL OFL requires its text to travel with the font.
    const licence = readFileSync(join(EDITOR_DIR, "ark-pixel.LICENSE.txt"), "utf8");
    expect(licence).toContain("SIL OPEN FONT LICENSE Version 1.1");
    const notices = readFileSync(join(EDITOR_DIR, "..", "..", "THIRD-PARTY-NOTICES.md"), "utf8");
    expect(notices).toContain("ark-pixel.woff2");
  });

  it("draws the status-bar icon in the theme's text colour, not as an <img>", () => {
    // An <img> keeps the icon's dark ink, which vanishes on a dark Node-RED theme.
    const src = readFileSync(join(EDITOR_DIR, "sql-editor.js"), "utf8");
    expect(src).toMatch(/fcdb-statusbar-icon[\s\S]{0,400}mask-image/);
    expect(src).not.toMatch(/<img[^>]*fcdb-statusbar-icon/);
    const css = readFileSync(join(EDITOR_DIR, "sql-editor.css"), "utf8");
    expect(css).toMatch(/\.fcdb-statusbar-icon \{[^}]*background-color: currentColor/);
  });

  it("serves Monaco's AMD build from this package", async () => {
    const res = await helper.request().get(`/${ASSET_BASE}vs/loader.js`).expect(200);
    expect(res.text.length).toBeGreaterThan(1000);
    await helper.request().get(`/${ASSET_BASE}vs/editor/editor.main.js`).expect(200);
  });

  it("refuses to leave its directories", async () => {
    await helper.request().get("/fromcubes-db/editor/..%2f..%2fpackage.json").expect(404);
    await helper.request().get("/fromcubes-db/editor/.hidden").expect(404);
    await helper.request().get("/fromcubes-db/editor/nope.js").expect(404);
  });

  it("previews a statement without running it", async () => {
    const res = await helper
      .request()
      .post("/fromcubes-db/sql/preview")
      .send({
        product: "sqlite",
        sql: "SELECT :a",
        params: [{ name: "a", type: "msg", value: "payload" }],
        msg: { payload: 5 },
      })
      .expect(200);
    expect(res.body.compiled.text).toBe("SELECT ?");
    expect(res.body.params[0]).toMatchObject({ status: "ok", value: { text: "5" } });
  });

  it("captures the next message of an armed node only", async () => {
    const node = helper.getNode("q1");
    // Unarmed: nothing kept.
    node.receive({ payload: 1 });
    await settle();
    expect((await helper.request().get("/fromcubes-db/sql/capture/q1").expect(200)).body).toEqual({ waiting: false });

    await helper.request().post("/fromcubes-db/sql/capture/q1").expect(200);
    expect((await helper.request().get("/fromcubes-db/sql/capture/q1")).body).toEqual({ waiting: true });
    node.receive({ payload: { id: 7 }, topic: "t" });
    await settle();
    const got = (await helper.request().get("/fromcubes-db/sql/capture/q1")).body;
    expect(got.msg).toEqual({ payload: { id: 7 }, topic: "t" });

    // One message per arming.
    await helper.request().post("/fromcubes-db/sql/capture/q1").expect(200);
    await helper.request().delete("/fromcubes-db/sql/capture/q1").expect(204);
    node.receive({ payload: 2 });
    await settle();
    expect((await helper.request().get("/fromcubes-db/sql/capture/q1")).body).toEqual({ waiting: false });
  });

  it("refuses a message too big to show, rather than cutting it", async () => {
    await helper.request().post("/fromcubes-db/sql/capture/q1").expect(200);
    helper.getNode("q1").receive({ payload: "x".repeat(MAX_CAPTURE_BYTES + 1) });
    await settle();
    expect((await helper.request().get("/fromcubes-db/sql/capture/q1")).body.error).toMatch(/larger than/);
  });

  it("arms only deployed nodes", async () => {
    await helper.request().post("/fromcubes-db/sql/capture/nosuch").expect(404);
    await helper.request().post("/fromcubes-db/sql/capture/..%2fx").expect(404);
  });

  it("never hardcodes the asset path in editor code", () => {
    for (const file of readdirSync(EDITOR_DIR).filter((f) => f.endsWith(".js"))) {
      const src = readFileSync(join(EDITOR_DIR, file), "utf8");
      // Only the fallback beside RED.settings.fromcubesDbQueryAssetBase may name it.
      const uses = src.match(/["']fromcubes-db\/(vs|editor|icons)/g) || [];
      expect(uses, file).toEqual([]);
    }
  });
});
