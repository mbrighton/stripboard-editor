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

/** Tab to relay. */
export type TabMessage =
  | { type: "hello"; protocol: number; code: string }
  | { type: "result"; id: number; result: CallResult };

/** Relay to tab. */
export type RelayMessage =
  | { type: "paired" }
  | { type: "busy" }
  | { type: "call"; id: number; name: string; args: Record<string, unknown> }
  | { type: "bye" };

export const isCode = (s: unknown): s is string => typeof s === "string" && /^\d{6}$/.test(s);
