import { defineConfig } from "vitest/config";

// Four projects, because some suites cannot share the default pool: the node
// tests of @aaqu/fromcubes-db and @aaqu/fromcubes-mbus-tcp boot Node-RED (one file
// at a time), and the integration suite of fromcubes-db needs Docker. `npm test`
// runs all but that one;
// `npm run test:integration` is the Docker one, run by hand or on GitHub's
// runners (.github/workflows/db-integration.yml).
const DB = "packages/fromcubes-db/tests";
const MBUS = "packages/fromcubes-mbus-tcp/tests";

export default defineConfig({
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.js", "packages/*/tests/**/*.test.js"],
          exclude: ["**/node_modules/**", `${DB}/nodes/**`, `${DB}/integration/**`, `${MBUS}/nodes/**`],
        },
      },
      {
        // Drives packages/fromcubes-db/nodes/*.js through node-red-node-test-helper.
        extends: true,
        test: {
          name: "db-nodes",
          include: [`${DB}/nodes/**/*.test.js`],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          fileParallelism: false,
        },
      },
      {
        // Drives packages/fromcubes-mbus-tcp/nodes/*.js the same way, against a simulated gateway.
        extends: true,
        test: {
          name: "mbus-nodes",
          include: [`${MBUS}/nodes/**/*.test.js`],
          testTimeout: 30_000,
          hookTimeout: 30_000,
          fileParallelism: false,
        },
      },
      {
        // Real databases in Docker via testcontainers. Oracle's first pull is slow.
        extends: true,
        test: {
          name: "db-integration",
          include: [`${DB}/integration/**/*.test.js`],
          testTimeout: 120_000,
          hookTimeout: 600_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
