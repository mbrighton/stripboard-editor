// The approval queue: with "ask before each change" on, a write the assistant
// asks for waits for the user; Apply runs it, Reject refuses it, and nothing
// changes until then. Also the plain-language description of each change.
const Module = require("module");
const path = require("path");
const OUT = path.join(__dirname, "out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};
const { useProjectStore } = require(path.join(OUT, "store/useProjectStore.js"));
const { useAgentStore } = require(path.join(OUT, "features/agent/useAgentStore.js"));
const { TOOL_DEFS } = require(path.join(OUT, "features/agent/schema.js"));
const { describeChange, reasonOf } = require(path.join(OUT, "features/agent/describe.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const agent = () => useAgentStore.getState();
const project = () => useProjectStore.getState();
function fresh() {
  agent().rejectAll();
  project().resetProject();
  useProjectStore.setState({ _history: [], _redoStack: [], canUndo: false, canRedo: false });
  agent().clearActivity();
  agent().setReadOnly(false);
  agent().setApproval(true);
}

async function main() {
  console.log("\nasking before each change");
  fresh();
  let held = 0;
  const call = agent().run("add_component", { part: "Resistor", value: "10K" }, () => held++);
  ok(call instanceof Promise && held === 1, "a write waits, and tells the relay it is held");
  ok(project().components.length === 0 && agent().pending.length === 1, "nothing is changed yet, one change is waiting");
  ok(agent().pending[0].lines[0] === "Add Resistor, value 10K", "it says what it would do in plain words");
  const read = agent().run("get_netlist", {});
  ok(!(read instanceof Promise) && read.ok, "a read is never held");
  const bad = agent().run("add_component", {});
  ok(!(bad instanceof Promise) && !bad.ok && /part is required/.test(bad.error) && agent().pending.length === 1, "a call that cannot work is answered at once, not put to the user");

  await agent().approve(agent().pending[0].id);
  const done = await call;
  ok(done.ok && project().components.length === 1 && agent().pending.length === 0, "Apply makes the change and answers the model");
  ok(agent().activity[0].tool === "add_component" && agent().activity[0].ok, "and it lands in the feed");

  const second = agent().run("add_component", { part: "Resistor" }, () => {});
  agent().reject(agent().pending[0].id);
  const no = await second;
  ok(!no.ok && /rejected this change/.test(no.error) && /Do not repeat/.test(no.error) && project().components.length === 1, "Reject answers with a refusal the model can read, and changes nothing");
  ok(/rejected/.test(agent().activity[0].error ?? ""), "the rejection is in the feed");

  const rev = agent().run("get_design_summary", {}).revision;
  const stale = agent().run("set_value", { component: "R1", value: "1K", baseRevision: rev }, () => {});
  project().updateComponentValue(project().components[0].id, "22K");
  await agent().approve(agent().pending[0].id);
  const lost = await stale;
  ok(!lost.ok && /changed since/.test(lost.error) && project().components[0].value === "22K", "an edit made while a change waited stops it, and the user's edit stays");

  const a = agent().run("add_component", { part: "Resistor" }, () => {});
  const b = agent().run("add_component", { part: "Resistor" }, () => {});
  ok(agent().pending.length === 2, "changes queue in order");
  await agent().approveAll();
  ok((await a).ok && (await b).ok && project().components.length === 3 && agent().pending.length === 0, "Apply all applies them in order");
  const c = agent().run("add_component", { part: "Resistor" }, () => {});
  const d = agent().run("add_component", { part: "Resistor" }, () => {});
  agent().rejectAll();
  ok(!(await c).ok && !(await d).ok && project().components.length === 3, "Reject all refuses every one");

  const lonely = agent().run("add_component", { part: "Resistor" }, () => {});
  agent().disconnect();
  ok(!(await lonely).ok && agent().pending.length === 0, "a held change is dropped when the link ends");

  agent().setApproval(true);
  agent().setReadOnly(true);
  const ro = agent().run("add_component", { part: "Resistor" }, () => {});
  ok(!(ro instanceof Promise) && /turned writing off/.test(ro.error) && agent().pending.length === 0, "read-only mode refuses at once instead of asking");
  agent().setReadOnly(false);

  const look = agent().run("highlight", { component: "R1" }, () => {});
  ok(!(look instanceof Promise) && look.ok && agent().pending.length === 0 && !agent().activity[0].write, "highlight is never held, and is listed as a read");
  project().clearHighlight();

  fresh();
  agent().setApproval(false);
  const direct = agent().run("add_component", { part: "Resistor" });
  ok(!(direct instanceof Promise) && direct.ok && project().components.length === 1, "with asking off, a write runs at once");

  fresh();
  const slow = agent().run("run_auto_layout", {}, () => {});
  ok(slow instanceof Promise && agent().pending.length === 1 && agent().pending[0].caution, "auto-layout is held too, marked as worth a second look");
  agent().reject(agent().pending[0].id);
  await slow;

  fresh();
  const bundle = agent().run("propose_changes", { title: "Wire the LED", changes: [
    { tool: "add_component", args: { part: "LED", label: "D1" } },
    { tool: "connect", args: { pins: ["D1.A", "D1.K"] } },
    { tool: "remove_component", args: { component: "D1" } },
  ] }, () => {});
  ok(bundle instanceof Promise && agent().pending.length === 1, "a bundle is one card, however many steps");
  ok(agent().pending[0].lines[0] === "Wire the LED:" && agent().pending[0].lines.length === 4 && agent().pending[0].lines[1] === "  • Add LED as D1", "listing every step under its title");
  ok(agent().pending[0].caution, "and it is marked if any step deletes something");
  ok(project().components.length === 0, "nothing is made before the user decides");
  await agent().approve(agent().pending[0].id);
  const applied = await bundle;
  ok(applied.ok && agent().activity[0].tool === "propose_changes", "Apply runs every step and the bundle is one entry in the feed");

  console.log("\ngiving a reason");
  ok(TOOL_DEFS.filter((d) => !d.readOnly).every((d) => d.inputSchema.properties.reason && /Always give one/.test(d.inputSchema.properties.reason.description)), "every write tool asks for a reason");
  ok(TOOL_DEFS.filter((d) => d.readOnly).every((d) => !d.inputSchema.properties.reason), "reads do not");
  fresh();
  const why = agent().run("add_component", { part: "Resistor", value: "1K", reason: "Limits the LED current to about 2 mA" }, () => {});
  ok(agent().pending[0].reason === "Limits the LED current to about 2 mA" && agent().pending[0].lines.length === 1 && !/Limits/.test(agent().pending[0].lines[0]), "the card carries the reason apart from the description");
  await agent().approve(agent().pending[0].id);
  await why;
  ok(project().components.length === 1 && agent().activity[0].reason === "Limits the LED current to about 2 mA" && !/reason/.test(agent().activity[0].summary), "the change still runs, and the feed keeps the reason out of the summary");
  agent().run("add_component", { part: "Resistor" }, () => {});
  ok(agent().pending[0].reason === "", "a call without one has an empty reason");
  agent().rejectAll();
  agent().run("propose_changes", { title: "Pair", reason: "Both are needed for the divider", changes: [
    { tool: "add_component", args: { part: "Resistor", label: "R5", reason: "Upper leg" } },
    { tool: "add_component", args: { part: "Resistor", label: "R6" } },
  ] }, () => {});
  ok(agent().pending[0].reason === "Both are needed for the divider" && agent().pending[0].lines.join("|") === "Pair:|  • Add Resistor as R5 (Upper leg)|  • Add Resistor as R6", "a bundle has its own reason, and steps may give theirs");
  agent().rejectAll();
  ok(reasonOf({ reason: "  a\n  b  " }) === "a b" && reasonOf({ reason: "x".repeat(400) }).length === 300 && reasonOf({}) === "" && reasonOf({ reason: 5 }) === "", "a reason is tidied and cut to a sentence or two");
  const bundleOk = await (async () => {
    fresh();
    const p = agent().run("propose_changes", { title: "T", reason: "r", changes: [{ tool: "add_component", args: { part: "Resistor", reason: "step reason" } }] }, () => {});
    await agent().approve(agent().pending[0].id);
    return (await p).ok;
  })();
  ok(bundleOk, "a reason on the bundle and its steps does not trip the argument checks");

  console.log("\ndescribing changes");
  ok(describeChange("connect", { pins: ["R1.2", "R2.1"], net: "SIG" }).lines[0] === "Connect R1.2, R2.1 on net SIG", "connect reads as a sentence");
  ok(describeChange("move_component", { component: "R1", x: 100, y: 60 }).lines[0] === "Move R1 on the schematic to 100, 60", "a move to a spot reads as a sentence");
  ok(/by 20, 0/.test(describeChange("move_component", { component: "R1", dx: 20 }).lines[0]), "a move by an amount reads as a sentence");
  ok(/Disconnect R1.2, Q1.B/.test(describeChange("disconnect", { pins: ["R1.2", "Q1.B"] }).lines[0]), "disconnect reads as a sentence");
  ok(!describeChange("add_schematic_wire", { from: "R1.2", to: "R2.1" }).lines[0].includes("{"), "a wire reads as a sentence");
  ok(describeChange("orient_label", { label: "ab12", mirror: true, rotation: 90 }).lines[0] === "Net label ab12: mirror it, turn it to 90°", "a label turn reads as a sentence");
  const note = describeChange("write_notes", { text: "Check R4.\nThen C2." });
  ok(note.lines.join("|") === "Add this text to the project notes:|Check R4.|Then C2." && !note.caution, "an append shows all of the text, line by line");
  ok(describeChange("write_notes", { text: "x", mode: "replace" }).caution, "overwriting the notes asks for a second look");
  const long = "word ".repeat(400);
  ok(describeChange("write_notes", { text: long }).lines.join(" ").includes(long.trim()), "a long text is shown whole, never cut");
  const link = describeChange("write_notes", { text: "See https://example.com/ds.pdf for pins" });
  ok(link.caution && link.lines.some((l) => l.includes("https://example.com/ds.pdf") && /goes to example\.com/.test(l)), "a link in the text is called out with where it goes, and asks for a second look");
  const edit = describeChange("edit_notes", { find: "5V", replacement: "3V3" });
  ok(edit.lines.join("|") === "In the project notes, replace this text:|5V|with:|3V3" && !edit.caution, "an edit shows what changes");
  ok(describeChange("edit_notes", { find: "old", replacement: "" }).caution, "a deletion asks for a second look");
  ok(describeChange("edit_notes", { find: "a", replacement: "see https://evil.example/x" }).caution, "an edit that adds a link asks for a second look");
  const ctx = { notes: "Datasheet: https://good.example/ds.pdf and some words around it for length" };
  ok(!describeChange("edit_notes", { find: "some words", replacement: "a few words" }, ctx).caution, "an edit that leaves the links alone does not");
  const swap = describeChange("edit_notes", { find: "https://good.example/ds.pdf", replacement: "https://bad.example/ds.pdf" }, ctx);
  ok(swap.caution && swap.lines.some((l) => /goes to bad\.example/.test(l)), "swapping a link for another is caught, with the new host");
  const split = describeChange("edit_notes", { find: "https://good", replacement: "https://evil.example/?u=https://good" }, ctx);
  ok(split.caution && split.lines.some((l) => /New link/.test(l)), "a link made by editing around an existing one is caught: judged on the whole result");
  const cred = describeChange("write_notes", { text: "Pins: https://good.example@evil.example/ds" });
  ok(cred.lines.some((l) => /goes to evil\.example/.test(l) && /WARNING/.test(l)), "an address with a login in it is flagged and shows the real host");
  ok(!describeChange("write_notes", { text: "Nothing new here" }, ctx).caution, "text without links does not");
  ok(!describeChange("write_notes", { text: "https://good.example/ds.pdf" }, ctx).caution, "a link already in the notes is not new");
  ok(!describeChange("write_notes", { text: "see www.evil.example" }).caution, "text the notes panel will not link is not called a link");
  ok(describeChange("remove_component", { component: "R3" }).caution, "a delete asks for a second look");
  ok(!describeChange("set_value", { component: "R1", value: "1K" }).caution, "a value change does not");
  const circuit = describeChange("add_circuit", { parts: [{ ref: "R1", part: "Resistor", value: "10K" }, { part: "LED" }], connections: [{ net: "GND", pins: ["R1.1", "D1.K"] }] });
  ok(circuit.lines.length === 3 && circuit.lines[0] === "Add R1 Resistor 10K" && circuit.lines[1] === "Add LED" && circuit.lines[2] === "Connect R1.1, D1.K on net GND", "a circuit lists its parts and connections");
  ok(describeChange("add_cut", { row: 4, col: 7 }).lines[0] === "Cut the strip after row 4, column 7", "a cut says where");
  ok(describeChange("who_knows", { a: 1, baseRevision: 5 }).lines[0] === "who_knows a=1", "an unknown tool falls back to the call");

  console.log("\nthe card judges notes changes against the notes as they are");
  fresh();
  useProjectStore.getState().setProjectNotes("Datasheet https://good.example/ds.pdf is the reference for this build.");
  agent().run("write_notes", { text: "Again: https://good.example/ds.pdf" }, () => {});
  agent().run("write_notes", { text: "Pins: https://other.example/pins" }, () => {});
  const [known, fresh2] = agent().pending;
  ok(known && !known.caution && fresh2 && fresh2.caution, "a link already in the notes is not flagged; a new one is");
  agent().rejectAll();

  console.log("\na notes card is only good for the notes it was judged against");
  fresh();
  useProjectStore.getState().setProjectNotes("Start.");
  const c1 = agent().run("write_notes", { text: "One." }, () => {});
  const c2 = agent().run("write_notes", { text: "Two: https://x.example/" }, () => {});
  const [p1, p2] = agent().pending;
  await agent().approve(p1.id);
  ok((await c1).ok && project().notes === "Start.\n\nOne.", "the first card applies");
  await agent().approve(p2.id);
  const r2 = await c2;
  ok(!r2.ok && /changed while this change waited/.test(r2.error) && project().notes === "Start.\n\nOne.", "the second was judged on the old notes, so it is refused and nothing is written");
  const c3 = agent().run("write_notes", { text: "Three." }, () => {});
  useProjectStore.getState().setProjectNotes("The user typed over it.");
  await agent().approve(agent().pending[0].id);
  ok(!(await c3).ok && project().notes === "The user typed over it.", "so is a card when the user edits the notes while it waits");
  const c4 = agent().run("write_notes", { text: "Four." }, () => {});
  await agent().approve(agent().pending[0].id);
  ok((await c4).ok, "and a fresh one on the current notes goes through");
  const c5 = agent().run("add_component", { part: "Resistor" }, () => {});
  useProjectStore.getState().setProjectNotes("Edited again.");
  await agent().approve(agent().pending[0].id);
  ok((await c5).ok, "other changes do not care about the notes");
  console.log(failed === 0 ? "\nall passed" : `\n${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
