// The write tools. Each runs inside mutate(), so a failing call leaves the design as it was.

import type { Component, Cut, NetLabel } from "@/types";
import { axisLockFor, schematicPinPoints } from "@/components/schematic/schematicGeometry";
import { collectBoardPins, collectOccupiedHoles } from "@/components/stripboard/boardPins";
import { getComponentPinPositions } from "@/components/stripboard/boardLayout";
import { holeKey } from "@/components/stripboard/keys";
import { hasHole } from "@/components/stripboard/boardPattern";
import { sameCut } from "@/components/stripboard/bodyCuts";
import { snapToGrid } from "@/utils/schematicConstants";
import { BATCHABLE, MAX_BATCH_STEPS } from "../schema";
import { nextNotes } from "../notesEdit";
import { checkAgainst } from "../validate";
import { state, Args, Pt, ToolError, fail, store, list, resolveComponent, defOf, parsePin, pinText, netOfPin, pinsOfNet, pinSite, connectPins, mutate, checkPackage, PartSpec, checkPart, placePart, labelsTaken, spotOf, checkSpot, namedNets, checkNets, lostNote, parseEnd, ptText, resolveWire, dragBy, partOnSchematic, boardStatus, sameHole, shown, holeText, fromUser, parseHole, bodyHoles, checkCut, partView, netViews, DEFS } from "./shared";


function changeNotes(tool: string, a: Args): { length: number } {
  const before = store().notes ?? "";
  const r = nextNotes(before, tool, a);
  if ("error" in r) return fail(r.error);
  state.noteUndo = { before };
  store().setProjectNotes(r.text);
  return { length: r.text.length };
}

// ── Writing ──────────────────────────────────────────

export const WRITE: Record<string, (a: Args) => unknown> = {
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
      state.bundling = true;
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
        state.bundling = false;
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
    if (!state.lastWrite) return fail("Nothing to undo: no change has been made through these tools in this session.");
    if (state.lastWrite.revision !== state.revision || state.lastWrite.history !== s._history.length) {
      state.lastWrite = null;
      return fail("The design has changed since the last change made through these tools, so undo is refused: it would undo someone else's edit. The user can undo in the editor.");
    }
    if (state.lastWrite.notes) {
      s.setProjectNotes(state.lastWrite.notes.before);
      state.lastWrite = null;
      return { undone: true, what: "the last change to the notes" };
    }
    s.undo();
    state.lastWrite = null;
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

