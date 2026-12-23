// The local end of the editor link: a WebSocket server on 127.0.0.1 that one
// editor tab pairs with, and a call() that sends a tool call to that tab.
//
// The relay knows nothing about designs. A tab that connects shows a code;
// the model gives the relay that code (pair_editor); from then on calls go
// to that tab. Everything is logged to stderr: stdout belongs to MCP.

import { WebSocketServer, type WebSocket } from "ws";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { DEFAULT_ORIGINS, DEFAULT_PORTS, PROTOCOL_VERSION, isCode, isNonce, normalizeCode, proofMessage, type CallResult, type RelayMessage, type TabMessage } from "../../frontend/features/agent/protocol";

export interface RelayOptions {
  ports?: number[];
  origins?: string[];
  callTimeoutMs?: number;
  /** For tools marked slow (auto-layout). */
  slowTimeoutMs?: number;
  log?: (line: string) => void;
}

interface Pending { resolve: (r: CallResult) => void; timer: NodeJS.Timeout; rearm: (ms: number) => void }

const MAX_WAITING = 20;
const HELLO_MS = 5000;
const WRONG_LIMIT = 5;
const LOCKOUT_MS = 60_000;

const ANSWER_MS = 3000;
const hmac = (code: string, message: string) => createHmac("sha256", code).update(message).digest("hex");
const same = (a: unknown, b: string) => typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class Relay {
  private wss: WebSocketServer | null = null;
  /** Tabs that have said hello (with a nonce), waiting for the model to give the code. */
  private waiting = new Map<WebSocket, string>();
  /** Where a tab's accepted / rejected answer to a pairing proof goes. */
  private answers = new Map<WebSocket, (accepted: boolean, proof?: string) => void>();
  private pairing = false;
  private tab: WebSocket | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private wrong = 0;
  private lockedUntil = 0;
  port: number | null = null;
  /** Why the relay is not listening, when it is not. */
  problem: string | null = null;

  constructor(private opts: RelayOptions = {}) {}

  private log(line: string) {
    (this.opts.log ?? ((l) => console.error(`[stripboard-mcp] ${l}`)))(line);
  }

  /** Listen on the first free port. Never throws: a relay that cannot listen still answers tool calls, with the reason. */
  async start(): Promise<void> {
    const origins = new Set(this.opts.origins ?? DEFAULT_ORIGINS);
    for (const port of this.opts.ports ?? DEFAULT_PORTS) {
      try {
        const wss = await new Promise<WebSocketServer>((resolve, reject) => {
          const s = new WebSocketServer({
            host: "127.0.0.1",
            port,
            maxPayload: 8 * 1024 * 1024,
            // a page from any other site is refused before the upgrade
            verifyClient: (info, done) => {
              const ok = !!info.origin && origins.has(info.origin);
              if (!ok) this.log(`refused a connection from origin ${info.origin || "(none)"}`);
              done(ok, 403, "Origin not allowed");
            },
          });
          s.once("listening", () => resolve(s));
          s.once("error", reject);
        });
        wss.on("connection", (ws) => this.onConnection(ws));
        wss.on("error", (e) => this.log(`server error: ${e.message}`));
        this.wss = wss;
        this.port = port;
        this.problem = null;
        this.log(`listening on 127.0.0.1:${port}`);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE") {
          this.problem = `The relay could not start: ${(e as Error).message}`;
          this.log(this.problem);
          return;
        }
      }
    }
    this.problem = `Every relay port is in use (${(this.opts.ports ?? DEFAULT_PORTS).join(", ")}), probably by other Claude sessions. Close one, or set STRIPBOARD_MCP_PORT to a free port and dial that from the editor.`;
    this.log(this.problem);
  }

  get paired(): boolean {
    return this.tab !== null;
  }

  private onConnection(ws: WebSocket) {
    if (this.tab) {
      this.send(ws, { type: "busy" });
      ws.close();
      return;
    }
    if (this.waiting.size >= MAX_WAITING) {
      ws.close();
      return;
    }
    const hello = setTimeout(() => ws.close(), HELLO_MS);
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const beat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      try { ws.ping(); } catch { /* closing */ }
    }, 20_000);
    ws.on("message", (raw) => {
      let msg: TabMessage;
      try {
        msg = JSON.parse(raw.toString()) as TabMessage;
      } catch {
        return ws.close();
      }
      if (msg.type === "hello") {
        clearTimeout(hello);
        if (msg.protocol !== PROTOCOL_VERSION || !isNonce(msg.nonce)) return ws.close();
        if (this.tab) {
          this.send(ws, { type: "busy" });
          return ws.close();
        }
        this.waiting.set(ws, msg.nonce);
      } else if (msg.type === "accepted" || msg.type === "rejected") {
        this.answers.get(ws)?.(msg.type === "accepted", msg.type === "accepted" ? msg.proof : undefined);
      } else if (msg.type === "holding" && ws === this.tab) {
        // the user is deciding: wait as long as for a slow tool
        this.pending.get(msg.id)?.rearm(this.slowTimeoutMs);
      } else if (msg.type === "result" && ws === this.tab) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg.result);
      }
    });
    ws.on("close", () => {
      clearTimeout(hello);
      clearInterval(beat);
      this.waiting.delete(ws);
      this.answers.get(ws)?.(false);
      if (ws === this.tab) {
        this.tab = null;
        this.log("editor tab disconnected");
        this.failAll("The editor tab disconnected. Ask the user to reconnect it, then pair again with pair_editor.");
      }
    });
    ws.on("error", () => ws.close());
  }

  private send(ws: WebSocket, msg: RelayMessage) {
    ws.send(JSON.stringify(msg));
  }

  private failAll(error: string) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error });
    }
    this.pending.clear();
  }

  /**
   * Bind the tab that shows `code`. The code never reaches a tab: each
   * waiting tab gets HMAC(code, its nonce) and checks it itself, so only a
   * relay that was told the code can pair. Resolves to an error text, or null.
   */
  async pair(code: string): Promise<string | null> {
    if (this.problem) return this.problem;
    if (Date.now() < this.lockedUntil) return "Too many wrong codes. Wait a minute, then ask the user to read the code again.";
    if (this.tab) return "Already paired with an editor tab.";
    code = normalizeCode(code);
    if (!isCode(code)) return "That is not a pairing code. It is 16 letters and digits, shown in groups of four (like ABCD-EFGH-JKMN-PQRS) in the editor's Connect agent panel.";
    if (this.waiting.size === 0) return "No editor tab is waiting. Ask the user to open the editor and choose Connect agent, then try again.";
    if (this.pairing) return "A pairing attempt is already in progress. Try again in a moment.";
    const port = this.port;
    if (port === null) return this.problem ?? "The relay is not listening.";
    this.pairing = true;
    try {
      const tries = [...this.waiting].map(
        ([ws, nonce]) =>
          new Promise<WebSocket | null>((resolve) => {
            const timer = setTimeout(() => done(false), ANSWER_MS);
            const done = (accepted: boolean) => {
              clearTimeout(timer);
              this.answers.delete(ws);
              resolve(accepted ? ws : null);
            };
            // the tab must prove the code too: a bare "accepted" binds nothing
            const relayNonce = randomBytes(16).toString("hex");
            const expected = hmac(code, proofMessage("tab", port, relayNonce, nonce));
            this.answers.set(ws, (accepted, proof) => done(accepted && same(proof, expected)));
            try {
              this.send(ws, { type: "pair", nonce: relayNonce, proof: hmac(code, proofMessage("relay", port, relayNonce, nonce)) });
            } catch {
              done(false);
            }
          }),
      );
      const winner = (await Promise.all(tries)).find((ws): ws is WebSocket => !!ws && ws.readyState === ws.OPEN);
      if (winner) {
        this.waiting.delete(winner);
        this.tab = winner;
        this.wrong = 0;
        for (const other of this.waiting.keys()) other.close();
        this.waiting.clear();
        this.log("paired with an editor tab");
        return null;
      }
      if (++this.wrong >= WRONG_LIMIT) {
        this.lockedUntil = Date.now() + LOCKOUT_MS;
        this.wrong = 0;
      }
      return "No editor tab shows that code. Ask the user to read it again from the Connect agent panel.";
    } finally {
      this.pairing = false;
    }
  }

  call(name: string, args: Record<string, unknown>, timeoutMs = this.opts.callTimeoutMs ?? 30_000): Promise<CallResult> {
    if (this.problem) return Promise.resolve({ ok: false, error: this.problem });
    const ws = this.tab;
    if (!ws) return Promise.resolve({ ok: false, error: "No editor is paired. Ask the user for the pairing code in the editor's Connect agent panel, then call pair_editor with it." });
    const id = this.nextId++;
    return new Promise((resolve) => {
      const wait = (ms: number) =>
        setTimeout(() => {
          this.pending.delete(id);
          resolve({ ok: false, error: `The editor did not answer within ${ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`}. A tab in the background may be paused: ask the user to bring it to the front. The change may still have been made; read the design before repeating it.` });
        }, ms);
      const entry: Pending = {
        resolve,
        timer: wait(timeoutMs),
        rearm: (ms) => {
          clearTimeout(entry.timer);
          entry.timer = wait(ms);
        },
      };
      this.pending.set(id, entry);
      try {
        this.send(ws, { type: "call", id, name, args });
      } catch {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        resolve({ ok: false, error: "Could not reach the editor tab." });
      }
    });
  }

  get slowTimeoutMs(): number {
    return this.opts.slowTimeoutMs ?? 600_000;
  }

  async close(): Promise<void> {
    this.failAll("The relay is shutting down.");
    for (const ws of [...this.waiting.keys(), ...(this.tab ? [this.tab] : [])]) {
      try { this.send(ws, { type: "bye" }); } catch { /* closed */ }
      ws.close();
    }
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
  }
}
