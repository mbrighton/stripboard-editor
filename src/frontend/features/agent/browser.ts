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

/** One branch of the open project, as the tools need it. */
export interface BranchInfo {
  id: string;
  name: string;
  /** The project's main branch. */
  main: boolean;
  /** Merged into its parent: finished, kept only for the history. */
  merged: boolean;
  /** Name of the branch it was started from, when that branch still exists. */
  parent: string | null;
}

/** The open stored project's branches, and what the branch dialog can do with them. */
export interface BranchApi {
  /** The id of the branch that is open. */
  current: () => string;
  list: () => BranchInfo[];
  /** Opens a branch; may ask the user about unsaved changes first. Resolves false when the user chose to stay. Throws a readable Error. */
  open: (id: string) => Promise<boolean>;
  /** Starts a branch from `from` and opens it. Resolves false when the user chose to stay. Throws a readable Error. */
  create: (name: string, from: string) => Promise<boolean>;
}

let branches: BranchApi | null = null;

/** The page registers this while a stored project is open; a project not yet stored has no branches. */
export function registerBranches(api: BranchApi | null): void {
  branches = api;
}
export const getBranches = () => branches;

/** A picture of the design as the editor draws it. */
export interface RenderedImage {
  mimeType: string;
  /** The file's bytes, base64. */
  data: string;
  width: number;
  height: number;
}

export type RenderViewKind = "schematic" | "board" | "copper";
export interface RenderViewOptions {
  /** Net colours, part colours and net-coloured copper (the print's Colour option). */
  color: boolean;
  /** Pin names on the board. */
  pinLabels: boolean;
  /** The longest side of the picture, in pixels. */
  size: number;
}

/** Draws a view to a PNG. A string refuses, and says why. */
export type ViewRenderer = (view: RenderViewKind, options: RenderViewOptions) => Promise<RenderedImage | string>;

let viewRenderer: ViewRenderer | null = null;

/** The editor page registers this while it is open; it needs the DOM and React. */
export function registerViewRenderer(renderer: ViewRenderer | null): void {
  viewRenderer = renderer;
}
export const getViewRenderer = () => viewRenderer;
