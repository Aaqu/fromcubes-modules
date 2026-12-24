/** @module @aaqu/fromcubes-assets/assets-settings */

/**
 * Limits and allowed file types of Fromcubes Assets, edited in
 * Settings → Fromcubes Assets.
 *
 * Source, first match wins: `RED.settings.portalReact.assets` in settings.js
 * (locked in the editor) → `<userDir>/fromcubes/assets.json` → DEFAULTS.
 *
 * Two things no setting can do: go past BOUNDS, or allow a BLOCKED_EXTS type.
 * Anything invalid falls back to DEFAULTS, never to "no limit".
 */
const fs = require("fs");
const path = require("path");

const MB = 1024 * 1024;

const BOUNDS = {
  maxFileMB: { min: 1, max: 2048 },
  maxTotalMB: { min: 1, max: 20480 },
  maxFiles: { min: 1, max: 10000 },
};

// Extensions are lowercase without the dot; "" is a file with no extension.
// `off`: not allowed until an admin turns it on.
const GROUPS = [
  { id: "images", exts: "png jpg jpeg gif webp avif jxl heic heif bmp ico cur tif tiff svg" },
  { id: "textures", exts: "hdr exr ktx ktx2 dds tga basis" },
  { id: "models", exts: "glb gltf bin obj mtl fbx stl ply dae 3mf 3ds usd usda usdc usdz drc splat ksplat spz" },
  { id: "animations", exts: "lottie riv" },
  { id: "shaders", exts: "glsl wgsl vert frag comp" },
  { id: "fonts", exts: "woff woff2 ttf otf eot" },
  { id: "audio", exts: "mp3 wav ogg oga opus m4a aac flac weba mid midi" },
  { id: "video", exts: "mp4 m4v webm ogv mov mkv avi m3u8 mpd ts m4s vtt srt" },
  { id: "data", exts: "json geojson topojson ndjson csv tsv xml yaml yml toml parquet arrow npy wasm onnx tflite" },
  { id: "maps", exts: "pbf mvt pmtiles mbtiles kml kmz gpx shp shx dbf prj" },
  { id: "text", exts: "txt md markdown rst log license licence", extra: [""] },
  { id: "documents", exts: "pdf rtf doc docx xls xlsx ppt pptx odt ods odp epub" },
  { id: "archives", exts: "zip gz tar 7z bz2 xz" },
  { id: "other", exts: "css map webmanifest" },
  { id: "web", exts: "html htm xhtml js mjs", off: true },
].map((g) => ({ id: g.id, off: !!g.off, exts: g.exts.split(" ").concat(g.extra || []) }));

// Programs and scripts an operating system or web server runs. A public URL
// must not hand these out under the portal's name, whoever asks.
const BLOCKED_EXTS = new Set(
  (
    "exe dll com scr pif msi msix msp bat cmd ps1 psm1 vbs vbe jse ws wsf wsh hta cpl lnk reg inf scf url chm " +
    "jar jnlp app dmg pkg deb rpm apk appimage iso sh bash zsh command php php3 php4 php5 phtml phar asp aspx jsp cgi " +
    "htaccess"
  ).split(" "),
);

const EXT_RE = /^[a-z0-9][a-z0-9_+-]{0,15}$/;
const MAX_EXTENSIONS = 500;

const DEFAULTS = Object.freeze({
  maxFileMB: 100,
  maxTotalMB: 500,
  maxFiles: 1000,
  extensions: Object.freeze(GROUPS.filter((g) => !g.off).flatMap((g) => g.exts)),
});

/**
 * The extension the allowlist looks at: the last one, lowercase, no dot.
 * Digits alone are a version, not a type: `LICENSE-2.0` has no extension.
 * @param {string} name  File name or path.
 * @returns {string}  "" when there is none.
 */
function extensionOf(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  return /^\d+$/.test(ext) ? "" : ext;
}

