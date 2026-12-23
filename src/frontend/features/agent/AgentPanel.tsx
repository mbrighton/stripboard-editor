"use client";

import { useState } from "react";
import { formatCode } from "@/features/agent/protocol";
import { useAgentStore } from "@/features/agent/useAgentStore";

const ago = (at: number) => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

/** Drawer under the top bar for working with an AI assistant (Claude Code, Claude Desktop) on this design. */
export default function AgentPanel({ onClose }: { onClose: () => void }) {
  const state = useAgentStore((s) => s.state);
  const code = useAgentStore((s) => s.code);
  const readOnly = useAgentStore((s) => s.readOnly);
  const activity = useAgentStore((s) => s.activity);
  const canUndoLast = useAgentStore((s) => s.canUndoLast);
  const connect = useAgentStore((s) => s.connect);
  const disconnect = useAgentStore((s) => s.disconnect);
  const setReadOnly = useAgentStore((s) => s.setReadOnly);
  const approval = useAgentStore((s) => s.approval);
  const pending = useAgentStore((s) => s.pending);
  const setApproval = useAgentStore((s) => s.setApproval);
  const approve = useAgentStore((s) => s.approve);
  const reject = useAgentStore((s) => s.reject);
  const approveAll = useAgentStore((s) => s.approveAll);
  const rejectAll = useAgentStore((s) => s.rejectAll);
  const undoLast = useAgentStore((s) => s.undoLast);
  const clearActivity = useAgentStore((s) => s.clearActivity);
  const [copied, setCopied] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(formatCode(code));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard blocked: the code is on screen */ }
  };
  const btn = "px-3 py-1 rounded border border-neutral-300 dark:border-neutral-600 text-neutral-700 dark:text-neutral-300 hover:bg-neutral-50 dark:hover:bg-neutral-800 text-sm";
  const newestWrite = activity.find((e) => e.write && e.ok && !e.undone);

  return (
    <div className="bg-[#113768]/5 dark:bg-[#5b9bd5]/10 border-b border-[var(--copper)]/40 px-5 py-3.5 text-sm flex flex-col gap-3">
      <div className="flex items-start gap-4">
        <div className="flex-1 min-w-0 flex flex-col gap-2">
          {state === "idle" && (
            <>
              <p className="text-neutral-700 dark:text-neutral-300">
                Work on this design with Claude Code or Claude Desktop, using your own Claude account. Nothing is sent to this site: the assistant talks to this page through a small program on your computer.
              </p>
              <div><button onClick={() => connect()} className={`${btn} bg-[#113768] text-white border-transparent hover:bg-[#0d2a50] dark:hover:bg-[#0d2a50]`}>Connect agent</button></div>
            </>
          )}
          {state === "waiting" && (
            <>
              <p className="text-neutral-700 dark:text-neutral-300">Waiting for the assistant. Tell it to connect to the editor, and give it this code:</p>
              <div className="flex items-center gap-3">
                <code className="font-mono text-lg tracking-wider px-3 py-1 rounded bg-white dark:bg-neutral-800 border border-neutral-300 dark:border-neutral-600 select-all">{formatCode(code)}</code>
                <button onClick={copy} className={btn}>{copied ? "Copied" : "Copy"}</button>
                <button onClick={disconnect} className={btn}>Cancel</button>
              </div>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">
                It needs the stripboard-mcp program set up in your assistant, and a browser that lets this page reach it (Chrome or Firefox; Safari blocks it). The code stays in this page and is never sent anywhere.
              </p>
            </>
          )}
          {state === "paired" && (
            <div className="flex items-center gap-4 flex-wrap">
              <span className="inline-flex items-center gap-2 text-neutral-800 dark:text-neutral-200">
                <span className="w-2 h-2 rounded-full bg-green-500" aria-hidden /> Assistant connected
              </span>
              <label className="inline-flex items-center gap-2 text-neutral-700 dark:text-neutral-300">
                <input type="checkbox" checked={approval} onChange={(e) => setApproval(e.target.checked)} />
                Ask me before each change
              </label>
              <label className="inline-flex items-center gap-2 text-neutral-700 dark:text-neutral-300">
                <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
                Read only (it can look but not change anything)
              </label>
              <button onClick={disconnect} className={btn}>Disconnect</button>
            </div>
          )}
        </div>
        <button onClick={onClose} className="text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200 text-lg leading-none" aria-label="Close agent panel">×</button>
      </div>

      {pending.length > 0 && (
        <div className="flex flex-col gap-2 rounded border border-amber-400/70 bg-amber-50 dark:bg-amber-900/20 px-3 py-2" role="region" aria-label="Changes waiting for your decision">
          <div className="flex items-center gap-3">
            <span className="font-medium text-amber-900 dark:text-amber-200">
              {pending.length === 1 ? "The assistant wants to make a change" : `The assistant wants to make ${pending.length} changes`}
            </span>
            {pending.length > 1 && (
              <>
                <button onClick={() => void approveAll()} className={btn}>Apply all</button>
                <button onClick={rejectAll} className={btn}>Reject all</button>
              </>
            )}
          </div>
          <ul className="flex flex-col gap-1.5">
            {pending.map((p) => (
              <li key={p.id} className="flex items-start gap-3">
                <div className="flex-1 min-w-0">
                  <div className="max-h-64 overflow-y-auto">
                    {p.lines.map((line, i) => (
                      <div key={i} className="text-neutral-900 dark:text-neutral-100 break-words whitespace-pre-wrap">{line || "\u00a0"}</div>
                    ))}
                  </div>
                  {p.reason && <div className="text-sm italic text-neutral-700 dark:text-neutral-300 break-words">Why: {p.reason}</div>}
                  {p.caution && <div className="text-xs text-amber-800 dark:text-amber-300">Check this one with care: it replaces or deletes existing work, or adds a link. You can undo it afterwards.</div>}
                </div>
                <button onClick={() => void approve(p.id)} className={`${btn} bg-[#113768] text-white border-transparent hover:bg-[#0d2a50] dark:hover:bg-[#0d2a50]`}>Apply</button>
                <button onClick={() => reject(p.id)} className={btn}>Reject</button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(state !== "idle" || activity.length > 0) && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-3">
            <span className="font-mono text-neutral-600 dark:text-neutral-400 font-medium">Activity</span>
            {activity.length > 0 && <button onClick={clearActivity} className="text-xs text-neutral-500 hover:underline">Clear</button>}
            {newestWrite && (
              <button
                disabled={!canUndoLast}
                onClick={() => setUndoError(undoLast())}
                title={canUndoLast ? "Take back the assistant's last change" : "You have edited since, so undo it in the editor"}
                className={`${btn} disabled:opacity-40 disabled:cursor-not-allowed`}
              >
                Undo last change
              </button>
            )}
            {undoError && <span className="text-xs text-red-600 dark:text-red-400">{undoError}</span>}
          </div>
          {activity.length === 0 ? (
            <p className="text-xs text-neutral-500 dark:text-neutral-400">Nothing yet.</p>
          ) : (
            <ul className="max-h-48 overflow-y-auto font-mono text-xs flex flex-col gap-0.5">
              {activity.map((e) => (
                <li key={e.id} className={`flex gap-2 ${e.write ? "text-neutral-800 dark:text-neutral-200" : "text-neutral-500 dark:text-neutral-400"}`}>
                  <span className="w-14 flex-shrink-0 text-neutral-400">{ago(e.at)}</span>
                  <span className={`truncate ${e.undone ? "line-through" : ""} ${e.ok ? "" : "text-red-600 dark:text-red-400"}`} title={[e.error ?? e.summary, e.reason && `Why: ${e.reason}`].filter(Boolean).join("\n")}>
                    {e.summary}{e.ok ? "" : e.error?.startsWith("The user rejected") ? " — rejected" : ` — ${e.error}`}
                  </span>
                  {e.undone && <span className="text-neutral-400">undone</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
