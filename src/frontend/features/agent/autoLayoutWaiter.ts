import type { AutoLayoutOutcome } from "./browser";

/** The assistant waits on one auto-layout run: the editor says how it ended. */
export interface AutoLayoutWaiter {
  /** True while an assistant's run has not ended. */
  readonly waiting: boolean;
  /** Remember the issues the run ended with, to hand over when it settles. */
  setIssues: (issues: string[]) => void;
  /** The run ended: tell the waiting assistant, if there is one. */
  settle: (outcome: AutoLayoutOutcome["outcome"]) => void;
  /** Wait for the run that is about to start. */
  wait: () => Promise<AutoLayoutOutcome>;
}

export function createWaiter(): AutoLayoutWaiter {
  let resolve: ((o: AutoLayoutOutcome) => void) | null = null;
  let issues: string[] = [];
  return {
    get waiting() { return resolve !== null; },
    setIssues: (next) => { issues = next; },
    settle: (outcome) => {
      const done = resolve;
      resolve = null;
      done?.({ outcome, issues });
      issues = [];
    },
    wait: () => new Promise((r) => { resolve = r; }),
  };
}

