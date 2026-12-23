// The agent tools, run against the live project store. Everything an LLM
// client may do to a design goes through runTool(): arguments are checked,
// a write is refused when the design moved on since the caller last looked,
// and a write that fails halfway is rolled back so the design is never left
// half-edited. One tool call is one undo step.
//
// Parts and pins are named the way a person reads a schematic ("R1", "Q1.B").
// Connections are made with net labels on the pins, which join by name, so
// nothing here routes wires or touches coordinates except to find a free spot.

import type { Component, ComponentDef, Cut, Net, NetLabel, NetLabelKind } from "@/types";
import { useProjectStore } from "@/store/useProjectStore";
import { defaultPackageId, packageOptions } from "@/components/stripboard/packageBodies";
import { resolveComponentDef } from "@/utils/resolveComponentDef";
import { getSymbolDef } from "@/data/symbolDefs";
import { transformPoint } from "@/components/schematic/SymbolRenderer";
import { axisLockFor, findFreeSpot, partBox, schematicPinPoints, type Box } from "@/components/schematic/schematicGeometry";
import { netLabelBounds } from "@/components/schematic/SchematicNetLabel";
import { nextNetName } from "@/utils/netColors";
import { collectBoardPins, collectOccupiedHoles } from "@/components/stripboard/boardPins";
import { getComponentPinPositions } from "@/components/stripboard/boardLayout";
import { holeKey } from "@/components/stripboard/keys";
import { findSegmentIndex } from "@/components/stripboard/stripSegments";
import { analyse } from "@/hooks/useStripSegments";
import { boardView } from "@/components/stripboard/offBoard";
import { cutFits, hasHole } from "@/components/stripboard/boardPattern";
import { sameCut } from "@/components/stripboard/bodyCuts";
import { GRID_SIZE, snapToGrid } from "@/utils/schematicConstants";
import { BATCHABLE, MAX_BATCH_STEPS, TOOL_DEFS } from "./schema";
import { getAutoLayout, getBranches, getViewRenderer, type BranchInfo, type RenderViewKind } from "./browser";
import { buildBOM } from "@/components/print/bom";
import { offBoardWiring } from "@/components/stripboard/offBoard";
import { MAX_NOTES, nextNotes } from "./notesEdit";
import { checkAgainst } from "./validate";

export type ToolResult =
  | { ok: true; revision: number; data: unknown }
  | { ok: false; revision: number; error: string };

type Args = Record<string, unknown>;
type Pt = { x: number; y: number };

class ToolError extends Error {}
const fail = (message: string): never => {
  throw new ToolError(message);
};

const store = () => useProjectStore.getState();

// ── Revision ─────────────────────────────────────────

// Counts changes to the design itself (not to selection, view or history), so
// a caller can tell that the user edited since it last looked. Kept here, not
// in the project, so nothing about it is ever saved.
let revision = 0;
useProjectStore.subscribe((s, p) => {
  if (
    s.components !== p.components || s.schematicWires !== p.schematicWires || s.netLabels !== p.netLabels ||
    s.netAssignments !== p.netAssignments || s.board !== p.board || s.componentDefs !== p.componentDefs ||
    s.name !== p.name || s.notes !== p.notes
  ) revision++;
});
export const getRevision = () => revision;

// The user can switch writing off (the editor's read-only toggle); the
// tools then refuse every change, whoever is calling.
let writesAllowed = true;
export const setWritesAllowed = (allowed: boolean) => { writesAllowed = allowed; };

// The state right after the last change made through the tools, so `undo`
// can tell whether anyone else has touched the design since.
let lastWrite: { revision: number; history: number; notes?: { before: string } } | null = null;
// Notes are outside the editor's undo history (undoing a drawing edit must not
// rewind the user's typing), so a notes change carries its own undo.
let noteUndo: { before: string } | null = null;


/** Whether `undo` would take back the tools' last change (nothing else has touched the design since). */
export const canUndoAgentChange = () =>
  lastWrite !== null && lastWrite.revision === revision && lastWrite.history === useProjectStore.getState()._history.length;

// ── Looking things up ────────────────────────────────

const AUTO_NET = /^net\d+$/i;
const pinKey = (componentId: string, pinId: string) => `${componentId}:${pinId}`;
const list = (items: string[], max = 12) =>
  items.length > max ? `${items.slice(0, max).join(", ")} and ${items.length - max} more` : items.join(", ");

interface Scored { def: ComponentDef; score: number }

function searchDefs(query: string): Scored[] {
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

function resolveDef(query: string): ComponentDef {
  const found = searchDefs(query);
  const best = found[0];
  if (!best) return fail(`No part matches "${query}". Use search_parts to look one up.`);
  const rivals = found.filter((f) => f.score === best.score);
  if (rivals.length === 1 && (found.length === 1 || best.score > found[1].score)) return best.def;
  return fail(`"${query}" matches several parts: ${list(rivals.map((f) => `${f.def.id} (${f.def.name})`), 8)}. Use one of those ids.`);
}

function resolveComponent(ref: string): Component {
  const q = ref.trim().toLowerCase();
  const hits = store().components.filter((c) => c.label.toLowerCase() === q || c.id === ref);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) return fail(`Several parts are labelled "${ref}" (${hits.length}); rename one first.`);
  return fail(`No part is labelled "${ref}". Parts: ${list(store().components.map((c) => c.label).sort())}.`);
}

function defOf(comp: Component): ComponentDef {
  return resolveComponentDef(comp, store().componentDefs) ?? fail(`${comp.label} has no part definition.`);
}

interface PinRef { comp: Component; pinId: string; pinName: string }

