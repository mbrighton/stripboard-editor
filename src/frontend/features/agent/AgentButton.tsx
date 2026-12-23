"use client";

import { useAgentStore } from "./useAgentStore";

/** The toolbar's Agent button, with a dot when paired and the number of changes waiting for approval. */
export default function AgentButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const state = useAgentStore((s) => s.state);
  const pending = useAgentStore((s) => s.pending.length);
  return (
    <button
      onClick={onToggle}
      className={`px-3.5 py-1.5 rounded transition-all text-sm text-white inline-flex items-center gap-1.5 ${
        open ? "bg-white/25" : "bg-white/10 hover:bg-white/20"
      }`}
      title="Work on this design with an AI assistant"
    >
      {state === "paired" && <span className={`w-2 h-2 rounded-full ${pending > 0 ? "bg-amber-400" : "bg-green-400"}`} aria-hidden />}
      Agent{pending > 0 ? ` (${pending})` : ""}
    </button>
  );
}
