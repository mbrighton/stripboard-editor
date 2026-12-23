// The editor's side of the agent link: the connection (features/agent/bridge.ts),
// the pairing code to show, the read-only switch and a feed of what the
// model did. Everything the model runs passes through run(), so each call
// lands in the feed.

import { create } from "zustand";
import { Bridge, type BridgeState, type SocketCtor } from "@/features/agent/bridge";
import type { CallResult } from "@/features/agent/protocol";
import { TOOL_DEFS } from "@/features/agent/schema";
import { canUndoAgentChange, getRevision, isAsyncTool, preflight, runTool, runToolAsync, setWritesAllowed } from "@/features/agent/tools";
import { describeChange, reasonOf } from "@/features/agent/describe";
import { useProjectStore } from "@/store/useProjectStore";

export interface ActivityEntry {
  id: number;
  at: number;
  tool: string;
  summary: string;
  ok: boolean;
  /** Why it failed, when it did. */
  error?: string;
  /** Why the assistant gave for it, if it did. */
  reason: string;
  /** True for a call that may have changed the design. */
  write: boolean;
  undone: boolean;
}

/** A change the assistant asked for that waits for the user's yes or no. */
export interface PendingChange {
  id: number;
  at: number;
  tool: string;
  lines: string[];
  caution: boolean;
  /** Why the assistant says it wants this, in its words; empty when it gave none. */
  reason: string;
}

interface AgentState {
  state: BridgeState;
  /** The pairing code as the model needs it; empty until connecting. */
  code: string;
  readOnly: boolean;
  activity: ActivityEntry[];
  /** Ask the user before each change is made (on by default). */
  approval: boolean;
  /** Changes waiting for a decision, oldest first. */
  pending: PendingChange[];
  setApproval: (on: boolean) => void;
  approve: (id: number) => Promise<void>;
  reject: (id: number) => void;
  approveAll: () => Promise<void>;
  rejectAll: () => void;
  /** Whether the newest change by the model can still be taken back. */
  canUndoLast: boolean;
  connect: (WebSocketImpl?: SocketCtor) => void;
  disconnect: () => void;
  setReadOnly: (readOnly: boolean) => void;
  /** Runs a tool call and records it. The bridge calls this. `hold` tells the relay the call waits for the user, so it does not give up. */
  run: (name: string, args: Record<string, unknown>, hold?: () => void) => CallResult | Promise<CallResult>;
  /** Takes back the newest change by the model, if nothing else has changed the design since. */
  undoLast: () => string | null;
  clearActivity: () => void;
}

const MAX_ENTRIES = 100;
const WRITES = new Set(TOOL_DEFS.filter((d) => !d.readOnly).map((d) => d.name));

let bridge: Bridge | null = null;
let nextId = 1;
let nextPending = 1;
/** Where each held call's answer goes. Functions do not belong in the store's state. */
// `notes` is the notes as the card was judged against. A card about the notes is only
// good for those exact notes, so Apply is refused if they have changed since.
const waiting = new Map<number, { name: string; args: Record<string, unknown>; resolve: (r: CallResult) => void; notes?: string }>();
const NOTES_TOOLS = new Set(["write_notes", "edit_notes"]);
const NOTES_MOVED = "The notes changed while this change waited for the user, so it was not applied: what the user saw no longer matches. Read the notes again with get_notes and propose the change again if it still makes sense.";

/** A short line for the feed: the arguments, without the revision plumbing. */
export function describeCall(name: string, args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    if (k === "baseRevision" || k === "reason" || v === undefined) continue;
    const text = Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(", ") : typeof v === "string" ? v : JSON.stringify(v);
    parts.push(`${k}=${text}`);
  }
  const line = parts.length ? `${name} ${parts.join(" ")}` : name;
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

const REJECTED = "The user rejected this change. Do not repeat it; ask them what they want instead.";

