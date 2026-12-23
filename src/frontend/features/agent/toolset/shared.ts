import type { Component, ComponentDef, Cut, Net, NetLabelKind } from "@/types";
import { useProjectStore } from "@/store/useProjectStore";
import { defaultPackageId, packageOptions } from "@/components/stripboard/packageBodies";
import { resolveComponentDef } from "@/utils/resolveComponentDef";
import { getSymbolDef } from "@/data/symbolDefs";
import { transformPoint } from "@/components/schematic/SymbolRenderer";
import { findFreeSpot, partBox, schematicPinPoints, type Box } from "@/components/schematic/schematicGeometry";
import { netLabelBounds } from "@/components/schematic/SchematicNetLabel";
import { nextNetName } from "@/utils/netColors";
import { collectBoardPins, collectOccupiedHoles } from "@/components/stripboard/boardPins";
import { getComponentPinPositions } from "@/components/stripboard/boardLayout";
import { holeKey } from "@/components/stripboard/keys";
import { analyse } from "@/hooks/useStripSegments";
import { boardView } from "@/components/stripboard/offBoard";
import { cutFits } from "@/components/stripboard/boardPattern";
import { GRID_SIZE, snapToGrid } from "@/utils/schematicConstants";
import { TOOL_DEFS } from "../schema";

/**
 * What the tools remember between calls. One object, so that the modules that
 * read and write it can each change a field.
 */
export const state: {
  revision: number;
  writesAllowed: boolean;
  lastWrite: { revision: number; history: number; notes?: { before: string } } | null;
  noteUndo: { before: string } | null;
  bundling: boolean;
} = { revision: 0, writesAllowed: true, lastWrite: null, noteUndo: null, bundling: false };
export type ToolResult =
  | { ok: true; revision: number; data: unknown }
  | { ok: false; revision: number; error: string };

export type Args = Record<string, unknown>;
export type Pt = { x: number; y: number };

export class ToolError extends Error {}
export const fail = (message: string): never => {
  throw new ToolError(message);
};

export const store = () => useProjectStore.getState();

// ── Revision ─────────────────────────────────────────

// Counts changes to the design itself (not to selection, view or history), so
// a caller can tell that the user edited since it last looked. Kept here, not
// in the project, so nothing about it is ever saved.

useProjectStore.subscribe((s, p) => {
  if (
    s.components !== p.components || s.schematicWires !== p.schematicWires || s.netLabels !== p.netLabels ||
    s.netAssignments !== p.netAssignments || s.board !== p.board || s.componentDefs !== p.componentDefs ||
    s.name !== p.name || s.notes !== p.notes
  ) state.revision++;
});
export const getRevision = () => state.revision;

// The user can switch writing off (the editor's read-only toggle); the
// tools then refuse every change, whoever is calling.

export const setWritesAllowed = (allowed: boolean) => { state.writesAllowed = allowed; };

// The state right after the last change made through the tools, so `undo`
// can tell whether anyone else has touched the design since.

// Notes are outside the editor's undo history (undoing a drawing edit must not
// rewind the user's typing), so a notes change carries its own undo.



/** Whether `undo` would take back the tools' last change (nothing else has touched the design since). */
export const canUndoAgentChange = () =>
  state.lastWrite !== null && state.lastWrite.revision === state.revision && state.lastWrite.history === useProjectStore.getState()._history.length;

// ── Looking things up ────────────────────────────────

export const AUTO_NET = /^net\d+$/i;
export const pinKey = (componentId: string, pinId: string) => `${componentId}:${pinId}`;
export const list = (items: string[], max = 12) =>
  items.length > max ? `${items.slice(0, max).join(", ")} and ${items.length - max} more` : items.join(", ");

export interface Scored { def: ComponentDef; score: number }

