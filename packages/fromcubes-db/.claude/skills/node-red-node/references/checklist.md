# Pre-publish checklist

## Packaging
- [ ] `package.json` has `node-red.nodes` mapping every node file
- [ ] name is scoped `@scope/node-red-*` or `node-red-contrib-*` (never `node-red-node-*`)
- [ ] `"node-red"` in `keywords`
- [ ] `node-red.version` set if the node needs a minimum Node-RED
- [ ] runtime deps in `dependencies`, test/build tooling in `devDependencies`
- [ ] `LICENSE` present and matches `license` field
- [ ] `README.md` documents install + each node
- [ ] `files` field or `.npmignore` excludes tests/fixtures (optional but tidy)

## Runtime
- [ ] `RED.nodes.createNode(this, config)` is the first statement
- [ ] every input path calls `done()` or `done(err)` exactly once
- [ ] `node.error(err, msg)` passes msg so Catch nodes fire
- [ ] `close` handler clears timers/intervals/sockets/listeners
- [ ] no unhandled promise rejections; async errors reach `done`
- [ ] no credentials or payload contents in logs
- [ ] status cleared on close / on error resolution

## Editor
- [ ] every `defaults` key has a matching `node-input-<key>` element (or is handled in `oneditsave`)
- [ ] no reserved names in `defaults` (`id`, `type`, `wires`, `inputs`, `outputs`, single letters)
- [ ] `label()` falls back to something sensible when `name` is empty
- [ ] `validate` on properties that can break the runtime
- [ ] icon in `icons/`, filename prefixed to avoid collisions
- [ ] help block: one-sentence first `<p>`, Inputs/Outputs/Details sections
- [ ] editors created in `oneditprepare` are destroyed in `oneditsave` *and* `oneditcancel`

## Testing
- [ ] `node-red-node-test-helper` specs cover happy path + error path
- [ ] installed via `npm install <path>` into `~/.node-red` and exercised in a real flow
- [ ] deploy/redeploy repeatedly — check for leaked handles or duplicate listeners
- [ ] example flow in `examples/` imports and runs cleanly

## Publish
- [ ] version bumped
- [ ] `npm publish` (`--access public` for scoped)
- [ ] added at flows.nodered.org -> add -> node