function refusal(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Validate settings. A missing field takes its default.
 * @param {unknown} input
 * @returns {{maxFileMB: number, maxTotalMB: number, maxFiles: number, extensions: string[]}}
 * @throws {Error} with `code` `bad-settings`, `bad-limit`, `bad-extension` or `blocked-extension`
 */
function normalizeSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw refusal("bad-settings", "expected an object with the assets settings");
  }
  const out = {};
  for (const [key, { min, max }] of Object.entries(BOUNDS)) {
    const value = input[key] === undefined ? DEFAULTS[key] : input[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw refusal("bad-limit", `${key} must be a whole number from ${min} to ${max}`);
    }
    out[key] = value;
  }
  if (out.maxFileMB > out.maxTotalMB) throw refusal("bad-limit", "maxFileMB must not exceed maxTotalMB");

  const list = input.extensions === undefined ? DEFAULTS.extensions : input.extensions;
  if (!Array.isArray(list) || list.length > MAX_EXTENSIONS) {
    throw refusal("bad-extension", `extensions must be an array of at most ${MAX_EXTENSIONS} entries`);
  }
  const seen = new Set();
  for (const entry of list) {
    const ext = typeof entry === "string" ? entry.trim().toLowerCase().replace(/^\./, "") : null;
    if (ext === null || (ext !== "" && !EXT_RE.test(ext))) {
      throw refusal("bad-extension", `${JSON.stringify(entry)} is not a file extension`);
    }
    if (BLOCKED_EXTS.has(ext)) throw refusal("blocked-extension", `.${ext} files are never allowed`);
    seen.add(ext);
  }
  out.extensions = [...seen];
  return out;
}

/**
 * @param {Object} RED
 * @param {{storeFile?: string}} [opts]  Without `storeFile`, memory only (tests).
 */
function createAssetsSettings(RED, opts = {}) {
  const storeFile = opts.storeFile || null;
  let stored = load();

  function load() {
    if (!storeFile) return normalizeSettings({});
    try {
      return normalizeSettings(JSON.parse(fs.readFileSync(storeFile, "utf8")));
    } catch (e) {
      // Missing file = never changed. Anything else is reported.
      if (e.code !== "ENOENT") RED.log.warn(`[fromcubes-assets] ignoring ${storeFile}: ${e.message}`);
      return normalizeSettings({});
    }
  }

  /** The settings in force, plus whether settings.js holds them and what is wrong there. */
  function resolve() {
    const configured = RED.settings && RED.settings.portalReact && RED.settings.portalReact.assets;
    if (configured === undefined) return { value: stored, locked: false, problem: "" };
    try {
      return { value: normalizeSettings(configured), locked: true, problem: "" };
    } catch (e) {
      return { value: normalizeSettings({}), locked: true, problem: `portalReact.assets: ${e.message}` };
    }
  }

  /** @returns {{maxFileMB: number, maxTotalMB: number, maxFiles: number, extensions: string[]}} */
  const current = () => resolve().value;

  /** @param {string} name @returns {boolean} */
  const isAllowed = (name) => current().extensions.includes(extensionOf(name));

  /** What the settings pane shows. */
  function describe() {
    const { value, locked, problem } = resolve();
    return { ...value, locked, problem, bounds: BOUNDS, defaults: DEFAULTS, groups: GROUPS };
  }

  /**
   * Replace the editor's settings. Throws with a `code` on refusal; a failed
   * write is rethrown and leaves the old settings in force.
   * @param {unknown} input
   * @returns {void}
   */
  function set(input) {
    if (resolve().locked) throw refusal("locked", "assets settings are set in settings.js");
    const value = normalizeSettings(input);
    if (storeFile) {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      const tmp = storeFile + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, storeFile);
    }
    stored = value;
  }

  return { current, isAllowed, describe, set };
}

module.exports = {
  MB,
  BOUNDS,
  GROUPS,
  BLOCKED_EXTS,
  DEFAULTS,
  extensionOf,
  normalizeSettings,
  createAssetsSettings,
};
