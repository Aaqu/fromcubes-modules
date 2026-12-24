const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const {
  UNSAFE_EXTS,
  MIME_TYPES,
  RESERVED_NAMES,
  MAX_PATH_DEPTH,
  isSafePathSegment,
  safePath,
  scanDir,
  getAssetsStats,
  registerAssets,
} = require("../assets");

// ── Helpers ───────────────────────────────────────────────────

let tmpDir;

beforeEach(() => {
  tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "assets-test-")));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── A. Pure function tests ────────────────────────────────────

describe("isSafePathSegment", () => {
  it("accepts valid filenames", () => {
    expect(isSafePathSegment("image.png")).toBe(true);
    expect(isSafePathSegment("my-file_2.txt")).toBe(true);
    expect(isSafePathSegment("a")).toBe(true);
    expect(isSafePathSegment("a".repeat(255))).toBe(true);
  });

  it("rejects empty and non-string", () => {
    expect(isSafePathSegment("")).toBe(false);
    expect(isSafePathSegment(null)).toBe(false);
    expect(isSafePathSegment(undefined)).toBe(false);
    expect(isSafePathSegment(123)).toBe(false);
  });

  it("rejects segments longer than 255 chars", () => {
    expect(isSafePathSegment("a".repeat(256))).toBe(false);
  });

  it("rejects forbidden characters", () => {
    for (const ch of ["\\", ":", "*", "?", '"', "<", ">", "|", "\0"]) {
      expect(isSafePathSegment("file" + ch + "name")).toBe(false);
    }
  });

  it("rejects dotfiles", () => {
    expect(isSafePathSegment(".hidden")).toBe(false);
    expect(isSafePathSegment(".gitignore")).toBe(false);
  });

  it("rejects trailing dot and trailing space", () => {
    expect(isSafePathSegment("file.")).toBe(false);
    expect(isSafePathSegment("file ")).toBe(false);
  });

  it("rejects double-dot traversal", () => {
    expect(isSafePathSegment("..")).toBe(false);
  });

  it("rejects Windows reserved names", () => {
    expect(isSafePathSegment("CON")).toBe(false);
    expect(isSafePathSegment("CON.txt")).toBe(false);
    expect(isSafePathSegment("con")).toBe(false);
    expect(isSafePathSegment("NUL")).toBe(false);
    expect(isSafePathSegment("COM1")).toBe(false);
    expect(isSafePathSegment("LPT3")).toBe(false);
    expect(isSafePathSegment("LPT3.log")).toBe(false);
  });

  it("accepts near-miss reserved names", () => {
    expect(isSafePathSegment("CONX")).toBe(true);
    expect(isSafePathSegment("contest")).toBe(true);
    expect(isSafePathSegment("null-ish")).toBe(true);
  });
});

describe("constants", () => {
  it("UNSAFE_EXTS contains dangerous extensions", () => {
    expect(UNSAFE_EXTS.has(".html")).toBe(true);
    expect(UNSAFE_EXTS.has(".svg")).toBe(true);
    expect(UNSAFE_EXTS.has(".js")).toBe(true);
  });

  it("UNSAFE_EXTS does not contain safe extensions", () => {
    expect(UNSAFE_EXTS.has(".png")).toBe(false);
    expect(UNSAFE_EXTS.has(".jpg")).toBe(false);
    expect(UNSAFE_EXTS.has(".css")).toBe(false);
  });

  it("has correct limits", () => {
    expect(MAX_PATH_DEPTH).toBe(10);
  });
});

// ── B. Filesystem tests ──────────────────────────────────────

describe("safePath", () => {
  it("resolves valid relative path", () => {
    const result = safePath("images/photo.png", tmpDir);
    expect(result).toBe(path.join(tmpDir, "images", "photo.png"));
  });

  it("rejects null/empty/non-string", () => {
    expect(safePath(null, tmpDir)).toBeNull();
    expect(safePath("", tmpDir)).toBeNull();
    expect(safePath(123, tmpDir)).toBeNull();
  });

  it("rejects path with .. traversal", () => {
    expect(safePath("../etc/passwd", tmpDir)).toBeNull();
  });

  it("rejects path exceeding MAX_PATH_DEPTH", () => {
    const deep = Array(11).fill("d").join("/");
    expect(safePath(deep, tmpDir)).toBeNull();
  });

  it("accepts path at MAX_PATH_DEPTH", () => {
    const deep = Array(10).fill("d").join("/");
    expect(safePath(deep, tmpDir)).not.toBeNull();
  });

  it("rejects path with invalid segment", () => {
    expect(safePath("valid/CON/file.txt", tmpDir)).toBeNull();
    expect(safePath("valid/.hidden/file.txt", tmpDir)).toBeNull();
  });

  it("rejects symlink escape", () => {
    const linkDir = path.join(tmpDir, "escape");
    fs.symlinkSync("/tmp", linkDir);
    expect(safePath("escape", tmpDir)).toBeNull();
  });

  it("allows non-existent path (for mkdir/upload)", () => {
    const result = safePath("new-folder/new-file.txt", tmpDir);
    expect(result).toBe(path.join(tmpDir, "new-folder", "new-file.txt"));
  });
});

