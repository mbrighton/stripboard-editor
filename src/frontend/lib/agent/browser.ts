// Things only the open editor page can do, which the agent tools reach through
// a registry: the page registers what it can do while it is mounted, and the
// tools say so plainly when nothing is registered. Keeps the tool layer free
// of React, Web Workers and the DOM, so it still runs under node.

export interface AutoLayoutOutcome {
  /** "issues": it finished, but could not complete everything. */
  outcome: "ok" | "issues" | "failed" | "cancelled";
  issues: string[];
}

/** Starts the editor's own auto-layout (the same code as its button) and resolves when it ends. A string refuses. */
export type AutoLayoutRunner = () => Promise<AutoLayoutOutcome | string>;

let autoLayout: AutoLayoutRunner | null = null;

export function registerAutoLayout(runner: AutoLayoutRunner | null): void {
  autoLayout = runner;
}
export const getAutoLayout = () => autoLayout;
