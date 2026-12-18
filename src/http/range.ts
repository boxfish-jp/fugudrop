export type ByteRange = { start: number; end: number };

export const parseRange = (header: string | undefined, size: number): ByteRange | "invalid" | null => {
  if (header === undefined) return null;
  if (header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart.length === 0 && rawEnd.length === 0) return "invalid";
  if (rawStart.length === 0) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  const requestedEnd = rawEnd.length === 0 ? size - 1 : Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || start > requestedEnd) return "invalid";
  return { start, end: Math.min(requestedEnd, size - 1) };
};
