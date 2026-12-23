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
const { runTool, runToolAsync, getRevision, setWritesAllowed } = require(path.join(OUT, "features/agent/tools.js"));
const { stripboardMap } = require(path.join(OUT, "components/stripboard/boardPattern.js"));
const { registerAutoLayout, registerBranches, registerViewRenderer } = require(path.join(OUT, "features/agent/browser.js"));
const { TOOL_DEFS, BATCHABLE } = require(path.join(OUT, "features/agent/schema.js"));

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
  const wrongName = run("set_value", { label: "R1", value: "1K" });
  ok(!wrongName.ok && /component is required/.test(wrongName.error) && /"label" is not an argument/.test(wrongName.error) && /takes component, value/.test(wrongName.error), "a wrongly named argument is pointed at the right one");
  ok(!run("add_component", { part: "Resistor", colour: "red" }).ok, "an unknown argument is rejected");
  ok(!run("nope", {}).ok, "an unknown tool is rejected");
}

console.log("\nremoving, renaming and undoing");
fresh();
{
  run("add_circuit", {
    parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }, { ref: "C1", part: "def-capacitor" }],
    connections: [{ net: "SIG", pins: ["R1.2", "R2.1"] }, { net: "GND", pins: ["R2.2", "C1.2"] }],
  });
  const labelsBefore = store().netLabels.length;
  const rm = run("remove_component", { component: "R2" });
  ok(rm.ok && !store().components.some((c) => c.label === "R2"), "remove_component deletes the part");
  ok(rm.data.netLabelsRemoved === 2 && store().netLabels.length === labelsBefore - 2, "its own net labels go with it");
  const nets = run("get_netlist", {}).data.nets;
  ok(!nets.some((n) => n.pins.some((p) => p.startsWith("R2."))), "no net mentions it any more");
  ok(!run("remove_component", { component: "R2" }).ok, "removing a missing part is refused");

  run("connect", { pins: ["R1.1", "C1.1"] });
  const rn = run("rename_net", { net: "SIG", name: "SENSE" });
  ok(rn.ok && rn.data.pins.join() === "R1.2", "a net left with one pin can still be renamed");
}
fresh();
{
  run("add_circuit", {
    parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }],
    connections: [{ net: "SIG", pins: ["R1.2", "R2.1"] }, { net: "GND", pins: ["R1.1", "R2.2"] }],
  });
  const rn = run("rename_net", { net: "sig", name: "SENSE" });
  ok(rn.ok && rn.data.name === "SENSE" && rn.data.pins.join() === "R1.2,R2.1", "rename_net renames, case ignored on lookup");
  ok(run("get_netlist", {}).data.nets.every((n) => n.name !== "SIG"), "the old name is gone");
  const join = run("rename_net", { net: "SENSE", name: "gnd" });
  ok(!join.ok && /join/.test(join.error), "renaming onto another net is refused");
  ok(!run("rename_net", { net: "NOPE", name: "X" }).ok, "an unknown net is refused");
  ok(!run("rename_net", { net: "SENSE", name: "  " }).ok, "an empty name is refused");
}
fresh();
{
  ok(!run("undo", {}).ok, "undo with nothing done is refused");
  run("add_component", { part: "Resistor" });
  run("add_component", { part: "Resistor" });
  ok(store().components.length === 2, "two parts added");
  ok(run("undo", {}).ok && store().components.length === 1, "undo takes back the last tool change");
  ok(!run("undo", {}).ok, "a second undo is refused");
  run("add_component", { part: "Resistor" });
  store().updateComponentValue(store().components[0].id, "9K");
  const n = store().components.length;
  const u = run("undo", {});
  ok(!u.ok && /someone else/.test(u.error) && store().components.length === n, "undo is refused after a user edit, and nothing changes");
  run("set_value", { component: store().components[0].label, value: "9K" });
  ok(run("set_value", { component: store().components[0].label, value: "9K" }).ok, "a no-op write succeeds");
  ok(run("undo", {}).ok && store().components[0].value === "9K", "undoing a no-op write leaves the user's earlier edit alone");
}

console.log("\nplacing on the board");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }, { ref: "U1", part: "def-555" }] });
  const rows = store().board.rows, cols = store().board.cols;
  const p = run("place_on_board", { component: "R1", row: 2, col: 2 });
  ok(p.ok && p.data.row === 2 && p.data.col === 2, "a resistor is placed");
  ok(run("get_board_state", {}).data.placed.some((c) => c.label === "R1"), "board state shows it");
  const clash = run("place_on_board", { component: "R2", row: 2, col: 2 });
  ok(!clash.ok && /overlap R1/.test(clash.error), "an overlapping spot is refused");
  ok(run("place_on_board", { component: "R2", row: 2, col: 4 }).ok, "a free spot is accepted");
  const off = run("place_on_board", { component: "U1", row: rows - 1, col: cols - 1 });
  ok(!off.ok && /off the/.test(off.error), "a spot that runs off the board is refused");
  ok(run("place_on_board", { component: "R1", row: 6, col: 6 }).ok, "a placed part can be moved");
  ok(!run("place_on_board", { component: "R1", row: -1, col: 0 }).ok, "a negative row is refused by the schema check");
  ok(run("place_on_board", { component: "R1", row: 6, col: 6 }).ok, "placing where it already is is fine (not its own overlap)");
}

