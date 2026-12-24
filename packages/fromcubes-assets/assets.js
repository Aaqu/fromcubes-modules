/** @module @aaqu/fromcubes-assets/assets */

/**
 * Fromcubes Assets — static file serving with security validation.
 *
 * Exports pure validators (for unit-testing without RED) and a
 * `registerAssets` factory that mounts Express routes on `RED.httpAdmin`
 * (admin CRUD, auth-gated) and `RED.httpNode` (public read-only serving).
 */

/**
 * @typedef {Object} AssetEntry
 * @property {string} name             Relative path (POSIX, forward slashes).
 * @property {"file"|"dir"} type
 * @property {number} [size]           Bytes — file only.
 * @property {number} [mtime]          fs.statSync.mtimeMs — file only.
 */

/**
 * @typedef {Object} AssetsStats
 * @property {number} size             Total bytes across all files (excluding symlinks).
 * @property {number} count            Total file count.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { MB, BLOCKED_EXTS, extensionOf, createAssetsSettings } = require("./assets-settings");

// ── Constants ─────────────────────────────────────────────────

// Served as a download: whatever a browser would open as a document that can
// carry script — HTML, scripts, and every XML dialect (XHTML inside XML runs).
const UNSAFE_EXTS = new Set(
  (
    ".html .htm .shtml .xhtml .xht .mht .mhtml .js .mjs .svg .svgz .xml .xsl .xslt .xsd .rdf .rss .atom .mathml " +
    ".kml .gpx .dae .mpd"
  ).split(" "),
);
// Which extensions may be uploaded is up to assets-settings.js; this only fixes
// the Content-Type of the ones express's own table does not know (it would say application/octet-stream) or
// gets wrong (.obj → application/x-tgif). With `nosniff` the browser believes
// the header, so it has to be right. Unlisted extensions keep express's answer.
const MIME_TYPES = {
  // images and GPU textures
  ".avif": "image/avif",
  ".jxl": "image/jxl",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".hdr": "image/vnd.radiance",
  ".exr": "image/aces",
  ".ktx2": "image/ktx2",
  ".dds": "image/vnd-ms.dds",
  // 3D models
  ".obj": "model/obj",
  ".mtl": "model/mtl",
  ".stl": "model/stl",
  ".3mf": "model/3mf",
  ".usdz": "model/vnd.usdz+zip",
  // audio
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  // shaders
  ".wgsl": "text/wgsl; charset=UTF-8",
  ".glsl": "text/plain; charset=UTF-8",
  ".vert": "text/plain; charset=UTF-8",
  ".frag": "text/plain; charset=UTF-8",
  // data, maps, animations
  ".topojson": "application/json; charset=UTF-8",
  ".ndjson": "application/x-ndjson; charset=UTF-8",
  ".parquet": "application/vnd.apache.parquet",
  ".pbf": "application/x-protobuf",
  ".mvt": "application/vnd.mapbox-vector-tile",
  ".pmtiles": "application/vnd.pmtiles",
  ".lottie": "application/zip+dotlottie",
};
const RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM\d|LPT\d)(\.|$)/i;
const MAX_PATH_DEPTH = 10;
// An upload in progress. The leading dot keeps it off the public route.
const PARTIAL_RE = /^\.fc-upload-[0-9a-f]{16}\.part$/;

// ── Pure validators ───────────────────────────────────────────

/**
 * True when `s` is a single path segment safe to use under the assets root:
 * non-empty string ≤255 chars, no Windows-illegal characters (`\:*?"<>|\0`),
 * not a Windows reserved name (CON, PRN, …), no leading dot, no trailing
 * `.` or space, and not the special `..` / `.` traversal markers.
 *
 * @param {*} s
 * @returns {boolean}
 */
