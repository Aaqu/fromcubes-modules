"use strict";

const path = require("node:path");
const { preview } = require("./editor-preview");

/**
 * Admin routes behind the SQL Editor (nodes/editor/). Same arrangement as the
 * React Editor in @aaqu/fromcubes-react, without depending on it:
 *
 * - Monaco from this package's own node_modules, and the editor's files, each
 *   served twice — plain and under this package's version
 *   (`fromcubes-db/0.1.0/vs/…`). The template loads the versioned path, so no
 *   cache between the browser and Node-RED can hand a new editor an old file,
 *   or a 404 it remembered. Path, not query string: some caches ignore those.
 * - POST /fromcubes-db/sql/preview — placeholders, each parameter against a
 *   sample message, the compiled statement. Nothing is executed.
 * - Capture: the editor arms one node, that node copies the next message it
 *   receives, the editor reads it. Unarmed, a node copies nothing.
 */

const ASSET_VERSION = String(require("../package.json").version).replace(/[^0-9A-Za-z.+-]/g, "");
/** Relative to the admin root, as the editor needs it (no leading slash). */
const ASSET_BASE = `fromcubes-db/${ASSET_VERSION}/`;

/** A captured message bigger than this is refused, not cut: a cut one would mislead. */
const MAX_CAPTURE_BYTES = 256 * 1024;
/** An arming nobody answered expires, so a forgotten editor tab costs nothing. */
const CAPTURE_TTL_MS = 5 * 60 * 1000;

/** nodeId → expiry of the arming. */
const armed = new Map();
/** nodeId → { at, msg } | { at, error } */
const captured = new Map();

/** Called by a query node on every input; costs a Map lookup unless armed. */
function offerMessage(nodeId, msg, clone) {
  const until = armed.get(nodeId);
  if (until === undefined) return;
  armed.delete(nodeId);
  if (until < Date.now()) return;
  try {
    const copy = clone(msg);
    // _msgid and the like are Node-RED's, not the user's input.
    delete copy._msgid;
    const json = JSON.stringify(copy);
    if (json === undefined || Buffer.byteLength(json) > MAX_CAPTURE_BYTES) {
      captured.set(nodeId, { at: Date.now(), error: `larger than ${MAX_CAPTURE_BYTES / 1024} KB` });
      return;
    }
    captured.set(nodeId, { at: Date.now(), msg: JSON.parse(json) });
  } catch (err) {
    captured.set(nodeId, { at: Date.now(), error: `cannot be copied: ${err.message}` });
  }
}

/** A node that is gone or redeployed drops what it held. */
function forgetNode(nodeId) {
  armed.delete(nodeId);
  captured.delete(nodeId);
}

const NODE_ID = /^[0-9A-Za-z._-]{1,64}$/;

function registerEditorApi(RED) {
  const read = RED.auth.needsPermission("fromcubes-db-query.read");
  const write = RED.auth.needsPermission("fromcubes-db-query.write");

  /** Static files without express: sendFile's `root` refuses anything outside it. */
  function serveStatic(name, dir) {
    const handler = (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const rel = decodeURIComponent(req.path || "").replace(/^\/+/, "");
      if (rel === "" || rel.split("/").some((part) => part === ".." || part.startsWith("."))) {
        res.status(404).end();
        return;
      }
      res.sendFile(rel, { root: dir, dotfiles: "deny", maxAge: 0 }, (err) => {
        if (err && !res.headersSent) res.status(err.statusCode === 404 || err.code === "ENOENT" ? 404 : 500).end();
      });
    };
    RED.httpAdmin.use(`/fromcubes-db/${name}`, read, handler);
    RED.httpAdmin.use(`/${ASSET_BASE}${name}`, read, handler);
  }

  // monaco-editor's `exports` map hides package.json; its CommonJS entry is
  // min/vs/index.js, beside loader.js and editor/editor.main.js (the AMD build).
  serveStatic("vs", path.dirname(require.resolve("monaco-editor")));
  serveStatic("editor", path.join(__dirname, "..", "nodes", "editor"));
  // The node icon, for the status bar and the overlay's header — Node-RED's
  // own /icons route is keyed by the package name, which the editor need not know.
  serveStatic("icons", path.join(__dirname, "..", "nodes", "icons"));

  RED.httpAdmin.post("/fromcubes-db/sql/preview", read, (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    try {
      res.json(preview(body));
    } catch (err) {
      RED.log.warn(`fromcubes-db: SQL Editor preview failed: ${err.message}`);
      res.status(500).json({ error: "Preview failed" });
    }
  });

  RED.httpAdmin.post("/fromcubes-db/sql/capture/:id", write, (req, res) => {
    const id = req.params.id;
    if (!NODE_ID.test(id) || !RED.nodes.getNode(id)) {
      res.status(404).json({ error: "No deployed query node with that id" });
      return;
    }
    captured.delete(id);
    armed.set(id, Date.now() + CAPTURE_TTL_MS);
    res.json({ armed: true, expiresInMs: CAPTURE_TTL_MS });
  });

  RED.httpAdmin.delete("/fromcubes-db/sql/capture/:id", write, (req, res) => {
    if (NODE_ID.test(req.params.id)) armed.delete(req.params.id);
    res.status(204).end();
  });

  RED.httpAdmin.get("/fromcubes-db/sql/capture/:id", read, (req, res) => {
    const id = req.params.id;
    if (!NODE_ID.test(id)) {
      res.status(404).end();
      return;
    }
    const got = captured.get(id);
    if (got) {
      res.json(got);
      return;
    }
    res.json({ waiting: armed.has(id) && armed.get(id) > Date.now() });
  });
}

module.exports = { registerEditorApi, offerMessage, forgetNode, ASSET_BASE, MAX_CAPTURE_BYTES };
