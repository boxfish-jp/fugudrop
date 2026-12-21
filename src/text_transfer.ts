export const textByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

export const exceedsTextChars = (text: string, limit: number): boolean => {
  let count = 0;
  for (const _ of text) {
    count += 1;
    if (count > limit) return true;
  }
  return false;
};

const PREVIEWABLE_APPLICATION_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

export const isPreviewableText = (mime: string): boolean =>
  mime.startsWith("text/") ||
  PREVIEWABLE_APPLICATION_MIMES.has(mime) ||
  mime.endsWith("+json") ||
  mime.endsWith("+xml");

export const decodeTextPrefix = (bytes: Uint8Array, maxBytes: number): string =>
  new TextDecoder("utf-8").decode(bytes.subarray(0, maxBytes), { stream: true });

export type FoldedText = {
  head: string;
  hiddenLines: number;
};

export const foldTextLines = (text: string, maxLines: number): FoldedText | null => {
  if (maxLines <= 0) return null;
  const lines = text.split("\n");
  const lineCount = lines.length - (text.endsWith("\n") ? 1 : 0);
  if (lineCount <= maxLines) return null;
  return {
    head: lines.slice(0, maxLines).join("\n").replace(/\r$/, ""),
    hiddenLines: lineCount - maxLines,
  };
};

export class TextPrefixError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`preview failed: ${status}`);
    this.name = "TextPrefixError";
    this.status = status;
  }
}

type FetchText = (input: string, init?: RequestInit) => Promise<Response>;

export const readTextPrefix = async (
  url: string,
  maxBytes: number,
  fetchImpl: FetchText = fetch,
): Promise<Uint8Array> => {
  const response = await fetchImpl(url, { headers: { Range: `bytes=0-${maxBytes - 1}` } });
  if (!response.ok) throw new TextPrefixError(response.status);
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, maxBytes - total);
    chunks.push(chunk);
    total += chunk.length;
  }
  await reader.cancel().catch(() => undefined);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
};

const pad = (value: number): string => String(value).padStart(2, "0");
const pad3 = (value: number): string => String(value).padStart(3, "0");

export const pastedFileName = (date: Date): string =>
  `pasted-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad3(date.getMilliseconds())}.txt`;
