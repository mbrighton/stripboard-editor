import React from "react";

import { URL_PATTERN, extractLinks } from "./linkPattern";

export { extractLinks };

/** Split text into plain runs and clickable links. Never emits HTML. */
export function linkify(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;

  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <a
        key={start}
        href={match[0]}
        target="_blank"
        rel="noopener noreferrer nofollow"
        className="text-[#113768] dark:text-[#5b9bd5] underline underline-offset-2 break-all"
      >
        {match[0]}
      </a>
    );
    last = start + match[0].length;
  }

  if (last < text.length) out.push(text.slice(last));
  return out;
}