function isSafePathSegment(s) {
  return (
    typeof s === "string" &&
    s.length > 0 &&
    s.length <= 255 &&
    !/[\\:*?"<>|\0]/.test(s) &&
    !s.startsWith(".") &&
    !s.endsWith(".") &&
    !s.endsWith(" ") &&
    s !== ".." &&
    !RESERVED_NAMES.test(s)
  );
}

// Combined relative-path cap. MAX_PATH_DEPTH=10 segments already constrains
// fan-out; this bounds total characters so an attacker can't craft a 10-segment
// path of 255-char names (~2.5 KB) that defeats higher-level URL length checks.
const MAX_REL_PATH_LEN = 1024;

/**
 * Resolve a user-supplied relative path against `assetsDir`, applying every
 * layer of path-traversal protection:
 *
 *  1. Non-empty string input.
 *  2. Total length ≤ MAX_REL_PATH_LEN bytes.
 *  3. Split on "/" and reject empty segments — `..`, `.`, `\0`, Windows
 *     reserved names (CON/PRN/AUX/NUL/COM1-9/LPT1-9), invalid characters,
 *     dotfiles, names ending in space/dot, length > 255 — see
 *     `isSafePathSegment`.
 *  4. Segment count ≤ MAX_PATH_DEPTH.
 *  5. After `path.resolve`, the resulting absolute path must stay inside
 *     `assetsDir + path.sep`.
 *  6. `fs.realpathSync` of the path, or of its nearest existing parent, must
 *     also stay inside `assetsDir` — blocks symlink-escape attacks.
 *
 * @param {string} rel
 * @param {string} assetsDir
 * @returns {string|null}  Absolute resolved path, or null if any check fails.
 */
function safePath(rel, assetsDir) {
  if (!rel || typeof rel !== "string") return null;
  if (rel.length > MAX_REL_PATH_LEN) return null;
  if (rel.indexOf("\0") !== -1) return null;
  const segments = rel.split("/").filter(Boolean);
  if (segments.length === 0 || segments.length > MAX_PATH_DEPTH) return null;
  if (!segments.every(isSafePathSegment)) return null;
  const resolved = path.resolve(assetsDir, ...segments);
  if (!resolved.startsWith(assetsDir + path.sep) && resolved !== assetsDir) return null;
  // The path may not exist yet (mkdir, upload), so check the nearest part of it
  // that does: a new file under a symlinked folder would land outside too.
  let realRoot = assetsDir;
  try {
    realRoot = fs.realpathSync(assetsDir);
  } catch (_e) {
    /* no assets directory yet */
  }
  for (let p = resolved; p.length > assetsDir.length; p = path.dirname(p)) {
    try {
      const real = fs.realpathSync(p);
      if (!real.startsWith(realRoot + path.sep)) return null;
      break;
    } catch (_e) {
      // A dangling symlink has no real path, yet writing through it escapes.
      if (fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    }
  }
  return resolved;
}

// ── Filesystem helpers ────────────────────────────────────────

/**
 * Recursively list the contents of an assets directory. Symbolic links are
 * skipped to defend against symlink-escape. Names are returned relative to
 * the initial call (using `/` as separator).
 *
 * @param {string} dir       Absolute filesystem directory to scan.
 * @param {string} [prefix]  Path prefix accumulated by recursion ("" at the root).
 * @returns {Array<AssetEntry>}
 */
function scanDir(dir, prefix) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || PARTIAL_RE.test(entry.name)) continue;
    const rel = prefix ? prefix + "/" + entry.name : entry.name;
    if (entry.isDirectory()) {
      results.push({ name: rel, type: "dir" });
      results.push(...scanDir(path.join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      const stat = fs.statSync(path.join(dir, entry.name));
      results.push({ name: rel, type: "file", size: stat.size, mtime: stat.mtimeMs });
    }
  }
  return results;
}

/**
 * Compute total file count and aggregate byte size under the assets root.
 * Used to enforce the total size and file count limits before accepting an
 * upload; uploads in progress are not counted here. Symbolic links are skipped. Filesystem
 * errors (e.g. assets dir doesn't exist yet) yield `{size:0, count:0}`.
 *
 * @param {string} assetsDir
 * @returns {{size: number, count: number}}
 */
function getAssetsStats(assetsDir) {
  let size = 0,
    count = 0;
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink() || PARTIAL_RE.test(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        size += fs.statSync(p).size;
        count++;
      }
    }
  }
  try {
    walk(assetsDir);
  } catch (_e) {
    /* ignore */
  }
  return { size, count };
}

/**
 * Delete what uploads cut off by a restart left behind.
 * @param {string} assetsDir
 */
function removePartials(assetsDir) {
  try {
    for (const name of fs.readdirSync(assetsDir)) {
      if (PARTIAL_RE.test(name)) fs.rmSync(path.join(assetsDir, name), { force: true });
    }
  } catch (_e) {
    /* a leftover file costs disk space, not a start */
  }
}

/** @param {string} name  The answer to a file type that is not allowed. */
function typeRefusal(name) {
  const ext = extensionOf(name);
  if (BLOCKED_EXTS.has(ext)) return { error: "file type never allowed", code: "blocked-extension" };
  return { error: "file type not allowed", code: "type-not-allowed", ext: ext ? "." + ext : "" };
}

// ── Route registration ────────────────────────────────────────

// Statuses express.static / send produce for a client's own mistake, with the
// only text the public route ever sends back. Anything else is a 500.
const PUBLIC_ERROR_TEXT = {
  400: "Bad request",
  403: "Forbidden",
  404: "Not found",
  405: "Method not allowed",
  412: "Precondition failed",
  416: "Range not satisfiable",
  500: "Internal error",
};

