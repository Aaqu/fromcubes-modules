/**
 * Path prefixes — the first part of a portal's URL, `/<prefix>/<sub-path>`.
 *
 * Pure, no DOM, no Node APIs: the runtime requires it (lib/helpers.js,
 * lib/path-prefixes.js) and the editor loads it as `window.__fcPathPrefix`,
 * so the dialog, the Settings pane and the server can never disagree about
 * which prefix is valid.
 *
 * A portal stores its prefix as text in `pathPrefix`. Empty — and every flow
 * written before prefixes existed, which has no such field — means the
 * default, `fromcubes`, so those portals keep the URL they always had.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.__fcPathPrefix = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const DEFAULT_PREFIX = "fromcubes";
  const MAX_LENGTH = 128;
  const SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

  /**
   * First segments a prefix may not take. With Node-RED's defaults the admin
   * and the HTTP-node roots are both `/`, so a portal prefix shares a URL space
   * with the editor: `fromcubes-react` is this package's admin API, the rest
   * are Node-RED's own editor and admin routes. Compared lowercase — Express
   * matches routes case-insensitively.
   */
  const RESERVED_FIRST = new Set([
    "fromcubes-react",
    "auth",
    "comms",
    "context",
    "credentials",
    "debug",
    "diagnostics",
    "favicon.ico",
    "flow",
    "flows",
    "icons",
    "inject",
    "library",
    "locales",
    "nodes",
    "plugins",
    "projects",
    "red",
    "settings",
    "theme",
    "vendor",
  ]);

  /** Segments reserved anywhere — the per-portal WebSocket suffix. */
  const RESERVED_ANY = new Set(["_ws"]);

  /**
   * A refusal: `error` in English for the runtime and its API, `code` (with
   * `values`) for the editor, which says it in the user's language.
   */
  function refuse(code, error, values) {
    return { ok: false, error: error, code: code, values: values };
  }

  /**
   * Validate and normalise a prefix. Surrounding whitespace and slashes are
   * forgiven (`/panel/` → `panel`); an empty value is the default.
   *
   * @param {unknown} input
   * @returns {{ok: true, value: string, isDefault: boolean} | {ok: false, error: string, code: string, values?: Object}}
   */
  function validatePathPrefix(input) {
    if (input === undefined || input === null) {
      return { ok: true, value: DEFAULT_PREFIX, isDefault: true };
    }
    if (typeof input !== "string") return refuse("notText", "Path prefix must be text");
    const trimmed = input.trim().replace(/^\/+|\/+$/g, "");
    if (trimmed === "") return { ok: true, value: DEFAULT_PREFIX, isDefault: true };
    if (trimmed.length > MAX_LENGTH) {
      return refuse("tooLong", "Path prefix is longer than " + MAX_LENGTH + " characters", { max: MAX_LENGTH });
    }
    if (/\s/.test(trimmed)) return refuse("whitespace", "Path prefix must not contain whitespace");
    const segments = trimmed.split("/");
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.length === 0) return refuse("emptySegment", "Path prefix must not contain empty segments");
      if (seg === "." || seg === "..") return refuse("traversal", "Path traversal not allowed in path prefix");
      if (RESERVED_ANY.has(seg.toLowerCase())) {
        return refuse("reservedSegment", 'Path prefix segment "' + seg + '" is reserved', { segment: seg });
      }
      if (!SEGMENT_RE.test(seg)) {
        return refuse("badSegment", 'Path prefix segment "' + seg + '" contains invalid characters', { segment: seg });
      }
    }
    const first = segments[0].toLowerCase();
    if (first === DEFAULT_PREFIX) {
      // `fromcubes` itself is the default, in any spelling (routes are
      // case-insensitive). Anything below it would share the default
      // namespace with /fromcubes/css and /fromcubes/public.
      if (segments.length === 1) return { ok: true, value: DEFAULT_PREFIX, isDefault: true };
      return refuse("underDefault", 'Path prefix must not start with "' + DEFAULT_PREFIX + '/"', {
        prefix: DEFAULT_PREFIX,
      });
    }
    if (RESERVED_FIRST.has(first)) {
      return refuse("reserved", 'Path prefix "' + segments[0] + '" is reserved by Node-RED or fromcubes', {
        prefix: segments[0],
      });
    }
    return { ok: true, value: trimmed, isDefault: false };
  }

  /**
   * The prefix a portal is served under. Invalid input yields null.
   * @param {unknown} pathPrefix  The node's `pathPrefix` field.
   * @returns {string|null}
   */
  function prefixOf(pathPrefix) {
    const r = validatePathPrefix(pathPrefix);
    return r.ok ? r.value : null;
  }

  /**
   * URL path of a portal, without httpNodeRoot: `/<prefix>/<subPath>`.
   * @param {unknown} pathPrefix
   * @param {string} subPath
   * @returns {string|null}  null when the prefix is invalid.
   */
  function portalPath(pathPrefix, subPath) {
    const p = prefixOf(pathPrefix);
    return p === null ? null : "/" + p + "/" + subPath;
  }

  return {
    DEFAULT_PREFIX: DEFAULT_PREFIX,
    validatePathPrefix: validatePathPrefix,
    prefixOf: prefixOf,
    portalPath: portalPath,
  };
});