/** Writes one finished call into the feed. */
function record(name: string, args: Record<string, unknown>, result: CallResult): CallResult {
  const write = WRITES.has(name) && name !== "undo";
  const entry: ActivityEntry = {
    id: nextId++,
    at: Date.now(),
    tool: name,
    summary: describeCall(name, args),
    reason: reasonOf(args),
    ok: result.ok,
    error: result.ok ? undefined : result.error,
    write,
    undone: false,
  };
  useAgentStore.setState((s) => {
    let activity = s.activity;
    // the model took back its own last change
    if (name === "undo" && result.ok) {
      const i = activity.findIndex((e) => e.write && e.ok && !e.undone);
      if (i >= 0) activity = activity.map((e, j) => (j === i ? { ...e, undone: true } : e));
    }
    return { activity: [entry, ...activity].slice(0, MAX_ENTRIES), canUndoLast: canUndoAgentChange() };
  });
  return result;
}

/** Runs a call now and records it. A slow tool is recorded when it ends. */
function execute(name: string, args: Record<string, unknown>): CallResult | Promise<CallResult> {
  return isAsyncTool(name) ? runToolAsync(name, args).then((r) => record(name, args, r)) : record(name, args, runTool(name, args));
}

export const useAgentStore = create<AgentState>((set, get) => ({
  state: "idle",
  code: "",
  readOnly: false,
  activity: [],
  canUndoLast: false,
  approval: true,
  pending: [],

  connect: (WebSocketImpl) => {
    bridge?.stop();
    get().rejectAll();
    const impl = WebSocketImpl ?? (globalThis.WebSocket as unknown as SocketCtor);
    const b = new Bridge({
      WebSocketImpl: impl,
      run: (name, args, hold) => get().run(name, args, hold),
      onState: (state) => {
        set({ state });
        // a held call has nobody to answer once the link is gone
        if (state !== "paired") get().rejectAll();
      },
      onCode: (code) => set({ code }),
    });
    bridge = b;
    set({ code: b.code });
    b.start();
  },

  disconnect: () => {
    bridge?.stop();
    bridge = null;
    get().rejectAll();
    set({ state: "idle", code: "" });
  },

  setReadOnly: (readOnly) => {
    setWritesAllowed(!readOnly);
    set({ readOnly });
  },

  setApproval: (approval) => set({ approval }),

  approve: async (id) => {
    const held = waiting.get(id);
    if (!held) return;
    waiting.delete(id);
    set((s) => ({ pending: s.pending.filter((p) => p.id !== id) }));
    if (held.notes !== undefined && (useProjectStore.getState().notes ?? "") !== held.notes) {
      const result = { ok: false as const, revision: getRevision(), error: NOTES_MOVED };
      record(held.name, held.args, result);
      held.resolve(result);
      return;
    }
    // the design may have moved on while the user looked: the call's own revision check decides
    held.resolve(await execute(held.name, held.args));
  },

  reject: (id) => {
    const held = waiting.get(id);
    if (!held) return;
    waiting.delete(id);
    set((s) => ({ pending: s.pending.filter((p) => p.id !== id) }));
    const error = REJECTED;
    record(held.name, held.args, { ok: false, revision: getRevision(), error });
    held.resolve({ ok: false, revision: getRevision(), error });
  },

  approveAll: async () => {
    for (const p of [...get().pending]) await get().approve(p.id);
  },

  rejectAll: () => {
    for (const p of [...get().pending]) get().reject(p.id);
  },

  run: (name, args, hold) => {
    const s = get();
    if (!s.approval || s.readOnly || !WRITES.has(name)) return execute(name, args);
    // a call that cannot work (bad arguments, stale revision) is answered at once, not put to the user
    const bad = preflight(name, args);
    if (bad) return execute(name, args);
    const id = nextPending++;
    const notes = useProjectStore.getState().notes ?? "";
    const change = describeChange(name, args, { notes });
    set((st) => ({ pending: [...st.pending, { id, at: Date.now(), tool: name, lines: change.lines, caution: change.caution, reason: reasonOf(args) }] }));
    hold?.();
    return new Promise<CallResult>((resolve) => waiting.set(id, { name, args, resolve, ...(NOTES_TOOLS.has(name) ? { notes } : {}) }));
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
// (toolset/shared.ts subscribed to the project store first, through the ./tools import above, so its revision is current. Keep that import first.)
useProjectStore.subscribe(() => {
  const can = canUndoAgentChange();
  if (useAgentStore.getState().canUndoLast !== can) useAgentStore.setState({ canUndoLast: can });
});
