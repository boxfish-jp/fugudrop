export const textByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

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

const pad = (value: number): string => String(value).padStart(2, "0");

export const pastedFileName = (date: Date): string =>
  `pasted-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.txt`;
