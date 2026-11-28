import { defineConfig } from "vitest/config";

// Three projects, because @aaqu/fromcubes-db has two suites that cannot share
// the default pool: its node tests boot Node-RED (one file at a time), and its
// integration suite needs Docker. `npm test` runs `unit` and `db-nodes`;
// `npm run test:integration` is the Docker one, run by hand or on the
// self-hosted runner (.github/workflows/db-integration.yml).
const DB = "packages/fromcubes-db/tests";

export default defineConfig({
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["tests/**/*.test.js", "packages/*/tests/**/*.test.js"],
          exclude: ["**/node_modules/**", `${DB}/nodes/**`, `${DB}/integration/**`],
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