// settings.set() error code → HTTP status
const SETTINGS_STATUS = {
  "bad-settings": 400,
  "bad-limit": 400,
  "bad-extension": 400,
  "blocked-extension": 400,
  locked: 409,
};

/**
 * Resolve a `RED.auth.needsPermission(scope)` middleware, with a no-op fallback
 * for runtimes (older Node-RED versions / test harnesses) where `RED.auth` is
 * absent. Admin endpoints would otherwise be unprotected when an editor
 * `adminAuth` is configured.
 *
 * @param {Object} RED
 * @param {string} scope  Permission name, e.g. `"portal-react.write"`.
 * @returns {Function}    Express middleware.
 */
function authMiddleware(RED, scope) {
  if (RED.auth && typeof RED.auth.needsPermission === "function") {
    return RED.auth.needsPermission(scope);
  }
  return function (_req, _res, next) {
    next();
  };
}

/**
 * Mount the Assets HTTP API on Node-RED's admin (write paths, auth-gated) and
 * node (public read-only static) HTTP routers.
 *
 * @param {Object} RED                 Node-RED runtime object.
 * @param {import('express')} express  Express factory (for json/raw/static).
 * @param {string} assetsDir           Absolute filesystem path of the assets root.
 * @param {Object} [opts]              Optional middleware hooks supplied by the
 *                                     host module (CSRF, rate-limit) so the
 *                                     same protections apply to assets POSTs.
 * @param {Function} [opts.csrfGuard]
 * @param {Function} [opts.rateLimit]
 * @param {Object} [opts.settings]     From `createAssetsSettings`; defaults, in
 *                                     memory only, when left out.
 * @returns {void}
 *
 * @fires RED.log#info on first-time directory creation
 *
 * @example
 *   const { registerAssets } = require("./assets");
 *   registerAssets(RED, require("express"), path.join(userDir, "fromcubes", "public"));
 */