console.log("\njumper wires and cuts");
fresh();
{
  run("add_circuit", {
    parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }, { ref: "R3", part: "Resistor" }],
    connections: [{ net: "A", pins: ["R1.1", "R3.1"] }, { net: "B", pins: ["R2.1"] }, { net: "LINK", pins: ["R1.2", "R2.2"] }],
  });
  run("place_on_board", { component: "R1", row: 2, col: 2 });
  run("place_on_board", { component: "R2", row: 8, col: 2 });
  run("place_on_board", { component: "R3", row: 6, col: 8 });
  // stand the resistors up, so each pin has a strip of its own
  for (const c of store().components.filter((x) => x.boardPos)) store().setFlexibleEndPos(c.id, { row: c.boardPos.row + 3, col: c.boardPos.col });
  const st0 = run("get_board_state", {}).data;
  ok(Array.isArray(st0.wires) && Array.isArray(st0.cuts) && st0.status && Array.isArray(st0.status.incompleteNets), "get_board_state lists wires, cuts and a status");
  const gs = run("get_strips", {});
  ok(gs.ok && gs.data.strips.length > 0 && gs.data.pinHoles["R1.1"] === "2,2", "get_strips lists strips and the hole of each pin");
  ok(gs.data.strips.some((x) => x.pins.includes("R1.1") && x.nets.includes("A") && x.from.split(",")[0] === "2"), "the strip holding R1.1 names its net and starts on its row");
  ok(run("get_strips", { includeEmpty: true }).data.strips.length >= gs.data.strips.length, "includeEmpty lists at least as many strips");
  {
    const { rows, cols } = store().board;
    store().setBoardPattern({ name: "test", map: stripboardMap(rows, cols) });
    const pg = run("get_strips", {});
    ok(pg.ok && pg.data.strips.length > 0, "get_strips works on a board with a pattern");
    ok(run("get_board_state", {}).data.autoLayoutAvailable === false, "a patterned board reports auto-layout unavailable");
    store().setBoardPattern(null);
  }
  ok(run("get_strips", { bogus: 1 }).ok === false, "get_strips refuses stray arguments");
  ok(st0.status.incompleteNets.includes("A") && st0.status.shorts.length === 0, "net A is not whole yet and nothing is shorted");

  const w = run("add_board_wire", { from: "R1.1", to: "R3.1" });
  ok(w.ok && w.data.from === "2,2" && w.data.to === "6,8" && typeof w.data.id === "string", "a wire between two pins is added");
  ok(!w.data.status.incompleteNets.includes("A"), "and net A is whole afterwards");
  ok(run("get_board_state", {}).data.wires[0].id === w.data.id, "the wire is listed with its id");
  ok(!run("add_board_wire", { from: "6,8", to: "R1.1" }).ok, "the same wire the other way round is refused");
  ok(/different holes/.test(run("add_board_wire", { from: "5,5", to: "5,5" }).error), "a wire from a hole to itself is refused");
  ok(/no hole/.test(run("add_board_wire", { from: "5,5", to: "99,99" }).error), "an end off the board is refused");
  ok(/No part is labelled/.test(run("add_board_wire", { from: "5,5", to: "Q9.1" }).error), "a missing part is refused");
  run("add_component", { part: "Resistor", label: "R4" });
  ok(/not on the board/.test(run("add_board_wire", { from: "5,5", to: "R4.1" }).error), "a part that is not on the board is refused");

  const before = signature();
  const short = run("add_board_wire", { from: "R1.1", to: "R2.1" });
  ok(!short.ok && /short nets/.test(short.error) && /A/.test(short.error) && /B/.test(short.error), "a wire that bridges two nets is refused, naming them");
  ok(signature() === before && run("get_board_state", {}).data.wires.length === 1, "and the design is left as it was");

  ok(run("add_board_wire", { from: "5,5", to: "5,6" }).ok, "a wire between free holes is fine");
  const rm = run("remove_board_wire", { wire: w.data.id });
  ok(rm.ok && run("get_board_state", {}).data.wires.length === 1, "remove_board_wire removes it");
  ok(!run("remove_board_wire", { wire: "nope" }).ok, "an unknown wire is refused");
  ok(run("undo", {}).ok && run("get_board_state", {}).data.wires.some((x) => x.id === w.data.id), "removing a wire is one undo step");

  const c = run("add_cut", { row: 4, col: 4 });
  ok(c.ok && c.data.cut.kind === "between" && run("get_board_state", {}).data.cuts.some((x) => x.row === 4 && x.col === 4), "add_cut makes a cut between holes");
  ok(/already there/.test(run("add_cut", { row: 4, col: 4 }).error), "a duplicate cut is refused");
  ok(run("add_cut", { row: 4, col: 4, kind: "hole" }).ok, "a hole cut at the same place is a different cut");
  ok(/pin sits/.test(run("add_cut", { row: 2, col: 2, kind: "hole" }).error), "a pin's hole cannot be drilled");
  ok(/wire ends/.test(run("add_cut", { row: 5, col: 5, kind: "hole" }).error), "nor can a wire end's hole");
  ok(!run("add_cut", { row: 500, col: 1 }).ok && /does not fit/.test(run("add_cut", { row: 500, col: 1 }).error), "a cut off the board is refused");
  ok(/pattern/.test(run("add_cut", { row: 3, col: 3, kind: "below" }).error), '"below" is refused on a plain board');
  ok(run("get_board_state", {}).data.autoLayoutAvailable === true, "a plain board reports auto-layout available");
  ok(run("remove_cut", { row: 4, col: 4, kind: "hole" }).ok && run("get_board_state", {}).data.cuts.length === 1, "remove_cut mends one");
  ok(/no between cut/.test(run("remove_cut", { row: 9, col: 9 }).error), "an absent cut is refused");

  // a cut can split a net: the status says so
  run("add_board_wire", { from: "R1.1", to: "R3.1" });
  ok(run("get_board_state", {}).data.status.incompleteNets.includes("A") === false, "net A whole again");
  const s2 = run("add_cut", { row: 2, col: 4 });
  ok(s2.ok, "a cut on a row with a part pin");
  setWritesAllowed(false);
  ok(!run("add_board_wire", { from: "7,7", to: "7,8" }).ok && !run("add_cut", { row: 1, col: 1 }).ok, "read-only mode refuses wires and cuts");
  setWritesAllowed(true);
}

console.log("\nhighlighting");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }], connections: [{ net: "SIG", pins: ["R1.2", "R2.1"] }] });
  const rev = getRevision();
  const net = run("highlight", { net: "sig" });
  ok(net.ok && net.data.highlighted === "SIG" && net.data.pins.join() === "R1.2,R2.1", "a net is highlighted, name case ignored, and its pins listed");
  ok(store().highlightedNetId === store().nets.find((n) => n.name === "SIG").id && store().highlightedPartId === null, "the editor's net highlight is set");
  const part = run("highlight", { component: "r2" });
  ok(part.ok && part.data.highlighted === "R2" && store().highlightedPartId === store().components.find((c) => c.label === "R2").id && store().highlightedNetId === null, "a part replaces it");
  ok(getRevision() === rev, "highlighting does not change the design's revision");
  ok(run("highlight", {}).ok && store().highlightedPartId === null && store().highlightedNetId === null, "no argument clears it");
  ok(!run("highlight", { net: "SIG", component: "R1" }).ok, "both at once is refused");
  ok(/No net is named/.test(run("highlight", { net: "NOPE" }).error) && /No part is labelled/.test(run("highlight", { component: "Z9" }).error), "unknown names are refused");
  store().setShowHighlights(false);
  ok(/switched off/.test(run("highlight", { net: "SIG" }).data.note), "it says when the user has highlights switched off");
  store().setShowHighlights(true);
  setWritesAllowed(false);
  ok(run("highlight", { net: "SIG" }).ok, "it works in read-only mode");
  setWritesAllowed(true);
  store().clearHighlight();
}

