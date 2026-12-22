import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { MAX_PAGE_BYTES } from "./limits.js";
import { needsTextInspection, resolveMime, sanitizeMime, TEXT_SNIFF_BYTES } from "./mime.js";
import type { GetResult, HeadResult, ObjectStore } from "./object_store.js";
import { type FileMeta, type Message, parseMessageJson } from "./protocol.js";

type NewMessage = { kind: "text"; text: string } | { kind: "file"; file: FileMeta };

export type StorageEvent = { type: "message"; message: Message } | { type: "refresh" };

export type MessageQuery =
  | { after?: never; before?: never }
  | { after: number; before?: never }
  | { after?: never; before: number };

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
// biome-ignore lint/suspicious/noControlCharactersInRegex: ファイル名から制御文字と双方向制御文字を除去する
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MESSAGE_PREFIX = "messages/";
const FILE_PREFIX = "files/";
const LAST_ID_KEY = "last-id";
const INIT_CONCURRENCY = 8;
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

const messageKey = (id: number): string => `${MESSAGE_PREFIX}${String(id).padStart(12, "0")}.json`;
const fileKey = (stored: string): string => `${FILE_PREFIX}${stored}`;

const parseWatermark = (raw: string): number => {
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
};

const sanitizeName = (raw: string): string => {
  const base = raw.replaceAll("\\", "/").split("/").at(-1)?.replace(UNSAFE_NAME_CHARS, "").trim() ?? "";
  if (base.length === 0 || base === "." || base === "..") return "file";
  return Array.from(base).slice(0, 200).join("");
};

