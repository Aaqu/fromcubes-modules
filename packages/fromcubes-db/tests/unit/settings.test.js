import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { driverConfigFor, FIELDS } = require("../../lib/settings.js");
const { ParameterError } = require("../../lib/errors.js");
const { DIALECTS } = require("../../lib/sql/dialect.js");

describe("driverConfigFor — PostgreSQL", () => {
  it("leaves SSL off by default", () => {
    const c = driverConfigFor("postgres", {});
    expect(c.options.ssl).toBeUndefined();
  });

  it("encrypts without checking the certificate for require", () => {
    const c = driverConfigFor("postgres", { pgSsl: "require" });
    expect(c.options.ssl).toMatchObject({ rejectUnauthorized: false });
  });

  it("checks the certificate for verify-full and carries the CA", () => {
    const c = driverConfigFor("postgres", { pgSsl: "verify-full", pgCa: "PEM" });
    expect(c.options.ssl.rejectUnauthorized).toBe(true);
    expect(c.options.ssl.ca).toBe("PEM");
    expect(c.options.ssl.checkServerIdentity).toBeUndefined();
  });

  it("skips the hostname check for verify-ca", () => {
    const c = driverConfigFor("postgres", { pgSsl: "verify-ca" });
    expect(c.options.ssl.rejectUnauthorized).toBe(true);
    expect(typeof c.options.ssl.checkServerIdentity).toBe("function");
  });

  it("sets search_path from the schema field", () => {
    const c = driverConfigFor("postgres", { pgSchema: "reporting" });
    expect(c.options.options).toBe("-c search_path=reporting");
  });

  it("defaults the application name and lets it be overridden", () => {
    expect(driverConfigFor("postgres", {}).options.application_name).toBe("fromcubes-db");
    expect(driverConfigFor("postgres", { appName: "billing" }).options.application_name).toBe("billing");
  });
});

describe("driverConfigFor — MySQL", () => {
  it("omits SSL unless asked", () => {
    expect(driverConfigFor("mysql", {}).options.ssl).toBeUndefined();
  });

  it("verifies the certificate by default once SSL is on", () => {
    expect(driverConfigFor("mysql", { mySsl: true }).options.ssl).toEqual({
      rejectUnauthorized: true,
    });
    expect(driverConfigFor("mysql", { mySsl: true, mySslVerify: false }).options.ssl).toEqual({
      rejectUnauthorized: false,
    });
  });

  it("fetches the server's RSA key only when allowed", () => {
    expect(driverConfigFor("mysql", {}).options.allowPublicKeyRetrieval).toBeUndefined();
    expect(driverConfigFor("mysql", { myPublicKey: false }).options.allowPublicKeyRetrieval).toBeUndefined();
    expect(driverConfigFor("mysql", { myPublicKey: true }).options.allowPublicKeyRetrieval).toBe(true);
  });

  it("passes charset and timezone only when set", () => {
    const empty = driverConfigFor("mysql", { myCharset: "  ", myTimezone: "" });
    expect(empty.options.charset).toBeUndefined();
    expect(empty.options.timezone).toBeUndefined();

    const set = driverConfigFor("mysql", { myCharset: "utf8mb4", myTimezone: "Z" });
    expect(set.options).toMatchObject({ charset: "utf8mb4", timezone: "Z" });
  });
});

describe("driverConfigFor — SQL Server", () => {
  it("encrypts by default and does not trust unknown certificates", () => {
    const c = driverConfigFor("mssql", {});
    expect(c.options.options).toMatchObject({ encrypt: true, trustServerCertificate: false });
  });

  it("honours the trust and encrypt switches", () => {
    const c = driverConfigFor("mssql", { msEncrypt: false, msTrustCert: true });
    expect(c.options.options).toMatchObject({ encrypt: false, trustServerCertificate: true });
  });

  it("adds an instance name only when given", () => {
    expect(driverConfigFor("mssql", {}).options.options.instanceName).toBeUndefined();
    expect(driverConfigFor("mssql", { msInstance: "SQLEXPRESS" }).options.options.instanceName).toBe("SQLEXPRESS");
  });

  it("puts the NTLM domain at the top level where the driver wants it", () => {
    expect(driverConfigFor("mssql", {}).options.domain).toBeUndefined();
    expect(driverConfigFor("mssql", { msDomain: "CORP" }).options.domain).toBe("CORP");
  });
});

describe("driverConfigFor — Oracle", () => {
  it("builds an Easy Connect string for a service name", () => {
    const c = driverConfigFor("oracle", { host: "db", port: 1521, database: "FREEPDB1" });
    expect(c.connectString).toBe("db:1521/FREEPDB1");
  });

  it("uses a colon for a SID", () => {
    const c = driverConfigFor("oracle", {
      host: "db",
      port: 1521,
      database: "XE",
      oraIdentifier: "sid",
    });
    expect(c.connectString).toBe("db:1521:XE");
  });

  it("defaults the port", () => {
    expect(driverConfigFor("oracle", { host: "db", database: "X" }).connectString).toBe("db:1521/X");
  });

  it("takes the descriptor verbatim", () => {
    const c = driverConfigFor("oracle", {
      oraMode: "descriptor",
      oraConnectString: "(DESCRIPTION=(ADDRESS=...))",
    });
    expect(c.connectString).toBe("(DESCRIPTION=(ADDRESS=...))");
  });

  it("complains about an empty descriptor", () => {
    expect(() => driverConfigFor("oracle", { oraMode: "descriptor" })).toThrow(ParameterError);
  });

  it("complains when host or service name is missing", () => {
    expect(() => driverConfigFor("oracle", { host: "db" })).toThrow(/host and a service name/);
  });
});

