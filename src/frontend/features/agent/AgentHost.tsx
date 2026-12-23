"use client";

import { useEffect } from "react";
import AgentPanel from "./AgentPanel";
import { registerViewRenderer } from "./browser";
import { renderView } from "./renderViews";
import { useAgentStore } from "./useAgentStore";

/**
 * Everything the assistant needs from the toolbar's page besides the button:
 * the panel, the picture renderer, and ending the link when the editor goes.
 */
export default function AgentHost({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pending = useAgentStore((s) => s.pending.length);
  // Leaving the editor ends the link, so an assistant never keeps editing a page the user has left
  useEffect(() => () => useAgentStore.getState().disconnect(), []);
  // Lets the assistant ask for pictures of the schematic and the board
  useEffect(() => {
    registerViewRenderer(renderView);
    return () => registerViewRenderer(null);
  }, []);
  return open || pending > 0 ? <AgentPanel onClose={onClose} /> : null;
}
