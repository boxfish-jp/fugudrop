import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { Hono } from "hono";
import type { AppEnv } from "../http/env.js";
import { sendText } from "../http/response.js";

const PUBLIC_DIR = resolve(import.meta.dirname, "..", "..", "public");
const CLIENT_JS = resolve(import.meta.dirname, "..", "client.js");
const LIMITS_JS = resolve(import.meta.dirname, "..", "limits.js");
const LINKIFY_JS = resolve(import.meta.dirname, "..", "linkify.js");
const MIME_JS = resolve(import.meta.dirname, "..", "mime.js");
const PROTOCOL_JS = resolve(import.meta.dirname, "..", "protocol.js");
const TEXT_TRANSFER_JS = resolve(import.meta.dirname, "..", "text_transfer.js");

const INDEX_CSP =
  "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const serveFile = async (
  method: string,
  filePath: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> => {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return sendText(404, "not found");
  const headers = {
    "Content-Type": contentType,
    "Content-Length": String(info.size),
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  if (method === "HEAD") return new Response(null, { status: 200, headers });
  const stream = createReadStream(filePath);
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, { status: 200, headers });
};

export const registerStaticRoutes = (app: Hono<AppEnv>): void => {
  app.get("/", (c) =>
    serveFile(c.req.method, join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", {
      "Content-Security-Policy": INDEX_CSP,
      "Referrer-Policy": "no-referrer",
    }),
  );
  app.get("/style.css", (c) => serveFile(c.req.method, join(PUBLIC_DIR, "style.css"), "text/css; charset=utf-8"));
  app.get("/icon.svg", (c) => serveFile(c.req.method, join(PUBLIC_DIR, "icon.svg"), "image/svg+xml"));
  app.get("/manifest.webmanifest", (c) =>
    serveFile(c.req.method, join(PUBLIC_DIR, "manifest.webmanifest"), "application/manifest+json; charset=utf-8"),
  );
  app.get("/client.js", (c) => serveFile(c.req.method, CLIENT_JS, "text/javascript; charset=utf-8"));
  app.get("/limits.js", (c) => serveFile(c.req.method, LIMITS_JS, "text/javascript; charset=utf-8"));
  app.get("/linkify.js", (c) => serveFile(c.req.method, LINKIFY_JS, "text/javascript; charset=utf-8"));
  app.get("/mime.js", (c) => serveFile(c.req.method, MIME_JS, "text/javascript; charset=utf-8"));
  app.get("/protocol.js", (c) => serveFile(c.req.method, PROTOCOL_JS, "text/javascript; charset=utf-8"));
  app.get("/text_transfer.js", (c) => serveFile(c.req.method, TEXT_TRANSFER_JS, "text/javascript; charset=utf-8"));
};