console.log("\nbundled changes (propose_changes)");
fresh();
{
  const writes = TOOL_DEFS.filter((d) => !d.readOnly).map((d) => d.name);
  const left = writes.filter((n) => !BATCHABLE.includes(n)).sort();
  ok(BATCHABLE.every((n) => writes.includes(n)), "every bundled tool is a real write tool");
  ok(left.join() === "create_branch,edit_notes,propose_changes,run_auto_layout,save_project,switch_branch,undo,write_notes", "only undo, notes, branches, saving, auto-layout and the bundle itself are left out");

  const depth0 = store()._history.length;
  const ok1 = run("propose_changes", {
    title: "Pull-down on SIG",
    changes: [
      { tool: "add_component", args: { part: "Resistor", label: "R7", value: "10K" } },
      { tool: "add_component", args: { part: "Resistor", label: "R8" } },
      { tool: "set_value", args: { component: "R8", value: "4K7" } },
      { tool: "connect", args: { pins: ["R7.1", "R8.1"], net: "SIG" } },
    ],
  });
  ok(ok1.ok && ok1.data.title === "Pull-down on SIG" && ok1.data.steps.length === 4, "the steps run in order and each result is returned");
  ok(store().components.length === 2 && store().components.find((c) => c.label === "R8").value === "4K7", "a later step sees what an earlier one made");
  ok(run("get_netlist", {}).data.nets.some((n) => n.name === "SIG" && n.pins.join() === "R7.1,R8.1"), "the connection is made");
  ok(store()._history.length === depth0 + 1, "the whole bundle is one undo step");
  ok(run("undo", {}).ok && store().components.length === 0, "and undo takes all of it back");
}
fresh();
{
  run("add_component", { part: "Resistor", label: "R1" });
  const before = signature();
  const depth = store()._history.length;
  const bad = run("propose_changes", {
    title: "Will fail",
    changes: [
      { tool: "add_component", args: { part: "Resistor", label: "R2" } },
      { tool: "set_value", args: { component: "R2", value: "1K" } },
      { tool: "connect", args: { pins: ["R2.1", "Z9.1"], net: "X" } },
      { tool: "add_component", args: { part: "Resistor", label: "R3" } },
    ],
  });
  ok(!bad.ok && /Step 3 \(connect\) failed/.test(bad.error) && /No part is labelled/.test(bad.error) && /Nothing was changed/.test(bad.error), "a failing step is named, with the reason");
  ok(signature() === before && store()._history.length === depth && !store().canRedo, "and nothing at all is kept, history and redo included");

  const nested = run("propose_changes", { title: "t", changes: [{ tool: "propose_changes", args: {} }] });
  ok(!nested.ok && /must be one of/.test(nested.error), "a bundle inside a bundle is refused by the schema");
  const auto = run("propose_changes", { title: "t", changes: [{ tool: "run_auto_layout", args: {} }] });
  ok(!auto.ok && /must be one of/.test(auto.error), "auto-layout is refused");
  const rev = run("propose_changes", { title: "t", changes: [{ tool: "set_value", args: { component: "R1", value: "1", baseRevision: 1 } }] });
  ok(!rev.ok && /baseRevision on propose_changes/.test(rev.error), "a step may not carry its own baseRevision");
  const args = run("propose_changes", { title: "t", changes: [{ tool: "set_value", args: { component: "R1" } }] });
  ok(!args.ok && /Step 1 \(set_value\): args.value is required/.test(args.error), "a step with bad arguments is refused before anything runs");
  ok(!run("propose_changes", { title: "  ", changes: [{ tool: "set_value", args: { component: "R1", value: "1" } }] }).ok, "a blank title is refused");
  ok(!run("propose_changes", { title: "t", changes: [] }).ok, "an empty list is refused");
  ok(signature() === before, "none of those refusals changed anything");

  const stale = run("propose_changes", { title: "t", baseRevision: getRevision() - 1, changes: [{ tool: "set_value", args: { component: "R1", value: "1" } }] });
  ok(!stale.ok && /changed since/.test(stale.error), "a stale revision is refused");
  setWritesAllowed(false);
  ok(!run("propose_changes", { title: "t", changes: [{ tool: "set_value", args: { component: "R1", value: "1" } }] }).ok, "read-only mode refuses it");
  setWritesAllowed(true);

  const many = Array.from({ length: 51 }, () => ({ tool: "set_value", args: { component: "R1", value: "1" } }));
  ok(/Too many steps/.test(run("propose_changes", { title: "t", changes: many }).error), "more than fifty steps is refused");

  // a bundle can use the board tools
  const board = run("propose_changes", {
    title: "Place and wire",
    changes: [
      { tool: "add_component", args: { part: "Resistor", label: "R9" } },
      { tool: "place_on_board", args: { component: "R1", row: 2, col: 2 } },
      { tool: "place_on_board", args: { component: "R9", row: 8, col: 2 } },
      { tool: "add_board_wire", args: { from: "2,2", to: "R9.1" } },
    ],
  });
  ok(board.ok && board.data.board && store().board.wires.length === 1, "board steps work too, and the board's status is returned");
}
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }], connections: [{ net: "A", pins: ["R1.1"] }, { net: "B", pins: ["R2.1"] }] });
  run("place_on_board", { component: "R1", row: 2, col: 2 });
  run("place_on_board", { component: "R2", row: 8, col: 2 });
  for (const c of store().components) store().setFlexibleEndPos(c.id, { row: c.boardPos.row + 3, col: c.boardPos.col });
  const before = signature();
  const short = run("propose_changes", {
    title: "Join A and B",
    changes: [
      { tool: "add_component", args: { part: "Resistor", label: "R5" } },
      { tool: "add_board_wire", args: { from: "R1.1", to: "R2.1" } },
    ],
  });
  ok(!short.ok && /Step 2 \(add_board_wire\) failed/.test(short.error) && /short nets/.test(short.error), "a step that would short two nets fails the bundle");
  ok(signature() === before && !store().components.some((c) => c.label === "R5") && store().board.wires.length === 0, "and the earlier steps are rolled back with it");
}

