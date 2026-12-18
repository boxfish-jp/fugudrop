import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { basename, join, resolve, sep } from "node:path";

export type FileMeta = {
  name: string;
  stored: string;
  size: number;
  mime: string;
};

export type Message = {
  id: number;
  ts: number;
  kind: "text" | "file";
  text?: string;
  file?: FileMeta;
};

type NewMessage = { kind: "text"; text: string } | { kind: "file"; file: FileMeta };

export class UploadTooLargeError extends Error {
  constructor() {
    super("upload too large");
    this.name = "UploadTooLargeError";
  }
}

const STORED_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sanitizeName = (raw: string): string => {
  const base = basename(raw.replaceAll("\\", "/")).replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (base.length === 0 || base === "." || base === "..") return "file";
  return base.slice(0, 200);
};

const sanitizeMime = (raw: string | undefined): string => {
  const value = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(value) ? value : "application/octet-stream";
};

const readIfExists = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
};

export class Storage {
  private readonly _messagesPath: string;
  private readonly _filesDir: string;
  private _messages: Message[] = [];
  private _lastId = 0;
  private _writeChain: Promise<void> = Promise.resolve();
  private readonly _listeners = new Set<(message: Message) => void>();

  constructor(dataDir: string) {
    this._messagesPath = join(dataDir, "messages.jsonl");
    this._filesDir = join(dataDir, "files");
  }

  async init(): Promise<void> {
    await mkdir(this._filesDir, { recursive: true });
    const raw = await readIfExists(this._messagesPath);
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue;
      try {
        const message = JSON.parse(line) as Message;
        this._messages.push(message);
        this._lastId = Math.max(this._lastId, message.id);
      } catch {
        process.stderr.write("share-chat: skipping an unreadable message line\n");
      }
    }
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

  getMessages(after?: number): Message[] {
    if (after === undefined) return this._messages.slice(-100);
    return this._messages.filter((message) => message.id > after);
  }

  getFile(stored: string): FileMeta | undefined {
    return this._messages.find((message) => message.file?.stored === stored)?.file;
  }

  getFilePath(stored: string): string | null {
    if (!STORED_PATTERN.test(stored)) return null;
    const root = resolve(this._filesDir);
    const candidate = resolve(root, stored);
    return candidate.startsWith(`${root}${sep}`) ? candidate : null;
  }

  subscribe(listener: (message: Message) => void): () => void {
    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  }

  addText(text: string): Promise<Message> {
    return this._add({ kind: "text", text });
  }

  addFile(file: FileMeta): Promise<Message> {
    return this._add({ kind: "file", file });
  }

  async saveUpload(req: IncomingMessage, rawName: string, rawMime: string | undefined, maxBytes: number): Promise<FileMeta> {
    const stored = randomUUID();
    const target = join(this._filesDir, stored);
    const partial = `${target}.part`;
    const output = createWriteStream(partial, { flags: "wx" });
    let size = 0;
    let exceeded = false;

    await new Promise<void>((resolveWrite, rejectWrite) => {
      req.on("data", (chunk: Buffer) => {
        if (exceeded) return;
        size += chunk.length;
        if (size > maxBytes) {
          exceeded = true;
          req.pause();
          output.destroy();
          resolveWrite();
          return;
        }
        if (!output.write(chunk)) {
          req.pause();
          output.once("drain", () => req.resume());
        }
      });
      req.on("end", () => {
        if (!exceeded) output.end();
      });
      req.on("error", (error) => {
        output.destroy();
        rejectWrite(error);
      });
      output.on("finish", resolveWrite);
      output.on("error", rejectWrite);
    });

    if (exceeded) {
      await new Promise<void>((resolveClose) => {
        if (output.closed) {
          resolveClose();
          return;
        }
        output.once("close", resolveClose);
      });
      await unlink(partial).catch(() => undefined);
      throw new UploadTooLargeError();
    }
    await rename(partial, target);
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
    const run = this._writeChain.then(async () => {
      const removed = this._messages.filter((message) => message.ts < cutoff);
      if (removed.length === 0) return;
      this._messages = this._messages.filter((message) => message.ts >= cutoff);
      await Promise.all(
        removed.map((message) =>
          message.file ? unlink(join(this._filesDir, message.file.stored)).catch(() => undefined) : undefined,
        ),
      );
      const body = this._messages.map((message) => JSON.stringify(message)).join("\n");
      const temporary = `${this._messagesPath}.tmp`;
      await writeFile(temporary, this._messages.length > 0 ? `${body}\n` : "", "utf8");
      await rename(temporary, this._messagesPath);
    });
    this._writeChain = run.catch(() => undefined);
    await run;
  }

  private async _add(input: NewMessage): Promise<Message> {
    const message: Message = { ...input, id: this._lastId + 1, ts: Date.now() };
    this._lastId = message.id;
    this._messages.push(message);
    await this._append(message);
    for (const listener of this._listeners) listener(message);
    return message;
  }

  private _append(message: Message): Promise<void> {
    const line = `${JSON.stringify(message)}\n`;
    const next = this._writeChain.then(() => appendFile(this._messagesPath, line, "utf8"));
    this._writeChain = next.catch(() => undefined);
    return next;
  }
}
