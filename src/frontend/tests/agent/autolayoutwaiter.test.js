// The editor tells a waiting assistant how an auto-layout run ended.
const path = require("path");
const OUT = path.join(__dirname, "out");
const { createWaiter } = require(path.join(OUT, "features/agent/autoLayoutWaiter.js"));

let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}

(async () => {
  console.log("\nsettling");
  const w = createWaiter();
  ok(!w.waiting, "nobody waits at first");
  w.settle("ok"); // no one is waiting: must not throw
  ok(true, "settling with no waiter is harmless");

  const p = w.wait();
  ok(w.waiting, "waiting once a run is awaited");
  w.setIssues(["net N1 not routed"]);
  w.settle("issues");
  const r = await p;
  ok(r.outcome === "issues" && r.issues.join() === "net N1 not routed", "the waiter gets the outcome and the issues");
  ok(!w.waiting, "and is free again");

  const q = w.wait();
  w.settle("ok");
  ok((await q).issues.length === 0, "issues from an earlier run do not leak into the next");

  const c = w.wait();
  w.settle("cancelled");
  ok((await c).outcome === "cancelled", "a cancelled run says so");

  if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
  console.log("\nall passed");
})();
