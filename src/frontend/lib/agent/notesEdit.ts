// What the project notes become after a notes tool runs. The tools and the
// approval card both use this, so the card shows exactly what will be written.

export const MAX_NOTES = 10000; // the notes box's own limit

export type NotesResult = { text: string } | { error: string };

export function nextNotes(before: string, tool: string, a: Record<string, unknown>): NotesResult {
  let next: string;
  if (tool === "write_notes") {
    const text = a.text as string;
    const replace = a.mode === "replace";
    next = replace || before.trim() === "" ? text : `${before.replace(/\s+$/, "")}\n\n${text}`;
    if (next.length > MAX_NOTES) {
      return { error: `The notes box holds ${MAX_NOTES} characters; that would make ${next.length}. ${replace ? "Write less" : `There is room for ${Math.max(0, MAX_NOTES - before.length)} more; write less, or tighten the existing notes with edit_notes`}.` };
    }
  } else {
    const find = a.find as string;
    const at = before.indexOf(find);
    if (at < 0) return { error: "That text is not in the notes. get_notes shows them as they are now; copy the text exactly." };
    if (find.length > before.length / 2) return { error: 'That passage is most of the notes. To rewrite them, use write_notes with mode "replace", which the user sees as a full overwrite.' };
    if (before.indexOf(find, at + 1) >= 0) return { error: "That text appears more than once in the notes. Include more of the text around it so it matches one place." };
    next = before.slice(0, at) + (a.replacement as string) + before.slice(at + find.length);
    if (next.length > MAX_NOTES) return { error: `The notes box holds ${MAX_NOTES} characters; that would make ${next.length}.` };
  }
  if (next === before) return { error: "That leaves the notes as they are." };
  return { text: next };
}