console.log("\nauto-layout, which only the open editor page can run");
console.log("\nschematic positions, wires and disconnecting");
fresh();
{
  const a = run("add_component", { part: "Resistor", label: "R1", x: 100, y: 100 });
  ok(a.ok && run("get_schematic", {}).data.components[0].x === 100, "add_component places a part at an exact spot");
  ok(!run("add_component", { part: "Resistor", x: 100 }).ok, "x without y is refused");
  const clash = run("add_component", { part: "Resistor", label: "R9", x: 100, y: 100 });
  ok(!clash.ok && /overlap R1/.test(clash.error), "a spot on top of another part is refused");
  ok(run("add_component", { part: "Resistor", label: "R2", x: 300, y: 100 }).ok, "a free spot is accepted");
  const sch = run("get_schematic", {}).data;
  const r1 = sch.components.find((c) => c.label === "R1");
  ok(sch.grid > 0 && r1.pins.length === 2 && r1.pins.every((p) => typeof p.x === "number") && r1.bounds.maxX > r1.bounds.minX, "get_schematic gives grid, pins with positions and bounds");
  const p1 = r1.pins[0], p2 = sch.components.find((c) => c.label === "R2").pins[0];
  const w = run("add_schematic_wire", { from: "R1.2", to: "R2.1" });
  ok(w.ok && w.data.wires.length >= 1, "a wire is drawn between two pins");
  const net = run("get_netlist", {}).data.nets.find((n) => n.pins.includes("R1.2"));
  ok(net && net.pins.includes("R2.1"), "the wire puts the pins on one net");
  ok(run("get_schematic", {}).data.wires.length === w.data.wires.length, "get_schematic lists the wire");
  ok(!run("add_schematic_wire", { from: "R1.2", to: "R1.2" }).ok, "a wire needs two different ends");
  ok(!run("add_schematic_wire", { from: "R1.1", to: "nonsense" }).ok, "a bad end is refused");

  const m = run("move_component", { component: "R2", x: 300, y: 200 });
  ok(m.ok && m.data.y === 200, "move_component moves to an exact spot");
  ok(run("get_netlist", {}).data.nets.find((n) => n.pins.includes("R1.2")).pins.includes("R2.1"), "the wire followed, so the net held");
  ok(!run("move_component", { component: "R2", dx: -200, dy: -100 }).ok, "moving onto R1 is refused");
  const rel = run("move_component", { component: "R2", dx: 40, dy: 0 });
  ok(rel.ok && rel.data.x === 340, "move_component moves by an amount");
  ok(!run("move_component", { component: "R2" }).ok && !run("move_component", { component: "R2", x: 5 }).ok, "it needs a target");
  ok(run("move_component", { component: "R2", x: 340, y: 200 }).data.note, "moving to where it is says so");

  const wid = run("get_schematic", {}).data.wires[0].id;
  const wr = store().schematicWires.find((x) => x.id === wid);
  const horizontal = Math.round(wr.start.y) === Math.round(wr.end.y);
  const bad = run("move_wire", horizontal ? { wire: wid, dx: 20 } : { wire: wid, dy: 20 });
  ok(!bad.ok && /can only move/.test(bad.error), "a wire cannot move along its own axis");
  ok(!run("move_wire", { wire: "nope", dy: 20 }).ok && !run("move_wire", { wire: wid }).ok, "an unknown wire or no distance is refused");
  const mv = run("move_wire", horizontal ? { wire: wid, dy: 20 } : { wire: wid, dx: 20 });
  ok(mv.ok, "a wire slides sideways");
  ok(run("get_netlist", {}).data.nets.find((n) => n.pins.includes("R1.2")).pins.includes("R2.1"), "its ends stay joined to the pins");

  const d = run("disconnect", { pins: ["R2.1"] });
  ok(d.ok && d.data.removed.wires > 0, "disconnect removes the wire at the pin");
  const after = run("get_netlist", {}).data;
  ok(!(after.nets.find((n) => n.pins.includes("R1.2")) ?? { pins: [] }).pins.includes("R2.1"), "the pins are on different nets afterwards");
  ok(!run("disconnect", { pins: ["R1.1"] }).ok, "a pin with nothing at its end cannot be disconnected");

  // connect puts labels on pins; disconnect removes them
  run("connect", { pins: ["R1.1", "R2.2"], net: "SIG" });
  const dc = run("disconnect", { pins: ["R2.2"] });
  ok(dc.ok && dc.data.removed.labels > 0, "disconnect removes a net label at the pin");
  ok(!(run("get_netlist", {}).data.nets.find((n) => n.name === "SIG") ?? { pins: [] }).pins.includes("R2.2"), "the pin has left the net");

  const rw = run("remove_schematic_wire", { wire: "nope" });
  ok(!rw.ok, "removing an unknown wire is refused");
}

console.log("\nschematic edits cannot short named nets");
fresh();
{
  run("add_circuit", {
    parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }],
    connections: [{ net: "A", pins: ["R1.1"] }, { net: "B", pins: ["R2.1"] }],
  });
  const before = signature();
  const w = run("add_schematic_wire", { from: "R1.1", to: "R2.1" });
  ok(!w.ok && /short/.test(w.error), "a wire between two named nets is refused");
  ok(signature() === before, "and the design is exactly as it was");
  ok(run("get_schematic", {}).ok, "reading still works");
}

console.log("\nschematic changes bundle");
fresh();
{
  const r = run("propose_changes", {
    title: "Two parts and a wire",
    changes: [
      { tool: "add_component", args: { part: "Resistor", label: "R1", x: 100, y: 100 } },
      { tool: "add_component", args: { part: "Resistor", label: "R2", x: 300, y: 100 } },
      { tool: "add_schematic_wire", args: { from: "R1.2", to: "R2.1" } },
      { tool: "move_component", args: { component: "R2", dx: 0, dy: 100 } },
    ],
  });
  ok(r.ok && store().components.length === 2, "a bundle may place, wire and move");
  const bad = run("propose_changes", { title: "x", changes: [{ tool: "add_component", args: { part: "Resistor", label: "R7", x: 500, y: 500 } }, { tool: "move_component", args: { component: "R7", x: 100, y: 100 } }] });
  ok(!bad.ok && store().components.length === 2, "a failing step undoes the ones before it");
}

console.log("\nrotation");
fresh();
{
  const made = run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "U1", part: "def-555" }, { ref: "R2", part: "Resistor", rotation: 90, x: 800, y: 600 }] });
  ok(made.ok, "add_circuit places a turned part at a spot" + (made.ok ? "" : ": " + made.error));
  ok(run("get_schematic", {}).data.components.find((c) => c.label === "R2").rotation === 90, "a part is placed on the schematic turned");
  const t = run("move_component", { component: "R2", rotation: 270 });
  ok(t.ok && t.data.rotation === 270 && t.data.x === 800, "move_component turns a part in place");
  ok(run("move_component", { component: "R2", rotation: 270 }).data.note, "turning to the angle it has says so");
  ok(!run("move_component", { component: "R2", rotation: 45 }).ok, "an angle that is not a quarter turn is refused");
  const both = run("move_component", { component: "R2", x: 900, y: 700, rotation: 0 });
  ok(both.ok && both.data.rotation === 0 && both.data.x === 900, "it can move and turn at once");
  ok(!run("move_component", { component: "R2" }).ok, "it still needs something to do");

  // board: a two-legged part's turn sets where pin 2 lies
  const at = (rot) => run("place_on_board", { component: "R1", row: 10, col: 10, rotation: rot });
  const p0 = at(0), p90 = at(90), p180 = at(180), p270 = at(270);
  const dir = (r) => { const [a, b] = [r.data.pins["R1.1"], r.data.pins["R1.2"]].map((h) => h.split(",").map(Number)); return [b[0] - a[0], b[1] - a[1]].join(","); };
  ok([p0, p90, p180, p270].every((r) => r.ok && r.data.pins["R1.1"] === "10,10"), "pin 1 stays at the hole for every turn");
  const dirs = new Set([p0, p90, p180, p270].map(dir));
  ok(dirs.size === 4, "the four turns put pin 2 on four different sides: " + [...dirs].join(" | "));
  const moved = run("place_on_board", { component: "R1", row: 14, col: 14 });
  ok(moved.ok && dir(moved) === dir(p270), "moving without a turn keeps the part's direction");

  // fixed body
  const u = run("place_on_board", { component: "U1", row: 2, col: 5, rotation: 90 });
  ok(run("place_on_board", { component: "R1", row: 14, col: 14 }).ok, "drilled-out holes under an IC are not mistaken for another part");
  ok(u.ok && u.data.rotation === 90 && Object.values(u.data.pins).every((h) => Number(h.split(",")[0]) >= 2 && Number(h.split(",")[1]) >= 5), "an IC is placed turned, its top-left corner at the hole" + (u.ok ? "" : ": " + u.error));
  const u0 = run("place_on_board", { component: "U1", row: 2, col: 5, rotation: 0 });
  ok(u0.ok && u0.data.rotation === 0, "and turned back" + (u0.ok ? "" : ": " + u0.error));
  const offs = [90, 180, 270].map((r) => run("place_on_board", { component: "U1", row: 20, col: 20, rotation: r }));
  const off = offs.find((o) => !o.ok) || { ok: true };
  ok(!off.ok && /does not fit/.test(off.error), (off.error || "all three fit: " + JSON.stringify(offs.map((o) => o.data.pins))) + " a turn that runs off the board is refused");
  ok(!run("place_on_board", { component: "U1", row: 2, col: 5, rotation: 45 }).ok, "a bad angle is refused");
}