describe("scanDir", () => {
  it("returns empty array for empty directory", () => {
    expect(scanDir(tmpDir, "")).toEqual([]);
  });

  it("lists files with metadata", () => {
    fs.writeFileSync(path.join(tmpDir, "test.txt"), "hello");
    const result = scanDir(tmpDir, "");
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe("test.txt");
    expect(result[0].type).toBe("file");
    expect(result[0].size).toBe(5);
    expect(result[0].mtime).toBeGreaterThan(0);
  });

  it("lists nested directories and files", () => {
    fs.mkdirSync(path.join(tmpDir, "sub"));
    fs.writeFileSync(path.join(tmpDir, "sub", "inner.txt"), "data");
    fs.writeFileSync(path.join(tmpDir, "root.txt"), "root");
    const result = scanDir(tmpDir, "");
    const names = result.map((r) => r.name);
    expect(names).toContain("sub");
    expect(names).toContain("sub/inner.txt");
    expect(names).toContain("root.txt");
    expect(result.find((r) => r.name === "sub").type).toBe("dir");
  });

  it("skips symlinks", () => {
    fs.writeFileSync(path.join(tmpDir, "real.txt"), "real");
    fs.symlinkSync(path.join(tmpDir, "real.txt"), path.join(tmpDir, "link.txt"));
    const result = scanDir(tmpDir, "");
    const names = result.map((r) => r.name);
    expect(names).toContain("real.txt");
    expect(names).not.toContain("link.txt");
  });
});

describe("getAssetsStats", () => {
  it("returns zeros for empty directory", () => {
    expect(getAssetsStats(tmpDir)).toEqual({ size: 0, count: 0 });
  });

  it("counts files and sums sizes", () => {
    fs.writeFileSync(path.join(tmpDir, "a.txt"), "hello"); // 5 bytes
    fs.writeFileSync(path.join(tmpDir, "b.txt"), "world!"); // 6 bytes
    expect(getAssetsStats(tmpDir)).toEqual({ size: 11, count: 2 });
  });

  it("counts nested files", () => {
    fs.mkdirSync(path.join(tmpDir, "sub"));
    fs.writeFileSync(path.join(tmpDir, "sub", "deep.txt"), "abc");
    fs.writeFileSync(path.join(tmpDir, "top.txt"), "xy");
    const stats = getAssetsStats(tmpDir);
    expect(stats.count).toBe(2);
    expect(stats.size).toBe(5);
  });

  it("skips symlinks", () => {
    fs.writeFileSync(path.join(tmpDir, "real.txt"), "data");
    fs.symlinkSync(path.join(tmpDir, "real.txt"), path.join(tmpDir, "link.txt"));
    const stats = getAssetsStats(tmpDir);
    expect(stats.count).toBe(1);
    expect(stats.size).toBe(4);
  });
});

// ── C. HTTP route tests ──────────────────────────────────────

