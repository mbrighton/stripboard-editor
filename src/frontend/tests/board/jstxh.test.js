// The keyed JST XH headers: a housing one hole wider than the pins on every
// side, pins down the middle column, pin 1 first, key turning with the part.
const Module = require("module");
const path = require("path");
const OUT = path.join(__dirname, "out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};
const { DEFAULT_COMPONENTS } = require(path.join(OUT, "data/defaultComponents.js"));
const { rigidBody } = require(path.join(OUT, "components/stripboard/partGeometry.js"));
const { resolvePackage, packageOptions } = require(path.join(OUT, "components/stripboard/packageBodies.js"));
const { getSymbolDef } = require(path.join(OUT, "data/symbolDefs.js"));
const { rigidShape } = require(path.join(OUT, "components/stripboard/rigidBodies.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const find = (n) => DEFAULT_COMPONENTS.find((d) => d.id === `def-jst-xh-${n}`);

console.log("\ncatalogue");
ok([2, 3, 4, 5, 6, 7, 8].every((n) => find(n)), "2 to 8 pins are all defined");
ok(!find(1) && !find(9), "and nothing outside that range");
ok(find(3).category === "connector" && find(3).defaultLabelPrefix === "J", "a connector, labelled J");

console.log("\nfootprint");
for (const n of [2, 3, 8]) {
  const d = find(n);
  ok(d.width === 3 && d.height === n + 2, `${n}-pin covers ${n + 2} rows by 3 columns`);
  ok(d.pins.length === n && d.pins.every((p, i) => p.offsetCol === 1 && p.offsetRow === i + 1 && p.id === String(i + 1)), `${n}-pin: pins down the middle column, pin 1 first`);
  const cells = new Set((d.bodyCells ?? []).map((c) => `${c.row},${c.col}`));
  ok(cells.size === 3 * (n + 2) - n, `${n}-pin: every other hole is body`);
  ok(d.pins.every((p) => !cells.has(`${p.offsetRow},${p.offsetCol}`)), `${n}-pin: no pin is body`);
}

console.log("\npackage and drawing");
{
  const d = find(3);
  ok(packageOptions(d).length === 1 && resolvePackage(d).spec.shape === "xh", "one package, the keyed housing");
  const body = rigidBody(d, { row: 10, col: 10 }, 0);
  ok(body.minRow === 10 && body.maxRow === 14 && body.minCol === 10 && body.maxCol === 12, `housing stays inside the 5x3 holes (got ${JSON.stringify(body)})`);
  for (const rot of [0, 90, 180, 270]) {
    const b = rigidBody(d, { row: 10, col: 10 }, rot);
    const rows = Math.round(b.maxRow - b.minRow + 1), cols = Math.round(b.maxCol - b.minCol + 1);
    ok((rot % 180 === 0 ? [rows, cols] : [cols, rows]).join() === "5,3", `rotation ${rot}: footprint still 5 by 3 (${rows}x${cols})`);
  }
  // The key is two ribs in line with the first and last pins, on the side the part faces
  const geom = (rotation) => ({ pins: [-1, 0, 1].map((k, i) => rotation % 180 === 0 ? { x: 0, y: k * 2.54, id: String(i + 1) } : { x: k * 2.54, y: 0, id: String(i + 1) }), width: 5.08, height: 7.62, rotation });
  const spec = resolvePackage(d).spec;
  const ribs = (rot) => rigidShape(spec, geom(rot)).pieces.filter((x) => x.t === "rect" && x.w < 2.5 && x.h < 2.5 && x.fill === spec.fill).map((p) => ({ x: p.x + p.w / 2, y: p.y + p.h / 2 }));
  const r0 = ribs(0);
  ok(r0.length === 2 && r0.every((r) => r.x > 0) && r0.map((r) => r.y).sort((a, b) => a - b).join() === "-2.54,2.54", "rotation 0: two ribs on the +col side, at the first and last pins");
  const r180 = ribs(180);
  ok(r180.length === 2 && r180.every((r) => r.x < 0), "rotation 180: both on the -col side");
  const r90 = ribs(90);
  ok(r90.length === 2 && r90.every((r) => r.y > 0) && r90.map((r) => r.x).sort((a, b) => a - b).join() === "-2.54,2.54", "rotation 90: on the +row side, still at the end pins");
}

console.log("\nsymbol");
{
  const s = getSymbolDef("jst-xh-4");
  ok(s && s.pins.length === 4 && s.pins[0].pinId === "1", "a 4-pin symbol with pins 1 to 4");
  ok(s.bodyPaths.some((p) => p.fill === "currentColor"), "pin 1 is marked");
  const tabs = s.bodyPaths.filter((p) => /^M 10 /.test(p.d));
  ok(tabs.length === 2 && tabs.every((t) => t.d.includes("L 6 ")), "two key tabs project inward from the key side");
  const ys = tabs.map((t) => Number(t.d.split(" ")[2]) + 2).sort((a, b) => a - b);
  ok(ys[0] === s.pins[0].stubStart.y && ys[1] === s.pins[3].stubStart.y, "in line with the first and last pins");
  ok(find(4).symbol === "jst-xh-4", "and the part uses it");
}

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log("\nall passed");
