/**
 * The list of path prefixes offered in Settings → Fromcubes.
 *
 * The list is only what the portal dialog offers: each portal stores its own
 * prefix as text (`pathPrefix`), so a flow carries its URL with it on export,
 * and removing a prefix here never moves a running portal — only a deploy of
 * that portal does. The runtime serves any valid prefix whether listed or not.
 *
 * Source, first match wins: `RED.settings.portalReact.pathPrefixes` in
 * settings.js (the list is then locked in the editor) → the editor's list in
 * `<userDir>/fromcubes/paths.json` → empty. The default, `fromcubes`, is never
 * part of the list: it is always there.
 */
const fs = require("fs");
const path = require("path");
const { DEFAULT_PREFIX, validatePathPrefix } = require("../editor/path-prefix");

const MAX_PREFIXES = 50;

/**
 * Validate a list: every entry valid, the default dropped, duplicates (case
 * ignored, as Express routes do) dropped, original order kept.
 *
 * @param {unknown} list
 * @returns {{ok: true, value: string[]} | {ok: false, error: string, code: string}}
 */
function normalizePrefixList(list) {
  if (!Array.isArray(list)) return { ok: false, code: "bad-list", error: "expected an array of path prefixes" };
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    const r = validatePathPrefix(entry);
    if (!r.ok) return { ok: false, code: "bad-prefix", error: `${JSON.stringify(entry)}: ${r.error}` };
    if (r.isDefault) continue;
    const key = r.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.value);
  }
  if (out.length > MAX_PREFIXES) {
    return { ok: false, code: "too-many", error: `at most ${MAX_PREFIXES} path prefixes` };
  }
  return { ok: true, value: out };
}

/**
 * @param {Object} RED
 * @param {{storeFile?: string}} [opts]  Without `storeFile` the list lives in
 *   memory only (tests, embedded use).
 * @returns {{
 *   describe: function(): {default: string, paths: string[], locked: boolean, problems: string[]},
 *   set: function(unknown): boolean,
 * }}
 */
function createPathPrefixes(RED, opts = {}) {
  const storeFile = opts.storeFile || null;
  let editorList = load();

  /** @returns {unknown} */
  function fromSettings() {
    const cfg = (RED.settings && RED.settings.portalReact) || {};
    return cfg.pathPrefixes;
  }

  /**
   * Read the persisted list. Missing file = first run; an unreadable or
   * invalid one is reported and ignored — never a reason to stop Node-RED.
   * @returns {string[]}
   */
  function load() {
    if (!storeFile) return [];
    let raw;
    try {
      raw = fs.readFileSync(storeFile, "utf8");
    } catch (e) {
      if (e.code !== "ENOENT") RED.log.warn(`[portal-react] cannot read ${storeFile}: ${e.message}`);
      return [];
    }
    try {
      const data = JSON.parse(raw);
      const r = normalizePrefixList(data && data.paths);
      if (r.ok) return r.value;
      RED.log.warn(`[portal-react] ignoring ${storeFile}: ${r.error}`);
    } catch (e) {
      RED.log.warn(`[portal-react] ignoring malformed ${storeFile}: ${e.message}`);
    }
    return [];
  }

  /**
   * Atomic write — a crash mid-write must not leave half a file.
   * @param {string[]} list
   * @returns {void}
   */
  function save(list) {
    if (!storeFile) return;
    fs.mkdirSync(path.dirname(storeFile), { recursive: true });
    const tmp = storeFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ paths: list }, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, storeFile);
  }

  /**
   * What the editor shows. With a settings.js list, its invalid entries are
   * left out and named in `problems` rather than failing the whole list.
   * @returns {{default: string, paths: string[], locked: boolean, problems: string[]}}
   */
  function describe() {
    const configured = fromSettings();
    if (configured === undefined) {
      return { default: DEFAULT_PREFIX, paths: editorList.slice(), locked: false, problems: [] };
    }
    const problems = [];
    const valid = [];
    for (const entry of Array.isArray(configured) ? configured : []) {
      const r = validatePathPrefix(entry);
      if (r.ok) valid.push(entry);
      else problems.push(`${JSON.stringify(entry)}: ${r.error}`);
    }
    if (!Array.isArray(configured)) problems.push("portalReact.pathPrefixes in settings.js is not an array");
    const r = normalizePrefixList(valid);
    return {
      default: DEFAULT_PREFIX,
      paths: r.ok ? r.value : [],
      locked: true,
      problems: r.ok ? problems : problems.concat(r.error),
    };
  }

  /**
   * Replace the editor's list. Throws an Error with `code` (`locked`,
   * `bad-list`, `bad-prefix`, `too-many`) on refusal; a failed write is
   * rethrown without a code and leaves the old list in force.
   * @param {unknown} list
   * @returns {boolean}  Whether the list changed.
   */
  function set(list) {
    if (fromSettings() !== undefined) {
      const err = new Error("path prefixes are set in settings.js");
      err.code = "locked";
      throw err;
    }
    const r = normalizePrefixList(list);
    if (!r.ok) {
      const err = new Error(r.error);
      err.code = r.code;
      throw err;
    }
    if (JSON.stringify(r.value) === JSON.stringify(editorList)) return false;
    save(r.value);
    editorList = r.value;
    return true;
  }

  return { describe, set };
}

module.exports = { createPathPrefixes, normalizePrefixList, MAX_PREFIXES };