export function searchDefs(query: string): Scored[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const out: Scored[] = [];
  for (const def of store().componentDefs) {
    const name = def.name.toLowerCase();
    const hay = [name, def.id.toLowerCase(), ...(def.aliases ?? []).map((a) => a.toLowerCase()), (def.description ?? "").toLowerCase()].join(" ");
    let score = 0;
    if (def.id.toLowerCase() === q) score = 100;
    else if (name === q) score = 90;
    else if (name.startsWith(q)) score = 60;
    else if (words.length > 0 && words.every((w) => hay.includes(w))) score = 30;
    // presets with no library group are building blocks, not parts to pick
    if (score > 0 && def.group === "" && score < 100) continue;
    if (score > 0) out.push({ def, score });
  }
  return out.sort((a, b) => b.score - a.score || a.def.name.localeCompare(b.def.name));
}

export function resolveDef(query: string): ComponentDef {
  const found = searchDefs(query);
  const best = found[0];
  if (!best) return fail(`No part matches "${query}". Use search_parts to look one up.`);
  const rivals = found.filter((f) => f.score === best.score);
  if (rivals.length === 1 && (found.length === 1 || best.score > found[1].score)) return best.def;
  return fail(`"${query}" matches several parts: ${list(rivals.map((f) => `${f.def.id} (${f.def.name})`), 8)}. Use one of those ids.`);
}

export function resolveComponent(ref: string): Component {
  const q = ref.trim().toLowerCase();
  const hits = store().components.filter((c) => c.label.toLowerCase() === q || c.id === ref);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return fail(`Several parts are labelled "${ref}" (${hits.length}); rename one first.`);
  return fail(`No part is labelled "${ref}". Parts: ${list(store().components.map((c) => c.label).sort())}.`);
}

export function defOf(comp: Component): ComponentDef {
  return resolveComponentDef(comp, store().componentDefs) ?? fail(`${comp.label} has no part definition.`);
}

export interface PinRef { comp: Component; pinId: string; pinName: string }

export function parsePin(text: string): PinRef {
  const dot = text.indexOf(".");
  if (dot < 1 || dot === text.length - 1) return fail(`"${text}" is not a pin reference. Write it as "<label>.<pin>", for example "R1.2" or "Q1.B".`);
  const comp = resolveComponent(text.slice(0, dot));
  const want = text.slice(dot + 1).trim();
  const pins = defOf(comp).pins;
  const byId = pins.find((p) => p.id === want);
  if (byId) return { comp, pinId: byId.id, pinName: byId.name };
  const byName = pins.filter((p) => p.name.toLowerCase() === want.toLowerCase());
  if (byName.length === 1) return { comp, pinId: byName[0].id, pinName: byName[0].name };
  if (byName.length > 1) return fail(`${comp.label} has several pins named "${want}" (ids ${byName.map((p) => p.id).join(", ")}); use the id.`);
  return fail(`${comp.label} has no pin "${want}". Its pins: ${pins.map((p) => `${p.id} (${p.name})`).join(", ")}.`);
}

export const pinText = (comp: Component, pinId: string) =>
  `${comp.label}.${defOf(comp).pins.find((p) => p.id === pinId)?.name ?? pinId}`;

export function netOfPin(componentId: string, pinId: string): Net | undefined {
  const s = store();
  const a = s.netAssignments.find((x) => x.componentId === componentId && x.pinId === pinId);
  return a ? s.nets.find((n) => n.id === a.netId) : undefined;
}

export function pinsOfNet(netId: string): Set<string> {
  return new Set(store().netAssignments.filter((a) => a.netId === netId).map((a) => pinKey(a.componentId, a.pinId)));
}

export function describeKey(key: string): string {
  const [componentId, pinId] = key.split(":");
  const comp = store().components.find((c) => c.id === componentId);
  return comp ? pinText(comp, pinId) : key;
}

// ── Placing ──────────────────────────────────────────