function registerAssets(RED, express, assetsDir, opts) {
  fs.mkdirSync(assetsDir, { recursive: true });

  const READ = authMiddleware(RED, "portal-react.read");
  const WRITE = authMiddleware(RED, "portal-react.write");
  // Raising limits or allowing file types is more than uploading: neither the
  // `write` nor the `portal-react.write` scope covers this one, only `*` or
  // `portal-react.admin` itself.
  const ADMIN = authMiddleware(RED, "portal-react.admin");
  const settings = (opts && opts.settings) || createAssetsSettings(RED);
  removePartials(assetsDir);
  const passthrough = (_req, _res, next) => next();
  const csrfGuard = (opts && opts.csrfGuard) || passthrough;
  const rateLimit = (opts && opts.rateLimit) || passthrough;
  // Node-RED's admin app already parses JSON on every route, capped by
  // `apiMaxLength` in settings.js (default 5mb) — that is the limit the user
  // configures, so we keep it rather than inventing our own. A parser of ours
  // would be a no-op anyway: body-parser skips a request already parsed.
  // Parse only when nothing upstream did (test harness, embedded Node-RED).
  const parseJson = express.json({ limit: (RED.settings && RED.settings.apiMaxLength) || "5mb" });
  const jsonBody = (req, res, next) => (req._body ? next() : parseJson(req, res, next));

  // Security middleware for public serving
  RED.httpNode.use(
    "/fromcubes/public",
    (req, res, next) => {
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Content-Security-Policy", "default-src 'none'");
      const ext = path.extname(req.path).toLowerCase();
      if (UNSAFE_EXTS.has(ext)) {
        res.set("Content-Disposition", "attachment");
      }
      next();
    },
    // dotfiles: 'deny' → never serve .git/, .htaccess, .env, etc. that may
    // have been written into assetsDir by mistake. fallthrough: false makes
    // express.static return 404 directly instead of leaking to the next mw.
    express.static(assetsDir, {
      maxAge: "1d",
      dotfiles: "deny",
      fallthrough: false,
      // Runs before express picks a type; it keeps one that is already set.
      setHeaders: (res, filePath) => {
        const type = MIME_TYPES[path.extname(filePath).toLowerCase()];
        if (type) res.setHeader("Content-Type", type);
      },
    }),
    // fallthrough: false hands every miss to the error chain as an err that
    // carries the absolute path (ENOENT … stat '<userDir>/fromcubes/public/…').
    // Express's default handler prints err.stack outside production, so on
    // this public, unauthenticated route any 404 would reveal where userDir
    // lives. Answer with the bare status instead; log only real failures.
    (err, req, res, _next) => {
      const status = PUBLIC_ERROR_TEXT[err.status || err.statusCode] ? err.status || err.statusCode : 500;
      if (status === 500) RED.log.error("portal-react public asset: " + err.message);
      res.status(status).type("text/plain").send(PUBLIC_ERROR_TEXT[status]);
    },
  );

  // List assets
  RED.httpAdmin.get("/fromcubes-react/assets", READ, (_req, res) => {
    try {
      res.json(scanDir(assetsDir, ""));
    } catch (e) {
      RED.log.error("portal-react assets list: " + e.message);
      res.json([]);
    }
  });

  // Create directory
  RED.httpAdmin.post("/fromcubes-react/assets/mkdir", WRITE, csrfGuard, rateLimit, jsonBody, (req, res) => {
    const target = safePath(req.body && req.body.path, assetsDir);
    if (!target) return res.status(400).json({ error: "invalid path" });
    try {
      fs.mkdirSync(target, { recursive: true });
      res.json({ ok: true });
    } catch (e) {
      RED.log.error("portal-react assets mkdir: " + e.message);
      res.status(500).json({ error: "internal error" });
    }
  });

  // Move / rename
  RED.httpAdmin.post("/fromcubes-react/assets/move", WRITE, csrfGuard, rateLimit, jsonBody, (req, res) => {
    const from = safePath(req.body && req.body.from, assetsDir);
    const to = safePath(req.body && req.body.to, assetsDir);
    if (!from || !to) return res.status(400).json({ error: "invalid path" });
    // Renaming must not be a way around the allowlist. A file whose extension
    // stays the same may move even if its type is no longer allowed.
    const source = fs.statSync(from, { throwIfNoEntry: false });
    if (source && source.isFile() && extensionOf(to) !== extensionOf(from) && !settings.isAllowed(to)) {
      return res.status(415).json(typeRefusal(to));
    }
    if (to.startsWith(from + path.sep)) {
      return res.status(400).json({ error: "cannot move a folder into itself", code: "into-itself" });
    }
    // A file may replace a file. Anything involving a folder may not — unless
    // both are the same entry (Models → models on a case-insensitive disk).
    const dest = fs.statSync(to, { throwIfNoEntry: false });
    const same = dest && source && dest.ino === source.ino && dest.dev === source.dev;
    if (dest && !same && !(dest.isFile() && source && source.isFile())) {
      return res.status(409).json({ error: "destination already exists", code: "exists" });
    }
    const toName = path.basename(to);
    if (!toName || !toName.trim()) return res.status(400).json({ error: "name cannot be empty" });
    try {
      const toDir = path.dirname(to);
      fs.mkdirSync(toDir, { recursive: true });
      fs.renameSync(from, to);
      res.json({ ok: true });
    } catch (e) {
      RED.log.error("portal-react assets move: " + e.message);
      res.status(500).json({ error: "internal error" });
    }
  });

  // Settings → Fromcubes Assets
  RED.httpAdmin.get("/fromcubes-react/assets-settings", READ, (_req, res) => {
    res.json({ ...settings.describe(), usage: getAssetsStats(assetsDir) });
  });

  RED.httpAdmin.put("/fromcubes-react/assets-settings", ADMIN, csrfGuard, rateLimit, jsonBody, (req, res) => {
    try {
      settings.set(req.body);
    } catch (e) {
      const status = SETTINGS_STATUS[e.code];
      if (!status) {
        RED.log.error("[fromcubes-assets] saving the settings failed: " + e.message);
        return res.status(500).json({ error: "could not save the settings" });
      }
      return res.status(status).json({ error: e.message, code: e.code });
    }
    if (RED.log.info) {
      const who = (req.user && req.user.username) || "anonymous editor";
      RED.log.info(`[fromcubes-assets] settings set to ${JSON.stringify(settings.current())} by ${who}`);
    }
    res.json({ ...settings.describe(), usage: getAssetsStats(assetsDir) });
  });

  // Room promised to uploads still being received, so that several at once
  // cannot together go past the limits each of them passed alone.
  const reserved = { bytes: 0, files: 0 };

  // Upload — streamed to a partial file and renamed when complete: a large
  // limit costs no memory, and an upload cut short never replaces a good file.
  RED.httpAdmin.post(/^\/fromcubes-react\/assets\/upload\/(.+)$/, WRITE, csrfGuard, rateLimit, async (req, res) => {
    // Answer once the whole body has arrived (and been dropped), as
    // body-parser does: a client still sending when the answer comes may
    // report a broken connection instead of the reason.
    const refuse = (status, body) => {
      const answer = () => res.status(status).json(body);
      if (req.complete) answer();
      else req.once("end", answer).resume();
    };
    const target = safePath(req.params[0], assetsDir);
    if (!target) return refuse(400, { error: "invalid path" });
    if (!settings.isAllowed(target)) return refuse(415, typeRefusal(target));

    const chunked = req.headers["transfer-encoding"] !== undefined;
    const declared = Number(req.headers["content-length"]) || 0;
    const encoding = req.headers["content-encoding"];
    // A body Node-RED already parsed as JSON / a form has lost its original
    // bytes: refuse it rather than store an empty file.
    if ((req._body && (chunked || declared > 0)) || (encoding && encoding !== "identity")) {
      return refuse(415, { error: "send the file as application/octet-stream" });
    }

    const limits = settings.current();
    const existing = fs.statSync(target, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) return refuse(400, { error: "invalid path" });
    const stats = getAssetsStats(assetsDir);
    const fileLimit = limits.maxFileMB * MB;
    const room = limits.maxTotalMB * MB - stats.size - reserved.bytes + (existing ? existing.size : 0);
    const tooLarge = { error: "file too large", code: "file-too-large", limit: limits.maxFileMB };
    const storageFull = { error: "storage limit exceeded", code: "storage-limit", limit: limits.maxTotalMB };
    if (declared > fileLimit) return refuse(413, tooLarge);
    if (declared > room || (chunked && room <= 0)) return refuse(413, storageFull);
    if (!existing && stats.count + reserved.files >= limits.maxFiles) {
      return refuse(413, { error: "file count limit exceeded", code: "file-count-limit", limit: limits.maxFiles });
    }

    // Without a declared length, promise the most this upload may take.
    const allowed = chunked ? Math.min(fileLimit, room) : declared;
    const reservedFiles = existing ? 0 : 1;
    reserved.bytes += allowed;
    reserved.files += reservedFiles;
    const partial = path.join(assetsDir, `.fc-upload-${crypto.randomBytes(8).toString("hex")}.part`);
    let handle;
    try {
      handle = await fs.promises.open(partial, "wx");
      let received = 0;
      if (chunked || declared > 0) {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          received += chunk.length;
          if (received > allowed) break;
          await handle.appendFile(chunk);
        }
      }
      if (received > allowed) return refuse(413, allowed === fileLimit ? tooLarge : storageFull);
      await handle.close();
      handle = null;
      // Checked again: folders may have changed while the bytes came in.
      if (safePath(req.params[0], assetsDir) !== target) return refuse(400, { error: "invalid path" });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(partial, target);
      res.json({ ok: true });
    } catch (e) {
      if (req.destroyed && !req.complete) return; // the client went away
      RED.log.error("portal-react assets upload: " + e.message);
      refuse(500, { error: "internal error" });
    } finally {
      reserved.bytes -= allowed;
      reserved.files -= reservedFiles;
      if (handle) await handle.close().catch(() => {});
      await fs.promises.rm(partial, { force: true }).catch(() => {});
    }
  });

  // Delete
  RED.httpAdmin.delete(/^\/fromcubes-react\/assets\/(.+)$/, WRITE, csrfGuard, rateLimit, (req, res) => {
    const rel = req.params[0];
    const target = safePath(rel, assetsDir);
    if (!target) return res.status(400).json({ error: "invalid path" });
    try {
      fs.rmSync(target, { recursive: true, force: true });
      res.json({ ok: true });
    } catch (e) {
      RED.log.error("portal-react assets delete: " + e.message);
      res.status(404).json({ error: "not found" });
    }
  });

  // Download
  RED.httpAdmin.get(/^\/fromcubes-react\/assets\/download\/(.+)$/, READ, (req, res) => {
    const rel = req.params[0];
    const target = safePath(rel, assetsDir);
    if (!target) return res.status(400).json({ error: "invalid path" });
    try {
      const stat = fs.statSync(target);
      if (stat.isDirectory()) return res.status(400).json({ error: "is a directory" });
      const filename = path.basename(target);
      res.set({
        "Content-Disposition": 'attachment; filename="' + filename.replace(/"/g, '\\"') + '"',
        "Content-Length": stat.size,
      });
      fs.createReadStream(target).pipe(res);
    } catch (e) {
      res.status(404).json({ error: "not found" });
    }
  });
}

module.exports = {
  UNSAFE_EXTS,
  MIME_TYPES,
  RESERVED_NAMES,
  MAX_PATH_DEPTH,
  MAX_REL_PATH_LEN,
  isSafePathSegment,
  safePath,
  scanDir,
  getAssetsStats,
  registerAssets,
};
