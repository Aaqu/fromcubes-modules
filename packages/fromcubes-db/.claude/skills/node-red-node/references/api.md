# Node-RED node API — details

## Runtime: `module.exports = function (RED) { ... }`

### registerType
```js
RED.nodes.registerType(type, ConstructorFn, options?)
```
`options`:
- `credentials: { name: {type:"text"|"password"} }`
- `settings: { myNodeColour: { value:"red", exportable:true } }` — setting names must be camelCase and prefixed with the node type (`my-node` -> `myNode*`). Readable as `RED.settings.myNodeColour` in runtime *and* editor.

### input handler
```js
node.on("input", function (msg, send, done) { ... })
```
- `send`/`done` exist from Node-RED 1.0. For 0.x compat:
  ```js
  send = send || function () { node.send.apply(node, arguments); };
  if (done) { done(); }
  ```
- `done(err)` marks the message complete and routes errors to Catch nodes. Call it exactly once per message, including on the async paths.
- Async work: keep the closure over `send`/`done`, call them when the work finishes.

### send patterns
| Goal | Call |
|---|---|
| one msg, one output | `send(msg)` |
| 2 outputs | `send([msgA, msgB])` |
| nothing on output 2 | `send([msgA, null])` |
| 3 msgs on output 1 | `send([[m1, m2, m3]])` |

Node-RED clones messages for every recipient after the first, so don't mutate a msg you already sent.

### close handler
```js
node.on("close", function (removed, done) { ... });   // both args
node.on("close", function (done) { ... });            // async, no `removed`
node.on("close", function () { ... });                // sync
```
- `removed === true` -> node deleted or disabled; `false` -> redeploy.
- Runtime waits max 15s for `done()`.
- Close listeners/timers/sockets here or Node-RED leaks handles on every deploy.

### logging + status
```js
node.log("info"); node.warn("warn"); node.error("err", msg);
node.debug("dbg"); node.trace("trc");
node.status({fill:"green", shape:"dot", text:"connected"});
node.status({});   // clear
```
`fill`: red, green, yellow, blue, grey. `shape`: ring, dot.

### context
```js
node.context()             // node scope
node.context().flow        // flow scope
node.context().global      // global scope
ctx.get("k"); ctx.set("k", v);
ctx.get("k", "file", cb);  // named store, async form
```
Async form (callback) is required for stores that aren't in-memory. Prefer async everywhere for portability.

### HTTP admin endpoints
```js
RED.httpAdmin.get("/my-node/:id", RED.auth.needsPermission("my-node.read"), function (req, res) {
    res.json({ ok: true });
});
```
Always add `RED.auth.needsPermission` — without it the endpoint is open on a secured editor.
Prefer the `resources` directory (below) for static files.

## Editor `.html`

### definition object
| Prop | Notes |
|---|---|
| `category` | palette group; `'config'` marks a config node |
| `color` | muted hex, e.g. `#a6bbcf`, `#3fadb5`, `#87a980` |
| `defaults` | editable properties |
| `credentials` | `{type:"text"\|"password"}` |
| `inputs` | 0 or 1 |
| `outputs` | number, or driven by a `outputs` default |
| `icon` | `"file.svg"` (stock), `"myicon.svg"` (module `icons/`), `"font-awesome/fa-car"` |
| `label` | string or `function(){}` |
| `paletteLabel` | palette-only name |
| `labelStyle` | e.g. `"node_label_italic"` |
| `align` | `"right"` for sink nodes |
| `inputLabels` / `outputLabels` | string, array, or `function(i){}` — port tooltips |
| `button` | `{ enabled, visible, toggle, onclick }` |
| `oneditprepare` | build the dialog (typedInput, editors, ajax) |
| `oneditsave` | read back anything not auto-mapped |
| `oneditcancel` / `oneditdelete` / `oneditresize` | cleanup / layout |
| `onpaletteadd` / `onpaletteremove` | module install/uninstall hooks |