function parsePin(text: string): PinRef {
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

const pinText = (comp: Component, pinId: string) =>
  `${comp.label}.${defOf(comp).pins.find((p) => p.id === pinId)?.name ?? pinId}`;

function netOfPin(componentId: string, pinId: string): Net | undefined {
  const s = store();
  const a = s.netAssignments.find((x) => x.componentId === componentId && x.pinId === pinId);
  return a ? s.nets.find((n) => n.id === a.netId) : undefined;
}

function pinsOfNet(netId: string): Set<string> {
  return new Set(store().netAssignments.filter((a) => a.netId === netId).map((a) => pinKey(a.componentId, a.pinId)));
}

function describeKey(key: string): string {
  const [componentId, pinId] = key.split(":");
  const comp = store().components.find((c) => c.id === componentId);
  return comp ? pinText(comp, pinId) : key;
}

// ── Placing ──────────────────────────────────────────

/** Where a new part goes: free of every part, wire and flag, a grid step clear, so it joins no net by accident. */
function freeSpot(symbolId: string, rotation: 0 | 90 | 180 | 270): Pt {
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

function labelKindFor(name: string): NetLabelKind {
  const existing = store().netLabels.find((l) => l.name === name);
  if (existing) return existing.kind;
  if (/^(gnd|agnd|dgnd|pgnd|vss|0v)$/i.test(name)) return "gnd";
  if (/^([+-]?\d+(\.\d+)?v\d*|vcc|vdd|vin|vbat|vbus|v\+|vee)$/i.test(name)) return "power";
  return "label";
}

/** The rotation that points a label's glyph along `dir`: a ground flag points down at 0, the others up. */
function labelRotation(kind: NetLabelKind, dir: Pt): 0 | 90 | 180 | 270 {
  if (kind === "gnd") return dir.y > 0 ? 0 : dir.x < 0 ? 90 : dir.y < 0 ? 180 : 270;
  return dir.y < 0 ? 0 : dir.x > 0 ? 90 : dir.y > 0 ? 180 : 270;
}

/** Where a pin's wire connects, and which way the pin points out of its part. */
function pinSite(comp: Component, pinId: string): { at: Pt; dir: Pt } {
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

function freshNetName(): string {
  const s = store();
  const taken = new Set([...s.nets.map((n) => n.name), ...s.netLabels.map((l) => l.name)]);
  let name = nextNetName(s.nets);
  for (let i = 1; taken.has(name); i++) name = `net${s.nets.length + i}`;
  return name;
}

function connectPins(pinTexts: string[], netArg?: string): { net: string; pins: string[] } {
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
let bundling = false;

/** Runs a change as one undo step; if it throws, puts the design back exactly as it was. */
function mutate<T>(fn: () => T): T {
  if (bundling) return fn();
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

function checkPackage(def: ComponentDef, pkg: string): void {
  const ids = packageOptions(def).map((o) => o.id);
  if (!ids.includes(pkg)) {
    fail(ids.length === 0 ? `${def.name} has no package choices.` : `${def.name} offers these packages: ${ids.join(", ")}; not "${pkg}".`);
  }
}

interface PartSpec { ref?: string; part: string; value?: string; package?: string; rotation?: 0 | 90 | 180 | 270; x?: number; y?: number }

/** Everything that can be wrong with a part, found before anything is changed. */
function checkPart(spec: PartSpec, taken: Set<string>): ComponentDef {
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

function placePart(spec: PartSpec, def: ComponentDef): string {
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

const labelsTaken = () => new Set(store().components.map((c) => c.label.toLowerCase()));

// ── The schematic's geometry ─────────────────────────

const SPAN = 20000;

/** A point on the grid. */
function spotOf(x: number, y: number): Pt {
  if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= SPAN)) return fail(`A position must be a number between -${SPAN} and ${SPAN}.`);
  return { x: snapToGrid(x), y: snapToGrid(y) };
}

function boxAt(comp: Component, at: Pt): Box {
  const b = partBox(defOf(comp).symbol, comp.schematicRotation ?? 0, comp.schematicMirrored ?? false);
  return { minX: at.x + b.minX, minY: at.y + b.minY, maxX: at.x + b.maxX, maxY: at.y + b.maxY };
}

/** Refuses a spot where the part would sit on another part. `skip` is the part being moved. */
function checkSpot(symbolId: string, rotation: 0 | 90 | 180 | 270, mirrored: boolean, at: Pt, skip: string | null, who: string): void {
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
function namedNets(): Map<string, string> {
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
function checkNets(before: Map<string, string>): string[] {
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

const lostNote = (lost: string[]) => (lost.length > 0 ? { lostConnection: lost, note: `These pins are no longer on the net they were on: ${list(lost)}.` } : {});

/** A schematic end: a pin ("R1.2") or a point ("120,80"). */
function parseEnd(text: string): Pt {
  const t = text.trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(t);
  if (m) return spotOf(Number(m[1]), Number(m[2]));
  const pin = parsePin(t);
  return pinSite(pin.comp, pin.pinId).at;
}

const ptText = (p: Pt) => `${p.x},${p.y}`;

function resolveWire(id: string) {
  return store().schematicWires.find((w) => w.id === id) ?? fail(`No schematic wire has the id "${id}". get_schematic lists them.`);
}

/** Moves parts and wires the way a drag does: wires attached to them follow. */
function dragBy(compIds: string[], wireIds: string[], delta: Pt): void {
  store().beginSchematicMove(compIds, wireIds, []);
  store().moveSchematicItems(delta);
  store().finishSchematicGesture();
}

function partOnSchematic(c: Component) {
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
function boardStatus() {
  const s = store();
  const view = boardView(s.components, s.componentDefs, s.netAssignments);
  const a = analyse(s.board, view.components, s.componentDefs, view.netAssignments, s.nets);
  const nameOf = (id: string) => s.nets.find((n) => n.id === id)?.name ?? id;
  return {
    shorts: a.connectivity.filter((g) => g.hasConflict).map((g) => g.netIds.map(nameOf).sort()),
    incompleteNets: a.incompleteNets.map((n) => n.netName).sort(),
  };
}

const sameHole = (a: { row: number; col: number }, b: { row: number; col: number }) => a.row === b.row && a.col === b.col;
// The editor stores board rows and columns from 0, but the board's printed numbering, the
// editor's own display and the user all count from 1, so every number that crosses the tool
// boundary is shifted: `holeText` and `shown` on the way out, `fromUser` on the way in.
const shown = (n: number) => n + 1;
const holeText = (p: { row: number; col: number }) => `${shown(p.row)},${shown(p.col)}`;
/** A row or column as the user counts it (from 1) to the editor's own (from 0). */
const fromUser = (n: unknown, what: string): number => {
  const v = n as number;
  if (!Number.isInteger(v) || v < 1) return fail(`${what} counts from 1, as the board's printed numbers do; ${String(n)} is not a row or column.`);
  return v - 1;
};
const keyText = (key: string) => key.replace(/^(\d+),(\d+)$/, (_m, r, c) => `${Number(r) + 1},${Number(c) + 1}`);

/** A pin of a part on the board ("R1.2") or a hole ("4,7": row 4, column 7, counted from 1). */
function parseHole(text: string): { row: number; col: number } {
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
function bodyHoles(): Set<string> {
  const s = store();
  const placed = s.components.filter((c) => c.boardPos && !c.boardExcluded);
  const pins = collectBoardPins(s.board, placed, s.componentDefs, s.netAssignments);
  const pinSet = new Set(pins.map((p) => holeKey(p.row, p.col)));
  const occupied = collectOccupiedHoles(s.board, placed, s.componentDefs, pins);
  return new Set([...occupied].filter((h) => !pinSet.has(h)));
}

function checkCut(cut: Cut): void {
  const s = store();
  const where = `row ${shown(cut.row)}, column ${shown(cut.col)}`;
  if (cut.kind === "below" && !s.board.pattern) fail('kind "below" is for boards with a pattern; this is a plain stripboard.');
  if (!cutFits(s.board, cut)) fail(`A ${cut.kind ?? "between"} cut does not fit at ${where}: ${cut.kind === "hole" ? "there is no hole" : "there is no copper to cut"} (the board is ${s.board.rows} rows by ${s.board.cols} columns).`);
}

// ── Reading ──────────────────────────────────────────

function partView(c: Component) {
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

function netViews() {
  const s = store();
  return s.nets
    .map((n) => ({ name: n.name, pins: [...pinsOfNet(n.id)].map(describeKey).sort() }))
    .filter((n) => n.pins.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

function unconnectedPins(): string[] {
  const s = store();
  const connected = new Set(s.netAssignments.map((a) => pinKey(a.componentId, a.pinId)));
  return s.components
    .flatMap((c) => defOf(c).pins.filter((p) => !connected.has(pinKey(c.id, p.id))).map((p) => `${c.label}.${p.name}`))
    .sort();
}

const READ: Record<string, (a: Args) => unknown> = {
  get_design_summary: () => {
    const s = store();
    return {
      name: s.name,
      parts: s.components.map(partView),
      nets: netViews(),
      unconnectedPins: unconnectedPins(),
    };
  },

  list_components: () =>
    store().components.map((c) => {
      const def = defOf(c);
      return {
        ...partView(c),
        packageChoices: packageOptions(def).map((o) => o.id),
        pins: def.pins.map((p) => ({ id: p.id, name: p.name, net: netOfPin(c.id, p.id)?.name ?? null })),
      };
    }),

  get_netlist: () => ({ nets: netViews(), unconnectedPins: unconnectedPins() }),

  get_board_state: () => {
    const s = store();
    const placed = s.components.filter((c) => c.boardPos);
    return {
      rows: s.board.rows,
      cols: s.board.cols,
      pattern: s.board.pattern?.name ?? "stripboard",
      // Auto-layout only works on plain stripboard; with a pattern the user lays parts out by hand.
      autoLayoutAvailable: !s.board.pattern,
      cuts: s.board.cuts.map((c) => ({ row: shown(c.row), col: shown(c.col), kind: c.kind ?? "between" })),
      wires: s.board.wires.map((w) => ({ id: w.id, from: holeText(w.from), to: holeText(w.to) })),
      status: boardStatus(),
      placed: placed.map((c) => ({ label: c.label, row: shown(c.boardPos!.row), col: shown(c.boardPos!.col), rotation: c.rotation })),
      unplaced: s.components.filter((c) => !c.boardPos && !c.boardExcluded).map((c) => c.label),
    };
  },

  // The copper: every strip with its holes, nets and pins, and which strips wires join.
  get_strips: (a) => {
    const s = store();
    const view = boardView(s.components, s.componentDefs, s.netAssignments);
    const an = analyse(s.board, view.components, s.componentDefs, view.netAssignments, s.nets);
    const nameOf = (id: string) => s.nets.find((n) => n.id === id)?.name ?? id;
    const placed = view.components.filter((c) => c.boardPos && !c.boardExcluded);
    const pins = collectBoardPins(s.board, placed, s.componentDefs, view.netAssignments);
    const pinHoles: Record<string, string> = {};
    const onStrip = new Map<number, string[]>();
    for (const c of placed) {
      const def = defOf(c);
      for (const p of getComponentPinPositions(c, def)) {
        const text = pinText(c, p.pinId);
        pinHoles[text] = holeText(p);
        const i = findSegmentIndex(an.segments, p.row, p.col);
        if (i >= 0) (onStrip.get(i) ?? onStrip.set(i, []).get(i)!).push(text);
      }
    }
    const wireEnds = new Map<number, string[]>();
    for (const w of s.board.wires) for (const end of [w.from, w.to]) {
      const i = findSegmentIndex(an.segments, end.row, end.col);
      if (i >= 0) (wireEnds.get(i) ?? wireEnds.set(i, []).get(i)!).push(w.id);
    }
    const groupOf = new Map<number, number>();
    an.connectivity.forEach((g, gi) => g.segmentIndices.forEach((i) => groupOf.set(i, gi)));
    const all = a.includeEmpty === true;
    const MAX = 150;
    const rows: unknown[] = [];
    let skipped = 0;
    an.segments.forEach((sg, i) => {
      const used = onStrip.has(i) || wireEnds.has(i);
      if (!all && !used) { skipped++; return; }
      if (rows.length >= MAX) { skipped++; return; }
      const end = { row: sg.endRow ?? sg.row, col: sg.endCol };
      rows.push({
        strip: i,
        from: holeText({ row: sg.row, col: sg.startCol }),
        to: holeText(end),
        runs: sg.endRow !== undefined && sg.endRow !== sg.row ? "down a column" : "along a row",
        holes: (end.row - sg.row + 1) * (end.col - sg.startCol + 1),
        nets: sg.netIds.map(nameOf).sort(),
        pins: (onStrip.get(i) ?? []).sort(),
        wires: [...new Set(wireEnds.get(i) ?? [])],
        group: groupOf.get(i),
      });
    });
    const pinSet = new Set(pins.map((p) => holeKey(p.row, p.col)));
    const occupied = collectOccupiedHoles(s.board, placed, s.componentDefs, pins);
    return {
      note: "Strips are listed by index. Strips in the same group are joined by jumper wires. Holes are \"row,col\", counted from 1 at the top left, as the board's printed numbers are.",
      strips: rows,
      emptyStripsLeftOut: skipped,
      groups: an.connectivity
        .map((g, gi) => ({ group: gi, strips: g.segmentIndices, wires: g.wireIds, nets: g.netIds.map(nameOf).sort(), short: g.hasConflict }))
        .filter((g) => g.strips.length > 1 || g.short),
      pinHoles,
      underParts: [...occupied].filter((h) => !pinSet.has(h)).sort().slice(0, 300).map(keyText),
      drilledHoles: s.board.cuts.filter((c) => c.kind === "hole").map((c) => holeText(c)),
    };
  },

  // Where everything sits on the schematic.
  get_schematic: () => {
    const s = store();
    return {
      note: "Positions are schematic units; the grid step is " + GRID_SIZE + ". x grows to the right and y grows downward. A wire joins only at its two ends.",
      grid: GRID_SIZE,
      components: s.components.filter((c) => resolveComponentDef(c, s.componentDefs)).map(partOnSchematic),
      wires: s.schematicWires.map((w) => ({ id: w.id, from: ptText(w.start), to: ptText(w.end) })),
      labels: s.netLabels.map((l) => ({ id: l.id, kind: l.kind, name: l.name, at: ptText(l.pos), rotation: l.rotation })),
    };
  },

  get_notes: () => {
    const text = store().notes ?? "";
    return { notes: text, length: text.length, room: Math.max(0, MAX_NOTES - text.length), limit: MAX_NOTES };
  },

  get_bom: (a) => {
    const s = store();
    const use = a.includeOffBoard === true ? s.components : s.components.filter((c) => !c.boardExcluded);
    const parts = buildBOM(use, s.componentDefs).map((r) => ({
      qty: r.qty,
      part: r.defName,
      value: r.value || null,
      refs: r.refs,
      ...(r.bands ? { colourCode: r.bands.names } : {}),
    }));
    const wiring = offBoardWiring(s.components, s.componentDefs, s.nets, s.netAssignments).map((p) => ({
      part: p.label,
      name: p.name,
      value: p.value ?? null,
      wires: p.wires.map((w) => ({ pin: w.pin, net: w.net || null, solderPad: w.pad ? `${shown(w.pad.row)},${shown(w.pad.col)}` : null })),
    }));
    return {
      parts,
      totalParts: parts.reduce((n, r) => n + r.qty, 0),
      offBoardWiring: wiring,
      note: "Solder pads are \"row,col\", counted from 1 at the top left of the board. A pad of null is not placed yet.",
    };
  },

  list_branches: () => {
    const api = getBranches();
    const s = store();
    if (!api) {
      return {
        stored: false,
        branches: [],
        unsavedChanges: s.isDirty,
        note: "This project has no branches here: it is not stored yet, or the editor page that holds the branches is not open. save_project stores a new project; its first save makes the main branch.",
      };
    }
    const current = api.current();
    return { stored: true, current: api.list().find((b) => b.id === current)?.name ?? null, unsavedChanges: s.isDirty, branches: api.list().map((b) => ({ name: b.name, main: b.main, merged: b.merged, parent: b.parent })) };
  },

  check_design: () => {
    const s = store();
    const issues: string[] = [];
    const unconnected = unconnectedPins();
    if (unconnected.length > 0) issues.push(`Pins on no net: ${list(unconnected, 20)}.`);
    for (const n of netViews()) if (n.pins.length === 1) issues.push(`Net ${n.name} has a single pin (${n.pins[0]}).`);
    const noValue = s.components.filter((c) => defOf(c).hasValue && !c.value).map((c) => c.label);
    if (noValue.length > 0) issues.push(`No value: ${list(noValue)}.`);
    const unplaced = s.components.filter((c) => !c.boardPos && !c.boardExcluded && !c.offBoard).map((c) => c.label);
    if (unplaced.length > 0) issues.push(`Not on the board yet: ${list(unplaced)}.`);
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const c of s.components) (seen.has(c.label.toLowerCase()) ? dupes : seen).add(c.label.toLowerCase());
    if (dupes.size > 0) issues.push(`Duplicate labels: ${list([...dupes])}.`);
    return { issues, ok: issues.length === 0 };
  },

  // Shows something on screen. It touches no design field, so the revision stays put.
  highlight: (a) => {
    const s = store();
    const comp = a.component as string | undefined;
    const netName = a.net as string | undefined;
    if (comp !== undefined && netName !== undefined) return fail("Highlight one thing at a time: give a component or a net, not both.");
    const note = s.showHighlights ? undefined : "The user has highlights switched off in the view menu, so nothing shows until they turn them on.";
    if (comp === undefined && netName === undefined) {
      s.clearHighlight();
      return { highlighted: null, note };
    }
    if (comp !== undefined) {
      const c = resolveComponent(comp);
      s.setHighlightedPartId(c.id);
      return { highlighted: c.label, note };
    }
    const q = netName!.trim().toLowerCase();
    const hits = s.nets.filter((n) => n.name.toLowerCase() === q && pinsOfNet(n.id).size > 0);
    if (hits.length === 0) return fail(`No net is named "${netName}". Nets: ${list(netViews().map((n) => n.name))}.`);
    if (hits.length > 1) return fail(`Several nets are named "${netName}"; the editor can only show one of them.`);
    s.setHighlightedNetId(hits[0].id);
    return { highlighted: hits[0].name, pins: [...pinsOfNet(hits[0].id)].map(describeKey).sort(), note };
  },

  search_parts: (a) => {
    const limit = (a.limit as number | undefined) ?? 10;
    return searchDefs(a.query as string)
      .slice(0, Math.max(1, limit))
      .map(({ def }) => ({
        id: def.id,
        name: def.name,
        pins: def.pins.map((p) => p.name),
        hasValue: !!def.hasValue,
        packages: packageOptions(def).map((o) => o.id),
        description: def.description ?? null,
      }));
  },
};

/** Applies a notes tool. One edit per call, so each can be undone on its own. */
function changeNotes(tool: string, a: Args): { length: number } {
  const before = store().notes ?? "";
  const r = nextNotes(before, tool, a);
  if ("error" in r) return fail(r.error);
  noteUndo = { before };
  store().setProjectNotes(r.text);
  return { length: r.text.length };
}

// ── Writing ──────────────────────────────────────────

const WRITE: Record<string, (a: Args) => unknown> = {
  add_component: (a) => {
    const spec: PartSpec = { ref: a.label as string | undefined, part: a.part as string, value: a.value as string | undefined, package: a.package as string | undefined, rotation: a.rotation as PartSpec["rotation"], x: a.x as number | undefined, y: a.y as number | undefined };
    const def = checkPart(spec, labelsTaken());
    return mutate(() => {
      const id = placePart(spec, def);
      return partView(store().components.find((c) => c.id === id)!);
    });
  },

  propose_changes: (a) => {
    const steps = a.changes as { tool: string; args: Args }[];
    if (steps.length > MAX_BATCH_STEPS) return fail(`Too many steps (${steps.length}); at most ${MAX_BATCH_STEPS} in one proposal. Split it into related groups.`);
    if (!(a.title as string).trim()) return fail("Give the proposal a title the user can read.");
    // everything that can be checked without changing anything, before the user is asked
    steps.forEach((step, i) => {
      const at = `Step ${i + 1} (${step.tool})`;
      if (!(BATCHABLE as readonly string[]).includes(step.tool)) {
        fail(step.tool === "run_auto_layout" ? `${at}: run_auto_layout cannot be part of a bundle; call it on its own afterwards.` : `${at}: ${step.tool} cannot be part of a bundle.`);
      }
      if (step.args.baseRevision !== undefined) fail(`${at}: put baseRevision on propose_changes, not on a step.`);
      const bad = checkAgainst(DEFS.get(step.tool)!.inputSchema, step.args, "args");
      if (bad) fail(`${at}: ${bad}`);
    });
    return mutate(() => {
      bundling = true;
      try {
        const done = steps.map((step, i) => {
          try {
            return { tool: step.tool, result: WRITE[step.tool](step.args) };
          } catch (e) {
            if (e instanceof ToolError) throw new ToolError(`Step ${i + 1} (${step.tool}) failed: ${e.message} Nothing was changed.`);
            throw e;
          }
        });
        return { title: (a.title as string).trim(), steps: done, board: store().components.some((c) => c.boardPos) ? boardStatus() : undefined };
      } finally {
        bundling = false;
      }
    });
  },

  set_value: (a) => {
    const comp = resolveComponent(a.component as string);
    if (!defOf(comp).hasValue) return fail(`${defOf(comp).name} carries no value.`);
    mutate(() => store().updateComponentValue(comp.id, (a.value as string).trim()));
    return partView(store().components.find((c) => c.id === comp.id)!);
  },

  set_package: (a) => {
    const comp = resolveComponent(a.component as string);
    checkPackage(defOf(comp), a.package as string);
    mutate(() => store().setComponentPackage(comp.id, a.package as string, "one"));
    return partView(store().components.find((c) => c.id === comp.id)!);
  },

  connect: (a) => mutate(() => connectPins(a.pins as string[], a.net as string | undefined)),

  remove_component: (a) => {
    const comp = resolveComponent(a.component as string);
    const s = store();
    const defs = s.componentDefs;
    // labels that sit on this part's pins and nothing else: the ones connect placed
    const elsewhere = (at: Pt) =>
      s.schematicWires.some((w) => (w.start.x === at.x && w.start.y === at.y) || (w.end.x === at.x && w.end.y === at.y)) ||
      schematicPinPoints(s.components.filter((c) => c.id !== comp.id), defs).some((p) => p.x === at.x && p.y === at.y);
    const mine = new Set<string>();
    for (const p of defOf(comp).pins) {
      const at = pinSite(comp, p.id).at;
      if (elsewhere(at)) continue;
      s.netLabels.filter((l) => l.pos.x === at.x && l.pos.y === at.y).forEach((l) => mine.add(l.id));
    }
    mutate(() => {
      if (mine.size > 0) store().removeNetLabels([...mine]);
      store().removeComponent(comp.id);
    });
    return { removed: comp.label, netLabelsRemoved: mine.size };
  },

  rename_net: (a) => {
    const s = store();
    const from = (a.net as string).trim();
    const to = (a.name as string).trim();
    if (!to) return fail("A net name cannot be empty.");
    const hits = s.nets.filter((n) => n.name.toLowerCase() === from.toLowerCase() && pinsOfNet(n.id).size > 0);
    if (hits.length === 0) return fail(`No net is named "${from}". Nets: ${list(netViews().map((n) => n.name))}.`);
    if (hits.length > 1) return fail(`Several nets are named "${from}"; rename them one at a time in the editor.`);
    const net = hits[0];
    if (net.name === to) return { net: to, pins: netViews().find((n) => n.name === to)?.pins ?? [] };
    const clash = [...s.nets.filter((n) => n.id !== net.id).map((n) => n.name), ...s.netLabels.filter((l) => l.name !== net.name).map((l) => l.name)]
      .find((n) => n.toLowerCase() === to.toLowerCase());
    if (clash) return fail(`A net is already named "${clash}"; renaming to it would join the two. Use connect if that is what you want.`);
    mutate(() => store().renameNet(net.id, to));
    const now = netViews().find((n) => n.name === to);
    if (!now) return fail(`The editor did not keep the name "${to}".`);
    return now;
  },

  place_on_board: (a) => {
    const comp = resolveComponent(a.component as string);
    const s = store();
    if (comp.boardExcluded) return fail(`${comp.label} is kept off the board.`);
    if (comp.offBoard) return fail(`${comp.label} is wired off the board, not placed on it.`);
    const def = defOf(comp);
    const pos = { row: fromUser(a.row, "A row"), col: fromUser(a.col, "A column") };
    const turn = a.rotation as Component["rotation"] | undefined;
    // A part with two movable legs has no turn of its own: its second leg's place is its direction.
    // Pin 1 stays at the hole; a turn sets where pin 2 lies, from the part's default span.
    // Without a turn, a part already on the board keeps its shape and moves as a whole.
    let end: { row: number; col: number } | undefined;
    if (def.flexible && def.pins.length >= 2) {
      const base = comp.boardPos && comp.flexibleEndPos && turn === undefined
        ? { row: comp.flexibleEndPos.row - comp.boardPos.row, col: comp.flexibleEndPos.col - comp.boardPos.col }
        : { row: def.pins[1].offsetRow, col: def.pins[1].offsetCol };
      let off = base;
      for (let i = 0; i < (turn ?? 0) / 90; i++) off = { row: off.col, col: -off.row };
      end = { row: pos.row + off.row, col: pos.col + off.col };
    }
    const trial: Component = { ...comp, boardPos: pos, flexibleEndPos: end, rotation: def.flexible ? comp.rotation : (turn ?? comp.rotation) };
    // The board's drilled-out holes belong to no part (the ones under a placed IC are its own body's), so leave them out.
    const bare = { ...s.board, cuts: [] };
    const footprint = (c: Component[]) =>
      collectOccupiedHoles(bare, c, s.componentDefs, collectBoardPins(bare, c, s.componentDefs, s.netAssignments));
    const pinsAt = getComponentPinPositions(trial, def);
    const off = pinsAt.find((p) => p.row < 0 || p.col < 0 || p.row >= s.board.rows || p.col >= s.board.cols);
    if (off) return fail(`${comp.label} does not fit there${turn !== undefined ? ` turned ${turn} degrees` : ""}: a pin would land at row ${shown(off.row)}, column ${shown(off.col)}, off the ${s.board.rows}x${s.board.cols} board.`);
    const mineHoles = new Set([...footprint([trial]), ...pinsAt.map((p) => holeKey(p.row, p.col))]);
    const others = s.components.filter((c) => c.id !== comp.id);
    const hit = others.find((c) => c.boardPos && !c.boardExcluded && [...footprint([c])].some((h) => mineHoles.has(h)));
    if (hit) return fail(`${comp.label} would overlap ${hit.label} there. See get_board_state for what sits where.`);
    mutate(() => {
      store().placeOnBoard(comp.id, pos);
      if (end) store().setFlexibleEndPos(comp.id, end);
      else if (turn !== undefined) {
        const steps = ((turn - (store().components.find((c) => c.id === comp.id)!.rotation)) / 90 + 4) % 4;
        for (let i = 0; i < steps; i++) store().rotateComponent(comp.id);
        if (store().components.find((c) => c.id === comp.id)!.rotation !== turn) return fail(`${comp.label} cannot turn to ${turn} degrees there: its body would leave the board.`);
      }
    });
    const now = store().components.find((c) => c.id === comp.id)!;
    return {
      label: now.label, row: shown(now.boardPos!.row), col: shown(now.boardPos!.col), rotation: now.rotation,
      ...(now.flexibleEndPos ? { pin2: holeText(now.flexibleEndPos) } : {}),
      pins: Object.fromEntries(getComponentPinPositions(now, def).map((p) => [pinText(now, p.pinId), holeText(p)])),
    };
  },

  // The project's freeform notes. One edit per call, so each can be undone on its own.
  write_notes: (a) => changeNotes("write_notes", a),
  edit_notes: (a) => changeNotes("edit_notes", a),

  // Turns a part that is already on the board, in place (pin 1 or the top-left corner stays put).
  rotate_on_board: (a) => {
    const comp = resolveComponent(a.component as string);
    if (!comp.boardPos) return fail(`${comp.label} is not on the board yet. Place it first with place_on_board.`);
    return WRITE.place_on_board({ component: a.component, row: shown(comp.boardPos.row), col: shown(comp.boardPos.col), rotation: a.rotation });
  },

  undo: () => {
    const s = store();
    if (!lastWrite) return fail("Nothing to undo: no change has been made through these tools in this session.");
    if (lastWrite.revision !== revision || lastWrite.history !== s._history.length) {
      lastWrite = null;
      return fail("The design has changed since the last change made through these tools, so undo is refused: it would undo someone else's edit. The user can undo in the editor.");
    }
    if (lastWrite.notes) {
      s.setProjectNotes(lastWrite.notes.before);
      lastWrite = null;
      return { undone: true, what: "the last change to the notes" };
    }
    s.undo();
    lastWrite = null;
    return { undone: true };
  },

  add_board_wire: (a) => {
    const s = store();
    const from = parseHole(a.from as string);
    const to = parseHole(a.to as string);
    if (from.row === to.row && from.col === to.col) return fail("A wire needs two different holes.");
    const body = bodyHoles();
    for (const [name, p] of [["from", from], ["to", to]] as const) {
      if (!hasHole(s.board, p.row, p.col)) return fail(`The "${name}" end (${holeText(p)}) has no hole: the board is ${s.board.rows} rows by ${s.board.cols} columns, counted from 1.`);
      if (s.board.cuts.some((c) => c.kind === "hole" && c.row === p.row && c.col === p.col)) return fail(`The "${name}" end (${holeText(p)}) is a drilled-out hole.`);
      if (body.has(holeKey(p.row, p.col))) return fail(`The "${name}" end (${holeText(p)}) is under a part, where nothing can be soldered.`);
    }
    if (s.board.wires.some((w) => (sameHole(w.from, from) && sameHole(w.to, to)) || (sameHole(w.from, to) && sameHole(w.to, from)))) return fail("That wire is already there.");
    const shortsBefore = boardStatus().shorts.length;
    return mutate(() => {
      store().addWire(from, to);
      const after = boardStatus();
      if (after.shorts.length > shortsBefore) {
        const names = after.shorts.map((g) => g.join(" and ")).join("; ");
        return fail(`That wire would short nets together (${names}). Cut the strips between them first, or choose other holes.`);
      }
      const wire = store().board.wires[store().board.wires.length - 1];
      return { id: wire.id, from: holeText(wire.from), to: holeText(wire.to), status: after };
    });
  },

  remove_board_wire: (a) => {
    const w = store().board.wires.find((x) => x.id === a.wire);
    if (!w) return fail(`No wire has the id "${a.wire}". get_board_state lists them.`);
    mutate(() => store().removeWire(w.id));
    return { removed: a.wire, status: boardStatus() };
  },

  add_cut: (a) => {
    const cut: Cut = { row: fromUser(a.row, "A row"), col: fromUser(a.col, "A column"), kind: (a.kind as Cut["kind"]) ?? "between" };
    checkCut(cut);
    const s = store();
    if (s.board.cuts.some((c) => sameCut(c, cut))) return fail("That cut is already there.");
    if (cut.kind === "hole") {
      const holes = new Set(collectBoardPins(s.board, s.components.filter((c) => c.boardPos && !c.boardExcluded), s.componentDefs, s.netAssignments).map((p) => holeKey(p.row, p.col)));
      if (holes.has(holeKey(cut.row, cut.col))) return fail(`A part's pin sits in ${holeText(cut)}, so it cannot be drilled out.`);
      if (s.board.wires.some((w) => sameHole(w.from, cut) || sameHole(w.to, cut))) return fail(`A wire ends in ${holeText(cut)}, so it cannot be drilled out.`);
    }
    mutate(() => store().placeCut(cut));
    return { cut: { row: shown(cut.row), col: shown(cut.col), kind: cut.kind }, status: boardStatus() };
  },

  remove_cut: (a) => {
    const kind = (a.kind as Cut["kind"]) ?? "between";
    const existing = store().board.cuts.find((c) => sameCut(c, { row: fromUser(a.row, "A row"), col: fromUser(a.col, "A column"), kind }));
    if (!existing) return fail(`There is no ${kind} cut at row ${a.row}, column ${a.col}. get_board_state lists the cuts.`);
    mutate(() => store().removeCut(existing));
    return { removed: { row: shown(existing.row), col: shown(existing.col), kind }, status: boardStatus() };
  },

  move_component: (a) => {
    const comp = resolveComponent(a.component as string);
    const abs = a.x !== undefined || a.y !== undefined;
    const rel = a.dx !== undefined || a.dy !== undefined;
    const turn = a.rotation as Component["rotation"] | undefined;
    const flip = a.mirrored as boolean | undefined;
    const upDown = a.flipVertical === true;
    if (upDown && (flip !== undefined || turn !== undefined)) return fail("flipVertical turns the part over from how it is now, so it cannot be combined with mirrored or rotation. Flip first, then set them in a second call.");
    if (abs && rel) return fail("Give x and y, or dx and dy, not both.");
    if (!abs && !rel && turn === undefined && flip === undefined && !upDown) return fail("Give where the part goes (x and y, or dx and dy), a rotation, a mirror setting, flipVertical, or any of them together.");
    if (abs && (a.x === undefined || a.y === undefined)) return fail("Give both x and y.");
    const cur = comp.schematicPos;
    const to = abs ? spotOf(a.x as number, a.y as number) : spotOf(cur.x + snapToGrid((a.dx as number | undefined) ?? 0), cur.y + snapToGrid((a.dy as number | undefined) ?? 0));
    const now = comp.schematicRotation ?? 0;
    const mirrorNow = comp.schematicMirrored ?? false;
    const flipIt = flip !== undefined && flip !== mirrorNow;
    // Mirroring turns the stored rotation round (90 becomes 270) so the part keeps pointing the same way.
    // Flipping top to bottom is a mirror and a half turn: rotation 180 - r, mirror toggled.
    const afterFlip = upDown ? ((540 - now) % 360) : flipIt ? ((360 - now) % 360) : now;
    const steps = turn === undefined ? 0 : ((turn - afterFlip) / 90 + 4) % 4;
    if (to.x === cur.x && to.y === cur.y && steps === 0 && !flipIt && !upDown) return { label: comp.label, x: cur.x, y: cur.y, rotation: now, mirrored: mirrorNow, note: "It is already like that." };
    checkSpot(defOf(comp).symbol, (turn ?? afterFlip) as Component["rotation"], upDown ? !mirrorNow : flip ?? mirrorNow, to, comp.id, comp.label);
    const before = namedNets();
    return mutate(() => {
      if (upDown) store().flipSchematicComponent(comp.id);
      if (flipIt) store().mirrorSchematicComponent(comp.id);
      for (let i = 0; i < steps; i++) store().rotateSchematicComponent(comp.id);
      if (to.x !== cur.x || to.y !== cur.y) dragBy([comp.id], [], { x: to.x - cur.x, y: to.y - cur.y });
      const lost = checkNets(before);
      return { ...partOnSchematic(store().components.find((c) => c.id === comp.id)!), ...lostNote(lost) };
    });
  },

  // A net label turns about its connection point, so what it joins stays joined.
  orient_label: (a) => {
    const label = store().netLabels.find((l) => l.id === a.label) ?? fail(`No net label has the id "${a.label}". get_schematic lists them.`);
    const turn = a.rotation as NetLabel["rotation"] | undefined;
    const flip = a.mirror === true;
    if (a.flipVertical === true) {
      if (turn !== undefined || flip) return fail("flipVertical turns the label over from how it is now, so it cannot be combined with rotation or mirror. Flip first, then set them in a second call.");
      const after = (540 - label.rotation) % 360;
      return mutate(() => {
        store().transformSchematicSelection([], [], [label.id], "flip", label.pos);
        const now = store().netLabels.find((l) => l.id === label.id)!;
        return { id: now.id, kind: now.kind, name: now.name, at: ptText(now.pos), rotation: now.rotation, ...(after === label.rotation ? { note: "Flipping a label turned 90 or 270 degrees changes nothing." } : {}) };
      });
    }
    if (turn === undefined && !flip) return fail("Give a rotation, mirror: true, flipVertical: true, or a combination of rotation and mirror.");
    const after = flip ? ((360 - label.rotation) % 360) : label.rotation;
    if ((turn === undefined || turn === label.rotation) && (!flip || after === label.rotation)) {
      return { id: label.id, name: label.name, rotation: label.rotation, note: flip && turn === undefined ? "Mirroring a label turned 0 or 180 degrees changes nothing." : "It is already like that." };
    }
    return mutate(() => {
      if (flip) store().transformSchematicSelection([], [], [label.id], "mirror", label.pos);
      if (turn !== undefined) store().updateNetLabel(label.id, { rotation: turn });
      const now = store().netLabels.find((l) => l.id === label.id)!;
      return { id: now.id, kind: now.kind, name: now.name, at: ptText(now.pos), rotation: now.rotation };
    });
  },

  remove_label: (a) => {
    const label = store().netLabels.find((l) => l.id === a.label) ?? fail(`No net label has the id "${a.label}". get_schematic lists them. (Part labels such as R1 are not net labels: remove_component deletes the part.)`);
    const before = namedNets();
    return mutate(() => {
      store().removeNetLabels([label.id]);
      const lost = checkNets(before);
      return { removed: { id: label.id, kind: label.kind, name: label.name, at: ptText(label.pos) }, ...lostNote(lost) };
    });
  },

  move_wire: (a) => {
    const w = resolveWire(a.wire as string);
    const d = { x: snapToGrid((a.dx as number | undefined) ?? 0), y: snapToGrid((a.dy as number | undefined) ?? 0) };
    if (d.x === 0 && d.y === 0) return fail("Give dx or dy: how far to move the wire.");
    const lock = axisLockFor(store().schematicWires, new Set([w.id]), false);
    if (lock === "h" && d.x !== 0) return fail("A horizontal wire can only move up or down (dy). To lengthen it, remove it and add another.");
    if (lock === "v" && d.y !== 0) return fail("A vertical wire can only move left or right (dx). To lengthen it, remove it and add another.");
    const before = namedNets();
    return mutate(() => {
      dragBy([], [w.id], d);
      const lost = checkNets(before);
      return { moved: a.wire, wires: store().schematicWires.map((x) => ({ id: x.id, from: ptText(x.start), to: ptText(x.end) })), ...lostNote(lost) };
    });
  },

  add_schematic_wire: (a) => {
    const from = parseEnd(a.from as string);
    const to = parseEnd(a.to as string);
    if (from.x === to.x && from.y === to.y) return fail("A wire needs two different ends.");
    const before = namedNets();
    return mutate(() => {
      const ids = store().addSchematicWire(from, to);
      const lost = checkNets(before);
      const now = store().schematicWires;
      return { wires: ids.map((id) => now.find((w) => w.id === id)).filter((w) => w).map((w) => ({ id: w!.id, from: ptText(w!.start), to: ptText(w!.end) })), ...lostNote(lost) };
    });
  },

  remove_schematic_wire: (a) => {
    const w = resolveWire(a.wire as string);
    const before = namedNets();
    return mutate(() => {
      store().removeSchematicWire(w.id);
      return { removed: a.wire, ...lostNote(checkNets(before)) };
    });
  },

  // Takes a pin off its net: removes the net labels and wires that end at the pin.
  disconnect: (a) => {
    const pins = (a.pins as string[]).map(parsePin);
    const s = store();
    const sites = pins.map((p) => ({ p, at: pinSite(p.comp, p.pinId).at }));
    for (const { p, at } of sites) {
      const hasLabel = s.netLabels.some((l) => l.pos.x === at.x && l.pos.y === at.y);
      const hasWire = s.schematicWires.some((w) => (w.start.x === at.x && w.start.y === at.y) || (w.end.x === at.x && w.end.y === at.y));
      if (!hasLabel && !hasWire) return fail(`${pinText(p.comp, p.pinId)} has no wire or label at its end, so there is nothing to remove${netOfPin(p.comp.id, p.pinId) ? " here; it may be joined by a wire that runs past it. get_schematic shows the wires" : ""}.`);
    }
    const before = namedNets();
    return mutate(() => {
      const gone = { labels: 0, wires: 0 };
      for (const { at } of sites) {
        const now = store();
        const labels = now.netLabels.filter((l) => l.pos.x === at.x && l.pos.y === at.y).map((l) => l.id);
        if (labels.length > 0) { now.removeNetLabels(labels); gone.labels += labels.length; }
        const wires = store().schematicWires.filter((w) => (w.start.x === at.x && w.start.y === at.y) || (w.end.x === at.x && w.end.y === at.y)).map((w) => w.id);
        for (const id of wires) { store().removeSchematicWire(id); gone.wires++; }
      }
      const lost = checkNets(before);
      const still = sites.filter(({ p }) => netOfPin(p.comp.id, p.pinId) && pinsOfNet(netOfPin(p.comp.id, p.pinId)!.id).size > 1).map(({ p }) => pinText(p.comp, p.pinId));
      return {
        removed: gone,
        ...lostNote(lost),
        ...(still.length > 0 ? { stillConnected: still, warning: `${list(still)} still share a net with other pins, through wires that do not end at the pin. Use get_schematic to find them.` } : {}),
      };
    });
  },

  add_circuit: (a) => {
    const parts = a.parts as PartSpec[];
    const connections = (a.connections as { net?: string; pins: string[] }[] | undefined) ?? [];
    const taken = labelsTaken();
    const defs = parts.map((p) => checkPart(p, taken));
    return mutate(() => {
      const labels = parts.map((p, i) => {
        const id = placePart(p, defs[i]);
        return store().components.find((c) => c.id === id)!.label;
      });
      const nets = connections.map((c) => connectPins(c.pins, c.net));
      return { parts: labels, nets };
    });
  },
};

// ── Entry point ──────────────────────────────────────

const DEFS = new Map(TOOL_DEFS.map((d) => [d.name, d]));

/** Tools that wait on the page (a solver in a Web Worker), so they answer later. */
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

const ASYNC: Record<string, (a: Args) => Promise<unknown>> = {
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
export const isAsyncTool = (name: string) => name in ASYNC;

/** What stops a call before it runs: an unknown tool, bad arguments, writing off, a stale revision. */
function refusal(name: string, args: Args): { def: (typeof TOOL_DEFS)[number] } | { error: string } {
  const def = DEFS.get(name);
  if (!def) return { error: `Unknown tool "${name}". Tools: ${[...DEFS.keys()].join(", ")}.` };
  const bad = checkAgainst(def.inputSchema, args);
  if (bad) return { error: bad };
  if (!def.readOnly && !writesAllowed) return { error: "The user has turned writing off in the editor, so the design cannot be changed. The read tools still work." };
  if (!def.readOnly && args.baseRevision !== undefined && args.baseRevision !== revision) {
    return { error: `The design changed since revision ${args.baseRevision} (it is now ${revision}). Read it again with get_design_summary, then repeat the change if it still makes sense.` };
  }
  return { def };
}

const armUndo = (name: string, readOnly: boolean, before: number) => {
  const notes = noteUndo;
  noteUndo = null;
  // Opening another branch replaces the whole design: there is nothing of the tools' to take back
  if (name === "switch_branch" || name === "create_branch") { lastWrite = null; return; }
  if (!readOnly && name !== "undo" && revision !== before) lastWrite = { revision, history: store()._history.length, ...(notes ? { notes } : {}) };
};
const asError = (e: unknown, name: string): ToolResult => {
  if (e instanceof ToolError) return { ok: false, revision, error: e.message };
  return { ok: false, revision, error: `Internal error in ${name}: ${e instanceof Error ? e.message : String(e)}` };
};

/** Why a call would be refused before it runs, or null: lets an approval queue skip calls that cannot work. */
export function preflight(name: string, args: Args = {}): string | null {
  const r = refusal(name, args);
  return "error" in r ? r.error : null;
}

export function runTool(name: string, args: Args = {}): ToolResult {
  if (isAsyncTool(name)) return { ok: false, revision, error: `${name} takes a while; it must be called through runToolAsync.` };
  const r = refusal(name, args);
  if ("error" in r) return { ok: false, revision, error: r.error };
  try {
    const before = revision;
    const data = (r.def.readOnly ? READ : WRITE)[name](args);
    armUndo(name, r.def.readOnly, before);
    return { ok: true, revision, data };
  } catch (e) {
    return asError(e, name);
  }
}

/** Like runTool, and also runs the tools that wait on the page. */
export async function runToolAsync(name: string, args: Args = {}): Promise<ToolResult> {
  if (!isAsyncTool(name)) return runTool(name, args);
  const r = refusal(name, args);
  if ("error" in r) return { ok: false, revision, error: r.error };
  try {
    const before = revision;
    const data = await ASYNC[name](args);
    armUndo(name, r.def.readOnly, before);
    return { ok: true, revision, data };
  } catch (e) {
    return asError(e, name);
  }
}