/** Where a new part goes: free of every part, wire and flag, a grid step clear, so it joins no net by accident. */
export function freeSpot(symbolId: string, rotation: 0 | 90 | 180 | 270): Pt {
  const s = store();
  const obstacles: Box[] = [
    ...s.components.flatMap((c) => {
      const def = resolveComponentDef(c, s.componentDefs);
      if (!def) return [];
      const b = partBox(def.symbol, c.schematicRotation ?? 0, c.schematicMirrored ?? false);
      return [{ minX: c.schematicPos.x + b.minX, minY: c.schematicPos.y + b.minY, maxX: c.schematicPos.x + b.maxX, maxY: c.schematicPos.y + b.maxY }];
    }),
    ...s.schematicWires.map((w) => ({
      minX: Math.min(w.start.x, w.end.x), minY: Math.min(w.start.y, w.end.y),
      maxX: Math.max(w.start.x, w.end.x), maxY: Math.max(w.start.y, w.end.y),
    })),
    ...s.netLabels.map(netLabelBounds),
  ];
  const all = obstacles.length > 0
    ? { minX: Math.min(...obstacles.map((o) => o.minX)), minY: Math.min(...obstacles.map((o) => o.minY)), maxX: Math.max(...obstacles.map((o) => o.maxX)), maxY: Math.max(...obstacles.map((o) => o.maxY)) }
    : { minX: 0, minY: 0, maxX: 400, maxY: 400 };
  const cx = (all.minX + all.maxX) / 2;
  const cy = (all.minY + all.maxY) / 2;
  const view = { minX: cx - 600, maxX: cx + 600, minY: cy - 400, maxY: cy + 400 };
  return findFreeSpot(partBox(symbolId, rotation, false), obstacles, view, GRID_SIZE).at;
}

// ── Net labels ───────────────────────────────────────

export function labelKindFor(name: string): NetLabelKind {
  const existing = store().netLabels.find((l) => l.name === name);
  if (existing) return existing.kind;
  if (/^(gnd|agnd|dgnd|pgnd|vss|0v)$/i.test(name)) return "gnd";
  if (/^([+-]?\d+(\.\d+)?v\d*|vcc|vdd|vin|vbat|vbus|v\+|vee)$/i.test(name)) return "power";
  return "label";
}

/** The rotation that points a label's glyph along `dir`: a ground flag points down at 0, the others up. */
export function labelRotation(kind: NetLabelKind, dir: Pt): 0 | 90 | 180 | 270 {
  if (kind === "gnd") return dir.y > 0 ? 0 : dir.x < 0 ? 90 : dir.y < 0 ? 180 : 270;
  return dir.y < 0 ? 0 : dir.x > 0 ? 90 : dir.y > 0 ? 180 : 270;
}

/** Where a pin's wire connects, and which way the pin points out of its part. */
export function pinSite(comp: Component, pinId: string): { at: Pt; dir: Pt } {
  const s = store();
  const at = schematicPinPoints([comp], s.componentDefs).find((p) => p.pinId === pinId);
  if (!at) return fail(`${comp.label} has no schematic pin ${pinId}.`);
  const stub = getSymbolDef(defOf(comp).symbol)?.pins.find((p) => p.pinId === pinId);
  let dx = 1, dy = 0;
  if (stub) {
    const rot = comp.schematicRotation ?? 0;
    const mir = comp.schematicMirrored ?? false;
    const a = transformPoint(stub.stubStart.x, stub.stubStart.y, rot, mir);
    const b = transformPoint(stub.stubEnd.x, stub.stubEnd.y, rot, mir);
    dx = b.x - a.x;
    dy = b.y - a.y;
  }
  const dir = Math.abs(dx) >= Math.abs(dy) ? { x: Math.sign(dx) || 1, y: 0 } : { x: 0, y: Math.sign(dy) };
  return { at: { x: at.x, y: at.y }, dir };
}

export function freshNetName(): string {
  const s = store();
  const taken = new Set([...s.nets.map((n) => n.name), ...s.netLabels.map((l) => l.name)]);
  let name = nextNetName(s.nets);
  for (let i = 1; taken.has(name); i++) name = `net${s.nets.length + i}`;
  return name;
}

