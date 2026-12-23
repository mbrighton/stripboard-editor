"use client";

// Draws the schematic and the board to PNG pictures for the assistant, from
// the same components the editor and the print use. Each picture is rendered
// into a throw-away React root off screen, serialized as a stand-alone SVG
// (so the editor's theme variables are fixed to the light theme in the file
// itself) and painted onto a canvas.

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { RenderedImage, RenderViewKind, RenderViewOptions, ViewRenderer } from "@/features/agent/browser";
import { useProjectStore } from "@/store/useProjectStore";
import { resolveComponentDef } from "@/utils/resolveComponentDef";
import PrintBoard from "@/components/print/PrintBoard";
import SchematicComponentBlock from "@/components/schematic/SchematicComponentBlock";
import SchematicWireLine from "@/components/schematic/SchematicWireLine";
import SchematicNetLabel, { netLabelBounds } from "@/components/schematic/SchematicNetLabel";
import { getSymbolBounds } from "@/components/schematic/SymbolRenderer";

// The light theme of app/globals.css, so a picture does not depend on the user's theme.
const LIGHT_THEME: Record<string, string> = {
  "--copper": "#a06a14", "--board-bg": "white", "--schematic-bg": "white", "--hole-fill": "white", "--hole-stroke": "#d4d4d4",
  "--grid-dot": "#c4c4c4", "--strip-color": "#D4A853", "--strip-conflict": "#dc2626", "--board-fill": "#f0e6d4", "--strip-dim": "#9a9080",
  "--board-edge": "#d8c8ab", "--component-stroke": "#a3a3a3", "--component-fill": "rgba(255, 255, 255, 0.85)", "--component-text": "#171717",
  "--component-subtext": "#525252", "--pin-text": "#666", "--selection-fill": "rgba(17, 55, 104, 0.08)", "--selection-stroke": "#113768",
  "--label-text": "#737373", "--symbol-stroke": "#333", "--symbol-stroke-selected": "#113768", "--cut-stroke": "#dc2626",
  "--wire-default": "#666", "--junction-dot": "#666",
};
const noop = () => {};
const PAD = 40;

/** The schematic as plain graphics: no selection, handles or editing. */
function StaticSchematic({ color }: { color: boolean }) {
  const components = useProjectStore((s) => s.components);
  const componentDefs = useProjectStore((s) => s.componentDefs);
  const wires = useProjectStore((s) => s.schematicWires);
  const labels = useProjectStore((s) => s.netLabels);
  const nets = useProjectStore((s) => s.nets);
  const assignments = useProjectStore((s) => s.netAssignments);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x1: number, y1: number, x2: number, y2: number) => {
    minX = Math.min(minX, x1); minY = Math.min(minY, y1); maxX = Math.max(maxX, x2); maxY = Math.max(maxY, y2);
  };
  for (const c of components) {
    const def = resolveComponentDef(c, componentDefs);
    if (!def) continue;
    const b = getSymbolBounds(def.symbol, c.schematicRotation ?? 0, c.schematicMirrored ?? false);
    grow(c.schematicPos.x + b.minX, c.schematicPos.y + b.minY, c.schematicPos.x + b.maxX, c.schematicPos.y + b.maxY);
  }
  for (const w of wires) grow(Math.min(w.start.x, w.end.x), Math.min(w.start.y, w.end.y), Math.max(w.start.x, w.end.x), Math.max(w.start.y, w.end.y));
  for (const l of labels) {
    const b = netLabelBounds(l);
    grow(b.minX, b.minY, b.maxX, b.maxY); // netLabelBounds is already in world space
  }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 200; maxY = 120; }
  const w = maxX - minX + PAD * 2;
  const h = maxY - minY + PAD * 2;
  // A net's colour on its labels, from any pin that is on the net by name
  const colourOfName = new Map<string, string>();
  if (color) for (const n of nets) colourOfName.set(n.name, n.color);
  void assignments;

  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox={`${minX - PAD} ${minY - PAD} ${w} ${h}`} width={w} height={h}>
      <rect x={minX - PAD} y={minY - PAD} width={w} height={h} fill="#fff" />
      {wires.map((wire) => <SchematicWireLine key={wire.id} wire={wire} />)}
      {components.map((c) => <SchematicComponentBlock key={c.id} component={c} isSelected={false} onMouseDown={noop} readOnly />)}
      {labels.map((l) => <SchematicNetLabel key={l.id} label={l} color={colourOfName.get(l.name)} isSelected={false} editing={false} />)}
    </svg>
  );
}

function paint(svg: SVGSVGElement, longest: number): Promise<RenderedImage | string> {
  const box = svg.viewBox.baseVal;
  const scale = longest / Math.max(box.width, box.height);
  const width = Math.max(1, Math.round(box.width * scale));
  const height = Math.max(1, Math.round(box.height * scale));
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));
  copy.setAttribute("font-family", "Helvetica, Arial, sans-serif");
  copy.setAttribute("style", `background:#fff;${Object.entries(LIGHT_THEME).map(([k, v]) => `${k}:${v}`).join(";")}`);
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) return resolve("The browser could not make a drawing surface.");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve({ mimeType: "image/png", data: canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, ""), width, height });
      } catch (e) {
        resolve(`The picture could not be made: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    img.onerror = () => resolve("The picture could not be made: the browser would not read the drawing.");
    img.src = url;
  });
}

export const renderView: ViewRenderer = async (view: RenderViewKind, options: RenderViewOptions) => {
  const host = document.createElement("div");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:fixed;left:-100000px;top:0;width:0;height:0;overflow:hidden;visibility:hidden";
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    flushSync(() => {
      root.render(
        view === "schematic"
          ? <StaticSchematic color={options.color} />
          : <PrintBoard variant={view === "copper" ? "cut" : "place"} showLabels showPinLabels={options.pinLabels} color={options.color} />,
      );
    });
    const svg = host.querySelector("svg");
    if (!svg) return "Nothing was drawn.";
    return await paint(svg as SVGSVGElement, options.size);
  } catch (e) {
    return `The picture could not be made: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    root.unmount();
    host.remove();
  }
};
