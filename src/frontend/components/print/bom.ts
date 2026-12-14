import { Component, ComponentDef } from "@/types";
import { resolveComponentDef } from "@/utils/resolveComponentDef";
import { resolvePackage } from "@/components/stripboard/packageBodies";
import { bandNames } from "@/components/stripboard/componentValues";

export interface BomRow {
  defName: string;
  value: string; // "" when the component has no value
  qty: number;
  refs: string[];
  /** Colour bands of a resistor, as drawn on its body (hex) and by name; null for anything else, or a value no band set can show. */
  bands: { colors: string[]; names: string[] } | null;
}

function refSortKey(ref: string): [string, number, string] {
  const m = ref.match(/^(\D*)(\d+)?(.*)$/);
  return [m?.[1] ?? ref, m?.[2] ? parseInt(m[2], 10) : 0, m?.[3] ?? ""];
}

function compareRefs(a: string, b: string): number {
  const ka = refSortKey(a);
  const kb = refSortKey(b);
  return ka[0].localeCompare(kb[0]) || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
}

/** Group every component by definition + value into a parts list. */
export function buildBOM(components: Component[], componentDefs: ComponentDef[]): BomRow[] {
  const groups = new Map<string, BomRow>();
  for (const c of components) {
    const def = resolveComponentDef(c, componentDefs);
    if (!def) continue;
    const value = (def.hasValue ? (c.value ?? "") : "").trim();
    // The bands depend on the package too (metal film is always five bands)
    const pkg = def.hasValue ? resolvePackage(def, c.value, c.package) : null;
    const colors = pkg?.kind === "twoPin" && pkg.spec.bands ? pkg.spec.bands : null;
    const key = `${def.id} ${value} ${colors?.join(",") ?? ""}`;
    let row = groups.get(key);
    if (!row) {
      row = { defName: def.name, value, qty: 0, refs: [], bands: colors ? { colors, names: bandNames(colors) } : null };
      groups.set(key, row);
    }
    row.qty++;
    row.refs.push(c.label);
  }
  const rows = [...groups.values()];
  for (const r of rows) r.refs.sort(compareRefs);
  rows.sort((a, b) => a.defName.localeCompare(b.defName) || a.value.localeCompare(b.value));
  return rows;
}