export function connectPins(pinTexts: string[], netArg?: string): { net: string; pins: string[] } {
  const seen = new Set<string>();
  const pins = pinTexts.map(parsePin).filter((p) => !seen.has(pinKey(p.comp.id, p.pinId)) && seen.add(pinKey(p.comp.id, p.pinId)));
  if (pins.length === 0) return fail("No pins given.");
  const requested = new Set(pins.map((p) => pinKey(p.comp.id, p.pinId)));
  const arg = netArg?.trim();
  if (pins.length < 2 && !arg) return fail("Give at least two pins, or one pin and a net name.");

  const s = store();
  const existingNames = [...s.nets.map((n) => n.name), ...s.netLabels.map((l) => l.name)];
  const canon = (n: string) => existingNames.find((x) => x.toLowerCase() === n.toLowerCase()) ?? n;
  const startNets = pins.map((p) => netOfPin(p.comp.id, p.pinId));
  const realNames = [...new Set(startNets.filter((n): n is Net => !!n && !AUTO_NET.test(n.name)).map((n) => n.name))];
  const shortMsg = (names: string[]) =>
    `That would short differently named nets together (${names.join(" and ")}). Disconnect or rename one first.`;

  let name: string;
  if (arg) {
    name = canon(arg);
    const clash = realNames.filter((n) => n !== name);
    if (clash.length > 0) return fail(shortMsg([name, ...clash]));
  } else {
    if (realNames.length > 1) return fail(shortMsg(realNames));
    name = realNames[0] ?? startNets.find((n) => n)?.name ?? freshNetName();
  }

  // What the joined net may contain afterwards: the nets the pins start on,
  // any net already carrying the name, and the pins themselves.
  const allowed = new Set(requested);
  for (const n of startNets) if (n) pinsOfNet(n.id).forEach((k) => allowed.add(k));
  for (const n of s.nets) if (n.name === name) pinsOfNet(n.id).forEach((k) => allowed.add(k));

  const kind = labelKindFor(name);
  const handled = new Set<string>();
  for (const p of pins) {
    const now = netOfPin(p.comp.id, p.pinId);
    if (now && handled.has(now.id)) continue;
    const bound = !!now && now.name === name && store().netLabels.some((l) => l.name === name);
    if (!bound) {
      const { at, dir } = pinSite(p.comp, p.pinId);
      if (!store().netLabels.some((l) => l.name === name && l.pos.x === at.x && l.pos.y === at.y)) {
        store().addNetLabel(kind, at, name, labelRotation(kind, dir));
      }
    }
    const after = netOfPin(p.comp.id, p.pinId);
    if (after) handled.add(after.id);
  }

  const finals = pins.map((p) => netOfPin(p.comp.id, p.pinId));
  const first = finals[0];
  if (!first || finals.some((n) => n?.id !== first.id)) {
    const apart = pins.filter((_, i) => finals[i]?.id !== first?.id).map((p) => pinText(p.comp, p.pinId));
    return fail(`Could not join ${list(apart)} to ${pinText(pins[0].comp, pins[0].pinId)}.`);
  }
  const members = [...pinsOfNet(first.id)];
  const extra = members.filter((k) => !allowed.has(k));
  if (extra.length > 0) return fail(`Joining those pins would also pull in ${list(extra.map(describeKey))}, which they were not asked to connect to (a wire or label touches them).`);
  return { net: first.name, pins: members.map(describeKey).sort() };
}

// ── Editing ──────────────────────────────────────────

// While a bundle (propose_changes) runs, its steps share the bundle's undo
// step and rollback instead of each making their own.


/** Runs a change as one undo step; if it throws, puts the design back exactly as it was. */
export function mutate<T>(fn: () => T): T {
  if (state.bundling) return fn();
  let result: T | undefined;
  let error: unknown = null;
  store().transact(() => {
    try {
      result = fn();
    } catch (e) {
      error = e;
    }
  });
  if (error) {
    store().undo();
    useProjectStore.setState({ _redoStack: [], canRedo: false });
    throw error;
  }
  return result as T;
}