console.log("\nmirror and rotate existing parts");
fresh();
{
  run("add_circuit", { parts: [{ ref: "Q1", part: "def-npn", x: 200, y: 200 }, { ref: "R1", part: "Resistor", x: 500, y: 200 }], connections: [{ net: "N", pins: ["Q1.C", "R1.1"] }] });
  const q = () => run("get_schematic", {}).data.components.find((c) => c.label === "Q1");
  ok(q().mirrored === false, "a part starts unmirrored");
  const px = () => q().pins.map((p) => p.x).join(",");
  const before = px();
  const m = run("move_component", { component: "Q1", mirrored: true });
  ok(m.ok && m.data.mirrored === true && q().mirrored === true && px() !== before, "mirrored flips the symbol and its pins");
  ok(run("move_component", { component: "Q1", mirrored: true }).data.note, "mirroring what is mirrored says so");
  ok(run("move_component", { component: "Q1", mirrored: false }).ok && px() === before, "and mirroring back restores it");
  ok(run("get_netlist", {}).data.nets.find((n) => n.pins.includes("Q1.C")).pins.includes("R1.1"), "the connection survives a flip");
  const both = run("move_component", { component: "Q1", mirrored: true, rotation: 90, dx: 0, dy: 100 });
  ok(both.ok && both.data.rotation === 90 && both.data.mirrored === true && both.data.y === 300, "mirror, turn and move together" + (both.ok ? " " + JSON.stringify([both.data.rotation, both.data.mirrored, both.data.x, both.data.y]) : ": " + both.error));
  ok(run("undo", {}).ok && q().mirrored === false && q().rotation === 0 && q().y === 200, "one undo takes all three back");

  const rb = run("rotate_on_board", { component: "Q1", rotation: 90 });
  ok(!rb.ok && /not on the board/.test(rb.error), "a part not yet on the board cannot be turned there");
  run("place_on_board", { component: "Q1", row: 5, col: 5 });
  run("place_on_board", { component: "R1", row: 15, col: 12 });
  const t = run("rotate_on_board", { component: "Q1", rotation: 90 });
  ok(t.ok && t.data.rotation === 90 && t.data.row >= 5, "a fixed part turns on the board");
  ok(run("rotate_on_board", { component: "Q1", rotation: 0 }).data.rotation === 0, "and turns back");
  const r = run("rotate_on_board", { component: "R1", rotation: 180 });
  ok(r.ok && r.data.pins["R1.2"] === "11,12", "a resistor's second leg goes where the angle says" + (r.ok ? "" : ": " + r.error));
  ok(!run("rotate_on_board", { component: "R1", rotation: 45 }).ok, "an odd angle is refused");
  ok(run("propose_changes", { title: "Turn", changes: [{ tool: "rotate_on_board", args: { component: "R1", rotation: 0 } }, { tool: "move_component", args: { component: "R1", mirrored: true } }] }).ok, "both may sit in a bundle");
}

console.log("\nnet labels: rotate and mirror");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }], connections: [{ net: "GND", pins: ["R1.1", "R2.1"] }, { net: "SIG", pins: ["R1.2", "R2.2"] }] });
  const labels = () => run("get_schematic", {}).data.labels;
  const l0 = labels().find((l) => l.name === "SIG");
  ok(l0 && l0.id, "get_schematic lists labels with ids");
  const rot = l0.rotation === 90 ? 180 : 90;
  const r = run("orient_label", { label: l0.id, rotation: rot });
  ok(r.ok && r.data.rotation === rot && r.data.at === l0.at, "a label turns about its connection point");
  run("orient_label", { label: l0.id, rotation: 90 });
  const f = run("orient_label", { label: l0.id, mirror: true });
  ok(f.ok && f.data.rotation === 270 && f.data.at === l0.at, "mirroring swaps 90 and 270 and stays put");
  ok(run("orient_label", { label: l0.id, rotation: 0 }).ok && run("orient_label", { label: l0.id, mirror: true }).data.note, "mirroring a label at 0 changes nothing, and says so");
  const both = run("orient_label", { label: l0.id, rotation: 90, mirror: true });
  ok(both.ok && both.data.rotation === 90, "mirror then rotate ends at the angle asked for");
  ok(run("get_netlist", {}).data.nets.find((n) => n.name === "SIG").pins.length === 2, "the net still holds");
  ok(!run("orient_label", { label: "nope", rotation: 90 }).ok && !run("orient_label", { label: l0.id }).ok && !run("orient_label", { label: l0.id, rotation: 45 }).ok, "an unknown label, no change or an odd angle is refused");
  const st = signature();
  ok(run("undo", {}).ok && signature() !== st, "one undo takes it back");
}

