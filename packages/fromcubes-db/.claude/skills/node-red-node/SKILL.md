---
name: node-red-node
description: Create, structure, test and publish Node-RED node packages (npm modules that add nodes to the Node-RED palette). Use when writing a new Node-RED node, adding a node to an existing package, wiring config nodes/credentials, building the edit dialog HTML, or publishing to npm / flows.nodered.org. Triggers: "node-red node", "node-red-contrib", "RED.nodes.registerType", "custom node for Node-RED", "node-red package".
---

# Node-RED node packages

A Node-RED node = an npm module. Each node type is a **pair of files**:

- `<node>.js` — runtime (Node.js, server side)
- `<node>.html` — editor (browser side: registration + edit dialog + help)

`package.json` maps node type -> js file. The `.html` is found automatically next to the `.js`.

## Workflow

1. Scaffold package (see Layout).
2. Write `.js` runtime, `.html` editor.
3. Install into `~/.node-red` and restart Node-RED to test.
4. Add unit tests with `node-red-node-test-helper`.
5. Publish to npm, then submit to flows.nodered.org.

## Layout

```
node-red-contrib-example/
├── package.json
├── LICENSE
├── README.md
├── examples/            # example flows shown in editor import menu
│   └── demo.json
├── icons/               # custom icons (svg preferred)
│   └── mything.svg
├── locales/en-US/       # optional i18n
└── nodes/
    ├── lower-case.js
    └── lower-case.html
```

## package.json

```json
{
  "name": "@myscope/node-red-example",
  "version": "0.1.0",
  "description": "Example nodes for Node-RED",
  "license": "Apache-2.0",
  "keywords": ["node-red"],
  "node-red": {
    "version": ">=3.0.0",
    "nodes": {
      "lower-case": "nodes/lower-case.js"
    }
  },
  "dependencies": {},
  "engines": { "node": ">=18" }
}
```

Rules:
- Name: scoped `@scope/node-red-*` is preferred. Unscoped must start with `node-red-contrib-` (`node-red-node-*` is reserved for the Node-RED project).
- Key in `node-red.nodes` is the **node set name**, not necessarily the node type. One js file may register several types.
- Add `"node-red"` to `keywords` only once the node is stable and documented — that keyword is what makes it show up in the palette manager search.
- Runtime-only deps go in `dependencies` (bundled at install), never `devDependencies`.

## Runtime `.js`

```js
module.exports = function (RED) {
    function LowerCaseNode(config) {
        RED.nodes.createNode(this, config);   // MUST be first
        const node = this;
        node.prefix = config.prefix || "";    // copy config props onto node

        node.on("input", function (msg, send, done) {
            // 0.x compat shims — keep if supporting Node-RED < 1.0
            send = send || function () { node.send.apply(node, arguments); };

            try {
                msg.payload = node.prefix + String(msg.payload).toLowerCase();
                send(msg);
                if (done) done();
            } catch (err) {
                if (done) done(err);          // routes to Catch node
                else node.error(err, msg);    // msg 2nd arg = required for Catch
            }
        });

        node.on("close", function (removed, done) {
            // removed === true -> node deleted/disabled, not just redeployed
            // must call done() within 15s
            done();
        });
    }
    RED.nodes.registerType("lower-case", LowerCaseNode);
};
```

Key points:
- `RED.nodes.createNode(this, config)` first, always.
- `node.error(err, msg)` — **pass msg** or Catch nodes won't fire.
- Multiple outputs: `send([msg1, msg2])`. Multiple msgs on one output: `send([[m1, m2], m3])`. `null` = send nothing on that port.
- Logging: `node.log/warn/error/debug/trace`.
- Status: `node.status({fill:"green", shape:"dot", text:"connected"})`; `node.status({})` clears. fill: red|green|yellow|blue|grey. shape: ring|dot.
- Never mutate a msg after sending it if you also cloned/forwarded it; Node-RED clones only for extra recipients.

## Editor `.html`

Three script blocks, in this order:

```html
<script type="text/javascript">
    RED.nodes.registerType('lower-case', {
        category: 'function',
        color: '#a6bbcf',
        defaults: {
            name:   { value: "" },
            prefix: { value: "", required: false },
            server: { value: "", type: "remote-server" }   // config node ref
        },
        credentials: {
            username: { type: "text" },
            password: { type: "password" }
        },
        inputs: 1,
        outputs: 1,
        icon: "file.svg",
        paletteLabel: "lower case",
        label: function () { return this.name || "lower-case"; },
        labelStyle: function () { return this.name ? "node_label_italic" : ""; },
        oneditprepare: function () { /* build dynamic UI, typedInput, etc */ },
        oneditsave: function () { /* pull values the editor can't map itself */ }
    });
</script>

<script type="text/html" data-template-name="lower-case">
    <div class="form-row">
        <label for="node-input-name"><i class="fa fa-tag"></i> Name</label>
        <input type="text" id="node-input-name" placeholder="Name">
    </div>
</script>

<script type="text/html" data-help-name="lower-case">
    <p>Converts <code>msg.payload</code> to lower case.</p>
    <h3>Inputs</h3>
    <dl class="message-properties">
        <dt>payload <span class="property-type">string</span></dt>
        <dd>text to convert.</dd>
    </dl>
</script>
```

Rules:
- Input element id = `node-input-<propertyname>` (config nodes: `node-config-input-<propertyname>`). The editor auto-loads/saves anything matching.
- `defaults` attributes: `value`, `required`, `validate`, `type`.
- Reserved property names (do not use in `defaults`): `id`, `type`, `wires`, `inputs`, `outputs` (`outputs` allowed only for configurable output count), and single letters (`x`,`y`,`z`,`d`,`g`,`l`).
- Validators: `RED.validators.number()`, `RED.validators.regex(re)`, or a custom `function (v) { return ... }` — `this` inside gives access to the other properties.
- First `<p>` of the help block becomes the palette tooltip. Keep it one sentence.
- Wrap the registration script in an IIFE if you declare helper vars — the editor shares one global scope.

## Config nodes

Shared connection/credential holders (e.g. one broker for many nodes).

```js
// remote-server.js
module.exports = function (RED) {
    function RemoteServerNode(n) {
        RED.nodes.createNode(this, n);
        this.host = n.host;
        this.port = n.port;
        // this.credentials.token available here
    }
    RED.nodes.registerType("remote-server", RemoteServerNode, {
        credentials: { token: { type: "password" } }
    });
};
```

```js
// in html: category: 'config', label: function(){ return this.host+":"+this.port; }
// consuming node defaults: server: { value: "", type: "remote-server" }
// consuming node runtime:
this.server = RED.nodes.getNode(config.server);
if (!this.server) { this.error("no server configured"); return; }
```

The editor turns `node-input-server` into a dropdown automatically.

## Credentials

- Declare in the **3rd arg of `registerType` (runtime)** and in `credentials:` (editor html).
- Types: `text` | `password`.
- Runtime access: `this.credentials.password`.
- Encrypted at rest in `~/.node-red/<flows>_cred.json`; never stored in the flow file.
- `password` values are **not** sent to the editor; the editor gets `has_<name>: true/false` instead. Editor form shows `__PWRD__` as placeholder — don't treat that as the real value.
- Never `console.log` credentials, never copy them into `msg`.

## Test locally

```bash
cd ~/.node-red
npm install /path/to/node-red-contrib-example   # creates a link
# restart Node-RED; editor changes need a browser hard-reload too
```

`--no-save` keeps `~/.node-red/package.json` untouched.

## Unit tests

```bash
npm i -D node-red-node-test-helper mocha
```

```js
const helper = require("node-red-node-test-helper");
const lowerCase = require("../nodes/lower-case.js");

helper.init(require.resolve("node-red"));

describe("lower-case node", function () {
    beforeEach(done => helper.startServer(done));
    afterEach(done => { helper.unload(); helper.stopServer(done); });

    it("lowercases payload", function (done) {
        const flow = [
            { id: "n1", type: "lower-case", name: "t", wires: [["n2"]] },
            { id: "n2", type: "helper" }
        ];
        helper.load(lowerCase, flow, function () {
            const n1 = helper.getNode("n1"), n2 = helper.getNode("n2");
            n2.on("input", function (msg) {
                try { msg.payload.should.equal("abc"); done(); }
                catch (err) { done(err); }
            });
            n1.receive({ payload: "ABC" });
        });
    });
});
```

## Publish

1. `npm publish` (scoped: `npm publish --access public`).
2. flows.nodered.org -> add -> node -> enter npm package name. The site validates packaging and then indexes it for the palette manager.
3. Re-publishing a new npm version updates the flows entry automatically.

## References

Load only what the task needs:

- `references/api.md` — full runtime + editor API details (send/done semantics, settings, HTTP admin endpoints, i18n, examples, editor resources, subflow modules).
- `references/checklist.md` — pre-publish review checklist.
- Upstream docs: https://nodered.org/docs/creating-nodes/