export function checkPackage(def: ComponentDef, pkg: string): void {
  const ids = packageOptions(def).map((o) => o.id);
  if (!ids.includes(pkg)) {
    fail(ids.length === 0 ? `${def.name} has no package choices.` : `${def.name} offers these packages: ${ids.join(", ")}; not "${pkg}".`);
  }
}

export interface PartSpec { ref?: string; part: string; value?: string; package?: string; rotation?: 0 | 90 | 180 | 270; x?: number; y?: number }

/** Everything that can be wrong with a part, found before anything is changed. */
export function checkPart(spec: PartSpec, taken: Set<string>): ComponentDef {
  const def = resolveDef(spec.part);
  if (spec.value !== undefined && spec.value !== "" && !def.hasValue) fail(`${def.name} carries no value.`);
  if (spec.package) checkPackage(def, spec.package);
  if ((spec.x === undefined) !== (spec.y === undefined)) fail("Give both x and y, or neither.");
  if (spec.x !== undefined && spec.y !== undefined) checkSpot(def.symbol, spec.rotation ?? 0, false, spotOf(spec.x, spec.y), null, spec.ref ?? def.name);
  if (spec.ref) {
    const label = spec.ref.trim();
    if (!label) fail("A label cannot be empty.");
    if (taken.has(label.toLowerCase())) fail(`A part is already labelled "${label}".`);
    taken.add(label.toLowerCase());
  }
  return def;
}

export function placePart(spec: PartSpec, def: ComponentDef): string {
  const s = store();
  const rotation = spec.rotation ?? 0;
  const explicit = spec.x !== undefined && spec.y !== undefined;
  const at = explicit ? spotOf(spec.x!, spec.y!) : freeSpot(def.symbol, rotation);
  if (explicit) checkSpot(def.symbol, rotation, false, at, null, spec.ref ?? def.name);
  const id = s.addComponent(def.id, at);
  for (let i = 0; i < rotation / 90; i++) store().rotateSchematicComponent(id);
  if (spec.ref) store().updateLabel(id, spec.ref.trim());
  if (spec.value) store().updateComponentValue(id, spec.value);
  if (spec.package) store().setComponentPackage(id, spec.package, "one");
  return id;
}

export const labelsTaken = () => new Set(store().components.map((c) => c.label.toLowerCase()));

// ── The schematic's geometry ─────────────────────────

export const SPAN = 20000;

/** A point on the grid. */
export function spotOf(x: number, y: number): Pt {
  if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= SPAN)) return fail(`A position must be a number between -${SPAN} and ${SPAN}.`);
  return { x: snapToGrid(x), y: snapToGrid(y) };
}

export function boxAt(comp: Component, at: Pt): Box {
  const b = partBox(defOf(comp).symbol, comp.schematicRotation ?? 0, comp.schematicMirrored ?? false);
  return { minX: at.x + b.minX, minY: at.y + b.minY, maxX: at.x + b.maxX, maxY: at.y + b.maxY };
}

/** Refuses a spot where the part would sit on another part. `skip` is the part being moved. */
export function checkSpot(symbolId: string, rotation: 0 | 90 | 180 | 270, mirrored: boolean, at: Pt, skip: string | null, who: string): void {
  const b = partBox(symbolId, rotation, mirrored);
  const mine = { minX: at.x + b.minX, minY: at.y + b.minY, maxX: at.x + b.maxX, maxY: at.y + b.maxY };
  for (const c of store().components) {
    if (c.id === skip || !resolveComponentDef(c, store().componentDefs)) continue;
    const o = boxAt(c, c.schematicPos);
    if (mine.minX < o.maxX && mine.maxX > o.minX && mine.minY < o.maxY && mine.maxY > o.minY) {
      fail(`${who} would overlap ${c.label} at ${at.x},${at.y}. ${c.label} occupies x ${o.minX} to ${o.maxX}, y ${o.minY} to ${o.maxY}. get_schematic shows where everything is.`);
    }
  }
}

