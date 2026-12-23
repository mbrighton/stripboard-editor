// The tab's end of the MCP relay link. It dials the relay on 127.0.0.1,
// shows a pairing code, and once the user has given that code to the model
// it runs the model's tool calls through `run` and sends the answers back.
// No UI and no store here: the editor panel owns those, and the WebSocket
// constructor is passed in so tests can run it under node.

import { CODE_ALPHABET, CODE_LENGTH, DEFAULT_PORTS, PROTOCOL_VERSION, proofMessage, type CallResult, type RelayMessage, type TabMessage } from "./protocol";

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
  /** May answer later: auto-layout takes as long as the solver does. */
  run: (name: string, args: Record<string, unknown>, hold: () => void) => CallResult | Promise<CallResult>;
  ports?: number[];
  /** How long to wait before dialling the relay ports again. */
  retryMs?: number;
  onState?: (state: BridgeState) => void;
  /** Called when the code changes (after too many wrong proofs), so the panel can show the new one. */
  onCode?: (code: string) => void;
}

// A wrong proof cannot teach a guesser anything useful against an 80-bit
// code; rotating it after a few is just so a confused user gets a fresh one.
const MAX_BAD_PROOFS = 5;

export function newNonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** HMAC-SHA256(code, message) as hex. */
export async function hmacHex(code: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(code), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 16 characters from a 32-letter alphabet: 80 bits, so exactly 5 bits per random byte, no bias. */
export function newPairingCode(): string {
  return [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((b) => CODE_ALPHABET[b & 31]).join("");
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
      let tabProof = "";
      try {
        good = typeof msg.nonce === "string" && typeof msg.proof === "string" &&
          msg.proof === (await hmacHex(this.code, proofMessage("relay", port, msg.nonce, nonce)));
        if (good) tabProof = await hmacHex(this.code, proofMessage("tab", port, msg.nonce, nonce));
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
      ws.send(JSON.stringify({ type: "accepted", proof: tabProof } satisfies TabMessage));
      // only one relay may drive this tab
      for (const [p, s] of this.sockets) if (s !== ws) { this.sockets.delete(p); s.close(); }
      this.setState("paired");
    } else if (msg.type === "call" && ws === this.paired) {
      let result: CallResult;
      try {
        result = await this.opts.run(msg.name, msg.args ?? {}, () => {
          try { ws.send(JSON.stringify({ type: "holding", id: msg.id } satisfies TabMessage)); } catch { /* closed */ }
        });
      } catch (e) {
        result = { ok: false, error: `The editor failed while running ${msg.name}: ${e instanceof Error ? e.message : String(e)}` };
      }
      const reply: TabMessage = { type: "result", id: msg.id, result };
      try {
        ws.send(JSON.stringify(reply));
      } catch { /* the relay went away while we worked */ }
    } else if (msg.type === "bye" || msg.type === "busy") {
      this.sockets.delete(port);
      ws.close();
    }
  }
}
