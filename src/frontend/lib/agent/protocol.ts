// Messages between the editor tab (bridge.ts) and the local MCP relay
// (src/mcp). One JSON object per WebSocket text frame. No imports, so both
// sides compile it unchanged.

export const PROTOCOL_VERSION = 1;

/** The relay tries the first free port here; the tab dials every one. */
export const DEFAULT_PORTS = [47890, 47891, 47892, 47893, 47894, 47895, 47896, 47897, 47898, 47899];

/** The relay only talks to a browser page served from one of these. */
export const DEFAULT_ORIGINS = ["https://stripboard-editor.com", "http://localhost:3000", "http://127.0.0.1:3000"];

/** What a tool call comes back as, from the tab or from the relay itself. */
export type CallResult =
  | { ok: true; revision: number; data: unknown }
  | { ok: false; revision?: number; error: string };

// Pairing proves knowledge of a secret code in both directions and never
// sends the code. The tab says hello with a random nonce; the relay, once the
// user has given the model the code, sends its own nonce and a proof
// HMAC-SHA256(key: code, "relay|<port>|<relay nonce>|<tab nonce>"). The tab checks
// it, and answers with its own proof ("tab|...") which the relay checks
// before it binds the tab. Neither side runs or sends a call before that.
//
// The code carries 80 bits (16 characters), so a proof sent to a peer that
// turns out to be fake cannot be used to guess the code offline.

export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
export const CODE_LENGTH = 16;

/** The proof message for one side: role is "relay" or "tab". */
// `port` is the relay port this link runs over: the tab uses the port it
// dialled, the relay the port it listens on. A program that sits between the
// two on another port and forwards the proofs changes the port, so the proofs
// no longer match and neither side accepts.
export const proofMessage = (role: "relay" | "tab", port: number, relayNonce: string, tabNonce: string) =>
  `${role}|${port}|${relayNonce}|${tabNonce}`;

/** The code as typed or pasted: case, spaces and dashes do not matter. */
export const normalizeCode = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();

/** The code as shown: groups of four. */
export const formatCode = (code: string) => code.match(/.{1,4}/g)?.join("-") ?? code;

/** Tab to relay. */
export type TabMessage =
  | { type: "hello"; protocol: number; nonce: string }
  | { type: "accepted"; proof: string }
  | { type: "rejected" }
  /** The tab holds call `id` until the user decides (approval mode): the relay should wait as long as for a slow tool. */
  | { type: "holding"; id: number }
  | { type: "result"; id: number; result: CallResult };

/** Relay to tab. */
export type RelayMessage =
  | { type: "pair"; nonce: string; proof: string }
  | { type: "busy" }
  | { type: "call"; id: number; name: string; args: Record<string, unknown> }
  | { type: "bye" };

export const isNonce = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
export const isCode = (s: unknown): s is string =>
  typeof s === "string" && s.length === CODE_LENGTH && [...s].every((c) => CODE_ALPHABET.includes(c));
