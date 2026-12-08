// The agent tools against the real project store: parts and pins by label,
// connections by net label, all-or-nothing writes, one undo step per call,
// stale-revision refusal, and the checks that stop two named nets being shorted.
const Module = require("module");
const path = require("path");

const OUT = path.join(__dirname, "out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};

const { useProjectStore } = require(path.join(OUT, "store/useProjectStore.js"));
const { runTool, getRevision } = require(path.join(OUT, "lib/agent/tools.js"));
const { TOOL_DEFS } = require(path.join(OUT, "lib/agent/schema.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const store = () => useProjectStore.getState();
function fresh() {
  store().resetProject();
  useProjectStore.setState({ _history: [], _redoStack: [], canUndo: false, canRedo: false });
}
const run = (name, args) => runTool(name, args);
const netOf = (data, pin) => data.nets.find((n) => n.pins.includes(pin));
const signature = () => JSON.stringify([store().components, store().netLabels, store().schematicWires, store().netAssignments.map((a) => [a.componentId, a.pinId])]);

console.log("\ntool list");
ok(TOOL_DEFS.every((d) => d.name && d.description && d.inputSchema.type === "object"), "every tool has a name, description and schema");
ok(new Set(TOOL_DEFS.map((d) => d.name)).size === TOOL_DEFS.length, "names are unique");

console.log("\nreading an empty design");
fresh();
{
  const r = run("get_design_summary", {});
  ok(r.ok && r.data.parts.length === 0 && r.data.nets.length === 0, "empty summary");
  ok(run("check_design", {}).data.ok === true, "nothing to complain about");
  ok(run("search_parts", { query: "npn" }).data[0].id === "def-npn", "search finds the NPN first");
}

console.log("\nadding parts");
fresh();
{
  const a = run("add_component", { part: "Resistor", value: "10K" });
  const b = run("add_component", { part: "def-resistor", label: "R9", value: "4K7", rotation: 90 });
  const c = run("add_component", { part: "npn" });
  ok(a.ok && a.data.label === "R1" && a.data.value === "10K", "first resistor is R1 with its value");
  ok(b.ok && b.data.label === "R9", "an explicit label is kept");
  ok(c.ok && c.data.label === "Q1" && c.data.package === "to92", "NPN is Q1 on the default package");
  const spots = store().components.map((p) => `${p.schematicPos.x},${p.schematicPos.y}`);
  ok(new Set(spots).size === 3, "parts land on different spots");
  ok(store().components.find((p) => p.label === "R9").schematicRotation === 90, "rotation applied");
  ok(!run("add_component", { part: "resistor", label: "r9" }).ok, "a duplicate label is refused (case ignored)");
  const amb = run("add_component", { part: "transistor" });
  ok(!amb.ok && /def-npn/.test(amb.error) && /def-pnp/.test(amb.error), "an ambiguous part lists its candidates");
  ok(!run("add_component", { part: "zzzz" }).ok, "an unknown part is refused");
  ok(!run("add_component", { part: "Pushbutton", value: "x" }).ok, "a value on a part with none is refused");
  ok(store().components.length === 3, "refused calls changed nothing");
}

console.log("\none undo step per call");
fresh();
{
  run("add_component", { part: "Resistor", label: "R1", value: "1K" });
  const before = signature();
  const depth = store()._history.length;
  run("add_circuit", {
    parts: [{ ref: "R2", part: "Resistor", value: "2K" }, { ref: "R3", part: "Resistor", value: "3K" }],
    connections: [{ net: "GND", pins: ["R2.2", "R3.2", "R1.2"] }],
  });
  ok(store()._history.length === depth + 1, "add_circuit pushed exactly one history entry");
  store().undo();
  ok(signature() === before, "one undo restores the design exactly");
}

console.log("\nconnecting");
fresh();
{
  run("add_circuit", { parts: ["R1", "R2", "R3"].map((ref) => ({ ref, part: "Resistor", value: "1K" })) });
  const j = run("connect", { pins: ["R1.2", "r2.1"] });
  ok(j.ok && j.data.pins.join() === "R1.2,R2.1", "joins two pins, labels and pins case-insensitive");
  const g = run("connect", { pins: ["R2.2", "R3.1"], net: "gnd" });
  ok(g.ok && g.data.net === "gnd", "names a new net");
  const g2 = run("connect", { pins: ["R1.1"], net: "GND" });
  ok(g2.ok && g2.data.net === "gnd", "an existing name is reused whatever its case");
  const nl = run("get_netlist", {}).data;
  ok(netOf(nl, "R1.1").pins.includes("R3.1") && netOf(nl, "R1.1").pins.includes("R2.2"), "R1.1 joined the GND net");
  ok(netOf(nl, "R1.2").pins.join() === "R1.2,R2.1", "the first net is untouched");
  ok(nl.unconnectedPins.join() === "R3.2", "R3.2 is the one pin left on no net");
  const again = run("connect", { pins: ["R1.1", "R2.2"] });
  ok(again.ok && again.data.net === "gnd", "joining pins already together is harmless");
}

console.log("\nrefusing a short");
fresh();
{
  run("add_circuit", {
    parts: ["R1", "R2", "R3", "R4"].map((ref) => ({ ref, part: "Resistor", value: "1K" })),
    connections: [{ net: "GND", pins: ["R1.1", "R2.1"] }, { net: "3V3", pins: ["R3.1", "R4.1"] }],
  });
  const before = signature();
  const depth = store()._history.length;
  const r = run("connect", { pins: ["R1.1", "R3.1"] });
  ok(!r.ok && /short/.test(r.error), "two named nets are not joined");
  ok(signature() === before && store()._history.length === depth, "the refused short left the design and history alone");
  const r2 = run("connect", { pins: ["R1.2"], net: "3V3" });
  ok(r2.ok, "a free pin may join a named net");
  const afterGood = signature();
  const depthGood = store()._history.length;
  const r3 = run("connect", { pins: ["R1.1"], net: "3V3" });
  ok(!r3.ok && /short/.test(r3.error), "naming a pin's net differently is refused");
  ok(signature() === afterGood && store()._history.length === depthGood && store()._redoStack.length === 0, "that refusal changed nothing either");
  store().undo();
  ok(netOfAll("R1.2") === undefined, "undo of the one good connect leaves R1.2 free");
}
function netOfAll(pin) {
  return run("get_netlist", {}).data.nets.find((n) => n.pins.includes(pin));
}

console.log("\nall or nothing");
fresh();
{
  run("add_component", { part: "Resistor", label: "R1" });
  const before = signature();
  const depth = store()._history.length;
  const r = run("add_circuit", {
    parts: [{ ref: "R2", part: "Resistor" }, { ref: "Q1", part: "NPN Transistor" }],
    connections: [{ net: "A", pins: ["R1.1", "R2.1"] }, { net: "B", pins: ["Q1.Base", "R2.2"] }],
  });
  ok(!r.ok && /no pin "Base"/.test(r.error) && /B/.test(r.error), "a bad pin is reported with the part's pins");
  ok(signature() === before, "the design is exactly as it was");
  ok(store()._history.length === depth && store()._redoStack.length === 0, "history and redo are left clean");
  const dupe = run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }] });
  ok(!dupe.ok && signature() === before, "a duplicate ref is refused before anything changes");
}

