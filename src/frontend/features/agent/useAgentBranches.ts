import { useEffect, type MutableRefObject } from "react";
import { registerBranches } from "./browser";
import { AGENT_ENABLED } from "./enabled";

/** The branch dialog's own actions, as useBranches builds them. */
interface Controls {
  history: { branches: { id: string; name: string; is_main: boolean; closed_at: string | null; parent: string | null }[] };
  current: string;
  onOpen: (id: string) => Promise<void> | void;
  onCreate?: (name: string, from: string) => Promise<void> | void;
}

/**
 * Lets the assistant's branch tools go through the same actions as the branch
 * dialog, so an unsaved-changes prompt still appears. Registers nothing unless
 * the assistant is enabled, and nothing for a project that is not stored yet.
 */
export function useAgentBranches(controls: Controls | null | undefined, branchRef: MutableRefObject<string | null>) {
  useEffect(() => {
    if (!AGENT_ENABLED) return;
    if (!controls?.onCreate) {
      registerBranches(null);
      return;
    }
    const { history: h, current, onOpen, onCreate } = controls;
    const byId = new Map(h.branches.map((b) => [b.id, b]));
    registerBranches({
      current: () => branchRef.current ?? current,
      list: () => h.branches.map((b) => ({
        id: b.id,
        name: b.name,
        main: b.is_main,
        merged: !!b.closed_at,
        parent: (b.parent ? byId.get(b.parent)?.name : null) ?? null,
      })),
      open: async (id) => {
        await onOpen(id);
        return branchRef.current === id;
      },
      create: async (name, from) => {
        const before = branchRef.current;
        await onCreate(name, from);
        return branchRef.current !== before;
      },
    });
    return () => registerBranches(null);
  }, [controls, branchRef]);
}
