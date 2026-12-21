import { Readable } from "node:stream";
import { type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Config } from "../config.js";
import type { AppEnv } from "../http/env.js";
import { parseRange } from "../http/range.js";
import { sendJson, sendText } from "../http/response.js";
import { InvalidRangeError } from "../object_store.js";
import type { FileMeta, Message } from "../protocol.js";
import { ErrorSchema, MessageSchema } from "../schemas.js";
import { type Storage, UploadTooLargeError } from "../storage.js";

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

const fileHeaders = (file: FileMeta, size: number): Record<string, string> => ({
  "Content-Type": file.mime === "text/plain" ? "text/plain; charset=utf-8" : file.mime,
  "Content-Length": String(size),
  "Accept-Ranges": "bytes",
  "Content-Disposition": contentDisposition(file.name, file.mime),
  "Cache-Control": "private, max-age=3600",
  "X-Content-Type-Options": "nosniff",
});

const invalidRange = (size: number): Response =>
  new Response(null, {
    status: 416,
    headers: {
      "Content-Range": `bytes */${size}`,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    },
  });

export const registerFileRoutes = (app: OpenAPIHono<AppEnv>, storage: Storage, config: Config): void => {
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
      process.stderr.write(`fugudrop: upload failed: ${String(error)}\n`);
      return sendJson(500, { error: "upload failed" });
    }

    let message: Message;
    try {
      message = await storage.addFile(file);
    } catch (error) {
      await storage.discardFile(file.stored);
      process.stderr.write(`fugudrop: upload failed: ${String(error)}\n`);
      return sendJson(500, { error: "upload failed" });
    }
    return sendJson(201, message);
  });

  app.get("/files/:stored", async (c) => {
    const stored = c.req.param("stored") ?? "";
    const file = storage.findFile(stored);
    if (!file) return sendText(404, "not found");

    const rawRange = c.req.header("range");
    const range = rawRange?.includes(",") ? undefined : rawRange;

    if (c.req.method === "HEAD") {
      const head = await storage.headFile(stored);
      if (!head) return sendText(404, "not found");
      const parsed = range === undefined ? null : parseRange(range, head.size);
      if (parsed === "invalid") return invalidRange(head.size);
      const headers = fileHeaders(file, parsed === null ? head.size : parsed.end - parsed.start + 1);
      if (parsed !== null) headers["Content-Range"] = `bytes ${parsed.start}-${parsed.end}/${head.size}`;
      return new Response(null, { status: parsed === null ? 200 : 206, headers });
    }

    try {
      const object = await storage.getFile(stored, range);
      if (!object) return sendText(404, "not found");
      const size = object.range === undefined ? object.totalSize : object.range.end - object.range.start + 1;
      const headers = fileHeaders(file, size);
      if (object.range !== undefined) {
        headers["Content-Range"] = `bytes ${object.range.start}-${object.range.end}/${object.totalSize}`;
      }
      c.req.raw.signal.addEventListener("abort", () => object.body.destroy(), { once: true });
      return new Response(Readable.toWeb(object.body) as unknown as ReadableStream, {
        status: object.range === undefined ? 200 : 206,
        headers,
      });
    } catch (error) {
      if (error instanceof InvalidRangeError) return invalidRange(error.size);
      throw error;
    }
  });

  app.openAPIRegistry.registerPath({
    method: "put",
    path: "/api/files",
    summary: "Upload a file",
    request: {
      query: z.object({ name: z.string().optional() }),
    },
    responses: {
      201: {
        description: "The created file message",
        content: { "application/json": { schema: MessageSchema } },
      },
      413: {
        description: "File too large",
        content: { "application/json": { schema: ErrorSchema } },
      },
      500: {
        description: "Upload failed",
        content: { "application/json": { schema: ErrorSchema } },
      },
    },
  });

  app.openAPIRegistry.registerPath({
    method: "get",
    path: "/files/{stored}",
    summary: "Download a file",
    request: {
      params: z.object({ stored: z.string() }),
    },
    responses: {
      200: {
        description: "The file content",
        content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } },
      },
      206: { description: "Partial file content" },
      404: { description: "Not found" },
      416: { description: "Range not satisfiable" },
    },
  });
};
