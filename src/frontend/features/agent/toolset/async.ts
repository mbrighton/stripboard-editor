// The tools that wait on the page (a solver, a branch switch, a picture), so they answer later.

import { getAutoLayout, getBranches, getViewRenderer, type BranchInfo, type RenderViewKind } from "../browser";
import { Args, fail, store, list } from "./shared";
import { READ } from "./read";

/** The branch a name points at: exact (ignoring case), else a unique one that starts with it. */
function findBranch(api: NonNullable<ReturnType<typeof getBranches>>, name: string): BranchInfo {
  const all = api.list();
  const want = name.trim().toLowerCase();
  const exact = all.filter((b) => b.name.toLowerCase() === want);
  if (exact.length === 1) return exact[0];
  const found = exact.length > 1 ? exact : all.filter((b) => b.name.toLowerCase().startsWith(want));
  if (found.length === 1) return found[0];
  const names = list(all.map((b) => `"${b.name}"`));
  if (found.length === 0) return fail(`No branch named "${name}". The branches are ${names}.`);
  return fail(`"${name}" matches more than one branch: ${list(found.map((b) => `"${b.name}"`))}. Use the full name.`);
}

const noBranches = () =>
  fail("This project has no branches here: it is not stored yet, or the editor page that holds them is not open. save_project stores a new project first.");

/** Tools that wait on the page (a solver in a Web Worker), so they answer later. */
export const ASYNC: Record<string, (a: Args) => Promise<unknown>> = {
  render_view: async (a) => {
    const render = getViewRenderer();
    if (!render) return fail("Pictures are not available here: the editor page that draws them is not open.");
    const view = a.view as RenderViewKind;
    const out = await render(view, { color: a.color !== false, pinLabels: a.pinLabels !== false, size: (a.size as number | undefined) ?? 1400 });
    if (typeof out === "string") return fail(out);
    return {
      view,
      width: out.width,
      height: out.height,
      image: { mimeType: out.mimeType, data: out.data },
      note: view === "schematic" ? "Positions are schematic grid units; use get_schematic for exact ones." : "Rows and columns are numbered from 1; the first and every fifth are marked on the edges.",
    };
  },
  switch_branch: async (a) => {
    const api = getBranches() ?? noBranches();
    const target = findBranch(api, a.branch as string);
    if (target.merged) return fail(`"${target.name}" was merged and is finished, so it cannot be opened for editing. Open main or start a new branch.`);
    if (target.id === api.current()) return fail(`"${target.name}" is already open.`);
    try {
      if (!(await api.open(target.id))) return fail("The user chose to stay on the open branch, so nothing was changed.");
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The branch could not be opened.");
    }
    return { branch: target.name, design: READ.get_design_summary({}) };
  },
  create_branch: async (a) => {
    const api = getBranches() ?? noBranches();
    const name = (a.name as string).trim();
    if (!name) return fail("Give the branch a name.");
    if (api.list().some((b) => b.name.toLowerCase() === name.toLowerCase())) return fail(`A branch named "${name}" already exists. Pick another name.`);
    const from = a.from === undefined ? api.list().find((b) => b.id === api.current()) : findBranch(api, a.from as string);
    if (!from) return fail("The open branch is not known yet. Try again.");
    if (from.merged) return fail(`"${from.name}" was merged and is finished; start from another branch.`);
    try {
      if (!(await api.create(name, from.id))) return fail("The user chose to stay on the open branch, so nothing was changed.");
    } catch (e) {
      return fail(e instanceof Error ? e.message : "The branch could not be created.");
    }
    return { branch: name, from: from.name, design: READ.get_design_summary({}) };
  },
  save_project: async () => {
    const save = store().saveNow;
    if (!save) return fail("The editor page that saves this project is not open here.");
    if (!(await save())) return fail("The save did not go through (it failed, or another save was already running). The design is unchanged; try again, or ask the user to check the save status in the editor.");
    return { saved: true, unsavedChanges: store().isDirty, branch: getBranches()?.list().find((b) => b.id === getBranches()?.current())?.name ?? null };
  },
  run_auto_layout: async () => {
    const run = getAutoLayout();
    if (!run) return fail("Auto-layout is not available: the editor's board view is not open here, or it cannot lay out this board (a board with a pattern is laid out by hand).");
    const ended = await run();
    if (typeof ended === "string") return fail(ended);
    if (ended.outcome === "cancelled") return fail("The user cancelled the auto-layout.");
    if (ended.outcome === "failed") return fail("Auto-layout failed. Nothing was changed.");
    return { outcome: ended.outcome, issues: ended.issues, board: READ.get_board_state({}) };
  },
};