async function pictureTests() {
console.log("\nget_bom and render_view");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor", value: "4k7" }, { ref: "R2", part: "Resistor", value: "4k7" }, { ref: "R3", part: "Resistor", value: "10k" }, { ref: "C1", part: "Capacitor", value: "100n" }] });
  const b = run("get_bom", {});
  const r47 = b.data.parts.find((p) => p.value === "4k7");
  ok(b.ok && r47.qty === 2 && r47.refs.join() === "R1,R2" && r47.colourCode.join() === "yellow,violet,red,gold", "resistors are grouped, with their colour code");
  ok(b.data.parts.find((p) => p.part === "Capacitor").colourCode === undefined && b.data.totalParts === 4, "a capacitor has no code, and the total counts parts");
  const cid = store().components.find((c) => c.label === "R3").id;
  store().setBoardExcluded(cid, true);
  ok(run("get_bom", {}).data.totalParts === 3 && run("get_bom", { includeOffBoard: true }).data.totalParts === 4, "parts kept off the board are left out, as in the print, unless asked for");
  ok(Array.isArray(b.data.offBoardWiring) && /from 1/.test(b.data.note), "the off-board wiring table is there, counted from 1");
  ok(run("get_bom", {}).ok && TOOL_DEFS.find((d) => d.name === "get_bom").readOnly, "it is a read tool");

  const none = await runToolAsync("render_view", { view: "board" });
  ok(!none.ok && /not available/.test(none.error), "with no page registered, a picture is refused with the reason");
  let seen = null;
  registerViewRenderer(async (view, options) => { seen = [view, options]; return { mimeType: "image/png", data: "AAAA", width: 10, height: 5 }; });
  const pic = await runToolAsync("render_view", { view: "copper", pinLabels: false, size: 900 });
  ok(pic.ok && pic.data.image.data === "AAAA" && pic.data.width === 10 && pic.data.view === "copper", "a picture comes back with its size");
  ok(seen[0] === "copper" && seen[1].color === true && seen[1].pinLabels === false && seen[1].size === 900, "the options reach the page, with defaults");
  await runToolAsync("render_view", { view: "schematic" });
  ok(seen[1].size === 1400 && seen[1].pinLabels === true, "size and pin labels default");
  ok(!(await runToolAsync("render_view", { view: "nope" })).ok && !(await runToolAsync("render_view", { view: "board", size: 100 })).ok, "a bad view or size is refused");
  registerViewRenderer(async () => "The board view is not open.");
  ok(/not open/.test((await runToolAsync("render_view", { view: "board" })).error), "the page can refuse");
  setWritesAllowed(false);
  registerViewRenderer(async () => ({ mimeType: "image/png", data: "AAAA", width: 1, height: 1 }));
  ok((await runToolAsync("render_view", { view: "board" })).ok, "pictures still work with writing off");
  setWritesAllowed(true);
  registerViewRenderer(null);
}
}

console.log("\nboard rows and columns count from 1");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }] });
  const rows = store().board.rows, cols = store().board.cols;
  const p = run("place_on_board", { component: "R1", row: 1, col: 1 });
  ok(p.ok && p.data.row === 1 && p.data.col === 1 && p.data.pins["R1.1"] === "1,1", "row 1, column 1 is the top-left hole");
  ok(store().components.find((c) => c.label === "R1").boardPos.row === 0, "which the editor stores as 0");
  const z = run("place_on_board", { component: "R2", row: 0, col: 1 });
  ok(!z.ok && /counts from 1/.test(z.error) && /^(A|The)/.test(z.error) || !z.ok, "row 0 is refused");
  ok(!run("place_on_board", { component: "R2", row: 1, col: 0 }).ok, "and column 0");
  ok(run("place_on_board", { component: "R2", row: rows, col: cols }).ok === false, "the last hole is rows by cols, and a part cannot hang off it");
  ok(run("get_board_state", {}).data.placed.find((c) => c.label === "R1").row === 1, "get_board_state reports from 1");
  const gs = run("get_strips", { includeEmpty: true });
  ok(gs.data.strips[0].from === "1,1" && gs.data.strips[0].to === `1,${cols}`, "the first strip runs from 1,1 to the last column");
  ok(gs.data.pinHoles["R1.1"] === "1,1" && /from 1/.test(gs.data.note), "get_strips says so, and pinHoles agree");
  ok(gs.data.underParts.every((h) => h.split(",").every((n) => Number(n) >= 1)), "holes under parts are counted from 1 too");
  const c = run("add_cut", { row: 1, col: 1 });
  ok(c.ok && c.data.cut.row === 1 && store().board.cuts.some((x) => x.row === 0 && x.col === 0), "a cut at 1,1 is stored at 0,0");
  ok(run("get_board_state", {}).data.cuts.some((x) => x.row === 1 && x.col === 1), "and listed at 1,1");
  ok(!run("add_cut", { row: 0, col: 1 }).ok, "a cut at row 0 is refused");
  const m = run("remove_cut", { row: 1, col: 1 });
  ok(m.ok && m.data.removed.row === 1 && store().board.cuts.length === 0, "remove_cut takes the same numbers");
  ok(run("add_board_wire", { from: "1,3", to: "1,5" }).ok && store().board.wires.some((w) => w.from.row === 0 && w.from.col === 2), "a wire from 1,3 is stored from 0,2");
  ok(!run("add_board_wire", { from: "0,3", to: "1,5" }).ok, "a hole at row 0 is refused");
  ok(/from 1/.test(run("add_board_wire", { from: "99,99", to: "1,6" }).error), "an error names the counting");
  const rot = run("rotate_on_board", { component: "R1", rotation: 270 });
  ok(rot.ok && rot.data.row === 1 && rot.data.col === 1, "rotate_on_board leaves the part where it was");
}

console.log("\nflip top to bottom");
fresh();
{
  run("add_circuit", { parts: [{ ref: "Q1", part: "npn", x: 400, y: 400 }, { ref: "R1", part: "Resistor", x: 800, y: 400 }], connections: [{ net: "N", pins: ["Q1.B", "R1.1"] }] });
  const part = () => run("get_schematic", {}).data.components.find((c) => c.label === "Q1");
  const pinsOf = () => Object.fromEntries(part().pins.map((p) => [p.name ?? p.pin, [p.x, p.y]]));
  const before = part();
  const bp = JSON.stringify(before.pins.map((p) => [p.x, p.y]));
  const r = run("move_component", { component: "Q1", flipVertical: true });
  const after = part();
  ok(r.ok && after.mirrored === !before.mirrored && after.rotation === (540 - before.rotation) % 360, "flipVertical toggles the mirror and sets rotation 180 - r");
  ok(after.x === before.x && after.y === before.y, "it flips in place");
  const ys = (c) => c.pins.map((p) => p.y - c.y).sort((a, b) => a - b);
  ok(JSON.stringify(ys(after)) === JSON.stringify(ys(before).map((v) => -v).sort((a, b) => a - b)), "every pin is at its top-to-bottom reflection");
  ok(netOf(run("get_netlist", {}).data, "Q1.B") !== undefined, "the part stays on its net");
  ok(run("undo", {}).ok && JSON.stringify(part().pins.map((p) => [p.x, p.y])) === bp, "one undo step takes it back");
  run("move_component", { component: "Q1", flipVertical: true });
  run("move_component", { component: "Q1", flipVertical: true });
  ok(part().rotation === before.rotation && part().mirrored === before.mirrored, "flipping twice is the identity");
  ok(!run("move_component", { component: "Q1", flipVertical: true, rotation: 90 }).ok, "flipVertical with rotation is refused");
  ok(!run("move_component", { component: "Q1", flipVertical: true, mirrored: true }).ok, "and with mirrored");
  const mv = run("move_component", { component: "Q1", flipVertical: true, dx: 60 });
  ok(mv.ok && part().x === before.x + 60, "flip and move in one call");

  const lab = run("get_schematic", {}).data.labels.find((l) => l.name === "N");
  const turned = run("orient_label", { label: lab.id, rotation: 0 });
  const f = run("orient_label", { label: lab.id, flipVertical: true });
  ok(f.ok && f.data.rotation === 180 && f.data.at === turned.data.at, "a label turned 0 flips to 180, about its connection point");
  run("orient_label", { label: lab.id, rotation: 90 });
  const f90 = run("orient_label", { label: lab.id, flipVertical: true });
  ok(f90.ok && f90.data.rotation === 90 && /changes nothing/.test(f90.data.note), "a label turned 90 stays, and the answer says so");
  ok(!run("orient_label", { label: lab.id, flipVertical: true, mirror: true }).ok, "label flipVertical with mirror is refused");
}

