// The agent tools, run against the live project store. Everything an LLM
// client may do to a design goes through runTool(): arguments are checked,
// a write is refused when the design moved on since the caller last looked,
// and a write that fails halfway is rolled back so the design is never left
// half-edited. One tool call is one undo step.
//
// Parts and pins are named the way a person reads a schematic ("R1", "Q1.B").
// Connections are made with net labels on the pins, which join by name, so
// nothing here routes wires or touches coordinates except to find a free spot.

import { TOOL_DEFS } from "./schema";
import { checkAgainst } from "./validate";
import { state, Args, ToolError, store, DEFS, ToolResult } from "./toolset/shared";
import { READ } from "./toolset/read";
import { WRITE } from "./toolset/write";
import { ASYNC } from "./toolset/async";

export { canUndoAgentChange, getRevision, setWritesAllowed } from "./toolset/shared";
export type { ToolResult } from "./toolset/shared";

export const isAsyncTool = (name: string) => name in ASYNC;

/** What stops a call before it runs: an unknown tool, bad arguments, writing off, a stale revision. */
function refusal(name: string, args: Args): { def: (typeof TOOL_DEFS)[number] } | { error: string } {
  const def = DEFS.get(name);
  if (!def) return { error: `Unknown tool "${name}". Tools: ${[...DEFS.keys()].join(", ")}.` };
  const bad = checkAgainst(def.inputSchema, args);
  if (bad) return { error: bad };
  if (!def.readOnly && !state.writesAllowed) return { error: "The user has turned writing off in the editor, so the design cannot be changed. The read tools still work." };
  if (!def.readOnly && args.baseRevision !== undefined && args.baseRevision !== state.revision) {
    return { error: `The design changed since revision ${args.baseRevision} (it is now ${state.revision}). Read it again with get_design_summary, then repeat the change if it still makes sense.` };
  }
  return { def };
}

const armUndo = (name: string, readOnly: boolean, before: number) => {
  const notes = state.noteUndo;
  state.noteUndo = null;
  // Opening another branch replaces the whole design: there is nothing of the tools' to take back
  if (name === "switch_branch" || name === "create_branch") { state.lastWrite = null; return; }
  if (!readOnly && name !== "undo" && state.revision !== before) state.lastWrite = { revision: state.revision, history: store()._history.length, ...(notes ? { notes } : {}) };
};
const asError = (e: unknown, name: string): ToolResult => {
  if (e instanceof ToolError) return { ok: false, revision: state.revision, error: e.message };
  return { ok: false, revision: state.revision, error: `Internal error in ${name}: ${e instanceof Error ? e.message : String(e)}` };
};

/** Why a call would be refused before it runs, or null: lets an approval queue skip calls that cannot work. */
export function preflight(name: string, args: Args = {}): string | null {
  const r = refusal(name, args);
  return "error" in r ? r.error : null;
}

export function runTool(name: string, args: Args = {}): ToolResult {
  if (isAsyncTool(name)) return { ok: false, revision: state.revision, error: `${name} takes a while; it must be called through runToolAsync.` };
  const r = refusal(name, args);
  if ("error" in r) return { ok: false, revision: state.revision, error: r.error };
  try {
    const before = state.revision;
    const data = (r.def.readOnly ? READ : WRITE)[name](args);
    armUndo(name, r.def.readOnly, before);
    return { ok: true, revision: state.revision, data };
  } catch (e) {
    return asError(e, name);
  }
}

/** Like runTool, and also runs the tools that wait on the page. */
export async function runToolAsync(name: string, args: Args = {}): Promise<ToolResult> {
  if (!isAsyncTool(name)) return runTool(name, args);
  const r = refusal(name, args);
  if ("error" in r) return { ok: false, revision: state.revision, error: r.error };
  try {
    const before = state.revision;
    const data = await ASYNC[name](args);
    armUndo(name, r.def.readOnly, before);
    return { ok: true, revision: state.revision, data };
  } catch (e) {
    return asError(e, name);
  }
}