### icon files
SVG (or PNG), white on transparent, 2:3 ratio, min 40×60px, placed in `icons/` at module root. Filenames are global across all installed modules — prefix them.

### edit dialog markup
```html
<div class="form-row">
    <label for="node-input-topic"><i class="fa fa-tasks"></i> Topic</label>
    <input type="text" id="node-input-topic" placeholder="topic">
</div>
<div class="form-tips">Hint shown at the bottom of the dialog.</div>
```
Labels are ~110px wide by default; keep them short. Checkbox rows put the `<label>` after the `<input>`.

### TypedInput
```js
oneditprepare: function () {
    $("#node-input-value").typedInput({
        type: "str",
        types: ["str", "num", "bool", "json", "msg", "flow", "global", "env"],
        typeField: "#node-input-valueType"
    });
}
```
Requires a hidden `<input id="node-input-valueType">` plus a `valueType` entry in `defaults`.

### Multi-line code editor
```js
oneditprepare: function () {
    this.editor = RED.editor.createEditor({
        id: "node-input-func-editor",
        mode: "ace/mode/javascript",
        value: this.func
    });
},
oneditsave: function () {
    $("#node-input-func").val(this.editor.getValue());
    this.editor.destroy(); delete this.editor;
},
oneditcancel: function () { this.editor.destroy(); delete this.editor; }
```

### buttons
```html
<button type="button" class="red-ui-button red-ui-button-small" id="node-input-test">Test</button>
```

## Credentials

- Editor never receives `password` values; it gets `has_<name>: true|false`. The input shows `__PWRD__` — if the user leaves it untouched, Node-RED keeps the stored value.
- Config-node credential inputs use `node-config-input-<name>`.
- Stored encrypted in `<flowfile>_cred.json` using `credentialSecret`.
- OAuth-style flows need a custom `RED.httpAdmin` endpoint plus `RED.nodes.getCredentials(id)` / `addCredentials(id, obj)`.

## Examples

`examples/*.json` at module root. Filename = the name shown under Import -> Examples. Keep them short, add a comment node, avoid 3rd-party node dependencies.

## Editor resources (Node-RED 1.3+)

Files in `resources/` at module root are served at `resources/<module-name>/<file>` (scoped: `resources/@scope/name/file`). Reference them with **relative** URLs (no leading `/`) so they work under a non-root `httpAdminRoot`.

```html
<img src="resources/node-red-example/logo.png">
<script src="resources/node-red-example/lib.js"></script>
```

## i18n

```
nodes/
├── my-node.js
├── my-node.html
└── locales/
    ├── en-US/
    │   ├── my-node.json     # message catalog
    │   └── my-node.html     # translated help text
    └── pl/
        ├── my-node.json
        └── my-node.html
```

Catalog:
```json
{ "myNode": { "label": { "topic": "Topic" }, "status": { "ready": "ready" } } }
```
- Runtime: `RED._("myNode.label.topic")`; status text may be a message id directly:
  `node.status({fill:"green", shape:"dot", text:"myNode.status.ready"})`.
- Editor html: `data-i18n="myNode.label.topic"`, attributes via `data-i18n="[placeholder]myNode.label.topic"`, multiple separated by `;`.
- Inside definition functions: `this._("myNode.label.topic")`.
- Core namespace `node-red` is available for common strings.

## Subflow modules

A subflow exported from the editor can be packaged as a module: put its JSON in the package and reference it in `package.json` under `node-red.nodes` like a normal node. Useful for shipping flow-level logic without JS.

## Help style guide

Order: intro `<p>` (one sentence — becomes the palette tooltip), then `Inputs`, `Outputs`, `Details`, `References`. Use:
```html
<dl class="message-properties">
  <dt>payload <span class="property-type">string | buffer</span></dt>
  <dd>the text to send.</dd>
  <dt class="optional">topic <span class="property-type">string</span></dt>
  <dd>optional topic.</dd>
</dl>
```
Refer to properties as `msg.payload`. Keep it under ~1 screen.
