import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { Hono } from "hono";
import type { Config } from "../config.js";
import type { AppEnv } from "../http/env.js";
import { parseRange } from "../http/range.js";
import { sendJson, sendText } from "../http/response.js";
import type { FileMeta, Message } from "../protocol.js";
import { Storage, UploadTooLargeError } from "../storage.js";

const INLINE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/mp4",
  "application/pdf",
  "text/plain",
]);

const encodeFilename = (name: string): string =>
  encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

const contentDisposition = (name: string, mime: string): string => {
  const kind = INLINE_MIMES.has(mime) ? "inline" : "attachment";
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeFilename(name)}`;
};

export const registerFileRoutes = (app: Hono<AppEnv>, storage: Storage, config: Config): void => {
  app.put("/api/files", async (c) => {
    const name = c.req.query("name") ?? "file";
    const contentType = c.req.header("content-type");
    const declared = Number(c.req.header("content-length"));
    if (Number.isFinite(declared) && declared > config.maxUploadBytes) {
      return sendJson(413, { error: "file too large" });
    }

    let file: FileMeta;
    try {
      file = await storage.saveUpload(c.env.incoming, name, contentType, config.maxUploadBytes);
    } catch (error) {
      if (error instanceof UploadTooLargeError) return sendJson(413, { error: "file too large" });
      process.stderr.write(`share-chat: upload failed: ${String(error)}\n`);
      return sendJson(500, { error: "upload failed" });
    }

    let message: Message;
    try {
      message = await storage.addFile(file);
    } catch (error) {
      await storage.discardFile(file.stored);
      process.stderr.write(`share-chat: upload failed: ${String(error)}\n`);
      return sendJson(500, { error: "upload failed" });
    }
    return sendJson(201, message);
  });

  app.get("/files/:stored", async (c) => {
    const stored = c.req.param("stored") ?? "";
    const file = storage.getFile(stored);
    const filePath = storage.getFilePath(stored);
    if (!file || !filePath) return sendText(404, "not found");
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) return sendText(404, "not found");

    const range = parseRange(c.req.header("range"), info.size);
    if (range === "invalid") {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${info.size}`,
          "Accept-Ranges": "bytes",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": file.mime === "text/plain" ? "text/plain; charset=utf-8" : file.mime,
      "Accept-Ranges": "bytes",
      "Content-Disposition": contentDisposition(file.name, file.mime),
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    };

    if (range === null) {
      headers["Content-Length"] = String(info.size);
      if (c.req.method === "HEAD") return new Response(null, { status: 200, headers });
      const stream = createReadStream(filePath);
      return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 200, headers });
    }

    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${info.size}`;
    headers["Content-Length"] = String(range.end - range.start + 1);
    if (c.req.method === "HEAD") return new Response(null, { status: 206, headers });
    const stream = createReadStream(filePath, { start: range.start, end: range.end });
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 206, headers });
  });
};
