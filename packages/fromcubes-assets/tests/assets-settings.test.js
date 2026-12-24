const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { registerAssets, safePath } = require("../assets");
const {
  MB,
  BOUNDS,
  GROUPS,
  BLOCKED_EXTS,
  DEFAULTS,
  extensionOf,
  normalizeSettings,
  createAssetsSettings,
} = require("../assets-settings");

let userDir, dir, storeFile, RED, app, settings, scopes;

beforeEach(() => {
  userDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "assets-set-")));
  dir = path.join(userDir, "public");
  storeFile = path.join(userDir, "assets.json");
  scopes = new Set(["portal-react.read", "portal-react.write", "portal-react.admin"]);
  RED = {
    httpAdmin: express.Router(),
    httpNode: express.Router(),
    settings: {},
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
    auth: { needsPermission: (s) => (_q, res, next) => (scopes.has(s) ? next() : res.status(401).end()) },
  };
  settings = createAssetsSettings(RED, { storeFile });
  registerAssets(RED, express, dir, { settings });
  app = express();
  app.use(RED.httpNode, RED.httpAdmin);
});

afterEach(() => fs.rmSync(userDir, { recursive: true, force: true }));

const upload = (name, body = Buffer.from("x")) =>
  request(app)
    .post("/fromcubes-react/assets/upload/" + name)
    .set("Content-Type", "application/octet-stream")
    .send(body);
const put = (body) => request(app).put("/fromcubes-react/assets-settings").send(body);
const partials = () => fs.readdirSync(dir).filter((n) => n.endsWith(".part"));
// The handler cleans up after it has answered.
const settled = () => vi.waitFor(() => expect(partials()).toEqual([]));

describe("normalizeSettings", () => {
  it("defaults are valid, and no group offers a blocked or repeated extension", () => {
    expect(normalizeSettings({})).toEqual({ ...DEFAULTS, extensions: [...DEFAULTS.extensions] });
    const all = GROUPS.flatMap((g) => g.exts);
    expect(new Set(all).size).toBe(all.length);
    expect(normalizeSettings({ extensions: all }).extensions).toEqual(all);
  });

  it("text files and licences are allowed by default, web pages and scripts are not", () => {
    for (const n of ["LICENSE", "LICENSE.txt", "LICENSE.md", "OFL.txt", "a.license", "LICENSE-2.0", "README.MD"]) {
      expect(settings.isAllowed(n), n).toBe(true);
    }
    for (const n of ["a.html", "a.js", "a.exe", "LICENSE.exe", "a.png.html"]) {
      expect(settings.isAllowed(n), n).toBe(false);
    }
    expect(extensionOf("a.TAR.GZ")).toBe("gz");
  });

  it("refuses limits outside the bounds and anything that is not a whole number", () => {
    for (const [key, { min, max }] of Object.entries(BOUNDS)) {
      for (const bad of [min - 1, max + 1, 1.5, NaN, Infinity, "10", null]) {
        expect(() => normalizeSettings({ [key]: bad }), `${key} ${bad}`).toThrow(/whole number/);
      }
    }
    expect(() => normalizeSettings({ maxFileMB: 20, maxTotalMB: 10 })).toThrow(/exceed/);
  });

  it("cleans extensions, refuses malformed and blocked ones", () => {
    expect(normalizeSettings({ extensions: [".PNG", "png", " vox "] }).extensions).toEqual(["png", "vox"]);
    for (const bad of ["a/b", "..", "a.b", "a b", "ż", "x".repeat(17), 5, null]) {
      expect(() => normalizeSettings({ extensions: [bad] }), String(bad)).toThrow(/not a file extension/);
    }
    for (const ext of BLOCKED_EXTS) expect(() => normalizeSettings({ extensions: [ext] }), ext).toThrow(/never/);
  });
});

describe("store", () => {
  it("persists, and a damaged file falls back to the defaults with a warning", async () => {
    settings.set({ maxFileMB: 7 });
    expect(createAssetsSettings(RED, { storeFile }).current().maxFileMB).toBe(7);
    fs.writeFileSync(storeFile, '{"maxFileMB": 999999}');
    expect(createAssetsSettings(RED, { storeFile }).current().maxFileMB).toBe(100);
    expect(RED.log.warn).toHaveBeenCalledTimes(1);
  });

  it("settings.js locks the editor; an invalid one means defaults, not no limits", async () => {
    RED.settings.portalReact = { assets: { maxFileMB: 3 } };
    expect((await put({ maxFileMB: 50 })).status).toBe(409);
    expect(settings.describe()).toMatchObject({ locked: true, maxFileMB: 3 });
    RED.settings.portalReact.assets = { maxFileMB: 1e9 };
    expect(settings.describe()).toMatchObject({ locked: true, maxFileMB: 100 });
    expect(settings.describe().problem).toMatch(/maxFileMB/);
  });
});

