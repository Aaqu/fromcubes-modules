/**
 * Path prefixes: the shared validator (nodes/editor/path-prefix.js, loaded by
 * runtime and editor alike), the list behind Settings → Fromcubes
 * (lib/path-prefixes.js) and its admin routes, and the per-prefix stylesheet
 * route. The rule that holds it together: no prefix — every flow from before
 * prefixes existed — means `fromcubes`, the URL those portals always had.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { DEFAULT_PREFIX, validatePathPrefix, prefixOf, portalPath } = require("../nodes/editor/path-prefix");
const { createPathPrefixes, normalizePrefixList, MAX_PREFIXES } = require("../nodes/lib/path-prefixes");
const { registerAdminApi } = require("../nodes/lib/admin-api");
const helpers = require("../nodes/lib/helpers");

describe("validatePathPrefix", () => {
  test.each([undefined, null, "", "   ", "/", "//"])("%j is the default", (v) => {
    expect(validatePathPrefix(v)).toEqual({ ok: true, value: DEFAULT_PREFIX, isDefault: true });
  });

  test.each(["fromcubes", "FromCubes", "/fromcubes/"])("%j is the default, however spelled", (v) => {
    expect(validatePathPrefix(v)).toEqual({ ok: true, value: "fromcubes", isDefault: true });
  });

  test.each([
    ["panel", "panel"],
    ["/panel/", "panel"],
    ["  panel ", "panel"],
    ["apps/hall-1", "apps/hall-1"],
    ["v2.0", "v2.0"],
    ["Panel_A", "Panel_A"],
  ])("%j → %j", (input, value) => {
    expect(validatePathPrefix(input)).toEqual({ ok: true, value, isDefault: false });
  });

  test.each([
    [42, "text"],
    ["a b", "whitespace"],
    ["a//b", "empty segments"],
    ["a/../b", "traversal"],
    ["a/./b", "traversal"],
    [".hidden", "invalid characters"],
    ["-x", "invalid characters"],
    ["a?b", "invalid characters"],
    ["a%2Fb", "invalid characters"],
    ["x/_ws", "reserved"],
    ["fromcubes/x", 'must not start with "fromcubes/"'],
    ["FROMCUBES/public", 'must not start with "fromcubes/"'],
    ["fromcubes-react", "reserved"],
    ["Fromcubes-React/x", "reserved"],
    ["red", "reserved"],
    ["settings", "reserved"],
    ["flows", "reserved"],
    ["nodes", "reserved"],
    ["auth", "reserved"],
    ["vendor", "reserved"],
    ["x".repeat(129), "longer than"],
  ])("%j is refused (%s)", (input, why) => {
    const r = validatePathPrefix(input);
    expect(r.ok).toBe(false);
    expect(r.error).toContain(why);
  });

  test("a reserved name further down the path is fine", () => {
    expect(validatePathPrefix("apps/settings").ok).toBe(true);
  });

  test("prefixOf / portalPath", () => {
    expect(portalPath(undefined, "sensors")).toBe("/fromcubes/sensors");
    expect(portalPath("", "a/b")).toBe("/fromcubes/a/b");
    expect(portalPath("panel", "sensors")).toBe("/panel/sensors");
    expect(portalPath("red", "sensors")).toBeNull();
    expect(prefixOf("/panel/")).toBe("panel");
    expect(prefixOf("a b")).toBeNull();
  });

  test("the runtime uses the same validator", () => {
    expect(helpers.validatePathPrefix).toBe(validatePathPrefix);
  });
});

describe("normalizePrefixList", () => {
  test("drops the default and duplicates (case ignored), keeps order", () => {
    expect(normalizePrefixList(["panel", "fromcubes", "", "/Panel/", "ops", "PANEL"])).toEqual({
      ok: true,
      value: ["panel", "ops"],
    });
  });

  test("refuses a non-array and names the bad entry", () => {
    expect(normalizePrefixList("panel")).toMatchObject({ ok: false, code: "bad-list" });
    const r = normalizePrefixList(["panel", "red"]);
    expect(r).toMatchObject({ ok: false, code: "bad-prefix" });
    expect(r.error).toContain('"red"');
  });

  test("caps the list", () => {
    const many = Array.from({ length: MAX_PREFIXES + 1 }, (_, i) => "p" + i);
    expect(normalizePrefixList(many)).toMatchObject({ ok: false, code: "too-many" });
    expect(normalizePrefixList(many.slice(1)).ok).toBe(true);
  });
});

describe("createPathPrefixes", () => {
  let tmpDir;
  let logs;
  const fakeRED = (portalReact) => ({
    settings: { portalReact },
    log: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-paths-"));
    logs = [];
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  test("starts empty, persists, and reloads", () => {
    const storeFile = path.join(tmpDir, "fromcubes", "paths.json");
    const a = createPathPrefixes(fakeRED(), { storeFile });
    expect(a.describe()).toEqual({ default: "fromcubes", paths: [], locked: false, problems: [] });
    expect(a.set(["panel", "/ops/"])).toBe(true);
    expect(a.set(["panel", "ops"])).toBe(false); // same list after normalising
    expect(JSON.parse(fs.readFileSync(storeFile, "utf8"))).toEqual({ paths: ["panel", "ops"] });
    expect(fs.existsSync(storeFile + ".tmp")).toBe(false);
    const b = createPathPrefixes(fakeRED(), { storeFile });
    expect(b.describe().paths).toEqual(["panel", "ops"]);
  });

  test("an invalid or malformed file is ignored with a warning", () => {
    const storeFile = path.join(tmpDir, "paths.json");
    fs.writeFileSync(storeFile, "{nope");
    expect(createPathPrefixes(fakeRED(), { storeFile }).describe().paths).toEqual([]);
    fs.writeFileSync(storeFile, JSON.stringify({ paths: ["ok", "red"] }));
    expect(createPathPrefixes(fakeRED(), { storeFile }).describe().paths).toEqual([]);
    expect(logs.length).toBe(2);
  });

  test("refusals carry a code and change nothing", () => {
    const p = createPathPrefixes(fakeRED());
    p.set(["panel"]);
    expect(() => p.set(["a b"])).toThrow(expect.objectContaining({ code: "bad-prefix" }));
    expect(() => p.set({})).toThrow(expect.objectContaining({ code: "bad-list" }));
    expect(p.describe().paths).toEqual(["panel"]);
  });

  test("a failed write keeps the old list", () => {
    // The store's directory is a file, so mkdir fails.
    const blocker = path.join(tmpDir, "blocker");
    fs.writeFileSync(blocker, "");
    const p = createPathPrefixes(fakeRED(), { storeFile: path.join(blocker, "paths.json") });
    expect(() => p.set(["panel"])).toThrow();
    expect(p.describe().paths).toEqual([]);
  });

  test("settings.js locks the list; its bad entries are reported, not fatal", () => {
    const p = createPathPrefixes(fakeRED({ pathPrefixes: ["panel", "red", "fromcubes", "Panel"] }));
    const d = p.describe();
    expect(d.locked).toBe(true);
    expect(d.paths).toEqual(["panel"]);
    expect(d.problems).toHaveLength(1);
    expect(d.problems[0]).toContain('"red"');
    expect(() => p.set(["ops"])).toThrow(expect.objectContaining({ code: "locked" }));
  });

  test("settings.js with something that is not a list", () => {
    const d = createPathPrefixes(fakeRED({ pathPrefixes: "panel" })).describe();
    expect(d).toMatchObject({ locked: true, paths: [] });
    expect(d.problems[0]).toContain("not an array");
  });
});

describe("admin routes and the per-prefix stylesheet", () => {
  let gate;
  let logs;
  let RED;
  let api;
  let pageState;

  function build(portalReact) {
    gate = { read: [], write: [], csrf: [], rate: [] };
    logs = [];
    pageState = { "/panel/x": { cssHash: "abc123", css: "body{}" } };
    RED = {
      httpAdmin: express.Router(),
      httpNode: express.Router(),
      settings: { portalReact },
      log: { error: (m) => logs.push(m), warn: (m) => logs.push(m), info: (m) => logs.push(m) },
    };
    const mark = (list) => (req, _res, next) => {
      list.push(req.method + " " + req.path);
      next();
    };
    const out = registerAdminApi(RED, {
      express,
      permRead: mark(gate.read),
      permWrite: mark(gate.write),
      csrfGuard: (req, res, next) => {
        gate.csrf.push(req.method + " " + req.path);
        if (!req.get("Node-RED-API-Version")) return res.status(403).json({ error: "csrf" });
        next();
      },
      rateLimit: mark(gate.rate),
      pageState,
      registry: {},
      utilities: {},
      extractUtilitySymbols: () => new Set(),
      pathPrefixes: createPathPrefixes(RED),
    });
    api = express();
    api.use((req, _res, next) => {
      req.user = { username: "alice" };
      next();
    });
    api.use(RED.httpAdmin);
    api.use(RED.httpNode);
    return out;
  }

  const put = (body) => request(api).put("/fromcubes-react/paths").set("Node-RED-API-Version", "v2").send(body);

  test("GET lists the default and an empty list", async () => {
    build();
    const res = await request(api).get("/fromcubes-react/paths");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ default: "fromcubes", paths: [], locked: false, problems: [] });
    expect(gate.read).toContain("GET /fromcubes-react/paths");
  });

  test("PUT replaces the list behind write, CSRF and rate gates", async () => {
    build();
    const res = await put({ paths: ["panel", "/ops/"] });
    expect(res.status).toBe(200);
    expect(res.body.paths).toEqual(["panel", "ops"]);
    expect(gate.write).toContain("PUT /fromcubes-react/paths");
    expect(gate.rate).toContain("PUT /fromcubes-react/paths");
    expect(logs.join("\n")).toContain("by alice");
  });

  test("PUT without the CSRF header is refused", async () => {
    build();
    const res = await request(api)
      .put("/fromcubes-react/paths")
      .send({ paths: ["panel"] });
    expect(res.status).toBe(403);
  });

  test("bad input → 400, locked → 409", async () => {
    build();
    expect((await put({ paths: ["red"] })).body).toMatchObject({ code: "bad-prefix" });
    expect((await put({ paths: ["red"] })).status).toBe(400);
    expect((await put({})).status).toBe(400);
    build({ pathPrefixes: ["panel"] });
    const res = await put({ paths: ["ops"] });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("locked");
  });

  test("the default stylesheet route is there from the start; others on demand", async () => {
    const { ensureCssRoute } = build();
    expect((await request(api).get("/fromcubes/css/abc123.css")).status).toBe(200);
    expect((await request(api).get("/panel/css/abc123.css")).status).toBe(404);
    ensureCssRoute("panel");
    ensureCssRoute("Panel"); // case-insensitive, like Express routes: registered once
    const res = await request(api).get("/panel/css/abc123.css");
    expect(res.status).toBe(200);
    expect(res.text).toBe("body{}");
    expect(res.headers["content-type"]).toContain("text/css");
    const stack = RED.httpNode.stack.filter((l) => l.route && /\/css\/:hash\.css$/.test(l.route.path));
    expect(stack.map((l) => l.route.path)).toEqual(["/fromcubes/css/:hash.css", "/panel/css/:hash.css"]);
  });
});
