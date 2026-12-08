// The tab's end of the MCP relay link. It dials the relay on 127.0.0.1,
// shows a pairing code, and once the user has given that code to the model
// it runs the model's tool calls through `run` and sends the answers back.
// No UI and no store here: the editor panel owns those, and the WebSocket
// constructor is passed in so tests can run it under node.

import { DEFAULT_PORTS, PROTOCOL_VERSION, type CallResult, type RelayMessage, type TabMessage } from "./protocol";

export type BridgeState = "idle" | "waiting" | "paired";

/** The part of the browser WebSocket API used here; `ws` also fits. */
export interface SocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error", fn: () => void): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
}
export type SocketCtor = new (url: string) => SocketLike;

export interface BridgeOptions {
  WebSocketImpl: SocketCtor;
  run: (name: string, args: Record<string, unknown>) => CallResult;
  ports?: number[];
  /** How long to wait before dialling the relay ports again. */
  retryMs?: number;
  onState?: (state: BridgeState) => void;
  /** Called when the code changes (after too many wrong proofs), so the panel can show the new one. */
  onCode?: (code: string) => void;
}

const MAX_BAD_PROOFS = 5;

export function newNonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What a relay that knows `code` sends for `nonce`. */
export async function proofFor(code: string, nonce: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(code), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(nonce));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function newPairingCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, "0");
}

export class Bridge {
  /** What the user reads to the model. It never leaves this tab. */
  code = newPairingCode();
  state: BridgeState = "idle";
  private sockets = new Map<number, SocketLike>();
  private paired: SocketLike | null = null;
  private nonces = new Map<SocketLike, string>();
  private badProofs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;

  constructor(private opts: BridgeOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.setState("waiting");
    this.dial();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const s of this.sockets.values()) {
      try { s.send(JSON.stringify({ type: "bye" })); } catch { /* already closed */ }
      s.close();
    }
    this.sockets.clear();
    this.paired = null;
    this.setState("idle");
  }

  private setState(state: BridgeState) {
    if (this.state === state) return;
    this.state = state;
    this.opts.onState?.(state);
  }

  /** Dial every relay port we are not already connected to. */
  private dial() {
    if (this.stopped) return;
    for (const port of this.opts.ports ?? DEFAULT_PORTS) {
      if (this.sockets.has(port) || this.paired) continue;
      let ws: SocketLike;
      try {
        ws = new this.opts.WebSocketImpl(`ws://127.0.0.1:${port}`);
      } catch {
        continue;
      }
      this.sockets.set(port, ws);
      const nonce = newNonce();
      this.nonces.set(ws, nonce);
      ws.addEventListener("open", () => {
        const hello: TabMessage = { type: "hello", protocol: PROTOCOL_VERSION, nonce };
        ws.send(JSON.stringify(hello));
      });
      ws.addEventListener("message", (e) => this.onMessage(port, ws, e.data));
      const gone = () => {
        if (this.sockets.get(port) === ws) this.sockets.delete(port);
        this.nonces.delete(ws);
        if (this.paired === ws) {
          this.paired = null;
          this.setState("waiting");
        }
        this.scheduleRetry();
      };
      ws.addEventListener("close", gone);
      ws.addEventListener("error", gone);
    }
    this.scheduleRetry();
  }

  private scheduleRetry() {
    if (this.stopped || this.timer || this.paired) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.dial();
    }, this.opts.retryMs ?? 3000);
  }

  private async onMessage(port: number, ws: SocketLike, raw: unknown) {
    let msg: RelayMessage;
    try {
      msg = JSON.parse(String(raw)) as RelayMessage;
    } catch {
      return;
    }
    if (msg.type === "pair") {
      const nonce = this.nonces.get(ws);
      if (!nonce || this.paired || this.stopped) return;
      let good = false;
      try {
        good = typeof msg.proof === "string" && msg.proof === (await proofFor(this.code, nonce));
      } catch { /* no crypto available: never pair */ }
      if (this.stopped || this.paired || !this.sockets.has(port)) return;
      if (!good) {
        ws.send(JSON.stringify({ type: "rejected" } satisfies TabMessage));
        // someone is guessing: change the code
        if (++this.badProofs >= MAX_BAD_PROOFS) {
          this.badProofs = 0;
          this.code = newPairingCode();
          this.opts.onCode?.(this.code);
        }
        return;
      }
      this.badProofs = 0;
      this.paired = ws;
      ws.send(JSON.stringify({ type: "accepted" } satisfies TabMessage));
      // only one relay may drive this tab
      for (const [p, s] of this.sockets) if (s !== ws) { this.sockets.delete(p); s.close(); }
      this.setState("paired");
    } else if (msg.type === "call" && ws === this.paired) {
      let result: CallResult;
      try {
        result = this.opts.run(msg.name, msg.args ?? {});
      } catch (e) {
        result = { ok: false, error: `The editor failed while running ${msg.name}: ${e instanceof Error ? e.message : String(e)}` };
      }
      const reply: TabMessage = { type: "result", id: msg.id, result };
      ws.send(JSON.stringify(reply));
    } else if (msg.type === "bye" || msg.type === "busy") {
      this.sockets.delete(port);
      ws.close();
    }
  }
}
