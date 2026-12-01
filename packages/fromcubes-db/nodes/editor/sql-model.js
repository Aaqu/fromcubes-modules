/**
 * SQL Editor — the logic, without a DOM: which query nodes the tree lists, how
 * the parameter rows line up with the SQL's placeholders, which fields a sample
 * message offers, and which field a new placeholder most likely means.
 *
 * UMD: require() in tests, window.__fcdbSqlModel in the browser.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.__fcdbSqlModel = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /**
   * Every query node as the tree shows it, ordered by flow tab, then name.
   *
   * @param {Array<object>} nodes            RED.nodes' query nodes
   * @param {(id: string) => object|null} flowOf     the tab (or subflow) a node is on
   * @param {(id: string) => object|null} connectionOf
   */
  function collectQueries(nodes, flowOf, connectionOf) {
    const out = nodes.map(function (n) {
      const flow = flowOf(n.z) || null;
      const conn = n.connection ? connectionOf(n.connection) : null;
      return {
        id: n.id,
        name: n.name || "",
        label: n.name || "db query",
        flowId: n.z || "",
        flowLabel: flow ? flow.label || flow.name || flow.id : "(no flow)",
        disabled: n.d ? "node" : flow && flow.disabled ? "flow" : "",
        connection: n.connection || "",
        product: conn && conn.dialect ? conn.dialect : "",
        connectionLabel: conn ? conn.name || conn.dialect || conn.id : "",
      };
    });
    out.sort(function (a, b) {
      return a.flowLabel.localeCompare(b.flowLabel) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
    });
    return out;
  }

  /** Grouped by flow; a filter matches the node's name, its flow or its SQL-less label. */
  function groupByFlow(queries, filter) {
    const f = String(filter || "")
      .trim()
      .toLowerCase();
    const groups = [];
    const byFlow = {};
    queries.forEach(function (q) {
      if (f && (q.label + " " + q.flowLabel + " " + q.connectionLabel).toLowerCase().indexOf(f) === -1) return;
      if (!byFlow[q.flowId]) {
        byFlow[q.flowId] = { flowId: q.flowId, flowLabel: q.flowLabel, disabled: q.disabled === "flow", items: [] };
        groups.push(byFlow[q.flowId]);
      }
      byFlow[q.flowId].items.push(q);
    });
    return groups;
  }

  /**
   * The rows under the editor: the node's parameters in their saved order, each
   * with what the preview said about it, then a row for every placeholder that
   * has no parameter yet. Nothing is added to the node until the user says so.
   *
   * @param {Array<object>} params   node.params as saved
   * @param {object|null} preview    POST /fromcubes-db/editor/preview answer
   */
  function rowsFor(params, preview) {
    const results = (preview && preview.params) || [];
    const names = (preview && preview.names) || [];
    const rows = params.map(function (p, index) {
      const r = results[index] || {};
      const name = String(p.name || "").trim();
      return {
        kind: "param",
        index: index,
        param: p,
        name: name,
        used: names.indexOf(name) !== -1,
        status: r.status || "pending",
        message: r.message || "",
        value: r.value || null,
      };
    });
    ((preview && preview.missing) || []).forEach(function (name) {
      rows.push({ kind: "missing", name: name, used: true, status: "unbound", message: "no value bound", value: null });
    });
    return rows;
  }

  /** How a value looks in a short cell. */
  function kindOf(value) {
    if (value === null) return "null";
    if (Array.isArray(value)) return "array";
    return typeof value;
  }

  function previewText(value) {
    const k = kindOf(value);
    if (k === "string") return JSON.stringify(value.length > 40 ? value.slice(0, 40) + "…" : value);
    if (k === "object") return "{" + Object.keys(value).length + "}";
    if (k === "array") return "[" + value.length + "]";
    return String(value);
  }

  const IDENT = /^[A-Za-z_$][\w$]*$/;

  function joinPath(base, key) {
    if (typeof key === "number") return base + "[" + key + "]";
    if (IDENT.test(key)) return base ? base + "." + key : key;
    return base + '["' + String(key).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]';
  }

  /**
   * The fields of a sample message, as msg paths, depth first. Arrays show
   * their first element only (a row of a hundred readings is one shape).
   *
   * @param {object} msg
   * @param {{ maxDepth?: number, maxFields?: number }} [opts]
   */
  function messageFields(msg, opts) {
    const maxDepth = (opts && opts.maxDepth) || 5;
    const maxFields = (opts && opts.maxFields) || 300;
    const out = [];
    function walk(value, path, depth) {
      if (out.length >= maxFields || depth > maxDepth) return;
      const k = kindOf(value);
      if (k === "object") {
        Object.keys(value).forEach(function (key) {
          if (key === "_msgid") return;
          const child = value[key];
          const p = joinPath(path, key);
          out.push({ path: p, key: key, depth: depth, kind: kindOf(child), preview: previewText(child) });
          walk(child, p, depth + 1);
        });
      } else if (k === "array" && value.length) {
        const p = joinPath(path, 0);
        out.push({ path: p, key: "0", depth: depth, kind: kindOf(value[0]), preview: previewText(value[0]) });
        walk(value[0], p, depth + 1);
      }
    }
    walk(msg && typeof msg === "object" ? msg : {}, "", 0);
    return out;
  }

  /** A placeholder name from a field: `payload.sensor-id` → `sensor_id`. */
  function nameFor(field) {
    const base = String(field.key === "0" ? "item" : field.key).replace(/[^A-Za-z0-9_]/g, "_");
    return /^[A-Za-z_]/.test(base) ? base : "p_" + base;
  }

  /**
   * The msg path a new placeholder most likely means: a field whose own name
   * matches it (payload first, then shallower), else `payload.<name>`.
   */
  function suggestPath(name, fields) {
    const want = String(name).toLowerCase();
    const hits = fields.filter(function (f) {
      return String(f.key).toLowerCase() === want && f.kind !== "object";
    });
    hits.sort(function (a, b) {
      const pa = a.path.indexOf("payload") === 0 ? 0 : 1;
      const pb = b.path.indexOf("payload") === 0 ? 0 : 1;
      return pa - pb || a.depth - b.depth;
    });
    return hits.length ? hits[0].path : "payload." + name;
  }

  /** A new parameter for a placeholder, bound to its likeliest field. */
  function newParam(name, fields) {
    return { name: name, type: "msg", value: suggestPath(name, fields), as: "auto", asArgs: "" };
  }

  /** Equal parameter lists, as the node would save them. */
  function sameParams(a, b) {
    return JSON.stringify(normalizeParams(a)) === JSON.stringify(normalizeParams(b));
  }

  function normalizeParams(list) {
    return (list || []).map(function (p) {
      return {
        name: String(p.name || "").trim(),
        type: p.type || "msg",
        value: p.value === undefined ? "" : p.value,
        as: p.as || "auto",
        asArgs: String(p.asArgs || "").trim(),
      };
    });
  }

  /**
   * The parameter list to write onto the node. A row the node already had
   * keeps the keys it had: `as` and `asArgs` are written only when the saved
   * row carried them or they now mean something (a declared type, a length).
   * Node-RED compares the old and new list as JSON, so a flow saved before
   * `asArgs` existed would otherwise read as changed after an untouched
   * Done. Rows are paired by name; a new or renamed row gets the full shape.
   */
  function paramsForSave(edited, saved) {
    const before = {};
    (saved || []).forEach(function (p) {
      const name = p && String(p.name || "").trim();
      if (name && !Object.prototype.hasOwnProperty.call(before, name)) before[name] = p;
    });
    return normalizeParams(edited).map(function (p) {
      const old = Object.prototype.hasOwnProperty.call(before, p.name) ? before[p.name] : null;
      const out = { name: p.name, type: p.type, value: p.value };
      const had = function (key) {
        return !old || Object.prototype.hasOwnProperty.call(old, key);
      };
      if (had("as") || p.as !== "auto") out.as = p.as;
      if (had("asArgs") || p.asArgs !== "") out.asArgs = p.asArgs;
      return out;
    });
  }

  return {
    collectQueries: collectQueries,
    groupByFlow: groupByFlow,
    rowsFor: rowsFor,
    messageFields: messageFields,
    nameFor: nameFor,
    suggestPath: suggestPath,
    newParam: newParam,
    sameParams: sameParams,
    normalizeParams: normalizeParams,
    paramsForSave: paramsForSave,
  };
});
