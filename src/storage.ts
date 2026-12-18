import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { parseMessageJson, type FileMeta, type Message } from "./protocol.js";

type NewMessage = { kind: "text"; text: string } | { kind: "file"; file: FileMeta };

export type StorageEvent = { type: "message"; message: Message } | { type: "refresh" };

export type MessageQuery = {} | { after: number } | { before: number };

export type MessagePage = {
  messages: Message[];
  hasMore: boolean;
};

export class UploadTooLargeError extends Error {
  constructor() {
    super("upload too large");
    this.name = "UploadTooLargeError";
  }
}

const PAGE_SIZE = 100;
const STORED_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

const readIfExists = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
};

const writeAtomic = async (path: string, content: string): Promise<void> => {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
};

const parseWatermark = (raw: string): number => {
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
};

const sanitizeName = (raw: string): string => {
  const base = basename(raw.replaceAll("\\", "/")).replace(UNSAFE_NAME_CHARS, "").trim();
  if (base.length === 0 || base === "." || base === "..") return "file";
  return Array.from(base).slice(0, 200).join("");
};

const sanitizeMime = (raw: string | undefined): string => {
  const value = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value) ? value : "application/octet-stream";
};

export class Storage {
  private readonly _dataDir: string;
  private _messages: Message[] = [];
  private _lastId = 0;
  private _queue: Promise<void> = Promise.resolve();
  private readonly _uploads = new Set<Promise<FileMeta>>();
  private readonly _listeners = new Set<(event: StorageEvent) => void>();

  constructor(dataDir: string) {
    this._dataDir = dataDir;
  }

  private get _messagesPath(): string {
    return join(this._dataDir, "messages.jsonl");
  }

  private get _watermarkPath(): string {
    return join(this._dataDir, "last-id");
  }

  private get _filesDir(): string {
    return join(this._dataDir, "files");
  }