const readHead = async (path: string): Promise<Uint8Array> => {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(TEXT_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TEXT_SNIFF_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

const readText = async (stream: Readable): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

export class Storage {
  private readonly _store: ObjectStore;
  private readonly _tempDir: string;
  private _messages: Message[] = [];
  private _lastId = 0;
  private _initPromise: Promise<void> | null = null;
  private _queue: Promise<void> = Promise.resolve();
  private readonly _uploads = new Set<Promise<FileMeta>>();
  private readonly _listeners = new Set<(event: StorageEvent) => void>();

  constructor(store: ObjectStore, tempDir: string) {
    this._store = store;
    this._tempDir = tempDir;
  }

  init(): Promise<void> {
    this._initPromise ??= this._init();
    return this._initPromise;
  }

  private async _init(): Promise<void> {
    await mkdir(this._tempDir, { recursive: true });

    const objects = await this._store.list(MESSAGE_PREFIX);
    const parsed: Message[] = [];
    let complete = true;
    for (let index = 0; index < objects.length; index += INIT_CONCURRENCY) {
      const slice = objects.slice(index, index + INIT_CONCURRENCY);
      const loaded = await Promise.all(
        slice.map(async (object) => {
          const stored = await this._store.get(object.key);
          if (!stored) {
            process.stderr.write(`fugudrop: missing message object: ${object.key}\n`);
            return null;
          }
          const message = parseMessageJson(await readText(stored.body));
          if (!message) process.stderr.write(`fugudrop: skipping an unreadable message object: ${object.key}\n`);
          return message;
        }),
      );
      for (const message of loaded) {
        if (message) parsed.push(message);
        else complete = false;
      }
    }
    parsed.sort((left, right) => left.id - right.id);
    const seen = new Set<number>();
    for (const message of parsed) {
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      this._messages.push(message);
    }

    const maxId = this._messages.at(-1)?.id ?? 0;
    const persisted = parseWatermark((await this._readLastId()) ?? "");
    this._lastId = Math.max(persisted, maxId);
    if (this._lastId > persisted) {
      await this._writeWatermark(this._lastId).catch((error: unknown) => {
        process.stderr.write(`fugudrop: failed to persist last-id: ${String(error)}\n`);
      });
    }

    if (complete) {
      const referenced = new Set(
        this._messages.flatMap((message) => (message.kind === "file" ? [message.file.stored] : [])),
      );
      const cutoff = Date.now() - ORPHAN_GRACE_MS;
      for (const object of await this._store.list(FILE_PREFIX)) {
        if (referenced.has(object.key.slice(FILE_PREFIX.length))) continue;
        if (object.lastModified === undefined || object.lastModified.getTime() > cutoff) continue;
        await this._store.delete(object.key).catch((error: unknown) => {
          process.stderr.write(`fugudrop: failed to remove orphan file: ${String(error)}\n`);
        });
      }
    }

    await this._cleanupTemp();
  }

  getLastId(): number {
    return this._lastId;
  }

  getMessagePage(query: MessageQuery = {}): MessagePage {
    if (query.after !== undefined) {
      return { messages: this._messages.filter((message) => message.id > query.after), hasMore: false };
    }
    const before = "before" in query ? query.before : undefined;
    const filtered = before === undefined ? this._messages : this._messages.filter((message) => message.id < before);
    let start = filtered.length;
    let bytes = 0;
    while (start > 0 && filtered.length - start < PAGE_SIZE) {
      const message = filtered[start - 1];
      if (!message) break;
      const size = Buffer.byteLength(JSON.stringify(message), "utf8");
      if (start < filtered.length && bytes + size > MAX_PAGE_BYTES) break;
      bytes += size;
      start--;
    }
    return { messages: filtered.slice(start), hasMore: start > 0 };
  }

  findFile(stored: string): FileMeta | undefined {
    for (const message of this._messages) {
      if (message.kind === "file" && message.file.stored === stored) return message.file;
    }
    return undefined;
  }

  async getFile(stored: string, range?: string): Promise<GetResult | null> {
    const key = this._fileKey(stored);
    return key === null ? null : this._store.get(key, range);
  }

  async headFile(stored: string): Promise<HeadResult | null> {
    const key = this._fileKey(stored);
    return key === null ? null : this._store.head(key);
  }

  async discardFile(stored: string): Promise<void> {
    const key = this._fileKey(stored);
    if (key !== null) await this._store.delete(key).catch(() => undefined);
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

  async prune(retentionDays: number): Promise<void> {
    if (retentionDays <= 0) return;
    const cutoff = Date.now() - retentionDays * 86_400_000;
    const stale = this._messages.filter((message) => message.ts < cutoff);
    if (stale.length === 0) return;

    await this._enqueue(async () => {
      const removed: Message[] = [];
      for (const message of stale) {
        try {
          await this._store.delete(messageKey(message.id));
          if (message.kind === "file") await this._store.delete(fileKey(message.file.stored));
          removed.push(message);
        } catch (error) {
          process.stderr.write(`fugudrop: failed to prune message ${message.id}: ${String(error)}\n`);
        }
      }
      if (removed.length === 0) return;
      const removedIds = new Set(removed.map((message) => message.id));
      this._messages = this._messages.filter((message) => !removedIds.has(message.id));
      this._emit({ type: "refresh" });
    });
  }

  async close(): Promise<void> {
    while (this._uploads.size > 0) await Promise.allSettled([...this._uploads]);
    await this._queue;
    this._listeners.clear();
    await this._store.close();
  }

  private async _saveUpload(
    input: Readable,
    rawName: string,
    rawMime: string | undefined,
    maxBytes: number,
  ): Promise<FileMeta> {
    const stored = randomUUID();
    const temporary = join(this._tempDir, `${stored}.part`);
    const size = await this._writeTemporary(input, temporary, maxBytes);
    try {
      const mime = needsTextInspection(rawMime)
        ? resolveMime(rawMime, await readHead(temporary))
        : sanitizeMime(rawMime);
      await this._store.put(fileKey(stored), createReadStream(temporary), { contentType: mime, size });
      return { name: sanitizeName(rawName), stored, size, mime };
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  private async _writeTemporary(input: Readable, path: string, maxBytes: number): Promise<number> {
    const output = createWriteStream(path, { flags: "wx" });
    let size = 0;
    let exceeded = false;
    let ended = false;

    const closeOutput = async (): Promise<void> => {
      if (!output.closed) await new Promise<void>((resolveClose) => output.once("close", resolveClose));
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
      await closeOutput();
      await unlink(path).catch(() => undefined);
      throw error;
    }

    await closeOutput();
    if (exceeded) {
      await unlink(path).catch(() => undefined);
      throw new UploadTooLargeError();
    }
    return size;
  }

  private _add(input: NewMessage): Promise<Message> {
    return this._enqueue(async () => {
      const id = this._lastId + 1;
      const ts = Date.now();
      const message: Message =
        input.kind === "text" ? { id, ts, kind: "text", text: input.text } : { id, ts, kind: "file", file: input.file };
      await this._store.put(messageKey(id), Buffer.from(JSON.stringify(message)), {
        contentType: "application/json",
      });
      this._messages.push(message);
      this._lastId = id;
      await this._writeWatermark(id).catch((error: unknown) => {
        process.stderr.write(`fugudrop: failed to persist last-id: ${String(error)}\n`);
      });
      this._emit({ type: "message", message });
      return message;
    });
  }

  private _fileKey(stored: string): string | null {
    return STORED_PATTERN.test(stored) ? fileKey(stored) : null;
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
        process.stderr.write(`fugudrop: storage listener failed: ${String(error)}\n`);
      }
    }
  }

  private async _readLastId(): Promise<string | null> {
    const object = await this._store.get(LAST_ID_KEY);
    return object ? readText(object.body) : null;
  }

  private _writeWatermark(id: number): Promise<void> {
    return this._store.put(LAST_ID_KEY, Buffer.from(`${id}\n`), { contentType: "text/plain" });
  }

  private async _cleanupTemp(): Promise<void> {
    const entries = await readdir(this._tempDir).catch(() => []);
    for (const entry of entries) await unlink(join(this._tempDir, entry)).catch(() => undefined);
  }
}
