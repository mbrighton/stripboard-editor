// The printed parts list: resistors carry the colour code their body is drawn with.
const Module = require("module");
const path = require("path");
const OUT = path.join(__dirname, "out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};
const { buildBOM } = require(path.join(OUT, "components/print/bom.js"));
const { DEFAULT_COMPONENTS } = require(path.join(OUT, "data/defaultComponents.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const part = (label, defId, value, pkg) => ({ id: label, defId, label, value, ...(pkg ? { package: pkg } : {}) });
const names = (rows, value) => rows.find((r) => r.value === value)?.bands?.names.join(" ");

console.log("\nbill of materials colour codes");
const rows = buildBOM(
  [
    part("R1", "def-resistor", "10k"), part("R2", "def-resistor", "10k"), part("R3", "def-resistor", "4k7"),
    part("R4", "def-resistor", "10k", "r-mf-quarter"), part("R5", "def-resistor", "bogus"),
    part("C1", "def-capacitor", "100n"),
  ],
  DEFAULT_COMPONENTS,
);
ok(names(rows, "4k7") === "yellow violet red gold", "4k7 reads yellow violet red gold");
const tenK = rows.filter((r) => r.value === "10k");
ok(tenK.length === 2, "carbon and metal film 10k are separate rows");
ok(tenK.some((r) => r.qty === 2 && r.bands.names.join(" ") === "brown black orange gold"), "carbon film: four bands, both parts in one row");
ok(tenK.some((r) => r.qty === 1 && r.bands.names.join(" ") === "brown black black red brown"), "metal film: five bands");
ok(rows.find((r) => r.value === "bogus").bands === null, "a value that is not a resistance has no code");
ok(rows.find((r) => r.defName === "Capacitor").bands === null, "a capacitor has none");
console.log(failed === 0 ? "\nall passed" : `\n${failed} checks FAILED`);
process.exit(failed === 0 ? 0 : 1);
