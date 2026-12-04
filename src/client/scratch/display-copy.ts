/**
 * Presentation-only copy helpers for the client UI.
 * Shared catalogs keep their emoji-prefixed labels (used by Agent tool output);
 * the studio surfaces render them with the monochrome `UiIcon` set instead.
 */
const LEADING_PICTOGRAPH_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?\s*/u;

export function stripLeadingEmoji(label: string): string {
  return label.replace(LEADING_PICTOGRAPH_RE, '').trim();
}

const ANY_PICTOGRAPH_RE = /\s*(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2})\uFE0F?/gu;

/** Removes every decorative emoji (e.g. a trailing lock) from catalog/compiler copy. */
export function stripEmoji(text: string): string {
  return text.replace(ANY_PICTOGRAPH_RE, '').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}
