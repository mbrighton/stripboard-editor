// The editor's side of the agent link: the connection (lib/agent/bridge.ts),
// the pairing code to show, the read-only switch and a feed of what the
// model did. Everything the model runs passes through run(), so each call
// lands in the feed.

import { create } from "zustand";
import { Bridge, type BridgeState, type SocketCtor } from "@/lib/agent/bridge";
import type { CallResult } from "@/lib/agent/protocol";
import { TOOL_DEFS } from "@/lib/agent/schema";
import { canUndoAgentChange, isAsyncTool, runTool, runToolAsync, setWritesAllowed } from "@/lib/agent/tools";
import { useProjectStore } from "@/store/useProjectStore";

export interface ActivityEntry {
  id: number;
  at: number;
  tool: string;
  summary: string;
  ok: boolean;
  /** Why it failed, when it did. */
  error?: string;
  /** True for a call that may have changed the design. */
  write: boolean;
  undone: boolean;
}

interface AgentState {
  state: BridgeState;
  /** The pairing code as the model needs it; empty until connecting. */
  code: string;
  readOnly: boolean;
  activity: ActivityEntry[];
  /** Whether the newest change by the model can still be taken back. */
  canUndoLast: boolean;
  connect: (WebSocketImpl?: SocketCtor) => void;
  disconnect: () => void;
  setReadOnly: (readOnly: boolean) => void;
  /** Runs a tool call and records it. The bridge calls this. */
  run: (name: string, args: Record<string, unknown>) => CallResult | Promise<CallResult>;
  /** Takes back the newest change by the model, if nothing else has changed the design since. */
  undoLast: () => string | null;
  clearActivity: () => void;
}

const MAX_ENTRIES = 100;
const WRITES = new Set(TOOL_DEFS.filter((d) => !d.readOnly).map((d) => d.name));

let bridge: Bridge | null = null;
let nextId = 1;

/** A short line for the feed: the arguments, without the revision plumbing. */
export function describeCall(name: string, args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "baseRevision" || v === undefined) continue;
    const text = Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") : typeof v === "string" ? v : JSON.stringify(v);
    parts.push(`${k}=${text}`);
  }
  const line = parts.length ? `${name} ${parts.join(" ")}` : name;
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

export const useAgentStore = create<AgentState>((set, get) => ({
  state: "idle",
  code: "",
  readOnly: false,
  activity: [],
  canUndoLast: false,

  connect: (WebSocketImpl) => {
    bridge?.stop();
    const impl = WebSocketImpl ?? (globalThis.WebSocket as unknown as SocketCtor);
    const b = new Bridge({
      WebSocketImpl: impl,
      run: (name, args) => get().run(name, args),
      onState: (state) => set({ state }),
      onCode: (code) => set({ code }),
    });
    bridge = b;
    set({ code: b.code });
    b.start();
  },

  disconnect: () => {
    bridge?.stop();
    bridge = null;
    set({ state: "idle", code: "" });
  },

  setReadOnly: (readOnly) => {
    setWritesAllowed(!readOnly);
    set({ readOnly });
  },

  run: (name, args) => {
    const record = (result: CallResult): CallResult => {
      const write = WRITES.has(name) && name !== "undo";
      const entry: ActivityEntry = {
        id: nextId++,
        at: Date.now(),
        tool: name,
        summary: describeCall(name, args),
        ok: result.ok,
        error: result.ok ? undefined : result.error,
        write,
        undone: false,
      };
      set((s) => {
        let activity = s.activity;
        // the model took back its own last change
        if (name === "undo" && result.ok) {
          const i = activity.findIndex((e) => e.write && e.ok && !e.undone);
          if (i >= 0) activity = activity.map((e, j) => (j === i ? { ...e, undone: true } : e));
        }
        return { activity: [entry, ...activity].slice(0, MAX_ENTRIES), canUndoLast: canUndoAgentChange() };
      });
      return result;
    };
    // a slow tool is recorded when it ends
    return isAsyncTool(name) ? runToolAsync(name, args).then(record) : record(runTool(name, args));
  },

  undoLast: () => {
    const result = runTool("undo", {});
    if (!result.ok) return result.error;
    set((s) => {
      const i = s.activity.findIndex((e) => e.write && e.ok && !e.undone);
      return {
        activity: i >= 0 ? s.activity.map((e, j) => (j === i ? { ...e, undone: true } : e)) : s.activity,
        canUndoLast: canUndoAgentChange(),
      };
    });
    return null;
  },

  clearActivity: () => set({ activity: [] }),
}));

// An edit by the user ends the model's right to undo: keep the button honest.
// (tools.ts subscribed to the project store first, so its revision is current.)
useProjectStore.subscribe(() => {
  const can = canUndoAgentChange();
  if (useAgentStore.getState().canUndoLast !== can) useAgentStore.setState({ canUndoLast: can });
});