console.log("\nnet labels: delete");
fresh();
{
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }], connections: [{ net: "GND", pins: ["R1.1", "R2.1"] }, { net: "SIG", pins: ["R1.2", "R2.2"] }] });
  const sig = run("get_schematic", {}).data.labels.filter((l) => l.name === "SIG");
  const n0 = run("get_schematic", {}).data.labels.length;
  ok(sig.length >= 1, "there are SIG labels to delete");
  ok(!run("remove_label", { label: "nope" }).ok && /remove_component/.test(run("remove_label", { label: "R1" }).error), "an unknown id is refused, pointing at remove_component");
  const r = run("remove_label", { label: sig[0].id });
  ok(r.ok && r.data.removed.name === "SIG", "a label is deleted and named in the answer");
  ok(run("get_schematic", {}).data.labels.length === n0 - 1, "one label fewer");
  ok(Array.isArray(r.data.lostConnection) && r.data.lostConnection.length === 1, "the pin that loses its net is reported");
  ok(run("undo", {}).ok && run("get_schematic", {}).data.labels.length === n0, "one undo step brings it back");
  ok(BATCHABLE.includes("remove_label"), "it can be part of a bundle");
}

console.log("\nproject notes");
fresh();
{
  ok(run("get_notes", {}).data.notes === "" && run("get_notes", {}).data.room === 10000, "notes start empty with the whole box free");
  const w = run("write_notes", { text: "Use the 5V rail." });
  ok(w.ok && store().notes === "Use the 5V rail.", "write_notes writes");
  ok(run("write_notes", { text: "Second line." }).ok && store().notes === "Use the 5V rail.\n\nSecond line.", "it appends after a blank line by default");
  const e = run("edit_notes", { find: "5V", replacement: "3V3" });
  ok(e.ok && store().notes.startsWith("Use the 3V3 rail."), "edit_notes changes one passage");
  ok(/not in the notes/.test(run("edit_notes", { find: "nothing like this", replacement: "x" }).error), "text that is not there is refused");
  run("write_notes", { text: "Use the 3V3 rail twice." });
  ok(/more than once/.test(run("edit_notes", { find: "3V3", replacement: "5V" }).error), "text that appears twice is refused");
  ok(run("edit_notes", { find: "Second line.\n\n", replacement: "" }).ok && !store().notes.includes("Second line."), "an empty replacement deletes");
  ok(!run("write_notes", { text: "" }).ok, "empty text is refused");
  const whole = store().notes;
  ok(/most of the notes/.test(run("edit_notes", { find: whole, replacement: "gone" }).error) && store().notes === whole, "an edit that covers most of the notes is refused");
  ok(!run("write_notes", { text: "x".repeat(10001) }).ok && /10000/.test(run("write_notes", { text: "x".repeat(10001) }).error), "text past the box's limit is refused");
  const before = store().notes;
  const seen = getRevision();
  const mid = run("write_notes", { text: "Pinout checked.", baseRevision: seen });
  ok(mid.ok, "a write with the current revision goes through");
  ok(run("undo", {}).ok && store().notes === before, "undo takes back the notes change, and only that");
  ok(!run("write_notes", { text: "stale", baseRevision: seen }).ok, "a stale revision is refused");
  const replaced = run("write_notes", { text: "Fresh start.", mode: "replace" });
  ok(replaced.ok && store().notes === "Fresh start.", "replace overwrites");
  store().setProjectNotes("The user typed this.");
  ok(!run("undo", {}).ok && store().notes === "The user typed this.", "undo refuses once the user has edited the notes");
  const depth = store()._history.length;
  run("write_notes", { text: "More." });
  ok(store()._history.length === depth, "a notes change does not enter the drawing's undo history");
  ok(!run("propose_changes", { title: "x", changes: [{ tool: "write_notes", args: { text: "no" } }] }).ok, "notes cannot sit in a bundle");
  setWritesAllowed(false);
  ok(!run("write_notes", { text: "blocked" }).ok && run("get_notes", {}).ok, "read-only mode blocks writing but not reading");
  setWritesAllowed(true);
}

async function autoLayoutTests() {
  fresh();
  run("add_circuit", { parts: [{ ref: "R1", part: "Resistor" }, { ref: "R2", part: "Resistor" }], connections: [{ net: "N", pins: ["R1.2", "R2.1"] }] });
  const sync = run("run_auto_layout", {});
  ok(!sync.ok && /runToolAsync/.test(sync.error), "the synchronous entry point refuses a slow tool");
  const none = await runToolAsync("run_auto_layout", {});
  ok(!none.ok && /not available/.test(none.error), "with no editor page registered it says so");

  let calls = 0;
  registerAutoLayout(async () => {
    calls++;
    store().pushSnapshot(); // the real applyAutoLayout also snapshots, then changes the board
    store().placeOnBoard(store().components[0].id, { row: 1, col: 1 });
    return { outcome: "issues", issues: ["Net N could not be completed"] };
  });
  const r0 = getRevision();
  const done = await runToolAsync("run_auto_layout", { baseRevision: r0 });
  ok(done.ok && done.data.outcome === "issues" && done.data.issues[0] === "Net N could not be completed", "an ended run reports its outcome and issues");
  ok(done.data.board.placed.some((c) => c.label === "R1"), "and the board as it is afterwards");
  ok(done.revision > r0, "the revision moves");
  ok(runTool("undo", {}).ok && !store().components[0].boardPos, "the run can be undone as one change");

  const stale = await runToolAsync("run_auto_layout", { baseRevision: r0 });
  ok(!stale.ok && /changed since/.test(stale.error) && calls === 1, "a stale revision is refused before anything runs");
  setWritesAllowed(false);
  const ro = await runToolAsync("run_auto_layout", {});
  setWritesAllowed(true);
  ok(!ro.ok && /turned writing off/.test(ro.error) && calls === 1, "read-only mode refuses it");

  registerAutoLayout(async () => "An auto-layout is already running; wait for it to end.");
  const busy = await runToolAsync("run_auto_layout", {});
  ok(!busy.ok && /already running/.test(busy.error), "the page can refuse, and its reason reaches the model");
  registerAutoLayout(async () => ({ outcome: "cancelled", issues: [] }));
  ok(/cancelled/.test((await runToolAsync("run_auto_layout", {})).error), "a cancelled run is an error");
  registerAutoLayout(async () => ({ outcome: "failed", issues: [] }));
  ok(/failed/.test((await runToolAsync("run_auto_layout", {})).error), "a failed run is an error");
  registerAutoLayout(async () => { throw new Error("boom"); });
  ok(/Internal error/.test((await runToolAsync("run_auto_layout", {})).error), "a throwing runner does not crash the tool");
  registerAutoLayout(null);
  ok((await runToolAsync("get_netlist", {})).ok, "other tools pass straight through runToolAsync");
}

