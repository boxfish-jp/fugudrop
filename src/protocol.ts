export type FileMeta = {
  name: string;
  stored: string;
  size: number;
  mime: string;
};

type MessageBase = {
  id: number;
  ts: number;
};

export type TextMessage = MessageBase & {
  kind: "text";
  text: string;
};

export type FileMessage = MessageBase & {
  kind: "file";
  file: FileMeta;
};

export type Message = TextMessage | FileMessage;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isFileMeta = (value: unknown): value is FileMeta => {
  if (!isRecord(value)) return false;
  return (
    typeof value.name === "string" &&
    typeof value.stored === "string" &&
    isFiniteNumber(value.size) &&
    value.size >= 0 &&
    typeof value.mime === "string"
  );
};

export const parseMessage = (value: unknown): Message | null => {
  if (!isRecord(value)) return null;
  const { id, ts, kind } = value;
  if (!isFiniteNumber(id) || !Number.isSafeInteger(id) || id <= 0) return null;
  if (!isFiniteNumber(ts) || ts <= 0) return null;
  if (kind === "text") {
    return typeof value.text === "string" ? { id, ts, kind: "text", text: value.text } : null;
  }
  if (kind === "file" && isFileMeta(value.file)) {
    return { id, ts, kind: "file", file: value.file };
  }
  return null;
};

export const parseMessageJson = (raw: string): Message | null => {
  try {
    return parseMessage(JSON.parse(raw));
  } catch {
    return null;
  }
};
