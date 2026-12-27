export const SITE_URL = "https://stripboard-editor.com";

// Set to 1 at build time for a private copy: links to projects use the address the
// page was opened at, and the public site's analytics are left out.
export const SELF_HOSTED = process.env.NEXT_PUBLIC_SELF_HOSTED === "1";

/** Where this copy's own projects live. Call it in the browser. */
export function projectBaseUrl(): string {
  return SELF_HOSTED && typeof window !== "undefined" ? window.location.origin : SITE_URL;
}
