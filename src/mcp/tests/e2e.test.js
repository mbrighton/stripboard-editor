// The whole path an LLM client takes: an MCP client spawns the relay over
// stdio, a fake editor tab (the real Bridge, the real tool layer and the real
// project store) connects to it, and tool calls travel client -> relay -> tab
// -> store and back. Run with `npm test` in src/mcp.
const Module = require("module");
const path = require("path");
const WebSocket = require("ws");
const { WebSocketServer } = WebSocket;
const { createHmac, randomBytes } = require("crypto");

const OUT = path.join(__dirname, "../../frontend/tests/agent/out");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request.startsWith("@/")) request = path.join(OUT, request.slice(2));
  return origResolve.call(this, request, ...rest);
};

const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js");
const { useProjectStore } = require(path.join(OUT, "store/useProjectStore.js"));
const { runTool, setWritesAllowed } = require(path.join(OUT, "lib/agent/tools.js"));
const { TOOL_DEFS } = require(path.join(OUT, "lib/agent/schema.js"));
const { Bridge } = require(path.join(OUT, "lib/agent/bridge.js"));

const ENTRY = path.join(__dirname, "../dist/mcp/src/index.js");
const ORIGIN = "http://localhost:3000";
let failed = 0;
function ok(cond, label) {
  console.log(`  ${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
}
let nextPort = 48100 + Math.floor(Math.random() * 400);
const freePort = () => nextPort++;
const text = (r) => r.content[0].text;

class OriginWs extends WebSocket {
  constructor(url) { super(url, { origin: ORIGIN }); }
}
const store = () => useProjectStore.getState();
function freshStore() {
  store().resetProject();
  useProjectStore.setState({ _history: [], _redoStack: [], canUndo: false, canRedo: false });
}

/** Spawns the relay the way an MCP client does. */
async function launch(env) {
  const client = new Client({ name: "test", version: "0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], env: { ...process.env, ...env }, stderr: "pipe" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}
const tabFor = (port, onState) => new Bridge({ WebSocketImpl: OriginWs, run: runTool, ports: [port], retryMs: 100, onState });
/** A raw WebSocket "tab" for the cases the real bridge would not produce. */
function rawTab(port, origin = ORIGIN) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin === null ? {} : { origin });
    const t = { ws, messages: [], closed: false, error: null, code: null, nonce: randomBytes(16).toString("hex") };
    // like the real tab: say hello with a nonce, then answer a pairing proof
    t.hello = (code) => { t.code = code; ws.send(JSON.stringify({ type: "hello", protocol: 1, nonce: t.nonce })); };
    ws.on("message", (m) => {
      const msg = JSON.parse(m.toString());
      t.messages.push(msg);
      if (msg.type === "pair") {
        const good = msg.proof === createHmac("sha256", t.code).update(t.nonce).digest("hex");
        ws.send(JSON.stringify({ type: good ? "accepted" : "rejected" }));
      }
    });
    ws.on("close", () => { t.closed = true; });
    ws.on("error", (e) => { t.error = e.message; resolve(t); });
    ws.on("open", () => resolve(t));
  });
}

async function main() {
  console.log("\ntool list");
  freshStore();
  const port = freePort();
  const a = await launch({ STRIPBOARD_MCP_PORT: String(port) });
  {
    const { tools } = await a.client.listTools();
    const names = tools.map((t) => t.name).sort();
    ok(JSON.stringify(names) === JSON.stringify([...TOOL_DEFS.map((d) => d.name), "pair_editor"].sort()), "tools/list is TOOL_DEFS plus pair_editor, before any tab connects");
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    ok(byName.get_netlist.annotations.readOnlyHint === true && byName.add_component.annotations.readOnlyHint === false, "read-only tools are marked as such");
    ok(JSON.stringify(byName.connect.inputSchema) === JSON.stringify(TOOL_DEFS.find((d) => d.name === "connect").inputSchema), "schemas are passed through unchanged");
  }

  console.log("\nbefore pairing");
  {
    const r = await a.client.callTool({ name: "get_design_summary", arguments: {} });
    ok(r.isError && /pair_editor/.test(text(r)), "a call with no tab is an error that says what to do");
    const w = await a.client.callTool({ name: "pair_editor", arguments: { code: "123456" } });
    ok(w.isError && /No editor tab is waiting/.test(text(w)), "pairing with no tab waiting is refused");
  }

  console.log("\norigin and code checks");
  {
    const evil = await rawTab(port, "https://evil.example");
    ok(evil.error && /403/.test(evil.error), "a page from another origin is refused");
    const none = await rawTab(port, null);
    ok(none.error && /403/.test(none.error), "a connection with no origin is refused");

    const raw = await rawTab(port);
    raw.hello("246810");
    await sleep(100);
    const wrong = await a.client.callTool({ name: "pair_editor", arguments: { code: "111111" } });
    ok(wrong.isError && /No editor tab shows that code/.test(text(wrong)), "a wrong code is refused");
    const bad = await a.client.callTool({ name: "pair_editor", arguments: { code: "12" } });
    ok(bad.isError && /six digits/.test(text(bad)), "a malformed code is refused");
    raw.ws.close();
  }

  console.log("\npairing and a real edit");
  {
    const states = [];
    const tab = tabFor(port, (s) => states.push(s));
    tab.start();
    ok(tab.state === "waiting" && /^\d{6}$/.test(tab.code), "the tab shows a six-digit code and waits");
    let paired;
    await until(async () => !(paired = await a.client.callTool({ name: "pair_editor", arguments: { code: tab.code } })).isError);
    ok(!paired.isError, "the right code pairs");
    ok(await until(() => tab.state === "paired"), "the tab learns it is paired");

    const r0 = JSON.parse(text(await a.client.callTool({ name: "get_design_summary", arguments: {} })));
    ok(r0.data.parts.length === 0, "a read goes through to the store");
    const add = await a.client.callTool({ name: "add_component", arguments: { part: "Resistor", value: "10K", baseRevision: r0.revision } });
    ok(!add.isError && store().components.length === 1 && store().components[0].value === "10K", "add_component changes the real store");
    const stale = await a.client.callTool({ name: "add_component", arguments: { part: "Resistor", baseRevision: r0.revision } });
    ok(stale.isError && /changed since/.test(text(stale)), "a stale revision comes back as an error the model can read");
    const bad = await a.client.callTool({ name: "add_component", arguments: { part: "zzzz" } });
    ok(bad.isError && /No part matches/.test(text(bad)), "a tool error is a tool result, not a protocol error");

    setWritesAllowed(false);
    const ro = await a.client.callTool({ name: "add_component", arguments: { part: "Resistor" } });
    const rd = await a.client.callTool({ name: "get_netlist", arguments: {} });
    setWritesAllowed(true);
    ok(ro.isError && /turned writing off/.test(text(ro)) && !rd.isError && store().components.length === 1, "read-only mode refuses writes and still reads");

    const second = await rawTab(port);
    second.hello("135790");
    ok(await until(() => second.closed) && second.messages.some((m) => m.type === "busy"), "a second tab is turned away while one is paired");
    const again = await a.client.callTool({ name: "pair_editor", arguments: { code: "135790" } });
    ok(again.isError && /Already paired/.test(text(again)), "pairing twice is refused");

    tab.stop();
    ok(await until(async () => (await a.client.callTool({ name: "get_netlist", arguments: {} })).isError), "after the tab leaves, calls fail with a clear error");
  }
  await a.close();

  console.log("\na tab that goes quiet or vanishes");
  {
    const p = freePort();
    const b = await launch({ STRIPBOARD_MCP_PORT: String(p), STRIPBOARD_MCP_TIMEOUT_MS: "400" });
    const quiet = await rawTab(p);
    quiet.hello("424242");
    await sleep(100);
    ok(!(await b.client.callTool({ name: "pair_editor", arguments: { code: "424242" } })).isError, "a raw tab pairs");
    const t0 = Date.now();
    const slow = await b.client.callTool({ name: "get_netlist", arguments: {} });
    ok(slow.isError && /did not answer/.test(text(slow)) && Date.now() - t0 < 2500, "a tab that never replies produces the timeout error");

    const gone = b.client.callTool({ name: "get_netlist", arguments: {} });
    await sleep(100);
    quiet.ws.terminate();
    const r = await gone;
    ok(r.isError && /disconnected/.test(text(r)), "a call in flight fails at once when the tab drops");
    await b.close();
  }

  console.log("\na program that only pretends to be the relay");
  {
    freshStore();
    const p = freePort();
    const wss = new WebSocketServer({ host: "127.0.0.1", port: p });
    const seen = [];
    const conns = [];
    wss.on("connection", (ws) => { conns.push(ws); ws.on("message", (m) => seen.push(JSON.parse(m.toString()))); });
    const codes = [];
    const tab = new Bridge({ WebSocketImpl: OriginWs, run: runTool, ports: [p], retryMs: 100, onCode: (c) => codes.push(c) });
    const original = tab.code;
    tab.start();
    ok(await until(() => seen.some((m) => m.type === "hello")), "the tab connects to whatever listens on the port");
    ok(!JSON.stringify(seen).includes(original), "the tab never sends its code");
    const ws = conns[0];
    // a call with no pairing at all
    ws.send(JSON.stringify({ type: "call", id: 1, name: "add_component", args: { part: "Resistor" } }));
    // an old-style paired frame
    ws.send(JSON.stringify({ type: "paired" }));
    ws.send(JSON.stringify({ type: "call", id: 2, name: "add_component", args: { part: "Resistor" } }));
    // a proof built from a guessed code
    const nonce = seen.find((m) => m.type === "hello").nonce;
    const guess = original === "000000" ? "000001" : "000000";
    ws.send(JSON.stringify({ type: "pair", proof: createHmac("sha256", guess).update(nonce).digest("hex") }));
    ws.send(JSON.stringify({ type: "call", id: 3, name: "add_component", args: { part: "Resistor" } }));
    await sleep(300);
    ok(store().components.length === 0 && tab.state === "waiting", "calls are ignored without a valid proof, and the tab stays unpaired");
    ok(seen.some((m) => m.type === "rejected") && !seen.some((m) => m.type === "result"), "a wrong proof is rejected and nothing is run");
    for (let i = 0; i < 4; i++) ws.send(JSON.stringify({ type: "pair", proof: "00" }));
    ok(await until(() => codes.length === 1) && tab.code !== original, "five wrong proofs make the tab show a new code");
    // the right proof, for the new code, pairs
    ws.send(JSON.stringify({ type: "pair", proof: createHmac("sha256", tab.code).update(nonce).digest("hex") }));
    ok(await until(() => tab.state === "paired"), "a proof from the real code pairs");
    ws.send(JSON.stringify({ type: "call", id: 4, name: "add_component", args: { part: "Resistor" } }));
    ok(await until(() => store().components.length === 1), "calls then run");
    tab.stop();
    wss.close();
  }

  console.log("\nwrong-code lockout");
  {
    const p = freePort();
    const c = await launch({ STRIPBOARD_MCP_PORT: String(p) });
    const tab = await rawTab(p);
    tab.hello("777777");
    await sleep(100);
    for (let i = 0; i < 5; i++) await c.client.callTool({ name: "pair_editor", arguments: { code: "000001" } });
    const locked = await c.client.callTool({ name: "pair_editor", arguments: { code: "777777" } });
    ok(locked.isError && /Too many wrong codes/.test(text(locked)), "five wrong codes lock pairing, even for the right one");
    await c.close();
  }

  console.log("\nport already taken");
  {
    const p = freePort();
    const first = await launch({ STRIPBOARD_MCP_PORT: String(p) });
    const second = await launch({ STRIPBOARD_MCP_PORT: String(p) });
    const { tools } = await second.client.listTools();
    ok(tools.length === TOOL_DEFS.length + 1, "a second relay on a taken port still starts and lists tools");
    const r = await second.client.callTool({ name: "get_netlist", arguments: {} });
    ok(r.isError && /in use/.test(text(r)), "its calls say the port is in use");
    await first.close();
    await second.close();
  }

  console.log(failed === 0 ? "\nall passed" : `\n${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
main().catch((e) => { console.error(e); process.exit(1); });
