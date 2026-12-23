import { useEffect, useRef, useState } from "react";
import { registerAutoLayout } from "./browser";
import { createWaiter, type AutoLayoutWaiter } from "./autoLayoutWaiter";
import { AGENT_ENABLED } from "./enabled";

interface Editor {
  readOnly: boolean;
  /** True while the editor's own auto-layout workers are running. */
  running: () => boolean;
  /** Starts the same run as the Auto-layout button. */
  start: () => void;
  placeable: number;
  patterned: boolean;
}

/**
 * Lets an assistant start the editor's auto-layout and hear how it ended.
 * `waiter` is the one the editor settles when a run ends. Registers nothing
 * unless the assistant is enabled.
 */
export function useAgentAutoLayout(waiter: AutoLayoutWaiter, editor: Editor): void {
  // The runner is registered once and reads the latest render through this
  const latest = useRef(editor);
  useEffect(() => { latest.current = editor; });
  useEffect(() => {
    if (!AGENT_ENABLED || editor.readOnly) return;
    registerAutoLayout(async () => {
      const e = latest.current;
      if (e.running() || waiter.waiting) return "An auto-layout is already running; wait for it to end.";
      if (e.patterned) return "Auto-layout works on a plain stripboard only; this board has a pattern.";
      if (e.placeable < 2) return "There are fewer than two parts for the board; add parts first.";
      const ended = waiter.wait();
      try {
        e.start();
      } catch (err) {
        // No run began, so nothing would ever settle the waiter
        waiter.settle("failed");
        return `The auto-layout could not start: ${err instanceof Error ? err.message : String(err)}`;
      }
      return ended;
    });
    return () => registerAutoLayout(null);
  }, [editor.readOnly, waiter]);
  // Leaving the editor ends a run an assistant is waiting on
  useEffect(() => () => waiter.settle("cancelled"), [waiter]);
}

/** The waiter an editor settles when an auto-layout run ends; a no-op when no assistant is waiting. */
export function useAutoLayoutWaiter(): AutoLayoutWaiter {
  return useState(createWaiter)[0];
}