describe("driverConfigFor — advanced JSON", () => {
  it("is driver configuration, merged key by key", () => {
    const c = driverConfigFor("postgres", { appName: "billing" }, { keepAlive: true });
    expect(c.options.application_name).toBe("billing");
    expect(c.options.keepAlive).toBe(true);
  });

  it("wins over a field it overlaps", () => {
    const c = driverConfigFor("postgres", { appName: "billing" }, { application_name: "other" });
    expect(c.options.application_name).toBe("other");
  });

  it("does not shred a string option into characters", () => {
    // options.options is a libpq string on Postgres but an object on SQL Server.
    const c = driverConfigFor("postgres", { pgSchema: "reporting" }, { keepAlive: true });
    expect(c.options.options).toBe("-c search_path=reporting");
  });

  it("replaces a string option wholesale when advanced sets one", () => {
    const c = driverConfigFor("postgres", { pgSchema: "reporting" }, { options: "-c statement_timeout=1000" });
    expect(c.options.options).toBe("-c statement_timeout=1000");
  });

  it("merges the nested mssql options object", () => {
    const c = driverConfigFor("mssql", { msInstance: "SQLEXPRESS" }, { options: { readOnlyIntent: true } });
    expect(c.options.options).toMatchObject({
      instanceName: "SQLEXPRESS",
      readOnlyIntent: true,
      encrypt: true,
    });
  });

  it("leaves an Oracle connect string alone while adding driver options", () => {
    const c = driverConfigFor("oracle", { host: "db", database: "X" }, { events: true });
    expect(c.connectString).toBe("db:1521/X");
    expect(c.options.events).toBe(true);
  });
});

describe("FIELDS", () => {
  it("describes every dialect", () => {
    for (const dialect of DIALECTS) {
      expect(Array.isArray(FIELDS[dialect])).toBe(true);
      expect(FIELDS[dialect].length).toBeGreaterThan(0);
    }
  });

  it("gives every field a key, a label and a type", () => {
    for (const dialect of DIALECTS) {
      for (const field of FIELDS[dialect]) {
        expect(field.key).toBeTruthy();
        expect(field.label).toBeTruthy();
        expect(["text", "checkbox", "select"]).toContain(field.type);
        if (field.type === "select") expect(field.options.length).toBeGreaterThan(1);
      }
    }
  });

  it("rejects an unknown dialect", () => {
    expect(() => driverConfigFor("sqlite", {})).toThrow(ParameterError);
  });
});

describe("driverConfigFor — SQLite", () => {
  const ctx = { userDir: "/srv/node-red" };
  const lite = (config) => driverConfigFor("sqlite", config, undefined, ctx);

  it("puts a named database in <userDir>/fromcubes-db and turns the switches on by default", () => {
    const c = lite({ sqliteFile: "app" });
    expect(c.file).toBe("/srv/node-red/fromcubes-db/app.db");
    expect(c.directory).toBe("/srv/node-red/fromcubes-db");
    expect(c.readOnly).toBe(false);
    expect(c.wal).toBe(true);
    expect(c.foreignKeys).toBe(true);
    expect(c.busyTimeoutMs).toBe(5000);
  });

  it("keeps an extension it knows, and adds .db otherwise", () => {
    expect(lite({ sqliteFile: "logs.sqlite" }).file).toBe("/srv/node-red/fromcubes-db/logs.sqlite");
    expect(lite({ sqliteFile: "v1.2" }).file).toBe("/srv/node-red/fromcubes-db/v1.2.db");
  });

  it("accepts :memory:, which needs no folder", () => {
    expect(lite({ sqliteFile: ":memory:" })).toMatchObject({ file: ":memory:", directory: undefined });
  });

  it("falls back to the database field", () => {
    expect(lite({ database: "app" }).file).toBe("/srv/node-red/fromcubes-db/app.db");
  });

  it("needs a name", () => {
    expect(() => lite({})).toThrow(/needs a database name/);
  });

  it("refuses anything that is not a plain name", () => {
    for (const name of [
      "/data/app.db",
      "../app",
      "sub/app",
      "sub\\app",
      ".hidden",
      "a..b",
      "app.",
      "con",
      "NUL.db",
      "C:app",
      "a b",
      "x".repeat(101),
    ]) {
      expect(() => lite({ sqliteFile: name }), name).toThrow(ParameterError);
    }
  });

  it("needs to know Node-RED's userDir", () => {
    expect(() => driverConfigFor("sqlite", { sqliteFile: "app" })).toThrow(/userDir/);
  });

  it("honours the switches when turned off", () => {
    const c = lite({
      sqliteFile: "x.db",
      sqliteReadOnly: true,
      sqliteWal: false,
      sqliteForeignKeys: false,
      sqliteBusyTimeoutMs: "250",
    });
    expect(c).toMatchObject({ readOnly: true, wal: false, foreignKeys: false, busyTimeoutMs: 250 });
  });
});
