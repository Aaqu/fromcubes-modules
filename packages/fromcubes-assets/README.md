# @aaqu/fromcubes-assets

[![npm version](https://img.shields.io/npm/v/%40aaqu%2Ffromcubes-assets.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-assets)
[![npm downloads](https://img.shields.io/npm/dm/%40aaqu%2Ffromcubes-assets.svg)](https://www.npmjs.com/package/@aaqu/fromcubes-assets)
[![license](https://img.shields.io/npm/l/%40aaqu%2Ffromcubes-assets.svg)](./LICENSE)
[![Discord](https://img.shields.io/badge/Discord-join%20chat-5865F2?logo=discord&logoColor=white)](https://discord.gg/KYzsfKkYxX)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

Static files for [`@aaqu/fromcubes-react`](https://www.npmjs.com/package/@aaqu/fromcubes-react)
portals — 3D models, textures, fonts, images — a Node-RED plugin.

- **Sidebar tab "Fromcubes Assets"** in the editor: upload (also drag & drop),
  folders, rename, move, download, delete.
- Drag files and whole folders between folders, or in from your computer: a drop
  on a folder or anything in it goes there, elsewhere to the root. Resting on a
  closed folder opens it. Double-click a name to rename it.
- Files live in `<userDir>/fromcubes/public/` and are served publicly at
  `<httpNodeRoot>/fromcubes/public/<path>`, so a portal loads them with e.g.
  `useGLTF("/fromcubes/public/models/robot.glb")`.
- **Limits and file types** are set in the editor: menu → Settings →
  *Fromcubes Assets* (see below).
- Common web, 3D, texture, audio, video, map
  and shader formats are served with their proper `Content-Type`; an unknown
  extension is served as `application/octet-stream`, which `fetch` and loaders
  read just the same.
- Batches of any size: past the rate limit (60 at once, then about one a
  second) the upload slows down instead of failing.
- The tab speaks English and Polish, following the editor's language. If your
  Node-RED does not list Polish in its settings, leave the language at "Browser":
  a browser set to Polish turns it on.

**Guide with screenshots:** <https://aaqu.github.io/fromcubes-modules/assets/>

## Install

```bash
cd ~/.node-red
npm install @aaqu/fromcubes-assets
# restart Node-RED
```

Requires `@aaqu/fromcubes-react` (a peer dependency).

## Security

- Every change goes through the editor's admin API: Node-RED's admin auth
  (`portal-react.write`), a CSRF header check and a rate limit.
- Paths are validated segment by segment; `..`, hidden files, Windows-reserved
  names and symlinks escaping the folder are refused.
- `.html`, `.js`, `.svg` and other XML formats are served as downloads with
  `Content-Security-Policy: default-src 'none'`, never rendered.
- Errors on the public route say only `Not found` / `Forbidden` /
  `Bad request` — never where files live on disk.
- Uploads are streamed to disk under a temporary name and renamed when complete,
  so a large limit costs no memory and a broken upload never replaces a file.

## Limits and file types

Menu → Settings → *Fromcubes Assets*, stored in `<userDir>/fromcubes/assets.json`:

| | Default | At most |
| --- | --- | --- |
| Single file | 100 MB | 2048 MB |
| All files | 500 MB | 20480 MB |
| Number of files | 1000 | 10000 |

- File types are an allowlist, checked by the server on upload and on rename.
  Images, 3D, fonts, audio, video, data, maps, documents, text (also files with
  no extension, like `LICENSE`) and archives are on; web pages and scripts
  (`.html`, `.js`, …) are off. You can add your own extensions.
- Programs and server scripts (`.exe`, `.bat`, `.sh`, `.php`, …) can never be
  allowed. Files already stored stay available when a type is switched off.
- With `adminAuth`, changing this needs full access (`*`) or the
  `portal-react.admin` permission; `portal-react.write` is enough only to upload.
- To fix the values in `settings.js` (the editor then shows them locked):

```js
portalReact: {
  assets: { maxFileMB: 250, maxTotalMB: 2000, maxFiles: 5000, extensions: ["png", "glb", "txt", ""] },
}
```

A field left out takes its default; `""` stands for files with no extension.
A proxy in front of Node-RED has its own upload limit (nginx:
`client_max_body_size`, 1 MB by default).

## Support

fromcubes is built and maintained by one person. If it saves you time,
consider sponsoring its development:

[![Sponsor on GitHub](https://img.shields.io/badge/Sponsor_on-GitHub-ea4aaa?style=for-the-badge&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/Aaqu)

## License

Apache-2.0