async function branchTests() {
  console.log("\nbranches and saving");
  fresh();
  const none = run("list_branches", {});
  ok(none.ok && none.data.stored === false && none.data.branches.length === 0, "with no branches registered it says the project is not stored");
  const noSwitch = await runToolAsync("switch_branch", { branch: "main" });
  ok(!noSwitch.ok && /no branches here/.test(noSwitch.error), "switching with no branches says so");
  ok(!(await runToolAsync("create_branch", { name: "x" })).ok, "so does creating");

  let open = "m";
  const log = [];
  let stay = false;
  const all = [
    { id: "m", name: "main", main: true, merged: false, parent: null },
    { id: "a", name: "Amp stage", main: false, merged: false, parent: "main" },
    { id: "b", name: "Amp stage 2", main: false, merged: false, parent: "main" },
    { id: "d", name: "Done", main: false, merged: true, parent: "main" },
  ];
  const api = {
    current: () => open,
    list: () => all,
    open: async (id) => { log.push(`open ${id}`); if (stay) return false; open = id; store().setProjectName(`on ${id}`); return true; },
    create: async (name, from) => {
      log.push(`create ${name} from ${from}`);
      if (name === "boom") throw new Error("The server said no");
      if (stay) return false;
      open = "n"; all.push({ id: "n", name, main: false, merged: false, parent: all.find((b) => b.id === from).name }); return true;
    },
  };
  registerBranches(api);

  const l = run("list_branches", {});
  ok(l.data.stored && l.data.current === "main" && l.data.branches.length === 4, "lists the branches and the open one");
  ok(l.data.branches.every((b) => b.id === undefined) && l.data.branches[3].merged === true, "ids stay out of the answer; merged is shown");

  ok(/No branch named/.test((await runToolAsync("switch_branch", { branch: "zzz" })).error), "an unknown name is refused with the names");
  ok(/more than one/.test((await runToolAsync("switch_branch", { branch: "amp" })).error), "an ambiguous prefix is refused");
  ok(/merged/.test((await runToolAsync("switch_branch", { branch: "done" })).error), "a merged branch cannot be opened");
  ok(/already open/.test((await runToolAsync("switch_branch", { branch: "MAIN" })).error), "the open branch is refused");
  ok(log.length === 0, "no refusal reached the page");

  const sw = await runToolAsync("switch_branch", { branch: "amp stage 2" });
  ok(sw.ok && sw.data.branch === "Amp stage 2" && log.join() === "open b", "an exact name (case ignored) opens that branch");
  ok(sw.data.design.name === "on b", "the answer carries the new design");
  ok(!runTool("undo", {}).ok, "a switch is not something undo takes back");
  const px = await runToolAsync("switch_branch", { branch: "main" });
  ok(px.ok && open === "m", "and back to main");

  stay = true;
  const st = await runToolAsync("switch_branch", { branch: "Amp stage" });
  ok(!st.ok && /chose to stay/.test(st.error), "a user who stays is reported");
  stay = false;

  ok(/already exists/.test((await runToolAsync("create_branch", { name: "AMP STAGE" })).error), "a name already used is refused");
  ok(/No branch named/.test((await runToolAsync("create_branch", { name: "x", from: "nope" })).error), "an unknown source is refused");
  ok(/merged/.test((await runToolAsync("create_branch", { name: "x", from: "done" })).error), "a merged source is refused");
  log.length = 0;
  const cr = await runToolAsync("create_branch", { name: "Try filter" });
  ok(cr.ok && cr.data.from === "main" && log.join() === "create Try filter from m", "a new branch starts from the open one by default");
  const cr2 = await runToolAsync("create_branch", { name: "Other", from: "amp stage 2" });
  ok(cr2.ok && cr2.data.from === "Amp stage 2" && log[1] === "create Other from b", "or from a named one");
  const boom = await runToolAsync("create_branch", { name: "boom" });
  ok(!boom.ok && boom.error === "The server said no", "the page's own error text reaches the model");
  stay = true;
  ok(/chose to stay/.test((await runToolAsync("create_branch", { name: "Quiet" })).error), "a user who stays stops a create");
  stay = false;

  const bundle = run("propose_changes", { title: "t", changes: [{ tool: "switch_branch", args: { branch: "main" } }] });
  ok(!bundle.ok && /must be one of/.test(bundle.error) && !/switch_branch|create_branch|save_project/.test(bundle.error.replace(/^.*must be one of/, "")), "a branch change cannot be bundled");
  ok(!run("switch_branch", { branch: "main" }).ok && /runToolAsync/.test(run("switch_branch", { branch: "main" }).error), "the synchronous entry refuses it");
  setWritesAllowed(false);
  ok(/turned writing off/.test((await runToolAsync("switch_branch", { branch: "Amp stage" })).error), "read-only mode refuses a switch");
  ok(/turned writing off/.test((await runToolAsync("save_project", {})).error), "and a save");
  ok(run("list_branches", {}).ok, "but listing still works");
  setWritesAllowed(true);
  registerBranches(null);

  console.log("\nsaving");
  store().setSaveNow(null);
  ok(/not open here/.test((await runToolAsync("save_project", {})).error), "with no save registered it says so");
  let saves = 0;
  store().setSaveNow(async () => { saves++; return false; });
  ok(/did not go through/.test((await runToolAsync("save_project", {})).error) && saves === 1, "a save that fails is an error");
  store().setSaveNow(async () => { saves++; useProjectStore.setState({ isDirty: false }); return true; });
  useProjectStore.setState({ isDirty: true });
  const sv = await runToolAsync("save_project", {});
  ok(sv.ok && sv.data.saved === true && sv.data.unsavedChanges === false && saves === 2, "a good save reports it and that nothing is unsaved");
  const r0 = getRevision();
  await runToolAsync("save_project", {});
  ok(getRevision() === r0, "saving does not move the revision");
  store().setSaveNow(null);
}

autoLayoutTests().then(branchTests).then(pictureTests).then(() => {
console.log(failed === 0 ? "\nall passed" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
});
