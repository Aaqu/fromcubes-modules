"use strict";

const { parseSql } = require("./sql/parse");
const { compile } = require("./sql/compile");
const { isProduct } = require("./sql/dialect");
const { bindParam } = require("./params");
const { Bound, Out, InOut } = require("./bound");
const { parseSetNames, resultSetSupport } = require("./result-sets");
const { isOutParam, isInOutParam, outParam, inOutParam, outputSupport } = require("./output-params");
const { engineFor } = require("./sql/dialect");
const { statementProblem } = require("./capabilities");

/**
 * What the SQL Editor shows beside a query: where its placeholders are, what
 * each parameter resolves to against a sample message, whether its declared
 * type accepts that, and the statement the database would receive.
 *
 * Every answer comes from the functions a deployed node runs — parseSql,
 * bindParam, compile — so the preview cannot disagree with the deploy. Pure:
 * no Node-RED, no database, nothing executed.
 */

// Resolved here from the sample message. The rest — flow and global context,
// env, JSONata — exist only inside a running flow, and env in particular must
// not travel to the browser: an editor user could read any variable through it.
const LOCAL_SOURCES = new Set(["msg", "str", "num", "bool", "json", "bin", "date"]);

/** Placeholders with their character offsets in the SQL, for editor markers. */
function placeholdersOf(parsed) {
  const out = [];
  let offset = 0;
  for (const token of parsed.tokens) {
    if (token.kind === "text") {
      offset += token.text.length;
      continue;
    }
    const length = 1 + (token.spread ? 3 : 0) + token.name.length;
    out.push({ name: token.name, spread: token.spread, start: offset, end: offset + length });
    offset += length;
  }
  return out;
}

/** A dotted / bracketed msg path, the way the editor's typedInput writes it. */
function getPath(obj, path) {
  const parts = [];
  const re = /([^.[\]]+)|\[(\d+)\]|\["([^"]*)"\]|\['([^']*)'\]/g;
  let m;
  while ((m = re.exec(String(path))) !== null) parts.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  let value = obj;
  for (const part of parts) {
    if (value === null || value === undefined) return undefined;
    value = value[part];
  }
  return value;
}

/** A typedInput value from the sample message, as evaluateNodeProperty would give it. */
function resolveLocal(type, value, msg) {
  switch (type) {
    case "msg":
      return getPath(msg, value);
    case "str":
      return String(value ?? "");
    case "num": {
      const n = Number(value);
      if (String(value).trim() === "" || Number.isNaN(n)) throw new Error(`"${value}" is not a number`);
      return n;
    }
    case "bool":
      return value === true || value === "true";
    case "json":
      return JSON.parse(value);
    case "bin":
      return Buffer.from(JSON.parse(value));
    case "date":
      return Date.now();
    default:
      return undefined;
  }
}

/** One value as the browser shows it: JSON-safe, with what it was. */
function shown(value) {
  if (value instanceof InOut) return { ...shown(value.value), as: value.type, inout: true };
  if (value instanceof Out) return { kind: "out", text: "written by the statement", as: value.type };
  if (value instanceof Bound) return { ...shown(value.value), as: value.type };
  if (value === undefined) return { kind: "undefined" };
  if (value === null) return { kind: "null" };
  if (value instanceof Date) return { kind: "date", text: value.toISOString() };
  if (Buffer.isBuffer(value)) return { kind: "bytes", text: `${value.length} bytes` };
  if (typeof value === "bigint") return { kind: "bigint", text: String(value) };
  if (typeof value === "number" && !Number.isFinite(value)) return { kind: "number", text: String(value) };
  if (Array.isArray(value)) return { kind: "array", text: JSON.stringify(value.map(plain)), items: value.map(shown) };
  if (typeof value === "object") return { kind: "object", text: JSON.stringify(plain(value)) };
  return { kind: typeof value, text: typeof value === "string" ? value : JSON.stringify(value) };
}

