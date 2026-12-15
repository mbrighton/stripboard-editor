// What a change means in plain words, for the user who is asked to approve
// it. One line per effect, no coordinates unless the user would think in
// them. Unknown tools fall back to the call itself.

import { extractLinks } from "@/utils/linkPattern";
import { nextNotes } from "./notesEdit";

type Args = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));
const list = (v: unknown) => (Array.isArray(v) ? v.map(str).join(", ") : str(v));
const kindWord = (k: unknown) => (k === "hole" ? "drill the hole at" : k === "below" ? "cut down the column below" : "cut the strip after");

/** The reason the assistant gave for a change, trimmed to a sentence or two; empty when it gave none. */
export function reasonOf(a: Args): string {
  const r = typeof a.reason === "string" ? a.reason.replace(/\s+/g, " ").trim() : "";
  return r.length > 300 ? `${r.slice(0, 299)}…` : r;
}

/** Where a link really goes, for the card: its host, and a warning if it carries a login (a classic disguise). */
function linkLine(link: string): string {
  try {
    const u = new URL(link);
    const login = u.username || u.password ? " WARNING: the address contains a user name or password, so the real site is the host shown here, not the text before the @." : "";
    return `New link ${link} goes to ${u.host}.${login}`;
  } catch {
    return `New link ${link}`;
  }
}

/** Links the notes would show that they do not show now. Judged on the whole resulting text, by the notes panel's own link rule. */
function newLinks(tool: string, a: Args, ctx?: DescribeContext): string[] {
  if (ctx?.notes !== undefined) {
    const r = nextNotes(ctx.notes, tool, a);
    if ("text" in r) {
      const had = new Set(extractLinks(ctx.notes));
      return extractLinks(r.text).filter((l) => !had.has(l));
    }
  }
  // the edit cannot be worked out here (it will be refused when it runs): judge the text it brings
  return extractLinks(str(tool === "write_notes" ? a.text : a.replacement));
}

export interface DescribeContext {
  /** The notes as they are now, so a change to them can be judged as a whole. */
  notes?: string;
}

export interface ChangeText {
  lines: string[];
  /** Deletes or rearranges more than one thing: worth a second look. */
  caution: boolean;
}