console.log("\npins by id or name");
fresh();
{
  run("add_circuit", { parts: [{ ref: "Q1", part: "NPN Transistor" }, { ref: "Q2", part: "PNP Transistor" }, { ref: "R1", part: "Resistor" }] });
  ok(run("connect", { pins: ["Q1.b", "R1.1"] }).ok, "by name, any case");
  ok(run("connect", { pins: ["Q2.3", "R1.2"] }).ok, "by id");
  const nl = run("get_netlist", {}).data;
  ok(netOf(nl, "Q2.E") !== undefined, "pin 3 of the PNP is its emitter");
  ok(!run("connect", { pins: ["Q1.x", "R1.1"] }).ok, "a missing pin is refused");
  ok(!run("connect", { pins: ["R1.1"] }).ok, "one pin and no net is refused");
  ok(!run("connect", { pins: ["R7.1", "R1.1"] }).ok, "a missing part is refused");
}

console.log("\nthe one-PNP LED circuit, built with add_circuit");
fresh();
{
  const r = run("add_circuit", {
    parts: [
      { ref: "Q7", part: "PNP Transistor", value: "S8550", package: "to92-ebc" },
      { ref: "R5", part: "Resistor", value: "33K" },
      { ref: "R6", part: "Resistor", value: "1K" },
      { ref: "D1", part: "LED", value: "yellow" },
    ],
    connections: [
      { net: "RECOVERY", pins: ["R5.1"] },
      { net: "Recovery_Base", pins: ["R5.2", "Q7.B"] },
      { net: "GND", pins: ["Q7.C"] },
      { net: "Recovery_LED_K", pins: ["Q7.E", "D1.K"] },
      { net: "Recovery_LED_A", pins: ["D1.A", "R6.2"] },
      { net: "3V3", pins: ["R6.1"] },
    ],
  });
  ok(r.ok, `built in one call${r.ok ? "" : ": " + r.error}`);
  const nl = run("get_netlist", {}).data;
  const pins = (name) => (nl.nets.find((n) => n.name === name) || { pins: [] }).pins.join();
  ok(pins("Recovery_Base") === "Q7.B,R5.2", "base net: Q7.B and R5.2");
  ok(pins("Recovery_LED_K") === "D1.K,Q7.E", "LED cathode joins the emitter");
  ok(pins("Recovery_LED_A") === "D1.A,R6.2", "LED anode joins R6");
  ok(pins("GND") === "Q7.C" && pins("3V3") === "R6.1" && pins("RECOVERY") === "R5.1", "rails and the signal net");
  ok(store().components.find((c) => c.label === "Q7").package === "to92-ebc", "the E-B-C package is set");
  const kinds = Object.fromEntries(store().netLabels.map((l) => [l.name, l.kind]));
  ok(kinds.GND === "gnd" && kinds["3V3"] === "power" && kinds.RECOVERY === "label", "flag kinds follow the names");
  ok(run("check_design", {}).data.issues.every((i) => !/no net/.test(i)), "no pin is left floating");
}