describe("settings route", () => {
  it("the write scope may upload but not change the settings", async () => {
    scopes.delete("portal-react.admin");
    expect((await upload("a.png")).status).toBe(200);
    expect((await put({ maxFileMB: 50 })).status).toBe(401);
    expect(settings.current().maxFileMB).toBe(100);
  });

  it("saves, logs, and answers with what is in force", async () => {
    const res = await put({ maxFileMB: 50, extensions: ["png"] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ maxFileMB: 50, extensions: ["png"], usage: { size: 0, count: 0 } });
    expect(RED.log.info).toHaveBeenCalledTimes(1);
    expect((await upload("a.txt")).status).toBe(415);
  });

  it("refuses a blocked extension", async () => {
    const res = await put({ extensions: ["exe"] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("blocked-extension");
  });

  it("goes through the CSRF check and rate limit it is given", async () => {
    const seen = [];
    const gate = (name) => (_q, _s, next) => (seen.push(name), next());
    const red = { ...RED, httpAdmin: express.Router(), httpNode: express.Router() };
    registerAssets(red, express, dir, { csrfGuard: gate("csrf"), rateLimit: gate("rate") });
    await request(express().use(red.httpAdmin)).put("/fromcubes-react/assets-settings").send({});
    expect(seen).toEqual(["csrf", "rate"]);
  });
});

describe("enforcement", () => {
  it("type: refused on upload and on a rename that changes the extension", async () => {
    expect((await upload("x.html")).body).toMatchObject({ code: "type-not-allowed", ext: ".html" });
    expect((await upload("x.exe")).body.code).toBe("blocked-extension");
    await upload("x.png");
    const move = (from, to) => request(app).post("/fromcubes-react/assets/move").send({ from, to });
    expect((await move("x.png", "x.html")).status).toBe(415);
    expect((await move("x.png", "sub/x.png")).status).toBe(200);
    settings.set({ extensions: ["txt"] });
    expect((await move("sub/x.png", "y.png")).status).toBe(200);
  });

  it("file size: the limit itself passes, one byte more does not", async () => {
    settings.set({ maxFileMB: 1 });
    expect((await upload("a.bin", Buffer.alloc(MB))).status).toBe(200);
    const res = await upload("b.bin", Buffer.alloc(MB + 1));
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: "file-too-large", limit: 1 });
    await settled();
  });

  it("total size and count; replacing a file frees its own room", async () => {
    settings.set({ maxFileMB: 1, maxTotalMB: 1, maxFiles: 1 });
    expect((await upload("a.bin", Buffer.alloc(MB))).status).toBe(200);
    expect((await upload("b.bin")).body.code).toBe("storage-limit");
    expect((await upload("a.bin", Buffer.alloc(MB - 5))).status).toBe(200);
    expect((await upload("b.bin")).body.code).toBe("file-count-limit");
  });

  // Raw requests: one without a declared length, one cut off half way.
  const raw = async (headers, act) => {
    const server = await new Promise((r) => {
      const s = app.listen(0, "127.0.0.1", () => r(s));
    });
    try {
      return await new Promise((resolve, reject) => {
        const req = http.request(
          {
            port: server.address().port,
            host: "127.0.0.1",
            method: "POST",
            headers,
            path: "/fromcubes-react/assets/upload/c.bin",
          },
          (res) => resolve(res.resume().statusCode),
        );
        req.on("error", (e) => (e.code === "ECONNRESET" ? resolve("reset") : reject(e)));
        act(req);
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }
  };

  it("an upload with no declared length is counted as it comes in", async () => {
    settings.set({ maxFileMB: 1 });
    const status = await raw({ "Transfer-Encoding": "chunked" }, (req) => {
      req.write(Buffer.alloc(MB));
      req.end(Buffer.alloc(10));
    });
    expect(status).toBe(413);
    expect(await raw({ "Transfer-Encoding": "chunked" }, (req) => req.end("abc"))).toBe(200);
    expect(fs.readFileSync(path.join(dir, "c.bin"), "utf8")).toBe("abc");
    await settled();
  });

  it("an upload cut off keeps the old file and gives its room back", async () => {
    settings.set({ maxFileMB: 1, maxTotalMB: 1 });
    await upload("c.bin", Buffer.from("old"));
    await raw({ "Content-Length": MB }, (req) => {
      req.write(Buffer.alloc(1000));
      setTimeout(() => req.destroy(Object.assign(new Error("cut"), { code: "ECONNRESET" })), 50);
    });
    await settled();
    expect(fs.readFileSync(path.join(dir, "c.bin"), "utf8")).toBe("old");
    expect((await upload("c.bin", Buffer.alloc(MB))).status).toBe(200);
  });

  it("uploads at the same time share the room", async () => {
    settings.set({ maxFileMB: 1, maxTotalMB: 2 });
    const res = await Promise.all([1, 2, 3, 4].map((n) => upload(n + ".bin", Buffer.alloc(MB))));
    expect(res.filter((r) => r.status === 200)).toHaveLength(2);
  });

  it("a partial file is never listed nor served, and a restart removes it", async () => {
    const name = ".fc-upload-0123456789abcdef.part";
    fs.writeFileSync(path.join(dir, name), "x");
    expect((await request(app).get("/fromcubes-react/assets")).body).toEqual([]);
    expect((await request(app).get("/fromcubes/public/" + name)).status).toBe(403);
    registerAssets({ ...RED, httpAdmin: express.Router(), httpNode: express.Router() }, express, dir);
    expect(partials()).toEqual([]);
  });

  it("a new file under a symlinked folder, or through a dangling link, is refused", () => {
    fs.symlinkSync(userDir, path.join(dir, "out"));
    fs.symlinkSync(path.join(userDir, "nowhere"), path.join(dir, "dangling"));
    expect(safePath("out/new.txt", dir)).toBeNull();
    expect(safePath("out/a/b/new.txt", dir)).toBeNull();
    expect(safePath("dangling", dir)).toBeNull();
    expect(safePath("a/b/new.txt", dir)).toBe(path.join(dir, "a", "b", "new.txt"));
  });
});