/** What each pin's net is called now, ignoring the editor's own automatic names. */
export function namedNets(): Map<string, string> {
  const s = store();
  const out = new Map<string, string>();
  for (const a of s.netAssignments) {
    const n = s.nets.find((x) => x.id === a.netId);
    if (n && !AUTO_NET.test(n.name)) out.set(pinKey(a.componentId, a.pinId), n.name);
  }
  return out;
}

/**
 * Run after a schematic edit: fails if two differently named nets are now one
 * (the caller's change is then rolled back), else says which pins lost their net.
 */
export function checkNets(before: Map<string, string>): string[] {
  const s = store();
  const after = new Map<string, string>();
  const byNet = new Map<string, Set<string>>();
  for (const a of s.netAssignments) {
    const key = pinKey(a.componentId, a.pinId);
    const was = before.get(key);
    if (was) {
      const set = byNet.get(a.netId) ?? new Set<string>();
      set.add(was);
      byNet.set(a.netId, set);
    }
    const n = s.nets.find((x) => x.id === a.netId);
    if (n) after.set(key, n.name);
  }
  for (const names of byNet.values()) {
    if (names.size > 1) fail(`That would short differently named nets together (${[...names].sort().join(" and ")}). Nothing was changed.`);
  }
  const lost: string[] = [];
  for (const [key, name] of before) if (after.get(key) !== name) lost.push(describeKey(key));
  return lost.sort();
}

export const lostNote = (lost: string[]) => (lost.length > 0 ? { lostConnection: lost, note: `These pins are no longer on the net they were on: ${list(lost)}.` } : {});

/** A schematic end: a pin ("R1.2") or a point ("120,80"). */
export function parseEnd(text: string): Pt {
  const t = text.trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(t);
  if (m) return spotOf(Number(m[1]), Number(m[2]));
  const pin = parsePin(t);
  return pinSite(pin.comp, pin.pinId).at;
}

export const ptText = (p: Pt) => `${p.x},${p.y}`;

export function resolveWire(id: string) {
  return store().schematicWires.find((w) => w.id === id) ?? fail(`No schematic wire has the id "${id}". get_schematic lists them.`);
}

/** Moves parts and wires the way a drag does: wires attached to them follow. */
export function dragBy(compIds: string[], wireIds: string[], delta: Pt): void {
  store().beginSchematicMove(compIds, wireIds, []);
  store().moveSchematicItems(delta);
  store().finishSchematicGesture();
}

export function partOnSchematic(c: Component) {
  const s = store();
  const def = defOf(c);
  const b = boxAt(c, c.schematicPos);
  const nameOf = (id: string) => s.nets.find((n) => n.id === id)?.name;
  return {
    label: c.label,
    part: def.name,
    x: c.schematicPos.x,
    y: c.schematicPos.y,
    rotation: c.schematicRotation ?? 0,
    mirrored: c.schematicMirrored ?? false,
    bounds: { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY },
    pins: schematicPinPoints([c], s.componentDefs).map((p) => ({
      pin: pinText(c, p.pinId),
      x: p.x,
      y: p.y,
      net: nameOf(s.netAssignments.find((a) => a.componentId === c.id && a.pinId === p.pinId)?.netId ?? ""),
    })),
  };
}

// ── The board's copper ───────────────────────────────

/** What the board makes of the design now: shorted groups and nets that are not whole yet. */
export function boardStatus() {
  const s = store();
  const view = boardView(s.components, s.componentDefs, s.netAssignments);
  const a = analyse(s.board, view.components, s.componentDefs, view.netAssignments, s.nets);
  const nameOf = (id: string) => s.nets.find((n) => n.id === id)?.name ?? id;
  return {
    shorts: a.connectivity.filter((g) => g.hasConflict).map((g) => g.netIds.map(nameOf).sort()),
    incompleteNets: a.incompleteNets.map((n) => n.netName).sort(),
  };
}

