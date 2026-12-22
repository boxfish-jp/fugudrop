export const TEXT_SNIFF_BYTES = 4 * 1024;

const SAFE_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);

const PREVIEWABLE_APPLICATION_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

const SAFE_TEXT_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
]);

export const isPreviewableText = (mime: string): boolean =>
  mime.startsWith("text/") ||
  PREVIEWABLE_APPLICATION_MIMES.has(mime) ||
  mime.endsWith("+json") ||
  mime.endsWith("+xml");

export const isSafeImageMime = (mime: string): boolean => SAFE_IMAGE_MIMES.has(mime);

export const sanitizeMime = (raw: string | undefined): string => {
  const value = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value) ? value : "application/octet-stream";
};

const isActiveContent = (mime: string): boolean =>
  mime === "text/html" || mime === "text/xml" || mime === "application/xml" || mime.endsWith("+xml");

const isTextualMime = (mime: string): boolean => isActiveContent(mime) || isPreviewableText(mime);

const isSafeTextMime = (mime: string): boolean => SAFE_TEXT_MIMES.has(mime) || mime.endsWith("+json");

export type ServedContent = {
  contentType: string;
  disposition: "inline" | "attachment";
};

export const servedContent = (mime: string): ServedContent => {
  if (isTextualMime(mime)) {
    return {
      contentType: isSafeTextMime(mime) ? `${mime}; charset=utf-8` : "text/plain; charset=utf-8",
      disposition: "inline",
    };
  }
  if (mime === "application/pdf" || isSafeImageMime(mime) || mime.startsWith("video/") || mime.startsWith("audio/")) {
    return { contentType: mime, disposition: "inline" };
  }
  return { contentType: mime, disposition: "attachment" };
};

export const needsTextInspection = (raw: string | undefined): boolean => {
  const mime = sanitizeMime(raw);
  return mime === "application/octet-stream" || isTextualMime(mime);
};

export const isTextBytes = (bytes: Uint8Array): boolean => {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: bytes.length === TEXT_SNIFF_BYTES });
    return true;
  } catch {
    return false;
  }
};

export const resolveMime = (raw: string | undefined, head: Uint8Array): string => {
  const mime = sanitizeMime(raw);
  const isText = isTextBytes(head);
  if (mime === "application/octet-stream") return isText ? "text/plain" : mime;
  if (isTextualMime(mime) && !isText) return "application/octet-stream";
  return mime;
};
