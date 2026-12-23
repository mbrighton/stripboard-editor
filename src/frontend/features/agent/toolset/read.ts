// The read tools: they look at the design and change nothing.

import { packageOptions } from "@/components/stripboard/packageBodies";
import { resolveComponentDef } from "@/utils/resolveComponentDef";
import { collectBoardPins, collectOccupiedHoles } from "@/components/stripboard/boardPins";
import { getComponentPinPositions } from "@/components/stripboard/boardLayout";
import { holeKey } from "@/components/stripboard/keys";
import { findSegmentIndex } from "@/components/stripboard/stripSegments";
import { analyse } from "@/hooks/useStripSegments";
import { boardView } from "@/components/stripboard/offBoard";
import { GRID_SIZE } from "@/utils/schematicConstants";
import { getBranches } from "../browser";
import { buildBOM } from "@/components/print/bom";
import { offBoardWiring } from "@/components/stripboard/offBoard";
import { MAX_NOTES } from "../notesEdit";
import { Args, fail, store, list, searchDefs, resolveComponent, defOf, pinText, netOfPin, pinsOfNet, describeKey, ptText, partOnSchematic, boardStatus, shown, holeText, keyText, partView, netViews, unconnectedPins } from "./shared";


export const READ: Record<string, (a: Args) => unknown> = {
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