export function describeChange(name: string, a: Args, ctx?: DescribeContext): ChangeText {
  const one = (line: string, caution = false): ChangeText => ({ lines: [line], caution });
  switch (name) {
    case "add_component":
      return one(`Add ${str(a.part)}${a.label ? ` as ${str(a.label)}` : ""}${a.value ? `, value ${str(a.value)}` : ""}${a.package ? `, package ${str(a.package)}` : ""}`);
    case "move_component":
      if (a.x === undefined && a.dx === undefined && a.dy === undefined) {
        const bits = [a.rotation !== undefined ? `turn to ${str(a.rotation)}°` : "", a.mirrored !== undefined ? (a.mirrored ? "mirror" : "unmirror") : "", a.flipVertical === true ? "flip top to bottom" : ""].filter(Boolean);
        return one(`On the schematic, ${bits.join(" and ")} ${str(a.component)}`);
      }
      return one((a.x !== undefined ? `Move ${str(a.component)} on the schematic to ${str(a.x)}, ${str(a.y)}` : `Move ${str(a.component)} on the schematic by ${str(a.dx ?? 0)}, ${str(a.dy ?? 0)}`) + (a.rotation !== undefined ? `, turned to ${str(a.rotation)}°` : "") + (a.mirrored !== undefined ? (a.mirrored ? ", mirrored" : ", not mirrored") : "") + (a.flipVertical === true ? ", flipped top to bottom" : ""));
    case "move_wire":
      return one(`Slide schematic wire ${str(a.wire)} by ${str(a.dx ?? 0)}, ${str(a.dy ?? 0)}`);
    case "add_schematic_wire":
      return one(`Draw a schematic wire from ${str(a.from)} to ${str(a.to)}`);
    case "remove_schematic_wire":
      return one(`Delete schematic wire ${str(a.wire)}`);
    case "disconnect":
      return one(`Disconnect ${list(a.pins)} from their nets`);
    case "write_notes": {
      // The user must see all of what is written, with its line breaks, and any link in it called out.
      const t = str(a.text);
      const links = newLinks("write_notes", a, ctx);
      const replace = a.mode === "replace";
      return {
        lines: [replace ? "Replace ALL of the project notes with this text:" : "Add this text to the project notes:", ...t.split("\n"), ...links.map(linkLine)],
        caution: replace || links.length > 0,
      };
    }
    case "edit_notes": {
      const find = str(a.find);
      const rep = str(a.replacement);
      const links = newLinks("edit_notes", a, ctx);
      return {
        lines: [
          rep === "" ? "In the project notes, delete this text:" : "In the project notes, replace this text:",
          ...find.split("\n"),
          ...(rep === "" ? [] : ["with:", ...rep.split("\n")]),
          ...links.map(linkLine),
        ],
        caution: rep === "" || links.length > 0,
      };
    }
    case "set_value":
      return one(`Set ${str(a.component)} to ${str(a.value)}`);
    case "set_package":
      return one(`Change ${str(a.component)}'s package to ${str(a.package)}`);
    case "connect":
      return one(`Connect ${list(a.pins)}${a.net ? ` on net ${str(a.net)}` : ""}`);
    case "propose_changes": {
      const steps = Array.isArray(a.changes) ? (a.changes as { tool?: unknown; args?: Args }[]) : [];
      const inner = steps.map((st) => {
        const c = describeChange(str(st.tool), st.args ?? {}, ctx);
        const why = reasonOf(st.args ?? {});
        // a step's own reason goes after its first line
        return why ? { ...c, lines: [`${c.lines[0]} (${why})`, ...c.lines.slice(1)] } : c;
      });
      return {
        lines: [`${str(a.title) || "Several changes"}:`, ...inner.flatMap((c) => c.lines.map((l) => `  • ${l}`))],
        caution: inner.some((c) => c.caution),
      };
    }
    case "add_circuit": {
      const parts = Array.isArray(a.parts) ? (a.parts as Args[]) : [];
      const conns = Array.isArray(a.connections) ? (a.connections as Args[]) : [];
      const lines = parts.map((p) => `Add ${str(p.ref ?? "")} ${str(p.part)}${p.value ? ` ${str(p.value)}` : ""}`.replace("  ", " "));
      for (const c of conns) lines.push(`Connect ${list(c.pins)}${c.net ? ` on net ${str(c.net)}` : ""}`);
      return { lines: lines.length ? lines : ["Add a circuit"], caution: false };
    }
    case "remove_component":
      return one(`Delete ${str(a.component)} (its net labels go with it)`, true);
    case "rename_net":
      return one(`Rename net ${str(a.net)} to ${str(a.name)}`);
    case "orient_label": {
      const bits = [a.mirror === true ? "mirror it" : "", a.flipVertical === true ? "flip it top to bottom" : "", a.rotation !== undefined ? `turn it to ${str(a.rotation)}°` : ""].filter(Boolean);
      return one(`Net label ${str(a.label)}: ${bits.join(", ")}`);
    }
    case "remove_label":
      return one(`Delete net label ${str(a.label)}: any pin it names a net for may be left unconnected`, true);
    case "rotate_on_board":
      return one(`Turn ${str(a.component)} on the board to ${str(a.rotation)}°`);
    case "place_on_board":
      return one(`Place ${str(a.component)} on the board at row ${str(a.row)}, column ${str(a.col)}${a.rotation !== undefined ? `, turned ${str(a.rotation)}°` : ""}`);
    case "add_board_wire":
      return one(`Solder a wire from ${str(a.from)} to ${str(a.to)}`);
    case "remove_board_wire":
      return one(`Remove board wire ${str(a.wire)}`);
    case "add_cut":
      return one(`${kindWord(a.kind).replace(/^./, (c) => c.toUpperCase())} row ${str(a.row)}, column ${str(a.col)}`);
    case "remove_cut":
      return one(`Mend the cut at row ${str(a.row)}, column ${str(a.col)}`);
    case "run_auto_layout":
      return one("Run auto-layout: re-arranges every unlocked part on the board and replans its cuts and wires", true);
    case "switch_branch":
      return one(`Open branch "${str(a.branch)}": its design replaces the one on screen. If you have unsaved changes you are asked to save or discard them first`);
    case "create_branch":
      return one(`Start a new branch "${str(a.name)}" from ${a.from === undefined ? "the open branch" : `"${str(a.from)}"`} and open it`);
    case "save_project":
      return one("Save the project to its stored copy, on the open branch");
    case "undo":
      return one("Undo the assistant's last change");
    default: {
      const rest = Object.entries(a).filter(([k, v]) => k !== "baseRevision" && k !== "reason" && v !== undefined).map(([k, v]) => `${k}=${list(v)}`);
      return one(rest.length ? `${name} ${rest.join(" ")}` : name);
    }
  }
}
