/**
 * Message catalogues (`locales/<lang>/<file>.json`) of every package that has
 * them: Node-RED falls back to en-US for a missing key without a word, so a
 * text added in one language only would go unnoticed.
 */

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PACKAGES = path.join(ROOT, "packages");
const LANGS = ["en-US", "pl"];

// Every `locales` directory in the packages, wherever the node files sit.
function localeDirs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.name === "locales") out.push(p);
    else out.push(...localeDirs(p));
  }
  return out;
}

// { "a.b": "text" } from a nested catalogue.
function flatten(obj, prefix = "") {
  return Object.entries(obj).reduce((acc, [k, v]) => {
    if (v && typeof v === "object") return Object.assign(acc, flatten(v, prefix + k + "."));
    acc[prefix + k] = v;
    return acc;
  }, {});
}

const read = (dir, lang, file) => flatten(JSON.parse(fs.readFileSync(path.join(dir, lang, file), "utf8")));
const placeholders = (text) => [...new Set(text.match(/__\w+?__/g) || [])].sort();

const dirs = localeDirs(PACKAGES);

test("there are catalogues to check", () => {
  expect(dirs.map((d) => path.relative(PACKAGES, d))).toContain(path.join("fromcubes-assets", "locales"));
});

describe.each(dirs.map((d) => [path.relative(ROOT, d), d]))("%s", (_name, dir) => {
  // English help stays in the node's own .html, so only catalogues are compared.
  const jsonIn = (lang) => fs.readdirSync(path.join(dir, lang)).filter((f) => f.endsWith(".json"));
  const files = jsonIn("en-US");

  test("every language has the same files", () => {
    expect(fs.readdirSync(dir).sort()).toEqual(LANGS);
    for (const lang of LANGS) expect(jsonIn(lang), lang).toEqual(files);
  });

  test.each(files)("%s: same keys, same placeholders, no empty text", (file) => {
    const en = read(dir, "en-US", file);
    for (const lang of LANGS) {
      const other = read(dir, lang, file);
      expect(Object.keys(other).sort(), lang).toEqual(Object.keys(en).sort());
      for (const key of Object.keys(en)) {
        expect(other[key].trim(), `${lang} ${key}`).not.toBe("");
        expect(placeholders(other[key]), `${lang} ${key}`).toEqual(placeholders(en[key]));
      }
    }
  });

  test("is published", () => {
    let pkgDir = dir;
    while (!fs.existsSync(path.join(pkgDir, "package.json"))) pkgDir = path.dirname(pkgDir);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    const rel = path.relative(pkgDir, dir).split(path.sep).join("/");
    expect(pkg.files.some((f) => (rel + "/").startsWith(f.replace(/\/$/, "") + "/"))).toBe(true);
  });
});

test("assets: the sidebar uses exactly the keys its catalogue has", () => {
  const dir = path.join(PACKAGES, "fromcubes-assets");
  const html = fs.readFileSync(path.join(dir, "fromcubes-assets.html"), "utf8");
  const en = read(path.join(dir, "locales"), "en-US", "fromcubes-assets.json");
  const used = new Set(
    [...html.matchAll(/"((?:[a-z]+)\.[a-zA-Z]+)"/g)].map((m) => m[1]).filter((k) => !/^fa\./.test(k)),
  );
  expect([...used].sort()).toEqual(Object.keys(en).sort());
});
