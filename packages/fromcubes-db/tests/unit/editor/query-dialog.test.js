import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const html = fs.readFileSync(path.join(__dirname, "../../../nodes/query.html"), "utf8");

describe("query node dialog (nodes/query.html)", () => {
  it("colours the connection badge for the canvas, not for a node body", () => {
    const rule = html.match(/\.fromcubes-db-conn-badge div \{([^}]*)\}/);
    expect(rule).toBeTruthy();
    // The badge sits on the workspace: the status text's variable follows the
    // theme's canvas; the node label's stays dark on dark themes.
    expect(rule[1]).toMatch(/color:\s*var\(--red-ui-secondary-text-color,/);
    expect(rule[1]).not.toMatch(/node-label-color/);
    expect(rule[1]).not.toMatch(/opacity/);
  });
});
