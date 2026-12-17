/**
 * SQL Editor — a full-screen editor for every db query node, built the way the
 * React Editor in @aaqu/fromcubes-react is (one Monaco, one model per node,
 * edits written onto the node with an undo entry, deploy left to the user),
 * without depending on it.
 *
 * Under the SQL sits the Input panel: a sample message (typed, or captured
 * from the node as it runs), its fields, and the parameters — each checked
 * against the sample with the same functions a deployed node runs
 * (POST fromcubes-db/sql/preview), so what it says is what the deploy does.
 *
 * Writes go to the node, never to the server. Close does not discard.
 */
(function () {
  "use strict";

  const PREFIX = "[fcdb-sql-editor]";
  const EDITOR_NAME = "SQL Editor";
  const FLUSH_DEBOUNCE_MS = 400;
  const PREVIEW_DEBOUNCE_MS = 250;
  const CAPTURE_POLL_MS = 1000;
  const SAMPLES_KEY = "fcdbSqlEditorSamples";
  const SETTINGS_KEY = "fcdbSqlEditorSettings";
  /**
   * Everything the editor remembers, in ONE localStorage object — add keys
   * here rather than minting new storage keys. groupBy: how the tree groups
   * (sql-model.js GROUPINGS); convertPaste: turn pasted @x / $1 / ? into :name.
   */
  const DEFAULT_SETTINGS = {
    treeWidth: 250,
    panelHeight: 300,
    panelTab: "input",
    groupBy: "flow",
    convertPaste: true,
  };
  /** [groupBy, label key, tooltip key] */
  const GROUP_OPTIONS = [
    ["flow", "editor.group.flow", "editor.group.flowTitle"],
    ["product", "editor.group.product", "editor.group.productTitle"],
    ["connection", "editor.group.connection", "editor.group.connectionTitle"],
    ["none", "editor.group.none", "editor.group.noneTitle"],
  ];
  /**
   * Value sources — the typedInput types a query node accepts, in words a user
   * reads at a glance. `label` and `placeholder` are the English fallback;
   * SOURCE_WORDS and `hint` name the ones that have a translation.
   */
  const SOURCE_WORDS = ["str", "num", "bool", "bin", "date", "out"];
  const SOURCES = [
    { id: "msg", label: "msg", value: "path", prefix: "msg.", initial: "payload", placeholder: "payload.value" },
    {
      id: "flow",
      label: "flow",
      value: "path",
      prefix: "flow.",
      initial: "",
      placeholder: "context key",
      hint: "contextKey",
    },
    {
      id: "global",
      label: "global",
      value: "path",
      prefix: "global.",
      initial: "",
      placeholder: "context key",
      hint: "contextKey",
    },
    { id: "env", label: "env", value: "path", prefix: "$", initial: "", placeholder: "NAME", hint: "envName" },
    { id: "str", label: "string", value: "text", initial: "", placeholder: "text", hint: "text" },
    { id: "num", label: "number", value: "text", initial: "0", placeholder: "0" },
    { id: "bool", label: "boolean", value: "bool", initial: "true" },
    { id: "json", label: "JSON", value: "code", initial: "", placeholder: '{"a": 1}' },
    { id: "bin", label: "buffer", value: "code", initial: "[]", placeholder: "[1, 2, 3]" },
    { id: "date", label: "timestamp", value: "date", initial: "" },
    { id: "jsonata", label: "JSONata", value: "code", initial: "", placeholder: "payload.value * 2" },
    // Not read from anywhere: the statement writes it, the node puts it in msg.output.
    { id: "out", label: "output", value: "none", initial: "" },
  ];
  const DATE_FORMATS = [
    { id: "", label: "editor.date.ms" },
    { id: "iso", label: "editor.date.iso" },
    { id: "object", label: "editor.date.object" },
  ];
  const PARAM_TYPES = ["auto", "string", "number", "integer", "boolean", "date", "json", "buffer"];
  const DEFAULT_SAMPLE = '{\n  "payload": {}\n}\n';

  const ASSET_BASE = (RED.settings && RED.settings.fromcubesDbQueryAssetBase) || "fromcubes-db/";

  let M = null; // window.__fcdbSqlModel

  /**
   * A text in the editor's language: locales/<lang>/query.json, the query
   * node's catalogue, which Node-RED loads before any node's editor file runs.
   */
  function tr(key, values) {
    return RED._("@aaqu/fromcubes-db/fromcubes-db-query:" + key, values);
  }

  /** A column type's category from lib/sql/types.js. */
  const CATEGORIES = ["binary", "date", "integer", "literal", "number", "other", "string", "vector"];
  function categoryLabel(category) {
    return CATEGORIES.indexOf(category) === -1 ? category : tr("category." + category);
  }

  /** What sql-model.js says in words; it is pure and knows no catalogue. */
  function modelTexts() {
    return {
      noFlow: tr("editor.tree.noFlow"),
      noDatabase: tr("editor.tree.noDatabase"),
      noConnection: tr("editor.tree.noConnection"),
      noConnectionDetail: tr("editor.tree.noConnectionDetail"),
    };
  }

  // DOM
  let overlay = null;
  let treeEl = null;
  let tabsEl = null;
  let monacoHost = null;
  let fallbackEl = null;
  let placeholderEl = null;
  let panelEl = null;
  let statusEl = null;
  let filterEl = null;
  let sampleHost = null;
  let sampleFallback = null;
  let sampleStatus = null;
  let captureBtn = null;
  let fieldsEl = null;
  let paramsEl = null;
  let connSelect = null;
  let receivesEl = null;

  // Monaco
  let editor = null;
  let sampleEditor = null;
  let monacoReady = false;
  let monacoFailed = false;
  let completionRegistered = false;

  /** nodeId → working state of an open node */
  const entries = {};
  const openIds = [];
  let activeId = null;
  let queries = [];
  let filterText = "";
  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let samples = {};
  const flushTimers = {};
  let previewTimer = null;
  let previewSeq = 0;
  let resyncTimer = null;
  let sessionDepth = 0; // RED.history depth when the editor opened: Cancel undoes down to it
  let selfEmitting = false;
  let captureTimer = null;
  const columnTypes = {};
  /** product id → { label, engine, lexis }, from GET fromcubes-db/products */
  let products = {};
  let productsLoading = null;
  let settingsPanel = null;
  let gearEl = null;

  // ── Settings and samples (localStorage, never the flow) ────

  function loadJson(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || "null");
      return v && typeof v === "object" ? v : fallback;
    } catch (err) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (err) {
      /* private mode, full storage: only persistence is lost */
    }
  }

  function loadSettings() {
    const s = loadJson(SETTINGS_KEY, {});
    settings = Object.assign({}, DEFAULT_SETTINGS);
    if (Number(s.treeWidth) >= 150) settings.treeWidth = Number(s.treeWidth);
    if (Number(s.panelHeight) >= 120) settings.panelHeight = Number(s.panelHeight);
    if (s.panelTab === "input" || s.panelTab === "receives") settings.panelTab = s.panelTab;
    if (M.GROUPINGS.indexOf(s.groupBy) !== -1) settings.groupBy = s.groupBy;
    if (typeof s.convertPaste === "boolean") settings.convertPaste = s.convertPaste;
    // A sample is the user's test data, kept in this browser only: it may hold
    // things that do not belong in flows.json.
    samples = loadJson(SAMPLES_KEY, {});
  }

  /** Persist the settings object; storage that throws only costs persistence. */
  function saveSettings() {
    saveJson(SETTINGS_KEY, settings);
  }

  // ── Products: labels for the tree, lexis for pasted placeholders ──

  function loadProducts() {
    if (productsLoading) return productsLoading;
    productsLoading = $.getJSON("fromcubes-db/products").then(
      function (list) {
        const map = {};
        (list || []).forEach(function (p) {
          if (p && p.id) map[p.id] = { label: p.label || p.id, engine: p.engine || p.id, lexis: p.lexis || null };
        });
        products = map;
        if (overlay && !overlay.attr("hidden")) renderTree();
        return map;
      },
      function () {
        productsLoading = null; // try again next time
        return {};
      },
    );
    return productsLoading;
  }

  function productLabels() {
    const out = {};
    Object.keys(products).forEach(function (id) {
      out[id] = products[id].label;
    });
    return out;
  }

  /**
   * Read fresh on every paste: the node dialog shares the setting and may
   * sit in another tab of the same browser.
   */
  function pasteEnabled() {
    const s = loadJson(SETTINGS_KEY, {});
    return typeof s.convertPaste === "boolean" ? s.convertPaste : settings.convertPaste;
  }

  /**
   * Pasted `@x`, `$1`, `?`, `:1` become `:name` — one Monaco edit after the
   * paste, between undo stops, so Ctrl+Z gives back the text as pasted. Used by
   * the overlay and by the node's own dialog (its Monaco from RED.editor).
   *
   * @param {object} ed   a Monaco editor
   * @param {{ product: () => string, paramNames: () => string[], addParams: (names: string[]) => void }} ctx
   * @returns {object|null} the listener (dispose() to detach), null when `ed` is not Monaco
   */
  function attachPasteConversion(ed, ctx) {
    if (!ed || typeof ed.onDidPaste !== "function" || typeof ed.executeEdits !== "function") return null;
    loadProducts();
    return ed.onDidPaste(function (ev) {
      try {
        if (!pasteEnabled() || !ev || !ev.range || !window.__fcdbSqlPaste || !window.monaco) return;
        const model = ed.getModel();
        const info = products[ctx.product()];
        if (!model || !info || !info.lexis) return;
        const range = {
          start: model.getOffsetAt(ev.range.getStartPosition()),
          end: model.getOffsetAt(ev.range.getEndPosition()),
        };
        const result = window.__fcdbSqlPaste.convertPasted(model.getValue(), range, {
          engine: info.engine,
          lexis: info.lexis,
          params: ctx.paramNames(),
        });
        if (!result.edits.length) return;
        const ops = result.edits.map(function (e) {
          return {
            range: monaco.Range.fromPositions(model.getPositionAt(e.start), model.getPositionAt(e.end)),
            text: e.text,
          };
        });
        ed.pushUndoStop();
        ed.executeEdits("fcdb-paste", ops);
        ed.pushUndoStop();
        if (result.newParams.length) ctx.addParams(result.newParams);
        RED.notify(
          tr(result.conversions.length === 1 ? "editor.paste.convertedOne" : "editor.paste.converted", {
            total: result.conversions.length,
            list: window.__fcdbSqlPaste.listConversions(result.conversions),
          }),
          {
            type: "success",
            timeout: 6000,
          },
        );
      } catch (err) {
        console.warn(PREFIX, "paste conversion failed", err);
      }
    });
  }

  // ── Nodes ──────────────────────────────────────────────────

  function queryNodes() {
    const out = [];
    RED.nodes.eachNode(function (n) {
      if (n.type === "fromcubes-db-query") out.push(n);
    });
    return out;
  }

  function flowOf(id) {
    return RED.nodes.workspace(id) || RED.nodes.subflow(id) || null;
  }

  function connections() {
    const out = [];
    RED.nodes.eachConfig(function (c) {
      if (c.type === "fromcubes-db-connection") out.push(c);
    });
    out.sort(function (a, b) {
      return label(a).localeCompare(label(b));
    });
    return out;
  }

  function label(conn) {
    const def = RED.nodes.getType("fromcubes-db-connection");
    try {
      return def && def.label ? def.label.call(conn) : conn.name || conn.id;
    } catch (err) {
      return conn.name || conn.id;
    }
  }

  function collect() {
    queries = M.collectQueries(
      queryNodes(),
      flowOf,
      function (id) {
        return RED.nodes.node(id);
      },
      modelTexts(),
    );
  }

  function productOf(entry) {
    const conn = entry && entry.connection ? RED.nodes.node(entry.connection) : null;
    return conn && conn.dialect ? conn.dialect : "";
  }

  // ── Entries: what is being edited, per node ────────────────

  function entryOfModel(model) {
    if (!model) return null;
    for (const id in entries) if (entries[id].model === model) return entries[id];
    return null;
  }

  function modelGone(entry) {
    return !entry.model || (entry.model.isDisposed && entry.model.isDisposed());
  }

  function ensureModel(entry) {
    if (!monacoReady) return;
    if (modelGone(entry)) {
      // Node-RED disposes every Monaco model when any of its own dialogs
      // closes; the text lives in the entry too, so nothing is lost.
      const uri = monaco.Uri.parse("file:///fcdb-sql-" + entry.id + ".sql");
      const stale = monaco.editor.getModel(uri);
      if (stale) stale.dispose();
      entry.model = monaco.editor.createModel(entry.sql, "sql", uri);
      entry.model.onDidChangeContent(function () {
        entry.sql = entry.model.getValue();
        scheduleFlush(entry.id);
        schedulePreview();
      });
    }
    if (!entry.sampleModel || (entry.sampleModel.isDisposed && entry.sampleModel.isDisposed())) {
      const uri = monaco.Uri.parse("file:///fcdb-sample-" + entry.id + ".json");
      const stale = monaco.editor.getModel(uri);
      if (stale) stale.dispose();
      entry.sampleModel = monaco.editor.createModel(entry.sample, "json", uri);
      entry.sampleModel.onDidChangeContent(function () {
        setSample(entry, entry.sampleModel.getValue(), true);
      });
    }
  }

  function ensureEntry(id) {
    const node = RED.nodes.node(id);
    if (!node) return null;
    let entry = entries[id];
    if (!entry) {
      entry = entries[id] = {
        id: id,
        sql: node.sql || "",
        params: M.normalizeParams(node.params),
        connection: node.connection || "",
        sample: typeof samples[id] === "string" ? samples[id] : DEFAULT_SAMPLE,
        sampleMsg: {},
        sampleError: "",
        synced: null,
        preview: null,
        viewState: null,
      };
      entry.synced = { sql: entry.sql, params: M.normalizeParams(entry.params), connection: entry.connection };
      parseSample(entry);
    }
    ensureModel(entry);
    return entry;
  }

  function parseSample(entry) {
    try {
      const v = entry.sample.trim() === "" ? {} : JSON.parse(entry.sample);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(tr("editor.sample.notObject"));
      entry.sampleMsg = v;
      entry.sampleError = "";
    } catch (err) {
      entry.sampleError = err.message;
    }
  }

  function setSample(entry, text, fromModel) {
    entry.sample = text;
    samples[entry.id] = text;
    saveJson(SAMPLES_KEY, samples);
    parseSample(entry);
    if (!fromModel && entry.sampleModel && !entry.sampleModel.isDisposed() && entry.sampleModel.getValue() !== text) {
      entry.sampleModel.setValue(text);
    }
    if (entry.id === activeId) {
      renderSampleStatus();
      renderFields();
      schedulePreview();
    }
  }

  function isDirty(entry) {
    const node = RED.nodes.node(entry.id);
    if (!node) return false;
    return (
      (node.sql || "") !== entry.sql ||
      (node.connection || "") !== entry.connection ||
      !M.sameParams(node.params, entry.params)
    );
  }

  // ── Write-back: onto the node, with an undo entry ──────────

  function flush(id) {
    const entry = entries[id];
    clearTimeout(flushTimers[id]);
    delete flushTimers[id];
    if (!entry) return false;
    const node = RED.nodes.node(id);
    if (!node) return false;

    const changes = {};
    if ((node.sql || "") !== entry.sql) changes.sql = node.sql;
    if (!M.sameParams(node.params, entry.params)) changes.params = node.params;
    if ((node.connection || "") !== entry.connection) changes.connection = node.connection;
    entry.synced = { sql: entry.sql, params: M.normalizeParams(entry.params), connection: entry.connection };
    if (!Object.keys(changes).length) return false;

    const wasDirty = RED.nodes.dirty();
    const wasChanged = node.changed;
    if ("sql" in changes) node.sql = entry.sql;
    if ("params" in changes) node.params = M.paramsForSave(entry.params, node.params);
    if ("connection" in changes) moveUser(node, changes.connection, entry.connection);
    node.changed = true;
    node.dirty = true;
    RED.nodes.dirty(true);
    try {
      RED.history.push({ t: "edit", node: node, changes: changes, dirty: wasDirty, changed: wasChanged });
    } catch (err) {
      console.warn(PREFIX, "history push failed", err);
    }
    try {
      if (RED.editor && RED.editor.validateNode) RED.editor.validateNode(node);
    } catch (err) {
      /* validation is decoration here */
    }
    selfEmitting = true;
    try {
      RED.events.emit("nodes:change", node);
      if (RED.view && RED.view.redraw) RED.view.redraw();
    } finally {
      selfEmitting = false;
    }
    return true;
  }

  /** A node's config reference, as the dialog would move it: the users lists follow. */
  function moveUser(node, fromId, toId) {
    node.connection = toId;
    const from = fromId ? RED.nodes.node(fromId) : null;
    const to = toId ? RED.nodes.node(toId) : null;
    if (from && Array.isArray(from.users)) {
      const i = from.users.indexOf(node);
      if (i !== -1) from.users.splice(i, 1);
    }
    if (to && Array.isArray(to.users) && to.users.indexOf(node) === -1) to.users.push(node);
  }

  function flushAll() {
    openIds.slice().forEach(flush);
    renderAll();
  }

  function scheduleFlush(id) {
    clearTimeout(flushTimers[id]);
    flushTimers[id] = setTimeout(function () {
      flush(id);
      renderTree();
      renderTabs();
      updateStatus();
    }, FLUSH_DEBOUNCE_MS);
    renderTabs();
  }

  // ── Preview: the server's answer for the active node ───────

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(runPreview, PREVIEW_DEBOUNCE_MS);
  }

  function outputOf(entry) {
    const node = RED.nodes.node(entry.id);
    return node && node.output ? node.output : "rows";
  }

  function setNamesOf(entry) {
    const node = RED.nodes.node(entry.id);
    return node && typeof node.setNames === "string" ? node.setNames : "";
  }

  function runPreview() {
    const entry = entries[activeId];
    if (!entry) return;
    const product = productOf(entry);
    if (!product) {
      entry.preview = { error: { kind: "connection", message: tr("editor.preview.pickConnection") } };
      renderPreview();
      return;
    }
    const seq = ++previewSeq;
    $.ajax({
      url: "fromcubes-db/sql/preview",
      method: "POST",
      contentType: "application/json",
      data: JSON.stringify({
        product: product,
        sql: entry.sql,
        params: entry.params,
        msg: entry.sampleMsg,
        // Not edited here — set in the node's dialog — but shown beside the
        // statement, so they come from the node as it stands.
        output: outputOf(entry),
        setNames: setNamesOf(entry),
      }),
    })
      .done(function (answer) {
        if (seq !== previewSeq) return; // an older answer, overtaken
        entry.preview = answer;
        if (entry.id === activeId) renderPreview();
      })
      .fail(function (xhr) {
        if (seq !== previewSeq) return;
        entry.preview = {
          error: { kind: "server", message: tr("editor.preview.unavailable", { status: xhr.status }) },
        };
        if (entry.id === activeId) renderPreview();
      });
  }

  // ── Monaco ─────────────────────────────────────────────────

  /**
   * Monaco from this package (fromcubes-db/<version>/vs), unless the page
   * already has one — Node-RED's own, or the React Editor's: one Monaco per
   * page, whoever loaded it.
   */
  function loadMonaco(cb) {
    if (window.monaco && window.monaco.editor) {
      cb();
      return;
    }
    // Another loader is already on its way (the React Editor's): wait for it
    // rather than start a second AMD loader beside it.
    if (window.require && window.require.config && document.querySelector('script[src$="vs/loader.js"]')) {
      let waited = 0;
      const tick = function () {
        if (window.monaco && window.monaco.editor) return cb();
        waited += 100;
        if (waited > 15000) return cb(true);
        setTimeout(tick, 100);
      };
      tick();
      return;
    }
    const s = document.createElement("script");
    s.src = ASSET_BASE + "vs/loader.js";
    s.onload = function () {
      window.require.config({ paths: { vs: ASSET_BASE + "vs" } });
      window.require(
        ["vs/editor/editor.main"],
        function () {
          cb();
        },
        function () {
          cb(true);
        },
      );
    };
    s.onerror = function () {
      cb(true);
    };
    document.head.appendChild(s);
  }

  const EDITOR_OPTS = {
    theme: "vs-dark",
    minimap: { enabled: false },
    fontSize: 13,
    fontFamily: "'Cascadia Code','Fira Code',Consolas,monospace",
    scrollBeyondLastLine: false,
    automaticLayout: true,
    tabSize: 2,
    padding: { top: 8, bottom: 8 },
  };

  function ensureMonaco(done) {
    if (monacoFailed) return done();
    if (monacoReady && editor && editor.getDomNode() && sampleEditor && sampleEditor.getDomNode()) return done();
    monacoReady = false;
    editor = null;
    sampleEditor = null;
    loadMonaco(function (failed) {
      if (failed || !window.monaco) {
        monacoFailed = true;
        console.warn(PREFIX, "Monaco unavailable — falling back to text areas");
        return done();
      }
      monacoHost.empty();
      sampleHost.empty();
      editor = monaco.editor.create(monacoHost[0], Object.assign({ model: null }, EDITOR_OPTS));
      sampleEditor = monaco.editor.create(
        sampleHost[0],
        Object.assign({ model: null }, EDITOR_OPTS, { lineNumbers: "off", folding: true, fontSize: 12 }),
      );
      editor.addAction({
        id: "fcdb-save",
        label: tr("editor.action.save"),
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
        run: save,
      });
      editor.addAction({
        id: "fcdb-filter",
        label: tr("editor.action.filter"),
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP],
        run: function () {
          filterEl.trigger("focus").trigger("select");
        },
      });
      registerCompletion();
      attachPasteConversion(editor, {
        product: function () {
          return productOf(entryOfModel(editor.getModel()));
        },
        paramNames: function () {
          const entry = entryOfModel(editor.getModel());
          return entry
            ? entry.params.map(function (p) {
                return p.name;
              })
            : [];
        },
        addParams: function (names) {
          const entry = entryOfModel(editor.getModel());
          if (!entry) return;
          const fields = M.messageFields(entry.sampleMsg);
          names.forEach(function (name) {
            entry.params.push(M.newParam(name, fields));
          });
          paramsChanged(entry, entry.id === activeId);
        },
      });
      monacoReady = true;
      Object.keys(entries).forEach(function (id) {
        ensureModel(entries[id]);
      });
      done();
    });
  }

  /**
   * `:` offers the node's parameters, then every field of the sample message
   * as a new one — picking a field writes `:name` and binds it to that field.
   */
  function registerCompletion() {
    if (completionRegistered) return;
    completionRegistered = true;
    const bindCommand = editor.addCommand(0, function (_ctx, name, path) {
      const entry = entries[activeId];
      if (entry) addParam(entry, { name: name, type: "msg", value: path, as: "auto", asArgs: "" });
    });
    monaco.languages.registerCompletionItemProvider("sql", {
      triggerCharacters: [":"],
      provideCompletionItems: function (model, position) {
        const entry = entryOfModel(model);
        if (!entry) return { suggestions: [] };
        const line = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
        const m = /(?:^|[^:\w])(:(?:\.\.\.)?)([A-Za-z_]\w*)?$/.exec(line);
        if (!m) return { suggestions: [] };
        const typed = (m[2] || "").length;
        const range = new monaco.Range(
          position.lineNumber,
          position.column - typed,
          position.lineNumber,
          position.column,
        );
        const bound = {};
        const suggestions = entry.params
          .filter(function (p) {
            return p.name;
          })
          .map(function (p) {
            bound[p.name] = true;
            return {
              label: p.name,
              kind: monaco.languages.CompletionItemKind.Variable,
              detail: p.type + (p.value === "" ? "" : " " + p.value) + (p.as && p.as !== "auto" ? " · " + p.as : ""),
              insertText: p.name,
              range: range,
              sortText: "0" + p.name,
            };
          });
        M.messageFields(entry.sampleMsg).forEach(function (f) {
          if (f.kind === "object") return;
          const name = M.nameFor(f);
          if (bound[name]) return;
          bound[name] = true;
          suggestions.push({
            label: name,
            kind: monaco.languages.CompletionItemKind.Field,
            detail: tr("editor.complete.bind", { path: f.path, preview: f.preview }),
            insertText: name,
            range: range,
            sortText: "1" + name,
            command: { id: bindCommand, title: "bind", arguments: [name, f.path] },
          });
        });
        return { suggestions: suggestions };
      },
    });
  }

  function applyMarkers(entry) {
    if (!monacoReady || modelGone(entry)) return;
    const p = entry.preview;
    const markers = [];
    if (p && p.placeholders) {
      const byName = {};
      (p.params || []).forEach(function (r) {
        if (r.name) byName[r.name] = r;
      });
      p.placeholders.forEach(function (ph) {
        const start = entry.model.getPositionAt(ph.start);
        const end = entry.model.getPositionAt(ph.end);
        const r = byName[ph.name];
        let severity = null;
        let message = "";
        if (!r) {
          severity = monaco.MarkerSeverity.Warning;
          message = tr("editor.marker.unbound", { name: ph.name });
        } else if (r.status === "error") {
          severity = monaco.MarkerSeverity.Error;
          message = r.message;
        }
        // "missing" (the field is not in the sample) says nothing about the
        // SQL: a sample is optional and often partial, so it gets no marker.
        if (severity === null) return;
        markers.push({
          severity: severity,
          message: message,
          startLineNumber: start.lineNumber,
          startColumn: start.column,
          endLineNumber: end.lineNumber,
          endColumn: end.column,
          source: "fromcubes-db",
        });
      });
    }
    monaco.editor.setModelMarkers(entry.model, "fromcubes-db", markers);
  }

  // ── Parameters ─────────────────────────────────────────────

  function uniqueName(entry, base) {
    const taken = {};
    entry.params.forEach(function (p) {
      taken[p.name] = true;
    });
    if (!taken[base]) return base;
    for (let i = 2; ; i++) if (!taken[base + "_" + i]) return base + "_" + i;
  }

  function addParam(entry, param) {
    entry.params.push(param);
    paramsChanged(entry, true);
  }

  function paramsChanged(entry, structural) {
    scheduleFlush(entry.id);
    if (structural) renderParams();
    schedulePreview();
  }

  /** A field clicked in the list: `:name` at the cursor, bound to that field. */
  function bindField(field) {
    const entry = entries[activeId];
    if (!entry) return;
    let name = M.nameFor(field);
    const existing = entry.params.filter(function (p) {
      return p.name === name;
    })[0];
    if (existing && !(existing.type === "msg" && existing.value === field.path)) name = uniqueName(entry, name);
    if (!existing || existing.name !== name) {
      entry.params.push({ name: name, type: "msg", value: field.path, as: "auto", asArgs: "" });
      paramsChanged(entry, true);
    }
    insertAtCursor(":" + name);
  }

  function insertAtCursor(text) {
    if (editor && monacoReady) {
      const sel = editor.getSelection();
      editor.executeEdits("fcdb", [{ range: sel, text: text, forceMoveMarkers: true }]);
      editor.focus();
    } else if (fallbackEl) {
      const el = fallbackEl[0];
      const at = el.selectionStart || 0;
      el.value = el.value.slice(0, at) + text + el.value.slice(el.selectionEnd || at);
      fallbackEl.trigger("input");
    }
  }

  function loadColumnTypes(product) {
    if (!product) return $.Deferred().resolve([]).promise();
    if (columnTypes[product]) return $.Deferred().resolve(columnTypes[product]).promise();
    return $.getJSON("fromcubes-db/types/" + encodeURIComponent(product)).then(
      function (types) {
        columnTypes[product] = types;
        return types;
      },
      function () {
        columnTypes[product] = [];
        return $.Deferred().resolve([]).promise();
      },
    );
  }

  function fillTypes(select, args, product, selected) {
    select.empty();
    const generic = $("<optgroup/>", { label: tr("category.generic") }).appendTo(select);
    PARAM_TYPES.forEach(function (t) {
      generic.append($("<option/>", { value: t }).text(t));
    });
    loadColumnTypes(product).then(function (types) {
      const groups = {};
      types.forEach(function (t) {
        if (!groups[t.category])
          groups[t.category] = $("<optgroup/>", { label: categoryLabel(t.category) }).appendTo(select);
        let suffix = t.args === "none" ? "" : t.args === "precision" ? "(p,s)" : t.args === "type" ? "(…)" : "(n)";
        if (t.since) suffix += " — " + t.since + "+";
        groups[t.category].append($("<option/>", { value: t.name }).text(t.name + suffix));
      });
      select.val(selected);
      if (select.val() === null) {
        $("<optgroup/>", {
          label: product ? tr("category.notIn", { product: product }) : tr("category.notInThis"),
        })
          .append($("<option/>", { value: selected }).text(selected))
          .appendTo(select);
        select.val(selected);
      }
      const meta = types.filter(function (t) {
        return t.name === selected;
      })[0];
      args.toggle(!!meta && meta.args !== "none");
      args.attr(
        "placeholder",
        meta && meta.args === "precision" ? "p,s" : meta && meta.args === "type" ? "Int32" : "n",
      );
    });
  }

  function sourceOf(type) {
    return SOURCES.filter(function (s) {
      return s.id === (type || "msg");
    })[0];
  }

  function sourceLabel(s) {
    return SOURCE_WORDS.indexOf(s.id) === -1 ? s.label : tr("editor.source." + s.id);
  }

  /** The value cell, shaped by the source: a path after its prefix, a literal, a true/false or a date format. */
  function renderValueInput(entry, p, wrap) {
    const src = sourceOf(p.type) || { value: "text", placeholder: "" };
    wrap.empty().attr("data-kind", src.value);
    if (src.value === "none") {
      $('<span class="fcdb-value-out fcdb-mono"></span>')
        .text("→ msg.output." + (String(p.name || "").trim() || tr("param.name")))
        .attr("title", tr("editor.param.outTitle"))
        .appendTo(wrap);
      return;
    }
    const write = function (v) {
      p.value = v;
      paramsChanged(entry, false);
    };
    if (src.value === "bool" || src.value === "date") {
      const options =
        src.value === "bool"
          ? [
              { id: "true", label: "true" },
              { id: "false", label: "false" },
            ]
          : DATE_FORMATS.map(function (f) {
              return { id: f.id, label: tr(f.label) };
            });
      const sel = $('<select class="fcdb-select"></select>').appendTo(wrap);
      options.forEach(function (o) {
        sel.append($("<option/>", { value: o.id }).text(o.label));
      });
      const current = p.value === undefined || p.value === null ? "" : String(p.value);
      sel.val(src.value === "bool" ? (current === "false" ? "false" : "true") : current);
      if (sel.val() === null) sel.val("");
      sel.on("change", function () {
        write(sel.val());
      });
      return;
    }
    const field = $('<span class="fcdb-value-field"></span>').appendTo(wrap);
    if (src.prefix) $('<span class="fcdb-value-prefix"></span>').text(src.prefix).appendTo(field);
    $('<input type="text" spellcheck="false">')
      .toggleClass("fcdb-mono", src.value !== "text")
      .attr("placeholder", src.hint ? tr("editor.hint." + src.hint) : src.placeholder || "")
      .val(p.value === undefined ? "" : p.value)
      .attr("title", p.value === undefined ? "" : String(p.value))
      .on("input", function () {
        this.title = this.value;
        write(this.value);
      })
      .appendTo(field);
  }

  /** INOUT toggle: the value goes in from its source and also comes back in msg.output. */
  function renderInoutToggle(entry, p, wrap) {
    wrap.empty();
    if (p.type === "out") return;
    const on = p.inout === true;
    $('<button type="button" class="fcdb-inout"><i class="fa fa-exchange"></i></button>')
      .toggleClass("fcdb-inout--on", on)
      .attr("aria-pressed", on ? "true" : "false")
      .attr(
        "title",
        on ? tr("editor.param.inoutOn", { name: p.name || tr("param.name") }) : tr("editor.param.inoutOff"),
      )
      .on("click", function () {
        if (p.inout === true) delete p.inout;
        else p.inout = true;
        renderInoutToggle(entry, p, wrap);
        paramsChanged(entry, false);
      })
      .appendTo(wrap);
  }

  function renderParams() {
    const entry = entries[activeId];
    paramsEl.empty();
    if (!entry) return;
    const product = productOf(entry);
    const rows = M.rowsFor(entry.params, entry.preview);
    const table = $('<div class="fcdb-params"></div>').appendTo(paramsEl);
    if (rows.length) {
      const head = $('<div class="fcdb-param fcdb-param--head"></div>').appendTo(table);
      ["placeholder", "source", "value", "type", ""].forEach(function (t) {
        $("<span></span>")
          .text(t && tr("editor.column." + t))
          .appendTo(head);
      });
    }
    rows.forEach(function (row) {
      const el = $('<div class="fcdb-param"></div>').attr(
        "data-row",
        row.kind + ":" + (row.kind === "param" ? row.index : row.name),
      );
      if (row.kind === "missing") {
        el.addClass("fcdb-param--missing");
        $('<span class="fcdb-param-name"></span>')
          .text(":" + row.name)
          .appendTo(el);
        $('<span class="fcdb-param-hint"></span>').text(tr("editor.param.noValue")).appendTo(el);
        $('<button type="button" class="red-ui-button red-ui-button-small"><i class="fa fa-link"></i> </button>')
          .append(document.createTextNode(tr("editor.param.bind")))
          .attr(
            "title",
            tr("editor.param.bindTitle", {
              name: row.name,
              path: M.suggestPath(row.name, M.messageFields(entry.sampleMsg)),
            }),
          )
          .on("click", function () {
            addParam(entry, M.newParam(row.name, M.messageFields(entry.sampleMsg)));
          })
          .appendTo(el);
        el.appendTo(table);
        return;
      }
      const p = entry.params[row.index];
      $('<span class="fcdb-param-colon">:</span>').appendTo(el);
      const name = $('<input type="text" class="fcdb-param-name-input">')
        .attr("placeholder", tr("param.name"))
        .val(p.name)
        .on("input", function () {
          p.name = this.value.trim();
          el.find(".fcdb-value-out").text("→ msg.output." + (p.name || tr("param.name")));
          paramsChanged(entry, false);
        })
        .appendTo(el);
      const sourceWrap = $('<span class="fcdb-param-source"></span>').appendTo(el);
      const valueWrap = $('<span class="fcdb-param-value"></span>').appendTo(el);
      const source = $('<select class="fcdb-select"></select>')
        .attr("title", tr("editor.param.sourceTitle"))
        .appendTo(sourceWrap);
      SOURCES.forEach(function (s) {
        source.append($("<option/>", { value: s.id }).text(sourceLabel(s)));
      });
      if (!sourceOf(p.type)) source.append($("<option/>", { value: p.type }).text(p.type));
      source.val(p.type || "msg");
      const inoutWrap = $('<span class="fcdb-inout-wrap"></span>').appendTo(sourceWrap);
      renderValueInput(entry, p, valueWrap);
      renderInoutToggle(entry, p, inoutWrap);
      source.on("change", function () {
        const prev = sourceOf(p.type);
        const next = sourceOf(source.val());
        p.type = source.val();
        // A value that meant something for the old source rarely does for the new one.
        if (!prev || !next || prev.value !== next.value || next.value === "bool" || next.value === "date") {
          p.value = next ? next.initial : "";
        }
        if (p.type === "out") delete p.inout;
        renderValueInput(entry, p, valueWrap);
        renderInoutToggle(entry, p, inoutWrap);
        paramsChanged(entry, false);
      });
      const typeWrap = $('<span class="fcdb-param-type"></span>').appendTo(el);
      const as = $('<select class="fcdb-select fcdb-param-as"></select>')
        .attr("title", tr("editor.param.typeTitle"))
        .appendTo(typeWrap);
      const args = $('<input type="text" class="fcdb-param-args">')
        .attr("title", tr("editor.param.argsTitle"))
        .val(p.asArgs || "")
        .on("input", function () {
          p.asArgs = this.value.trim();
          paramsChanged(entry, false);
        })
        .appendTo(typeWrap);
      fillTypes(as, args, product, p.as || "auto");
      as.on("change", function () {
        p.as = as.val() || "auto";
        if (p.as === "auto") p.asArgs = "";
        fillTypes(as, args, product, p.as);
        paramsChanged(entry, false);
      });
      $('<span class="fcdb-param-result"></span>').appendTo(el);
      $(
        '<button type="button" class="red-ui-button red-ui-button-small fcdb-param-remove"><i class="fa fa-times"></i></button>',
      )
        .attr("title", tr("editor.param.remove"))
        .on("click", function () {
          entry.params.splice(row.index, 1);
          paramsChanged(entry, true);
        })
        .appendTo(el);
      void name;
      el.appendTo(table);
    });
    $(
      '<button type="button" class="red-ui-button red-ui-button-small fcdb-param-add"><i class="fa fa-plus"></i> </button>',
    )
      .append(document.createTextNode(tr("editor.param.add")))
      .on("click", function () {
        addParam(entry, { name: uniqueName(entry, "param"), type: "msg", value: "payload", as: "auto", asArgs: "" });
      })
      .appendTo(paramsEl);
    renderParamResults();
  }

  /** Status cells only — the inputs keep their focus while the preview updates. */
  function renderParamResults() {
    const entry = entries[activeId];
    if (!entry) return;
    const rows = M.rowsFor(entry.params, entry.preview);
    const missing = rows
      .filter(function (r) {
        return r.kind === "missing";
      })
      .map(function (r) {
        return r.name;
      });
    const shownMissing = paramsEl
      .find(".fcdb-param--missing")
      .map(function () {
        return $(this).attr("data-row").slice("missing:".length);
      })
      .get();
    if (missing.join("\u0000") !== shownMissing.join("\u0000")) {
      // The SQL gained or lost a placeholder: the row set itself changed.
      renderParams();
      return;
    }
    rows.forEach(function (row) {
      if (row.kind !== "param") return;
      const el = paramsEl.find('[data-row="param:' + row.index + '"]');
      const cell = el.find(".fcdb-param-result").empty().removeClass("ok error warn runtime");
      el.toggleClass("fcdb-param--unused", !!row.name && !row.used && !!entry.preview && !entry.preview.error);
      if (row.name && !row.used && entry.preview && !entry.preview.error) {
        cell.addClass("warn").text(tr("editor.param.unused"));
        return;
      }
      if (row.status === "ok") {
        cell.addClass("ok").attr("title", row.value && row.value.text);
        $('<i class="fa fa-check"></i>').appendTo(cell);
        $("<span>")
          .text(" " + describeValue(row.value))
          .appendTo(cell);
      } else if (row.status === "error") {
        cell.addClass("error").attr("title", row.message);
        $('<i class="fa fa-times"></i>').appendTo(cell);
        $("<span>")
          .text(" " + row.message.replace(/^Parameter :\S+ — /, ""))
          .appendTo(cell);
      } else if (row.status === "runtime") {
        cell.addClass("runtime").attr("title", row.message);
        $('<i class="fa fa-clock-o"></i>').appendTo(cell);
        $("<span>")
          .text(" " + row.message)
          .appendTo(cell);
      }
      // "missing" — the field is not in the sample — shows nothing: the sample
      // is optional test data, not the message the flow will send. The running
      // node still refuses a message without it ("Missing value").
    });
  }

  function describeValue(v) {
    if (!v) return "";
    if (v.kind === "null") return "NULL";
    if (v.kind === "undefined") return "undefined";
    if (v.kind === "out") return v.text + (v.as ? "  · " + v.as : "");
    const text = v.kind === "string" ? JSON.stringify(v.text) : v.text;
    return (
      (text.length > 60 ? text.slice(0, 60) + "…" : text) +
      (v.as ? "  · " + v.as : "") +
      (v.inout ? "  ⇄ " + tr("editor.param.readBack") : "")
    );
  }

  // ── Rendering ──────────────────────────────────────────────

  function renderTree() {
    if (!treeEl) return;
    treeEl.empty();
    const labels = productLabels();
    const groups = M.groupQueries(queries, {
      groupBy: settings.groupBy,
      filter: filterText,
      productLabels: labels,
      texts: modelTexts(),
    });
    if (!groups.length) {
      $('<div class="fcdb-empty"></div>')
        .text(tr(queries.length ? "editor.tree.noMatch" : "editor.tree.empty"))
        .appendTo(treeEl);
      return;
    }
    const groupIcon = { flow: "fa-sitemap", product: "fa-server", connection: "fa-plug" };
    groups.forEach(function (g) {
      if (g.kind !== "none") {
        const head = $('<div class="fcdb-row fcdb-row--flow"></div>').appendTo(treeEl);
        $('<i class="fa fcdb-icon"></i>').addClass(groupIcon[g.kind]).appendTo(head);
        // The " #<id prefix>" of a disambiguated label is an id: shown as typed, not upper-cased.
        const cut = / #[^ ]+$/.exec(g.label);
        const name = $('<span class="fcdb-name"></span>')
          .text(cut ? g.label.slice(0, cut.index) : g.label)
          .attr("title", g.label)
          .appendTo(head);
        if (cut) $('<span class="fcdb-group-id"></span>').text(cut[0]).appendTo(name);
        if (g.disabled) head.addClass("fcdb-off").attr("title", tr("editor.tree.flowDisabled"));
      }
      g.items.forEach(function (q) {
        const row = $('<div class="fcdb-row fcdb-row--query"></div>')
          .toggleClass("fcdb-row--flat", g.kind === "none")
          .attr("data-id", q.id)
          .attr(
            "title",
            [
              q.flowLabel,
              q.connectionLabel || tr("editor.tree.noConnectionDetail"),
              q.product ? labels[q.product] || q.product : "",
            ]
              .filter(Boolean)
              .join(" · "),
          )
          .appendTo(treeEl);
        if (q.id === activeId) row.addClass("fcdb-active");
        $('<i class="fa fa-database fcdb-icon"></i>').appendTo(row);
        $('<span class="fcdb-name"></span>').text(q.label).appendTo(row);
        $('<span class="fcdb-conn"></span>')
          .text(M.detailFor(q, settings.groupBy, labels, modelTexts()))
          .appendTo(row);
        const node = RED.nodes.node(q.id);
        const entry = entries[q.id];
        if ((entry && isDirty(entry)) || (node && node.changed)) {
          $('<span class="fcdb-mark fcdb-mark--dirty">●</span>').attr("title", tr("editor.tree.dirty")).appendTo(row);
        }
        if (entry && entry.preview && previewHasProblem(entry.preview)) {
          $('<span class="fcdb-mark fcdb-mark--error">●</span>').attr("title", tr("editor.tree.problem")).appendTo(row);
        }
        if (q.disabled) {
          row
            .addClass("fcdb-off")
            .attr("title", tr(q.disabled === "node" ? "editor.tree.nodeDisabled" : "editor.tree.itsFlowDisabled"));
        }
        row.on("click", function () {
          openQuery(q.id);
        });
        row.on("contextmenu", function (ev) {
          ev.preventDefault();
          close();
          if (RED.view && RED.view.reveal) RED.view.reveal(q.id);
        });
      });
    });
  }

  function previewHasProblem(p) {
    if (p.error) return p.error.kind === "sql";
    if (p.statement) return true;
    if (p.resultSets && (!p.resultSets.supported || p.resultSets.problems.length)) return true;
    return (
      (p.missing && p.missing.length > 0) ||
      (p.params || []).some(function (r) {
        return r.status === "error" && r.used;
      })
    );
  }

  function renderTabs() {
    if (!tabsEl) return;
    tabsEl.empty();
    openIds.forEach(function (id) {
      const node = RED.nodes.node(id);
      const entry = entries[id];
      const tab = $('<div class="fcdb-tab"></div>')
        .toggleClass("fcdb-active", id === activeId)
        .appendTo(tabsEl);
      $('<i class="fa fa-database"></i>').appendTo(tab);
      $("<span>")
        .text(node ? node.name || "db query" : tr("editor.tab.deleted"))
        .appendTo(tab);
      if (entry && isDirty(entry)) $('<span class="fcdb-mark fcdb-mark--dirty">●</span>').appendTo(tab);
      $('<span class="fcdb-tab-close">×</span>')
        .attr("title", tr("editor.tab.close"))
        .on("click", function (ev) {
          ev.stopPropagation();
          closeTab(id);
        })
        .appendTo(tab);
      tab.on("click", function () {
        setActive(id);
      });
    });
  }

  function renderConnection() {
    const entry = entries[activeId];
    connSelect.empty();
    $("<option/>", { value: "" }).text(tr("editor.connection.pick")).appendTo(connSelect);
    connections().forEach(function (c) {
      $("<option/>", { value: c.id }).text(label(c)).appendTo(connSelect);
    });
    connSelect.val(entry ? entry.connection : "");
  }

  function renderSampleStatus() {
    const entry = entries[activeId];
    sampleStatus.removeClass("error").text("");
    if (!entry) return;
    if (entry.sampleError)
      sampleStatus.addClass("error").text(tr("editor.sample.notJson", { error: entry.sampleError }));
  }

  function renderFields() {
    const entry = entries[activeId];
    fieldsEl.empty();
    if (!entry) return;
    const fields = M.messageFields(entry.sampleMsg);
    if (!fields.length) {
      $('<div class="fcdb-empty"></div>').text(tr("editor.fields.empty")).appendTo(fieldsEl);
      return;
    }
    fields.forEach(function (f) {
      const row = $('<div class="fcdb-field"></div>')
        .css("padding-left", 6 + f.depth * 12 + "px")
        .attr(
          "title",
          f.kind === "object" ? "msg." + f.path : tr("editor.fields.clickTitle", { name: M.nameFor(f), path: f.path }),
        )
        .appendTo(fieldsEl);
      $('<span class="fcdb-field-key"></span>').text(f.key).appendTo(row);
      $('<span class="fcdb-field-preview"></span>').text(f.preview).appendTo(row);
      if (f.kind === "object") row.addClass("fcdb-field--branch");
      else
        row.on("click", function () {
          bindField(f);
        });
    });
  }

  function renderReceives() {
    const entry = entries[activeId];
    receivesEl.empty();
    if (!entry || !entry.preview) return;
    const p = entry.preview;
    if (p.error) {
      $('<div class="fcdb-problem"></div>').text(p.error.message).appendTo(receivesEl);
      return;
    }
    const c = p.compiled || {};
    if (c.error) {
      $('<div class="fcdb-problem"></div>').text(c.error).appendTo(receivesEl);
      return;
    }
    // A statement this database cannot honour: the node refuses it at deploy.
    if (p.statement) $('<div class="fcdb-problem"></div>').text(p.statement.message).appendTo(receivesEl);
    $('<div class="fcdb-cap"></div>').text(tr("editor.receives.statement")).appendTo(receivesEl);
    $('<pre class="fcdb-sql"></pre>').text(c.text).appendTo(receivesEl);
    $('<div class="fcdb-cap"></div>')
      .text(tr(c.binding === "named" ? "editor.receives.valuesNamed" : "editor.receives.valuesOrdered"))
      .appendTo(receivesEl);
    const list = $('<div class="fcdb-values"></div>').appendTo(receivesEl);
    const vals = c.values || {};
    const keys = Array.isArray(vals)
      ? vals.map(function (_v, i) {
          return i;
        })
      : Object.keys(vals);
    if (!keys.length) $('<div class="fcdb-empty"></div>').text(tr("editor.receives.noValues")).appendTo(list);
    keys.forEach(function (k) {
      const row = $('<div class="fcdb-value"></div>').appendTo(list);
      $('<span class="fcdb-value-key"></span>')
        .text(Array.isArray(vals) ? "#" + (k + 1) : k)
        .appendTo(row);
      $('<span class="fcdb-value-text"></span>').text(describeValue(vals[k])).appendTo(row);
    });
    renderResultSets(p.resultSets);
  }

  /**
   * The node's "result sets" names. The preview runs nothing, so how many sets
   * the procedure returns is unknown here — only what the names say.
   */
  function renderResultSets(rs) {
    if (!rs) return;
    $('<div class="fcdb-cap"></div>').text(tr("editor.sets.title")).appendTo(receivesEl);
    if (!rs.supported) {
      $('<div class="fcdb-problem"></div>').text(rs.reason).appendTo(receivesEl);
      return;
    }
    rs.problems.forEach(function (problem) {
      $('<div class="fcdb-problem"></div>').text(problem).appendTo(receivesEl);
    });
    const list = $('<div class="fcdb-values"></div>').appendTo(receivesEl);
    if (!rs.names.length) {
      $('<div class="fcdb-empty"></div>').text(tr("editor.sets.noNames")).appendTo(list);
      return;
    }
    rs.names.forEach(function (name, i) {
      const row = $('<div class="fcdb-value"></div>').appendTo(list);
      $('<span class="fcdb-value-key"></span>')
        .text("#" + (i + 1))
        .appendTo(row);
      $('<span class="fcdb-value-text"></span>')
        .text(name === "" ? tr("editor.sets.emptyName") : "msg.payload." + name)
        .appendTo(row);
    });
    $('<div class="fcdb-empty"></div>')
      .text(tr(rs.names.length === 1 ? "editor.sets.exactlyOne" : "editor.sets.exactly", { total: rs.names.length }))
      .appendTo(list);
  }

  function renderPreview() {
    const entry = entries[activeId];
    if (!entry) return;
    renderParamResults();
    renderReceives();
    applyMarkers(entry);
    renderTree();
    updateStatus();
  }

  function updateStatus() {
    if (!statusEl) return;
    const entry = entries[activeId];
    const node = entry ? RED.nodes.node(entry.id) : null;
    const flow = node ? flowOf(node.z) : null;
    statusEl.text(node ? (flow ? (flow.label || flow.name) + " / " : "") + (node.name || "db query") : "");
    // Deploy is Node-RED's, not this editor's: say there is something to deploy.
    const pending = RED.nodes.dirty();
    statusEl.toggleClass("fcdb-status--pending", pending);
    if (pending)
      $('<span class="fcdb-status-note"></span>')
        .text(" · " + tr("editor.status.pending"))
        .appendTo(statusEl);
  }

  function renderPanelTab() {
    panelEl.find(".fcdb-panel-tab").each(function () {
      $(this).toggleClass("fcdb-active", $(this).attr("data-tab") === settings.panelTab);
    });
    panelEl.find(".fcdb-panel-input").toggle(settings.panelTab === "input");
    panelEl.find(".fcdb-panel-receives").toggle(settings.panelTab === "receives");
    if (sampleEditor) sampleEditor.layout();
  }

  function renderAll() {
    renderTree();
    renderTabs();
    updateStatus();
    const has = !!entries[activeId];
    placeholderEl.toggle(!has);
    panelEl.toggle(has);
    if (monacoFailed) {
      monacoHost.hide();
      fallbackEl.toggle(has);
      sampleHost.hide();
      sampleFallback.show();
    } else {
      monacoHost.toggle(has);
      fallbackEl.hide();
    }
  }

  // ── Opening, switching, closing ────────────────────────────

  function openQuery(id) {
    if (!ensureEntry(id)) return;
    if (openIds.indexOf(id) === -1) openIds.push(id);
    setActive(id);
  }

  function setActive(id) {
    const prev = entries[activeId];
    if (prev && editor && !modelGone(prev)) prev.viewState = editor.saveViewState();
    activeId = id;
    const entry = ensureEntry(id);
    if (!entry) return;
    stopCapture();
    if (monacoReady) {
      editor.setModel(entry.model);
      if (entry.viewState) editor.restoreViewState(entry.viewState);
      sampleEditor.setModel(entry.sampleModel);
      editor.focus();
    } else {
      fallbackEl.val(entry.sql);
      sampleFallback.val(entry.sample);
    }
    renderConnection();
    renderSampleStatus();
    renderFields();
    renderParams();
    renderReceives();
    renderAll();
    runPreview();
  }

  function closeTab(id) {
    flush(id);
    const i = openIds.indexOf(id);
    if (i !== -1) openIds.splice(i, 1);
    if (activeId === id) {
      activeId = null;
      const next = openIds[Math.min(i, openIds.length - 1)];
      if (next) setActive(next);
      else {
        if (editor) editor.setModel(null);
        if (sampleEditor) sampleEditor.setModel(null);
      }
    }
    renderAll();
  }

  function trayOpen() {
    return $("#red-ui-tray").length > 0 || $(".red-ui-tray").length > 0;
  }

  /**
   * Writes every open query onto its node now, without closing — what the
   * debounce would do a moment later. Deploying stays Node-RED's: the user
   * edits first and deploys when they choose.
   */
  function save() {
    flushAll();
  }

  function open(id) {
    if (trayOpen()) {
      RED.notify(tr("editor.notify.closeDialog"), "warning");
      return;
    }
    buildOverlay();
    collect();
    // Cancel undoes back to here: every edit this session pushed lies above it.
    sessionDepth = historyDepth();
    overlay.removeAttr("hidden");
    $(document.body).addClass("fcdb-sql-open");
    $(document).on("keydown.fcdb-sql", onKeyDown);
    ensureMonaco(function () {
      if (id) openQuery(id);
      else openDefault();
      renderAll();
      if (editor) editor.layout();
      if (sampleEditor) sampleEditor.layout();
    });
  }

  /** The canvas tab you are on is the best guess; keep your place if it is there. */
  function openDefault() {
    if (activeId && entries[activeId] && RED.nodes.node(activeId)) {
      setActive(activeId);
      return;
    }
    const flowId = RED.workspaces && RED.workspaces.active ? RED.workspaces.active() : null;
    const pick =
      queries.filter(function (q) {
        return q.flowId === flowId;
      })[0] ||
      queries.filter(function (q) {
        return !q.disabled;
      })[0] ||
      queries[0];
    if (pick) openQuery(pick.id);
  }

  /** From a node's edit dialog: save and close it (its oneditsave owns the same fields), then open. */
  function openNode(id) {
    if (trayOpen()) $("#node-dialog-ok").trigger("click");
    let waited = 0;
    const tick = function () {
      if (!trayOpen()) return open(id);
      waited += 100;
      if (waited > 3000) return RED.notify(tr("editor.notify.closeDialog"), "warning");
      setTimeout(tick, 100);
    };
    setTimeout(tick, 100);
  }

  function close() {
    if (!overlay) return;
    flushAll();
    hide();
  }

  function historyDepth() {
    try {
      return RED.history && RED.history.depth ? RED.history.depth() : 0;
    } catch (err) {
      return 0;
    }
  }

  /**
   * Cancel, as in a node's edit dialog: the nodes go back to how they were
   * when the editor opened. Typing not yet written onto a node is dropped;
   * what was written is undone through Node-RED's own history — the entries
   * this session pushed, newest first — so the users lists, node.changed and
   * the Deploy button come back exactly as Ctrl+Z would bring them (and
   * Ctrl+Shift+Z can still redo them). While the overlay is open nothing
   * else can push to the history: the canvas and the dialogs are behind it.
   */
  function cancel() {
    if (!overlay) return;
    Object.keys(flushTimers).forEach(function (id) {
      clearTimeout(flushTimers[id]);
      delete flushTimers[id];
    });
    try {
      while (historyDepth() > sessionDepth) RED.history.pop();
    } catch (err) {
      console.warn(PREFIX, "undo failed", err);
    }
    clearTimeout(resyncTimer);
    collect();
    openIds.slice().forEach(function (id) {
      const node = RED.nodes.node(id);
      if (!node || !entries[id]) return;
      takeNode(id, {
        sql: node.sql || "",
        params: M.normalizeParams(node.params),
        connection: node.connection || "",
      });
    });
    renderAll();
    hide();
  }

  function hide() {
    const entry = entries[activeId];
    if (entry && editor && !modelGone(entry)) entry.viewState = editor.saveViewState();
    stopCapture();
    overlay.attr("hidden", true);
    $(document.body).removeClass("fcdb-sql-open");
    $(document).off("keydown.fcdb-sql");
  }

  function onKeyDown(ev) {
    if (ev.key === "Escape") {
      // Esc inside a typedInput menu or Monaco's suggest list closes that, not the editor.
      if ($(".red-ui-typedInput-options:visible").length) return;
      if ($(ev.target).closest(".monaco-editor").length && $(".suggest-widget.visible").length) return;
      if (settingsPanel && settingsPanel.is(":visible")) {
        ev.preventDefault();
        toggleSettingsPanel(false);
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && (ev.key === "s" || ev.key === "S")) {
      ev.preventDefault();
      if (monacoHost && $.contains(monacoHost[0], ev.target)) return; // Monaco's own action
      save();
    }
  }

  // ── Capture: the next message the deployed node receives ───

  function startCapture() {
    const entry = entries[activeId];
    if (!entry) return;
    const id = entry.id;
    $.ajax({ url: "fromcubes-db/sql/capture/" + encodeURIComponent(id), method: "POST" })
      .done(function () {
        captureBtn
          .addClass("fcdb-waiting")
          .html('<i class="fa fa-circle-o-notch fa-spin"></i> ')
          .append(document.createTextNode(tr("editor.capture.waiting")));
        sampleStatus.removeClass("error").text(tr("editor.capture.prompt"));
        const poll = function () {
          $.getJSON("fromcubes-db/sql/capture/" + encodeURIComponent(id)).done(function (got) {
            if (activeId !== id) return;
            if (got.msg) {
              stopCapture(true);
              setSample(entries[id], JSON.stringify(got.msg, null, 2) + "\n");
              sampleStatus.text(tr("editor.capture.done", { time: new Date(got.at).toLocaleTimeString() }));
              return;
            }
            if (got.error) {
              stopCapture(true);
              sampleStatus.addClass("error").text(tr("editor.capture.error", { error: got.error }));
              return;
            }
            if (!got.waiting) {
              stopCapture(true);
              sampleStatus.text(tr("editor.capture.timeout"));
              return;
            }
            captureTimer = setTimeout(poll, CAPTURE_POLL_MS);
          });
        };
        captureTimer = setTimeout(poll, CAPTURE_POLL_MS);
      })
      .fail(function (xhr) {
        RED.notify(
          xhr.status === 404 ? tr("editor.capture.notDeployed") : tr("editor.capture.failed", { status: xhr.status }),
          "warning",
        );
      });
  }

  function stopCapture(arrived) {
    if (captureTimer === null && !(captureBtn && captureBtn.hasClass("fcdb-waiting"))) return;
    clearTimeout(captureTimer);
    captureTimer = null;
    if (captureBtn) {
      captureBtn
        .removeClass("fcdb-waiting")
        .html('<i class="fa fa-download"></i> ')
        .append(document.createTextNode(tr("editor.capture.button")));
    }
    if (!arrived) {
      openIds.forEach(function (id) {
        $.ajax({ url: "fromcubes-db/sql/capture/" + encodeURIComponent(id), method: "DELETE" });
      });
    }
  }

  // ── Overlay ────────────────────────────────────────────────

  function buildOverlay() {
    if (overlay) return;
    overlay = $('<div id="fcdb-sql-overlay" hidden></div>');

    const header = $('<div class="fcdb-header"></div>').appendTo(overlay);
    const brand = $('<div class="fcdb-brand"></div>').appendTo(header);
    $('<img class="fcdb-mark-logo" alt="fromcubes">')
      .attr("src", ASSET_BASE + "editor/mark.svg")
      .appendTo(brand);
    const brandText = $('<span class="fcdb-brand-text"></span>').appendTo(brand);
    $('<span class="fcdb-brand-name">fromcubes-</span>').appendTo(brandText);
    $('<span class="fcdb-brand-accent">db</span>').appendTo(brandText);
    statusEl = $('<div class="fcdb-status"></div>').appendTo(header);
    $('<div class="fcdb-spacer"></div>').appendTo(header);
    // Cancel and Done, as in a node's edit dialog: Done keeps the edits on the
    // nodes, Cancel puts the nodes back as they were when the editor opened.
    // Neither deploys — that stays Node-RED's own button.
    $('<button type="button" class="red-ui-button red-ui-button-small fcdb-cancel"></button>')
      .text(tr("editor.button.cancel"))
      .attr("title", tr("editor.button.cancelTitle"))
      .on("click", function (ev) {
        ev.preventDefault();
        cancel();
      })
      .appendTo(header);
    $(
      '<button type="button" class="red-ui-button red-ui-button-small primary fcdb-done">' +
        '<i class="fa fa-check"></i> <span class="fcdb-done-label"></span> <span class="fcdb-kbd">Esc</span></button>',
    )
      .find(".fcdb-done-label")
      .text(tr("editor.button.done"))
      .end()
      .attr("title", tr("editor.button.doneTitle"))
      .on("click", function (ev) {
        ev.preventDefault();
        close();
      })
      .appendTo(header);

    const body = $('<div class="fcdb-body"></div>').appendTo(overlay);
    const treePane = $('<div class="fcdb-tree-pane"></div>')
      .css("width", settings.treeWidth + "px")
      .appendTo(body);
    const filterRow = $('<div class="fcdb-filter-row"></div>').appendTo(treePane);
    filterEl = $('<input type="text" class="fcdb-filter">')
      .attr("placeholder", tr("editor.filter.placeholder"))
      .attr("title", tr("editor.filter.title"))
      .on("input", function () {
        filterText = this.value;
        renderTree();
      })
      .appendTo(filterRow);
    gearEl = $('<button type="button" class="fcdb-gear" aria-haspopup="true"><i class="fa fa-cog"></i></button>')
      .attr({ title: tr("editor.settings.title"), "aria-label": tr("editor.settings.title") })
      .on("click", function (ev) {
        ev.stopPropagation();
        toggleSettingsPanel();
      })
      .appendTo(filterRow);
    settingsPanel = buildSettingsPanel().appendTo(treePane);
    // Any click outside closes it — the panel is a menu, not a mode.
    overlay.on("mousedown.fcdb-settings", function (ev) {
      if (!settingsPanel.is(":visible")) return;
      if ($(ev.target).closest(".fcdb-settings, .fcdb-gear").length) return;
      toggleSettingsPanel(false);
    });
    treeEl = $('<div class="fcdb-tree"></div>').appendTo(treePane);

    dragSplitter(
      $('<div class="fcdb-vsplit"></div>').appendTo(body),
      "x",
      function (start, delta) {
        settings.treeWidth = Math.max(150, start.tree + delta);
        treePane.css("width", settings.treeWidth + "px");
      },
      function () {
        return { tree: treePane.width() };
      },
    );

    const main = $('<div class="fcdb-main"></div>').appendTo(body);
    tabsEl = $('<div class="fcdb-tabs"></div>').appendTo(main);
    placeholderEl = $('<div class="fcdb-placeholder"></div>').html(tr("editor.placeholder")).appendTo(main);
    monacoHost = $('<div class="fcdb-monaco"></div>').hide().appendTo(main);
    fallbackEl = $('<textarea class="fcdb-fallback" spellcheck="false"></textarea>')
      .hide()
      .on("input", function () {
        const entry = entries[activeId];
        if (!entry) return;
        entry.sql = this.value;
        scheduleFlush(entry.id);
        schedulePreview();
      })
      .appendTo(main);

    const hsplit = $('<div class="fcdb-hsplit"></div>').appendTo(main);
    panelEl = $('<div class="fcdb-panel"></div>')
      .css("height", settings.panelHeight + "px")
      .hide()
      .appendTo(main);
    dragSplitter(
      hsplit,
      "y",
      function (start, delta) {
        settings.panelHeight = Math.max(120, Math.min(main.height() - 120, start.panel - delta));
        panelEl.css("height", settings.panelHeight + "px");
      },
      function () {
        return { panel: panelEl.height() };
      },
    );

    const panelTabs = $('<div class="fcdb-panel-tabs"></div>').appendTo(panelEl);
    [
      ["input", "fa-sign-in", tr("editor.panel.input")],
      ["receives", "fa-database", tr("editor.panel.receives")],
    ].forEach(function (t) {
      $('<div class="fcdb-panel-tab"></div>')
        .attr("data-tab", t[0])
        .html('<i class="fa ' + t[1] + '"></i> ')
        .append($("<span>").text(t[2]))
        .on("click", function () {
          settings.panelTab = t[0];
          saveJson(SETTINGS_KEY, settings);
          renderPanelTab();
        })
        .appendTo(panelTabs);
    });

    const input = $('<div class="fcdb-panel-input"></div>').appendTo(panelEl);
    const msgCol = $('<div class="fcdb-col fcdb-col--msg"></div>').appendTo(input);
    const msgHead = $('<div class="fcdb-col-head"></div>').appendTo(msgCol);
    $("<span>").text(tr("editor.panel.sample")).appendTo(msgHead);
    captureBtn = $(
      '<button type="button" class="red-ui-button red-ui-button-small"><i class="fa fa-download"></i> </button>',
    )
      .append(document.createTextNode(tr("editor.capture.button")))
      .attr("title", tr("editor.capture.title"))
      .on("click", function () {
        if (captureBtn.hasClass("fcdb-waiting")) stopCapture();
        else startCapture();
      })
      .appendTo(msgHead);
    sampleHost = $('<div class="fcdb-sample"></div>').appendTo(msgCol);
    sampleFallback = $('<textarea class="fcdb-sample-fallback" spellcheck="false"></textarea>')
      .hide()
      .on("input", function () {
        const entry = entries[activeId];
        if (entry) setSample(entry, this.value, true);
      })
      .appendTo(msgCol);
    sampleStatus = $('<div class="fcdb-sample-status"></div>').appendTo(msgCol);

    const fieldCol = $('<div class="fcdb-col fcdb-col--fields"></div>').appendTo(input);
    $('<div class="fcdb-col-head"></div>')
      .append($("<span>").text(tr("editor.panel.fields")))
      .appendTo(fieldCol);
    fieldsEl = $('<div class="fcdb-fields"></div>').appendTo(fieldCol);

    const paramCol = $('<div class="fcdb-col fcdb-col--params"></div>').appendTo(input);
    const paramHead = $('<div class="fcdb-col-head"></div>').appendTo(paramCol);
    $("<span>").text(tr("editor.panel.connection")).appendTo(paramHead);
    connSelect = $('<select class="fcdb-conn-select"></select>')
      .on("change", function () {
        const entry = entries[activeId];
        if (!entry) return;
        entry.connection = this.value;
        scheduleFlush(entry.id);
        renderParams();
        schedulePreview();
      })
      .appendTo(paramHead);
    paramsEl = $('<div class="fcdb-params-wrap"></div>').appendTo(paramCol);

    receivesEl = $('<div class="fcdb-panel-receives"></div>').appendTo(panelEl);

    $(document.body).append(overlay);
    renderPanelTab();
  }

  /** The menu under the gear: how the tree groups, and what a paste does. */
  function buildSettingsPanel() {
    const panel = $('<div class="fcdb-settings" role="menu"></div>').hide();
    $('<div class="fcdb-settings-title"></div>').text(tr("editor.settings.groupBy")).appendTo(panel);
    GROUP_OPTIONS.forEach(function (opt) {
      const row = $('<label class="fcdb-settings-row"></label>').attr("title", tr(opt[2]));
      $('<input type="radio" name="fcdb-groupby">')
        .val(opt[0])
        .prop("checked", settings.groupBy === opt[0])
        .on("change", function () {
          settings.groupBy = opt[0];
          saveSettings();
          renderTree();
        })
        .appendTo(row);
      $("<span>").text(tr(opt[1])).appendTo(row);
      row.appendTo(panel);
    });
    $('<div class="fcdb-settings-title"></div>').text(tr("editor.settings.paste")).appendTo(panel);
    const row = $('<label class="fcdb-settings-row"></label>').attr("title", tr("editor.settings.convertTitle"));
    $('<input type="checkbox" class="fcdb-setting-paste">')
      .prop("checked", settings.convertPaste)
      .on("change", function () {
        settings.convertPaste = this.checked;
        saveSettings();
      })
      .appendTo(row);
    $("<span>").text(tr("editor.settings.convert")).appendTo(row);
    row.appendTo(panel);
    return panel;
  }

  function toggleSettingsPanel(show) {
    if (!settingsPanel) return;
    const showing = typeof show === "boolean" ? show : !settingsPanel.is(":visible");
    if (showing) {
      // Another tab of this browser (or the dialog) may have changed them.
      settingsPanel.find('input[name="fcdb-groupby"]').each(function () {
        this.checked = this.value === settings.groupBy;
      });
      settingsPanel.find(".fcdb-setting-paste").prop("checked", pasteEnabled());
    }
    settingsPanel.toggle(showing);
    if (gearEl) gearEl.toggleClass("fcdb-on", showing).attr("aria-expanded", showing ? "true" : "false");
  }

  function dragSplitter(el, axis, onMove, measure) {
    el.on("mousedown", function (ev) {
      ev.preventDefault();
      const origin = axis === "x" ? ev.pageX : ev.pageY;
      const start = measure();
      const move = function (e) {
        onMove(start, (axis === "x" ? e.pageX : e.pageY) - origin);
        if (editor) editor.layout();
        if (sampleEditor) sampleEditor.layout();
      };
      const up = function () {
        $(document).off("mousemove", move).off("mouseup", up);
        saveJson(SETTINGS_KEY, settings);
      };
      $(document).on("mousemove", move).on("mouseup", up);
    });
  }

  // ── External changes: dialog save, undo, deploy, delete ────

  function onFlowsChanged() {
    if (selfEmitting) return;
    clearTimeout(resyncTimer);
    resyncTimer = setTimeout(resync, 100);
  }

  /** The entry becomes what the node holds, model included. */
  function takeNode(id, nodeState) {
    const entry = entries[id];
    entry.synced = nodeState;
    entry.params = nodeState.params;
    entry.connection = nodeState.connection;
    if (entry.sql !== nodeState.sql) {
      entry.sql = nodeState.sql;
      if (!modelGone(entry)) entry.model.setValue(nodeState.sql);
      else if (id === activeId) fallbackEl.val(nodeState.sql);
    }
    if (id === activeId) {
      renderConnection();
      renderParams();
      schedulePreview();
    }
  }

  function resync() {
    collect();
    openIds.slice().forEach(function (id) {
      const entry = entries[id];
      const node = RED.nodes.node(id);
      if (!node) {
        closeTab(id);
        delete entries[id];
        return;
      }
      const nodeState = {
        sql: node.sql || "",
        params: M.normalizeParams(node.params),
        connection: node.connection || "",
      };
      const mine = { sql: entry.sql, params: M.normalizeParams(entry.params), connection: entry.connection };
      if (JSON.stringify(nodeState) === JSON.stringify(mine)) return;
      if (JSON.stringify(mine) === JSON.stringify(entry.synced)) {
        // Nothing unflushed here: the node is newer, take it.
        takeNode(id, nodeState);
      } else {
        RED.notify(tr("editor.notify.externalChange", { name: node.name || "db query" }), {
          type: "warning",
          timeout: 6000,
        });
      }
    });
    if (overlay && !overlay.attr("hidden")) renderAll();
  }

  // ── Entry points ───────────────────────────────────────────

  function registerStatusBar() {
    if (!RED.statusBar || !RED.statusBar.add) return;
    const el = $('<button type="button" class="red-ui-footer-button fcdb-statusbar-btn"></button>')
      .attr("title", tr("editor.statusBar.title"))
      .on("click", function (ev) {
        ev.preventDefault();
        open();
      });
    // The node icon as a mask filled with the button's own text colour: the
    // icon's dark ink would vanish on a dark Node-RED theme otherwise. Inlined
    // as a data URL — Chrome fetches a mask-image by URL in CORS mode and
    // draws nothing when that fails, where a data URL always lands.
    const icon = $('<span class="fcdb-statusbar-icon" aria-hidden="true"></span>').appendTo(el);
    $.ajax({ url: ASSET_BASE + "icons/fromcubes-db.svg", dataType: "text" }).done(function (svg) {
      const url = 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
      icon.css({ "-webkit-mask-image": url, "mask-image": url });
    });
    $("<span>").text(EDITOR_NAME).appendTo(el);
    RED.statusBar.add({ id: "fromcubes-db-sql-editor", align: "right", element: el });
    RED.actions.add("fromcubes:open-sql-editor", function () {
      open();
    });
  }

  function init() {
    if (typeof RED === "undefined" || !RED.events || !window.__fcdbSqlModel) {
      setTimeout(init, 200);
      return;
    }
    M = window.__fcdbSqlModel;
    loadSettings();
    registerStatusBar();
    ["nodes:add", "nodes:remove", "nodes:change", "flows:change", "workspace:change"].forEach(function (evt) {
      RED.events.on(evt, onFlowsChanged);
    });
    RED.events.on("deploy", function () {
      if (overlay && !overlay.attr("hidden")) renderAll();
    });
    loadProducts();
    window.__fcdbSqlEditor = {
      open: open,
      openNode: openNode,
      close: close,
      refresh: resync,
      // The node dialog converts pasted placeholders under the same setting.
      attachPasteConversion: attachPasteConversion,
    };
  }

  init();
})();
