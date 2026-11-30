/**
 * UTF-8 is the only unit of account for anything this gateway bounds: budgets,
 * caps and truncation all count bytes, never JavaScript string length.
 *
 * Truncation walks code points, so a cut never produces a replacement character
 * from a split surrogate pair or a split multi-byte sequence.
 */

const encoder = new TextEncoder();

/** Bytes `text` occupies when encoded as UTF-8. */
export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

/** Bytes one code point occupies in UTF-8. */
function codePointBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * The longest prefix of `text` that fits into `maxBytes`, cut on a code point
 * boundary. A negative or zero budget yields the empty string.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let end = 0;
  for (const character of text) {
    const size = codePointBytes(character.codePointAt(0)!);
    if (used + size > maxBytes) break;
    used += size;
    end += character.length;
  }
  return text.slice(0, end);
}
