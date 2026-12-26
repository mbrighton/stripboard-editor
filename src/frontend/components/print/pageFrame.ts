// The running header and footer of the printed pages: the project name and
// the print time at the top, "Page X of Y" at the bottom. They are CSS page
// margin boxes, the only way to know the page count; the browser fills in the
// numbers. Chromium has drawn margin boxes since version 131. Elsewhere the
// page keeps its zero margin, which also keeps the browser's own header and
// footer (with the page's address, so the edit link) off the paper.

/** The major version of a Chromium browser (Chrome, Edge and the rest all say Chrome/NNN), or null for any other. */
export function chromiumVersion(userAgent: string): number | null {
  const m = /Chrome\/(\d+)/.exec(userAgent);
  return m ? Number(m[1]) : null;
}

export const supportsMarginBoxes = (userAgent: string) => (chromiumVersion(userAgent) ?? 0) >= 131;

/** A string safe to put between the quotes of a CSS `content` value. */
export function cssString(text: string, max = 80): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const cut = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return cut.replace(/[\\"]/g, "\\$&");
}

/** The style rules for the header and footer; empty when the browser cannot draw them. */
export function pageFrameCss(name: string, printedAt: string, userAgent: string): string {
  if (!supportsMarginBoxes(userAgent)) return "";
  const box = "font: 8pt sans-serif; color: #444; padding: 0 10mm;";
  return `@media print {
  @page {
    size: A4;
    margin: 9mm 0;
    @top-left { content: "${cssString(name || "Untitled project")}"; ${box} text-align: left; }
    @top-right { content: "Printed ${cssString(printedAt)}"; ${box} text-align: right; }
    @bottom-center { content: "Page " counter(page) " of " counter(pages); ${box} text-align: center; }
  }
  .print-root > div { padding-top: 3mm !important; padding-bottom: 3mm !important; }
}`;
}