describe("HTTP endpoints", () => {
  let app;

  beforeEach(() => {
    const mockRED = {
      httpAdmin: express.Router(),
      httpNode: express.Router(),
      log: { error: vi.fn() },
    };
    registerAssets(mockRED, express, tmpDir);
    app = express();
    app.use(mockRED.httpNode);
    app.use(mockRED.httpAdmin);
  });

  describe("GET /fromcubes-react/assets", () => {
    it("returns empty array for empty dir", async () => {
      const res = await request(app).get("/fromcubes-react/assets");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("returns file listing", async () => {
      fs.writeFileSync(path.join(tmpDir, "test.txt"), "hi");
      const res = await request(app).get("/fromcubes-react/assets");
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
      expect(res.body[0].name).toBe("test.txt");
    });
  });

  describe("POST /fromcubes-react/assets/mkdir", () => {
    it("creates directory", async () => {
      const res = await request(app).post("/fromcubes-react/assets/mkdir").send({ path: "new-dir" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(fs.existsSync(path.join(tmpDir, "new-dir"))).toBe(true);
    });

    it("returns 400 for invalid path", async () => {
      const res = await request(app).post("/fromcubes-react/assets/mkdir").send({ path: "../escape" });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /fromcubes-react/assets/move", () => {
    it("renames file", async () => {
      fs.writeFileSync(path.join(tmpDir, "old.txt"), "data");
      const res = await request(app).post("/fromcubes-react/assets/move").send({ from: "old.txt", to: "new.txt" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(fs.existsSync(path.join(tmpDir, "new.txt"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "old.txt"))).toBe(false);
    });

    const move = (from, to) => request(app).post("/fromcubes-react/assets/move").send({ from, to });

    it("moves a folder with everything in it", async () => {
      fs.mkdirSync(path.join(tmpDir, "a", "sub"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "b"));
      fs.writeFileSync(path.join(tmpDir, "a", "sub", "f.txt"), "x");
      expect((await move("a", "b/a")).status).toBe(200);
      expect(fs.readFileSync(path.join(tmpDir, "b", "a", "sub", "f.txt"), "utf8")).toBe("x");
      expect(fs.existsSync(path.join(tmpDir, "a"))).toBe(false);
    });

    it("refuses a folder into itself, leaving nothing behind", async () => {
      fs.mkdirSync(path.join(tmpDir, "a"));
      const res = await move("a", "a/b/a");
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("into-itself");
      expect(fs.readdirSync(path.join(tmpDir, "a"))).toEqual([]);
    });

    it("never replaces a folder, nor a file with a folder", async () => {
      fs.mkdirSync(path.join(tmpDir, "a"));
      fs.mkdirSync(path.join(tmpDir, "b"));
      fs.writeFileSync(path.join(tmpDir, "f"), "x");
      for (const [from, to] of [
        ["a", "b"],
        ["a", "f"],
        ["f", "a"],
      ]) {
        const res = await move(from, to);
        expect(res.status, `${from} → ${to}`).toBe(409);
        expect(res.body.code).toBe("exists");
      }
      expect(fs.readdirSync(tmpDir).sort()).toEqual(["a", "b", "f"]);
    });

    it("renames a folder by letter case only", async () => {
      fs.mkdirSync(path.join(tmpDir, "Models"));
      expect((await move("Models", "models")).status).toBe(200);
      expect(fs.readdirSync(tmpDir)).toEqual(["models"]);
    });

    it("returns 400 for invalid from path", async () => {
      const res = await request(app).post("/fromcubes-react/assets/move").send({ from: "../bad", to: "ok.txt" });
      expect(res.status).toBe(400);
    });
  });

  describe("POST /fromcubes-react/assets/upload/*", () => {
    it("uploads file", async () => {
      const res = await request(app)
        .post("/fromcubes-react/assets/upload/photo.png")
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.from("fake-png-data"));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(fs.readFileSync(path.join(tmpDir, "photo.png"), "utf8")).toBe("fake-png-data");
    });

    it("returns 400 for invalid path", async () => {
      const res = await request(app)
        .post("/fromcubes-react/assets/upload/.hidden")
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.from("bad"));
      expect(res.status).toBe(400);
    });

    it("uploads an empty file", async () => {
      const res = await request(app)
        .post("/fromcubes-react/assets/upload/empty.txt")
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.alloc(0));
      expect(res.status).toBe(200);
      expect(fs.readFileSync(path.join(tmpDir, "empty.txt")).length).toBe(0);
    });

    it("refuses a body already parsed upstream instead of storing an empty file", async () => {
      const parsed = express();
      parsed.use(express.json());
      parsed.use(app);
      const res = await request(parsed).post("/fromcubes-react/assets/upload/data.json").send({ a: 1 });
      expect(res.status).toBe(415);
      expect(fs.existsSync(path.join(tmpDir, "data.json"))).toBe(false);
    });

    it("uploads into nested directory", async () => {
      const res = await request(app)
        .post("/fromcubes-react/assets/upload/sub/dir/file.bin")
        .set("Content-Type", "application/octet-stream")
        .send(Buffer.from("nested"));
      expect(res.status).toBe(200);
      expect(fs.existsSync(path.join(tmpDir, "sub", "dir", "file.bin"))).toBe(true);
    });
  });

  describe("DELETE /fromcubes-react/assets/*", () => {
    it("deletes existing file", async () => {
      fs.writeFileSync(path.join(tmpDir, "del.txt"), "bye");
      const res = await request(app).delete("/fromcubes-react/assets/del.txt");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ok: true });
      expect(fs.existsSync(path.join(tmpDir, "del.txt"))).toBe(false);
    });

    it("returns 400 for invalid path", async () => {
      const res = await request(app).delete("/fromcubes-react/assets/..%2Fetc");
      expect(res.status).toBe(400);
    });
  });

  describe("GET /fromcubes-react/assets/download/*", () => {
    it("downloads file with correct headers", async () => {
      fs.writeFileSync(path.join(tmpDir, "dl.txt"), "content");
      const res = await request(app).get("/fromcubes-react/assets/download/dl.txt");
      expect(res.status).toBe(200);
      expect(res.headers["content-disposition"]).toContain("dl.txt");
      expect(res.text).toBe("content");
    });

    it("returns 400 for directory download", async () => {
      fs.mkdirSync(path.join(tmpDir, "adir"));
      const res = await request(app).get("/fromcubes-react/assets/download/adir");
      expect(res.status).toBe(400);
      expect(res.body.error).toBe("is a directory");
    });

    it("returns 404 for non-existent file", async () => {
      const res = await request(app).get("/fromcubes-react/assets/download/nope.txt");
      expect(res.status).toBe(404);
    });
  });

  describe("security middleware /fromcubes/public", () => {
    it("serves static file with security headers", async () => {
      fs.writeFileSync(path.join(tmpDir, "image.png"), "PNG");
      const res = await request(app).get("/fromcubes/public/image.png");
      expect(res.status).toBe(200);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
      expect(res.headers["content-disposition"]).toBeUndefined();
    });

    it("forces attachment for unsafe extensions", async () => {
      fs.writeFileSync(path.join(tmpDir, "page.html"), "<h1>hi</h1>");
      const res = await request(app).get("/fromcubes/public/page.html");
      expect(res.status).toBe(200);
      expect(res.headers["content-disposition"]).toBe("attachment");
    });

    it("serves every listed extension with its own type, whatever the case", async () => {
      for (const [ext, type] of Object.entries(MIME_TYPES)) {
        fs.writeFileSync(path.join(tmpDir, "f" + ext.toUpperCase()), "x");
        const res = await request(app)
          .get("/fromcubes/public/f" + ext.toUpperCase())
          .buffer(true)
          .parse((r, cb) => r.on("data", () => {}).on("end", () => cb(null, null)));
        expect(res.status).toBe(200);
        expect(res.headers["content-type"]).toBe(type);
      }
    });

    it("leaves other extensions to express", async () => {
      fs.writeFileSync(path.join(tmpDir, "m.glb"), "x");
      fs.writeFileSync(path.join(tmpDir, "m.whatever"), "x");
      expect((await request(app).get("/fromcubes/public/m.glb")).headers["content-type"]).toBe("model/gltf-binary");
      expect((await request(app).get("/fromcubes/public/m.whatever")).headers["content-type"]).toBe(
        "application/octet-stream",
      );
    });

    it("forces attachment for .svg", async () => {
      fs.writeFileSync(path.join(tmpDir, "icon.svg"), "<svg></svg>");
      const res = await request(app).get("/fromcubes/public/icon.svg");
      expect(res.status).toBe(200);
      expect(res.headers["content-disposition"]).toBe("attachment");
    });
  });

  // Public and unauthenticated: an error must never tell the client where
  // the files live on disk (express's default handler prints err.stack,
  // ENOENT path included, outside production).
  describe("errors on /fromcubes/public reveal nothing", () => {
    const leaks = (res) => res.text.includes(tmpDir) || /ENOENT|EACCES|stat|at \w+ \(/.test(res.text);

    it("missing file → plain 404", async () => {
      const res = await request(app).get("/fromcubes/public/nope/missing.txt");
      expect(res.status).toBe(404);
      expect(res.text).toBe("Not found");
      expect(res.headers["content-type"]).toMatch(/text\/plain/);
      expect(leaks(res)).toBe(false);
    });

    it("dotfile → plain 403, contents not served", async () => {
      fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=1");
      const res = await request(app).get("/fromcubes/public/.env");
      expect(res.status).toBe(403);
      expect(res.text).toBe("Forbidden");
      expect(res.text).not.toContain("SECRET");
      expect(leaks(res)).toBe(false);
    });

    it("malformed URL → plain 400", async () => {
      const res = await request(app).get("/fromcubes/public/%E0%A4%A");
      expect(res.status).toBe(400);
      expect(leaks(res)).toBe(false);
    });

    it("directory without trailing slash → 404, not a redirect exposing nothing either", async () => {
      fs.mkdirSync(path.join(tmpDir, "models"));
      const res = await request(app).get("/fromcubes/public/models");
      expect([301, 404]).toContain(res.status);
      expect(leaks(res)).toBe(false);
    });

    it("keeps the security headers on error responses", async () => {
      const res = await request(app).get("/fromcubes/public/missing.png");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-security-policy"]).toBe("default-src 'none'");
    });
  });
});