function plain(value) {
  if (value instanceof InOut) return plain(value.value);
  if (value instanceof Out) return null;
  if (value instanceof Bound) return plain(value.value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `<${value.length} bytes>`;
  if (typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

/** The dialog keeps a declared type and its arguments apart: varchar + 50. */
function declaredType(param) {
  const as = param.as;
  if (!as || as === "auto") return as;
  const args = param.asArgs === undefined ? "" : String(param.asArgs).trim();
  return args === "" ? as : `${as}(${args})`;
}

/**
 * SQL Server hands an argument back only when OUTPUT follows it; without the
 * keyword the procedure still runs and the value comes back NULL, silently
 * (measured). `EXEC :rc = proc` and `SET :x = …` need no keyword: only a
 * placeholder passed as `@arg = :x` does.
 */
function withoutOutputKeyword(product, parsed, placeholders, name) {
  if (engineFor(product) !== "mssql") return undefined;
  const sql = parsed.tokens.map((t) => (t.kind === "text" ? t.text : `${t.spread ? ":..." : ":"}${t.name}`)).join("");
  for (const p of placeholders) {
    if (p.name !== name) continue;
    const before = sql.slice(0, p.start);
    const after = sql.slice(p.end);
    if (/@[A-Za-z0-9_@$#]+\s*=\s*$/.test(before) && !/^\s*OUT(?:PUT)?\b/i.test(after)) {
      return `SQL Server leaves it NULL — write OUTPUT after :${name}`;
    }
  }
  return undefined;
}

/**
 * The node's "result sets" setting as the editor shows it. Nothing runs here,
 * so the number of sets the statement returns stays unknown — only the names
 * and whether this database can return sets at all.
 */
function resultSetsOf(product, input) {
  if (input.output !== "resultSets") return undefined;
  const support = resultSetSupport(product);
  const { names, problems } = parseSetNames(input.setNames);
  return {
    supported: support.supported,
    reason: support.supported ? undefined : support.reason,
    names,
    problems,
  };
}

/**
 * @param {{ product: string, sql: string, params?: object[], msg?: object, output?: string, setNames?: string }} input
 */
function preview(input) {
  const product = String(input.product || "");
  if (!isProduct(product)) return { error: { kind: "product", message: `Unknown database: ${product}` } };
  const params = Array.isArray(input.params) ? input.params : [];
  const msg = input.msg && typeof input.msg === "object" ? input.msg : {};

  let parsed;
  try {
    parsed = parseSql(String(input.sql ?? ""), product);
  } catch (err) {
    return { product, error: { kind: "sql", message: err.message } };
  }

  const placeholders = placeholdersOf(parsed);
  const names = parsed.names;
  const declared = params.map((p) => String(p.name || "").trim());

  const values = {};
  const results = params.map((param, index) => {
    const name = declared[index];
    const base = { index, name, used: names.includes(name) };
    if (!name) return { ...base, status: "error", message: "A parameter is missing its name" };
    if (isOutParam(param)) {
      values[name] = null;
      const support = outputSupport(product);
      if (!support.supported) return { ...base, status: "error", message: support.reason };
      try {
        const out = outParam(name, declaredType(param), product);
        const forgotten = withoutOutputKeyword(product, parsed, placeholders, name);
        if (forgotten) return { ...base, status: "error", message: forgotten };
        values[name] = out;
        return { ...base, status: "ok", value: { kind: "out", text: "written by the statement", as: out.type } };
      } catch (err) {
        return { ...base, status: "error", message: err.message };
      }
    }
    // INOUT: an input in every respect, plus what an output needs.
    const inout = isInOutParam(param);
    if (inout) {
      const support = outputSupport(product);
      if (!support.supported) {
        values[name] = null;
        return { ...base, status: "error", message: support.reason };
      }
      const forgotten = withoutOutputKeyword(product, parsed, placeholders, name);
      if (forgotten) {
        values[name] = null;
        return { ...base, status: "error", message: forgotten.replace("leaves it NULL", "never writes it back") };
      }
    }
    const bind = inout ? inOutParam : bindParam;
    if (!LOCAL_SOURCES.has(param.type || "str")) {
      values[name] = null;
      try {
        // The type is checked now; the value only exists in a running flow.
        if (inout) values[name] = inOutParam(name, null, declaredType(param), product);
      } catch (err) {
        return { ...base, status: "error", message: err.message };
      }
      return { ...base, status: "runtime", message: `${param.type} is read when the flow runs` };
    }
    try {
      const raw = resolveLocal(param.type || "str", param.value, msg);
      const bound = bind(name, raw, declaredType(param), product);
      values[name] = bound;
      if (raw === undefined) {
        // The deployed node would stop here ("Missing value"); the preview
        // shows the statement anyway, with NULL in its place.
        values[name] = null;
        return { ...base, status: "missing", message: `msg.${param.value} is not in the sample message` };
      }
      if (parsed.spreadNames.has(name) && !Array.isArray(raw)) {
        return { ...base, status: "error", value: shown(raw), message: `:...${name} needs an array` };
      }
      return { ...base, status: "ok", value: shown(bound) };
    } catch (err) {
      values[name] = null;
      return { ...base, status: "error", message: err.message };
    }
  });

  let compiled;
  try {
    // Missing names and runtime values compile as NULL, so the statement the
    // database would receive is shown even before every value is there.
    const all = { ...Object.fromEntries(names.map((n) => [n, null])), ...values };
    for (const n of parsed.spreadNames) if (!Array.isArray(all[n])) all[n] = [];
    const out = compile(parsed, all, product);
    compiled = {
      binding: out.binding,
      text: out.text,
      values: Array.isArray(out.values)
        ? out.values.map(shown)
        : Object.fromEntries(Object.entries(out.values).map(([k, v]) => [k, shown(v)])),
    };
  } catch (err) {
    compiled = { error: err.message };
  }

  // What the deployed node would refuse at start: a statement this product
  // cannot honour (DELETE on QuestDB, ROLLBACK on CrateDB).
  const statement = statementProblem(product, input.sql);

  return {
    product,
    statement: statement ? { capability: statement.capability, message: statement.message } : undefined,
    resultSets: resultSetsOf(product, input),
    placeholders,
    names,
    spread: [...parsed.spreadNames],
    params: results,
    missing: names.filter((n) => !declared.includes(n)),
    unused: declared.filter((n) => n && !names.includes(n)),
    compiled,
  };
}

module.exports = { preview, placeholdersOf, getPath, resultSetsOf, LOCAL_SOURCES };
