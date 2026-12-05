import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const mysql = require("../../lib/adapters/mysql");
const { ConnectionError } = require("../../lib/errors");

describe("MySQL error translation", () => {
  it("reports a refused RSA key fetch as a connection problem", () => {
    // mysql2 >= 3.26: caching_sha2_password without TLS and without allowPublicKeyRetrieval.
    const err = Object.assign(new Error("Server requested authentication using caching_sha2_password"), {
      code: "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED",
      fatal: true,
    });
    const translated = mysql.translateError(err);
    expect(translated).toBeInstanceOf(ConnectionError);
    expect(translated.driverCode).toBe("PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED");
  });
});
