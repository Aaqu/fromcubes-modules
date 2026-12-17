// Writes nodes/icons/fromcubes-mbus-tcp.svg: the fromcubes mark exactly as the
// fromcubes-db icon has it (traced there), with another badge cut out of it.
// The badge is the "gauge" icon from Lucide (ISC, see THIRD-PARTY-NOTICES.md).
import { readFileSync, writeFileSync } from "node:fs";

const source = new URL("../../fromcubes-db/nodes/icons/fromcubes-db.svg", import.meta.url);
const target = new URL("../nodes/icons/fromcubes-mbus-tcp.svg", import.meta.url);

// The gauge is wider than the database icon the layout was made for; at 0.9 it
// takes the same width and stays inside the canvas.
const GAUGE = `    <g transform="translate(1.2 1.2) scale(0.9)">
      <path d="m12 14 4-4"/>
      <path d="M3.34 19a10 10 0 1 1 17.32 0"/>
    </g>`;

let badges = 0;
const svg = readFileSync(source, "utf8")
  .replace(/ {4}<ellipse[\s\S]*?(?=\n *<\/g>)/g, () => (badges++, GAUGE))
  .replace('the "database" icon', 'the "gauge" icon')
  .replace("tools/build-icon.mjs", "fromcubes-db's tools/build-icon.mjs");
if (badges !== 2) throw new Error(`expected the badge twice (mask and drawing), found it ${badges} times`);
writeFileSync(target, svg);
