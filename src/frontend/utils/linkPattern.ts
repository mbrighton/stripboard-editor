// What counts as a link in the notes. One definition, used by the notes panel
// that makes links clickable and by the agent's approval card that warns about
// them, so what the card says is what the panel will show.

// http(s) only, so a pasted "javascript:" or "data:" URI never becomes a link.
// The last character can't be punctuation, so a URL ending a sentence doesn't
// swallow the period (or the closing bracket of "(see https://…)").
export const URL_PATTERN = /https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}]/g;

/** The links in a text, deduplicated, in the order they appear. */
export function extractLinks(text: string): string[] {
  return [...new Set(text.match(URL_PATTERN) ?? [])];
}