console.log("\nvalues and packages");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "Q1", part: "PNP Transistor" }] });
  ok(run("set_value", { component: "R1", value: " 2K2 " }).data.value === "2K2", "set_value trims");
  ok(!run("set_value", { component: "Nope", value: "1" }).ok, "set_value on a missing part is refused");
  const bad = run("set_package", { component: "Q1", package: "dip" });
  ok(!bad.ok && /to92-ebc/.test(bad.error), "an unfitting package lists the choices");
  ok(run("set_package", { component: "Q1", package: "to92-ebc" }).data.package === "to92-ebc", "set_package works");
  ok(run("list_components", {}).data.find((c) => c.label === "Q1").packageChoices.includes("to220-ecb"), "list_components shows the choices");
}

console.log("\nrevisions and arguments");
fresh();
{
  const r0 = run("get_design_summary", {}).revision;
  ok(run("add_component", { part: "Resistor", baseRevision: r0 }).ok, "a current revision is accepted");
  const stale = run("add_component", { part: "Resistor", baseRevision: r0 });
  ok(!stale.ok && /changed since/.test(stale.error), "the same revision is stale after a change");
  ok(stale.revision === getRevision() && getRevision() > r0, "the refusal carries the current revision");
  store().updateComponentValue(store().components[0].id, "9K");
  ok(getRevision() > r0, "a user edit moves the revision");
  ok(!run("connect", { pins: "R1.1" }).ok, "a non-array is rejected by the schema check");
  ok(!run("add_component", {}).ok, "a missing required argument is rejected");
  ok(!run("add_component", { part: "Resistor", colour: "red" }).ok, "an unknown argument is rejected");
  ok(!run("nope", {}).ok, "an unknown tool is rejected");
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