export const sameHole = (a: { row: number; col: number }, b: { row: number; col: number }) => a.row === b.row && a.col === b.col;
// The editor stores board rows and columns from 0, but the board's printed numbering, the
// editor's own display and the user all count from 1, so every number that crosses the tool
// boundary is shifted: `holeText` and `shown` on the way out, `fromUser` on the way in.
export const shown = (n: number) => n + 1;
export const holeText = (p: { row: number; col: number }) => `${shown(p.row)},${shown(p.col)}`;
/** A row or column as the user counts it (from 1) to the editor's own (from 0). */
export const fromUser = (n: unknown, what: string): number => {
  const v = n as number;
  if (!Number.isInteger(v) || v < 1) return fail(`${what} counts from 1, as the board's printed numbers do; ${String(n)} is not a row or column.`);
  return v - 1;
};
export const keyText = (key: string) => key.replace(/^(\d+),(\d+)$/, (_m, r, c) => `${Number(r) + 1},${Number(c) + 1}`);

/** A pin of a part on the board ("R1.2") or a hole ("4,7": row 4, column 7, counted from 1). */
export function parseHole(text: string): { row: number; col: number } {
  const t = text.trim();
  const m = /^(\d+)\s*,\s*(\d+)$/.exec(t);
  if (m) return { row: fromUser(Number(m[1]), "A hole's row"), col: fromUser(Number(m[2]), "A hole's column") };
  const pin = parsePin(t);
  if (!pin.comp.boardPos) return fail(`${pin.comp.label} is not on the board yet. Place it first with place_on_board.`);
  const at = getComponentPinPositions(pin.comp, defOf(pin.comp)).find((p) => p.pinId === pin.pinId);
  if (!at) return fail(`${pin.comp.label}.${pin.pinName} has no hole.`);
  return { row: at.row, col: at.col };
}

/** Holes under a part's body that are not its own pins: a wire cannot be soldered there. */
export function bodyHoles(): Set<string> {
  const s = store();
  const placed = s.components.filter((c) => c.boardPos && !c.boardExcluded);
  const pins = collectBoardPins(s.board, placed, s.componentDefs, s.netAssignments);
  const pinSet = new Set(pins.map((p) => holeKey(p.row, p.col)));
  const occupied = collectOccupiedHoles(s.board, placed, s.componentDefs, pins);
  return new Set([...occupied].filter((h) => !pinSet.has(h)));
}

export function checkCut(cut: Cut): void {
  const s = store();
  const where = `row ${shown(cut.row)}, column ${shown(cut.col)}`;
  if (cut.kind === "below" && !s.board.pattern) fail('kind "below" is for boards with a pattern; this is a plain stripboard.');
  if (!cutFits(s.board, cut)) fail(`A ${cut.kind ?? "between"} cut does not fit at ${where}: ${cut.kind === "hole" ? "there is no hole" : "there is no copper to cut"} (the board is ${s.board.rows} rows by ${s.board.cols} columns).`);
}

export function partView(c: Component) {
  const def = defOf(c);
  return {
    label: c.label,
    part: def.name,
    partId: c.defId,
    value: c.value ?? null,
    package: c.package ?? defaultPackageId(def, c.value),
    onBoard: !!c.boardPos,
  };
}

export function netViews() {
  const s = store();
  return s.nets
    .map((n) => ({ name: n.name, pins: [...pinsOfNet(n.id)].map(describeKey).sort() }))
    .filter((n) => n.pins.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function unconnectedPins(): string[] {
  const s = store();
  const connected = new Set(s.netAssignments.map((a) => pinKey(a.componentId, a.pinId)));
  return s.components
    .flatMap((c) => defOf(c).pins.filter((p) => !connected.has(pinKey(c.id, p.id))).map((p) => `${c.label}.${p.name}`))
    .sort();
}

export const DEFS = new Map(TOOL_DEFS.map((d) => [d.name, d]));