  async init(): Promise<void> {
    await mkdir(this._filesDir, { recursive: true });
    let raw = await readIfExists(this._messagesPath);
    if (raw.length > 0 && !raw.endsWith("\n")) {
      const lastBreak = raw.lastIndexOf("\n");
      const tail = raw.slice(lastBreak + 1);
      raw = parseMessageJson(tail) ? `${raw}\n` : raw.slice(0, lastBreak + 1);
      await writeAtomic(this._messagesPath, raw);
    }

    const parsed: Message[] = [];
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue;
      const message = parseMessageJson(line);
      if (!message) {
        process.stderr.write("share-chat: skipping an unreadable message line\n");
        continue;
      }
      parsed.push(message);
    }
    parsed.sort((left, right) => left.id - right.id);
    const seen = new Set<number>();
    for (const message of parsed) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      this._messages.push(message);
    }
    const maxId = this._messages.at(-1)?.id ?? 0;

    const persisted = parseWatermark(await readIfExists(this._watermarkPath));
    this._lastId = Math.max(persisted, maxId);
    if (this._lastId > persisted) await this._writeWatermark(this._lastId);

    const entries = await readdir(this._filesDir);
    await Promise.all(
      entries
        .filter((entry) => entry.endsWith(".part"))
        .map((entry) => unlink(join(this._filesDir, entry)).catch(() => undefined)),
    );
  }

  getLastId(): number {
    return this._lastId;
  }

  getMessagePage(query: MessageQuery = {}): MessagePage {
    if ("after" in query) {
      return { messages: this._messages.filter((message) => message.id > query.after), hasMore: false };
    }
    const before = "before" in query ? query.before : undefined;
    const filtered =
      before === undefined ? this._messages : this._messages.filter((message) => message.id < before);
    const start = Math.max(0, filtered.length - PAGE_SIZE);
    return { messages: filtered.slice(start), hasMore: start > 0 };
  }

  getFile(stored: string): FileMeta | undefined {
    for (const message of this._messages) {
      if (message.kind === "file" && message.file.stored === stored) return message.file;
    }
    return undefined;
  }

  getFilePath(stored: string): string | null {
    if (!STORED_PATTERN.test(stored)) return null;
    const root = resolve(this._filesDir);
    const candidate = resolve(root, stored);
    return candidate.startsWith(`${root}${sep}`) ? candidate : null;
  }

  async discardFile(stored: string): Promise<void> {
    const filePath = this.getFilePath(stored);
    if (filePath) await unlink(filePath).catch(() => undefined);
  }

  subscribe(listener: (event: StorageEvent) => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  listenerCount(): number {
    return this._listeners.size;
  }

  addText(text: string): Promise<Message> {
    return this._add({ kind: "text", text });
  }

  addFile(file: FileMeta): Promise<Message> {
    return this._add({ kind: "file", file });
  }

  saveUpload(input: Readable, rawName: string, rawMime: string | undefined, maxBytes: number): Promise<FileMeta> {
    const operation = this._saveUpload(input, rawName, rawMime, maxBytes);
    this._uploads.add(operation);
    void operation.then(
      () => this._uploads.delete(operation),
      () => this._uploads.delete(operation),
    );
    return operation;
  }

  private async _saveUpload(
    input: Readable,
    rawName: string,
    rawMime: string | undefined,
    maxBytes: number,
  ): Promise<FileMeta> {
    const stored = randomUUID();
    const target = join(this._filesDir, stored);
    const partial = `${target}.part`;
    const output = createWriteStream(partial, { flags: "wx" });
    let size = 0;
    let exceeded = false;
    let ended = false;

    const cleanup = async (): Promise<void> => {
      if (!output.closed) {
        await new Promise<void>((resolveClose) => output.once("close", resolveClose));
      }
      await unlink(partial).catch(() => undefined);
    };

    try {
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false;
        const succeed = (): void => {
          if (settled) return;
          settled = true;
          resolveWrite();
        };
        const fail = (error: Error): void => {
          if (settled) return;
          settled = true;
          rejectWrite(error);
        };

        input.on("data", (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > maxBytes) {
            exceeded = true;
            input.pause();
            output.destroy();
            succeed();
            return;
          }
          if (!output.write(chunk)) {
            input.pause();
            output.once("drain", () => input.resume());
          }
        });
        input.on("end", () => {
          ended = true;
          if (!settled) output.end();
        });
        input.on("error", (error) => {
          output.destroy();
          fail(error);
        });
        input.on("close", () => {
          if (settled || ended) return;
          output.destroy();
          fail(new Error("upload interrupted"));
        });
        output.on("finish", succeed);
        output.on("error", fail);
      });
    } catch (error) {
      await cleanup();
      throw error;
    }

    if (exceeded) {
      await cleanup();
      throw new UploadTooLargeError();
    }

    try {
      await rename(partial, target);
    } catch (error) {
      await cleanup();
      throw error;
    }
    return {
      name: sanitizeName(rawName),
      stored,
      size,
      mime: sanitizeMime(rawMime),
    };
  }

  async prune(retentionDays: number): Promise<void> {
    if (retentionDays <= 0) return;
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const snapshot = [...this._messages];
    const stale = snapshot.filter((message) => message.ts < cutoff);
    if (stale.length === 0) return;

    await this._enqueue(async () => {
      const staleIds = new Set(stale.map((message) => message.id));
      const removed = this._messages.filter((message) => staleIds.has(message.id));
      if (removed.length === 0) return;
      const remaining = this._messages.filter((message) => !staleIds.has(message.id));
      await this._rewriteMessages(remaining);
      this._messages = remaining;
      await Promise.all(
        removed.map((message) =>
          message.kind === "file"
            ? unlink(join(this._filesDir, message.file.stored)).catch(() => undefined)
            : undefined,
        ),
      );
      this._emit({ type: "refresh" });
    });
  }

  async close(): Promise<void> {
    while (this._uploads.size > 0) await Promise.allSettled([...this._uploads]);
    await this._queue;
    this._listeners.clear();
  }

  private _add(input: NewMessage): Promise<Message> {
    return this._enqueue(async () => {
      const id = this._lastId + 1;
      const ts = Date.now();
      const message: Message =
        input.kind === "text" ? { id, ts, kind: "text", text: input.text } : { id, ts, kind: "file", file: input.file };
      await appendFile(this._messagesPath, `${JSON.stringify(message)}\n`, "utf8");
      this._messages.push(message);
      this._lastId = id;
      await this._writeWatermark(id).catch((error: unknown) => {
        process.stderr.write(`share-chat: failed to persist last-id: ${String(error)}\n`);
      });
      this._emit({ type: "message", message });
      return message;
    });
  }

  private _enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this._queue.then(operation);
    this._queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private _emit(event: StorageEvent): void {
    for (const listener of this._listeners) {
      try {
        listener(event);
      } catch (error) {
        process.stderr.write(`share-chat: storage listener failed: ${String(error)}\n`);
      }
    }
  }

  private _rewriteMessages(messages: Message[]): Promise<void> {
    const body = messages.map((message) => JSON.stringify(message)).join("\n");
    return writeAtomic(this._messagesPath, messages.length > 0 ? `${body}\n` : "");
  }

  private _writeWatermark(id: number): Promise<void> {
    return writeAtomic(this._watermarkPath, `${id}\n`);
  }
}
