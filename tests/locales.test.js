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

// A folder without a package.json is a package still being written.
const dirs = fs
  .readdirSync(PACKAGES)
  .map((name) => path.join(PACKAGES, name))
  .filter((dir) => fs.existsSync(path.join(dir, "package.json")))
  .flatMap(localeDirs);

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

// What reads each catalogue. `dynamic` names the key prefixes put together at
// run time (`tr("category." + x)`): those keys count as used.
const USES = [
  {
    catalogue: "fromcubes-assets/locales/fromcubes-assets.json",
    sources: ["fromcubes-assets/fromcubes-assets.html"],
    dynamic: ["group."],
  },
  { catalogue: "fromcubes-db/nodes/locales/connection.json", sources: ["fromcubes-db/nodes/connection.html"] },
  {
    catalogue: "fromcubes-db/nodes/locales/query.json",
    sources: ["fromcubes-db/nodes/query.html", "fromcubes-db/nodes/editor/sql-editor.js"],
    dynamic: ["category.", "editor.source.", "editor.hint.", "editor.column."],
  },
  {
    catalogue: "fromcubes-react/nodes/locales/portal-react.json",
    sources: [
      "fromcubes-react/nodes/portal-react.html",
      ...["workspace", "provider-settings", "format"].map((f) => `fromcubes-react/nodes/editor/${f}.js`),
    ],
    dynamic: ["prefix.", "provider."],
  },
];

// Codes of path-prefix.js and the options provider-settings.js translates.
test("the dynamic keys of fromcubes-react exist", () => {
  const nodes = path.join(PACKAGES, "fromcubes-react", "nodes");
  const en = read(path.join(nodes, "locales"), "en-US", "portal-react.json");
  const keys = (prefix) => Object.keys(en).filter((k) => k.startsWith(prefix));
  const prefix = fs.readFileSync(path.join(nodes, "editor", "path-prefix.js"), "utf8");
  const pane = fs.readFileSync(path.join(nodes, "editor", "provider-settings.js"), "utf8");
  const codes = [...prefix.matchAll(/refuse\(\s*"(\w+)"/g)].map((m) => "prefix." + m[1]);
  const options = [...pane.matchAll(/"((?:css|identity)\.\w+)":/g)].map((m) => "provider." + m[1]);
  expect([...new Set(codes)].sort()).toEqual(keys("prefix.").sort());
  expect(options.sort()).toEqual(keys("provider.").sort());
});

describe.each(USES.map((u) => [u.catalogue, u]))("%s", (catalogue, { sources, dynamic = [] }) => {
  const file = path.join(PACKAGES, catalogue);
  const en = read(path.dirname(file), "en-US", path.basename(file));
  const code = sources.map((s) => fs.readFileSync(path.join(PACKAGES, s), "utf8")).join("\n");

  test("has every text the code asks for", () => {
    const asked = [...code.matchAll(/(?:\btr?|\._)\(\s*"([\w.]+)"/g)].map((m) => m[1]);
    for (const m of code.matchAll(/data-i18n="([^"]+)"/g)) {
      asked.push(...m[1].split(";").map((k) => k.replace(/^\[[\w-]+\]/, "")));
    }
    expect(asked.length).toBeGreaterThan(0);
    // `common.label.*` is Node-RED's own (Cancel, Close), asked without a namespace.
    const own = asked.filter((k) => !k.startsWith("common.label."));
    expect(own.filter((k) => !(k in en) && !dynamic.includes(k))).toEqual([]);
  });

  test("has no text the code does not use", () => {
    const unused = Object.keys(en).filter(
      (k) => !dynamic.some((d) => k.startsWith(d)) && !new RegExp(`["\\];]${k.replaceAll(".", "\\.")}[";]`).test(code),
    );
    expect(unused).toEqual([]);
  });
});

// A node's help in another language: <lang>/<file>.html beside the catalogue.
describe("translated help", () => {
  const helps = dirs.flatMap((dir) =>
    fs
      .readdirSync(path.join(dir, "pl"))
      .filter((f) => f.endsWith(".html"))
      .map((f) => [path.relative(PACKAGES, path.join(dir, "..", f)), path.join(dir, "pl", f)]),
  );
  const helpOf = (file) =>
    Object.fromEntries(
      [
        ...fs.readFileSync(file, "utf8").matchAll(/<script [^>]*data-help-name="([^"]+)"[^>]*>([\s\S]*?)<\/script>/g),
      ].map((m) => [m[1], m[2]]),
    );
  const count = (html, tag) => (html.match(new RegExp(`<${tag}[ >]`, "g")) || []).length;

  test.each(helps)("%s: the same nodes, sections and terms", (source, translated) => {
    const en = helpOf(path.join(PACKAGES, source));
    const pl = helpOf(translated);
    expect(Object.keys(pl)).toEqual(Object.keys(en));
    for (const name of Object.keys(en)) {
      for (const tag of ["h3", "p", "dt", "dd", "li"]) {
        expect(count(pl[name], tag), `${name} <${tag}>`).toBe(count(en[name], tag));
      }
    }
  });
});
