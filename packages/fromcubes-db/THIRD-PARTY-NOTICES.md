# Third-party notices

This package is licensed under Apache-2.0 (see `LICENSE`). It bundles the
material listed below under the licences reproduced here.

The database drivers (`pg`, `mysql2`, `mssql`, `oracledb`) are ordinary npm
dependencies — they are installed alongside this package rather than copied into
it, and each carries its own licence in `node_modules`. SQLite support uses
`node:sqlite`, part of Node.js itself, so nothing is bundled for it.

---

## Lucide — `nodes/icons/fromcubes-db.svg`

The node icon is a composite. The cube is the fromcubes mark, traced from the
project's own artwork by `tools/build-icon.mjs` and not third-party material.
Beside it sits the **database** icon from [Lucide](https://lucide.dev),
recoloured white to match the Node-RED palette convention and scaled; its path
data is otherwise unchanged.

ISC requires this notice to travel with every copy.

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of
Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors
2022.

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```
