// The editor's agent store: the activity feed, undo of the model's last
// change, the read-only switch and the connect / disconnect lifecycle
// (with a socket that never opens, so no relay is needed).
const Module = require("module");
const path = require("path");
const OUT = path.join(__dirname, "out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};
const { useProjectStore } = require(path.join(OUT, "store/useProjectStore.js"));
const { useAgentStore, describeCall } = require(path.join(OUT, "features/agent/useAgentStore.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const agent = () => useAgentStore.getState();
const project = () => useProjectStore.getState();
function fresh() {
  project().resetProject();
  useProjectStore.setState({ _history: [], _redoStack: [], canUndo: false, canRedo: false });
  agent().clearActivity();
  agent().setReadOnly(false);
  agent().rejectAll();
  agent().setApproval(false);
}

console.log("\nthe activity feed");
fresh();
{
  ok(describeCall("connect", { pins: ["R1.2", "R2.1"], net: "SIG", baseRevision: 4 }) === "connect pins=R1.2, R2.1 net=SIG", "a call reads as one line, without the revision");
  ok(describeCall("get_netlist", {}) === "get_netlist", "no arguments, just the name");
  ok(describeCall("add_component", { part: "x".repeat(300) }).length <= 140, "a long line is cut");

  agent().run("get_design_summary", {});
  agent().run("add_component", { part: "Resistor", value: "10K" });
  agent().run("add_component", { part: "zzzz" });
  const [bad, add, read] = agent().activity;
  ok(read.tool === "get_design_summary" && !read.write && read.ok, "a read is recorded, marked as not a write");
  ok(add.write && add.ok && /Resistor/.test(add.summary), "a write is recorded as a write");
  ok(!bad.ok && /No part matches/.test(bad.error) && bad.write, "a failed call is recorded with its error");
  ok(agent().activity.length === 3 && agent().activity[0] === bad, "newest first");
  for (let i = 0; i < 120; i++) agent().run("get_netlist", {});
  ok(agent().activity.length === 100, "the feed is capped");
}

console.log("\nundoing the model's change");
fresh();
{
  agent().run("add_component", { part: "Resistor" });
  ok(agent().canUndoLast && project().components.length === 1, "after a change, undo is available");
  ok(agent().undoLast() === null && project().components.length === 0, "undoLast takes it back");
  ok(agent().activity[0].undone && !agent().canUndoLast, "the entry is marked undone and undo is no longer offered");

  agent().run("add_component", { part: "Resistor" });
  project().updateComponentValue(project().components[0].id, "9K");
  ok(!agent().canUndoLast, "a user edit switches the undo button off");
  const err = agent().undoLast();
  ok(err && /someone else/.test(err) && project().components.length === 1, "and undoLast refuses without touching the design");

  fresh();
  agent().run("add_component", { part: "Resistor" });
  agent().run("undo", {});
  ok(agent().activity.find((e) => e.tool === "add_component").undone, "when the model undoes its own change, the entry is marked");
  ok(!agent().activity.find((e) => e.tool === "undo").write, "the undo call itself is not listed as a change");
}

console.log("\nread only");
fresh();
{
  agent().setReadOnly(true);
  const r = agent().run("add_component", { part: "Resistor" });
  ok(!r.ok && /turned writing off/.test(r.error) && project().components.length === 0, "writes are refused");
  ok(agent().run("get_netlist", {}).ok, "reads still work");
  ok(agent().readOnly, "the switch reads back");
  agent().setReadOnly(false);
  ok(agent().run("add_component", { part: "Resistor" }).ok, "switching it off allows writes again");
}

console.log("\nslow tools");
fresh();
(async () => {
  const { registerAutoLayout } = require(path.join(OUT, "features/agent/browser.js"));
  registerAutoLayout(async () => ({ outcome: "ok", issues: [] }));
  const pending = agent().run("run_auto_layout", {});
  ok(pending instanceof Promise, "a slow tool answers with a promise");
  const r = await pending;
  ok(r.ok && agent().activity[0].tool === "run_auto_layout" && agent().activity[0].write, "it is recorded in the feed when it ends");
  registerAutoLayout(null);
  const gone = await agent().run("run_auto_layout", {});
  ok(!gone.ok && !agent().activity[0].ok, "a refusal is recorded as a failure");
  fresh();
})().then(() => {
console.log("\nconnecting");
fresh();
{
  let made = 0;
  class Quiet {
    constructor() { made++; }
    send() {}
    close() {}
    addEventListener() {}
  }
  agent().connect(Quiet);
  ok(agent().state === "waiting" && /^[A-Z2-9]{16}$/.test(agent().code), "connect shows a 16-character code and waits");
  const first = agent().code;
  ok(made === 10, "it dials every relay port");
  agent().connect(Quiet);
  ok(agent().code !== first, "connecting again makes a new code");
  agent().disconnect();
  ok(agent().state === "idle" && agent().code === "", "disconnect clears the state and the code");
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
});
