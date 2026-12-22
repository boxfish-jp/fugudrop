export type TextSegment = { kind: "text"; text: string } | { kind: "link"; label: string; href: string };

const ASCII_URL_CHAR = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
const CONTINUATION_SEPARATORS = new Set(["/", "?", "#", "=", "&"]);
const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", "*", "~", "_"]);
const BRACKET_PAIRS = new Map([
  [")", "("],
  ["]", "["],
]);

const isAsciiAlphanumeric = (character: string | undefined): boolean =>
  character !== undefined && /[A-Za-z0-9]/.test(character);

const isContinuationChar = (character: string): boolean =>
  character.charCodeAt(0) > 0x7f && /[\p{L}\p{M}\p{N}]/u.test(character);

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;

const startsScheme = (text: string, index: number): boolean => SCHEME_PREFIX.test(text.slice(index, index + 16));

const consumeAsciiUrl = (text: string, start: number): number => {
  let end = start;
  while (end < text.length) {
    const character = text[end] as string;
    if (!ASCII_URL_CHAR.test(character)) break;
    if (text[end - 1] === "," && startsScheme(text, end)) break;
    end += 1;
  }
  return end;
};

const consumeUrl = (text: string, schemeEnd: number): number => {
  let end = schemeEnd;
  for (;;) {
    end = consumeAsciiUrl(text, end);
    const next = text[end];
    if (next === undefined) return end;
    if (!CONTINUATION_SEPARATORS.has(text[end - 1] as string)) return end;
    if (!isContinuationChar(next)) return end;
    while (end < text.length && isContinuationChar(text[end] as string)) end += 1;
  }
};

const trimUrlEnd = (candidate: string): string => {
  const counts = new Map<string, number>();
  for (const character of candidate) counts.set(character, (counts.get(character) ?? 0) + 1);
  const countOf = (character: string): number => counts.get(character) ?? 0;
  let end = candidate.length;
  const dropLast = (): void => {
    const last = candidate[end - 1] as string;
    counts.set(last, countOf(last) - 1);
    end -= 1;
  };
  while (end > 0) {
    const last = candidate[end - 1] as string;
    if (TRAILING_PUNCTUATION.has(last)) {
      dropLast();
      continue;
    }
    const opening = BRACKET_PAIRS.get(last);
    if (opening !== undefined && countOf(last) > countOf(opening)) {
      dropLast();
      continue;
    }
    break;
  }
  return candidate.slice(0, end);
};

const toHttpHref = (candidate: string): string | null => {
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

export const splitLinks = (text: string): TextSegment[] => {
  const segments: TextSegment[] = [];
  const pattern = /[a-z][a-z0-9+.-]*:\/\//gi;
  let cursor = 0;
  for (;;) {
    const match = pattern.exec(text);
    if (match === null) break;
    const start = match.index;
    if (isAsciiAlphanumeric(text[start - 1])) continue;
    const candidate = trimUrlEnd(text.slice(start, consumeUrl(text, start + match[0].length)));
    const href = toHttpHref(candidate);
    if (href === null) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "link", label: candidate, href });
    cursor = start + candidate.length;
    pattern.lastIndex = cursor;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
};
