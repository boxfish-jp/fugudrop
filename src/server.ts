import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { Storage, UploadTooLargeError, type MessageQuery } from "./storage.js";

export type Config = {
  port: number;
  host: string;
  dataDir: string;
  sharePassword: string | null;
  maxUploadBytes: number;
  retentionDays: number;
  trustProxy: boolean;
};

export type RunningServer = {
  server: Server;
  storage: Storage;
  close: () => Promise<void>;
};

const AUTH_COOKIE = "share_auth";
const AUTH_MAX_AGE = 31_536_000;
const MAX_TEXT_BYTES = 100 * 1024;
const MAX_JSON_BYTES = MAX_TEXT_BYTES + 8 * 1024;
const PUBLIC_DIR = resolve(import.meta.dirname, "..", "public");
const CLIENT_JS = resolve(import.meta.dirname, "client.js");
const PROTOCOL_JS = resolve(import.meta.dirname, "protocol.js");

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

type ByteRange = { start: number; end: number };

type BodyResult = { kind: "ok"; body: Buffer } | { kind: "too-large" } | { kind: "error" };

const numberFrom = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`invalid number: ${value}`);
  return parsed;
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const port = numberFrom(env.PORT, 8080);
  if (!Number.isInteger(port) || port > 65_535) throw new Error(`invalid PORT: ${port}`);
  const password = env.SHARE_PASSWORD ?? "";
  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    dataDir: env.DATA_DIR ?? "./data",
    sharePassword: password.length > 0 ? password : null,
    maxUploadBytes: Math.floor(numberFrom(env.MAX_UPLOAD_MB, 1024) * 1024 * 1024),
    retentionDays: numberFrom(env.RETENTION_DAYS, 0),
    trustProxy: env.TRUST_PROXY === "true" || env.TRUST_PROXY === "1",
  };
};

const passwordDigest = (password: string): Buffer => createHmac("sha256", "share-chat-password").update(password).digest();

const passwordMatches = (provided: string, expected: string): boolean =>
  timingSafeEqual(passwordDigest(provided), passwordDigest(expected));

const sessionToken = (password: string): string => createHmac("sha256", password).update("share-chat-session").digest("hex");

const constantTimeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

class LoginLimiter {
  private readonly _attempts = new Map<string, { failures: number; blockedUntil: number }>();

  retryAfter(ip: string): number {
    const state = this._attempts.get(ip);
    if (!state) return 0;
    const remaining = state.blockedUntil - Date.now();
    if (remaining > 0) return Math.ceil(remaining / 1000);
    if (state.blockedUntil > 0) this._attempts.delete(ip);
    return 0;
  }

  recordFailure(ip: string): void {
    const state = this._attempts.get(ip) ?? { failures: 0, blockedUntil: 0 };
    state.failures += 1;
    if (state.failures >= 5) {
      state.failures = 0;
      state.blockedUntil = Date.now() + 30_000;
    }
    this._attempts.set(ip, state);
    if (this._attempts.size > 1000) {
      for (const [key, value] of this._attempts) {
        if (value.blockedUntil > 0 && value.blockedUntil <= Date.now()) this._attempts.delete(key);
      }
    }
  }

  reset(ip: string): void {
    this._attempts.delete(ip);
  }
}

const parseCookies = (header: string | undefined): Map<string, string> => {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
};

const isAuthenticated = (req: IncomingMessage, config: Config): boolean => {
  if (!config.sharePassword) return true;
  const token = parseCookies(req.headers.cookie).get(AUTH_COOKIE);
  return token !== undefined && constantTimeEqual(token, sessionToken(config.sharePassword));
};

const clientAddress = (req: IncomingMessage, config: Config): string => {
  if (!config.trustProxy) return req.socket.remoteAddress ?? "unknown";
  const forwarded = req.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const rightmost = value?.split(",").at(-1)?.trim();
  return rightmost && rightmost.length > 0 ? rightmost : req.socket.remoteAddress ?? "unknown";
};

const isSecureRequest = (req: IncomingMessage, config: Config): boolean => {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (!config.trustProxy) return false;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (proto ?? "").split(",")[0]?.trim().toLowerCase() === "https";
};

const cookieAttributes = (req: IncomingMessage, maxAge: number, config: Config): string =>
  `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isSecureRequest(req, config) ? "; Secure" : ""}`;

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
};

const sendText = (res: ServerResponse, status: number, text: string): void => {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
};

const sendError = (res: ServerResponse, status: number, error: string): void => {
  sendJson(res, status, { error });
};

const readBody = (req: IncomingMessage, limit: number): Promise<BodyResult> =>
  new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (result: BodyResult): void => {
      if (settled) return;
      settled = true;
      resolveBody(result);
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        req.pause();
        settle({ kind: "too-large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => settle({ kind: "ok", body: Buffer.concat(chunks) }));
    req.on("error", () => settle({ kind: "error" }));
  });

const parseJson = (body: Buffer): { ok: true; value: unknown } | { ok: false } => {
  try {
    return { ok: true, value: JSON.parse(body.toString("utf8")) };
  } catch {
    return { ok: false };
  }
};

const parseRange = (header: string | undefined, size: number): ByteRange | "invalid" | null => {
  if (header === undefined) return null;
  if (header.includes(",")) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart.length === 0 && rawEnd.length === 0) return "invalid";
  if (rawStart.length === 0) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return "invalid";
  const requestedEnd = rawEnd.length === 0 ? size - 1 : Number(rawEnd);
  if (!Number.isSafeInteger(requestedEnd) || start > requestedEnd) return "invalid";
  return { start, end: Math.min(requestedEnd, size - 1) };
};

const encodeFilename = (name: string): string =>
  encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

const contentDisposition = (name: string, mime: string): string => {
  const kind = INLINE_MIMES.has(mime) ? "inline" : "attachment";
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeFilename(name)}`;
};

const sendStatic = async (
  res: ServerResponse,
  filePath: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
): Promise<void> => {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) {
    sendText(res, 404, "not found");
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": info.size,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  if (headOnly) {
    res.end();
    return;
  }
  const stream = createReadStream(filePath);
  pipeline(stream, res, () => undefined);
};

const serveStoredFile = async (req: IncomingMessage, res: ServerResponse, storage: Storage, stored: string): Promise<void> => {
  const file = storage.getFile(stored);
  const filePath = storage.getFilePath(stored);
  if (!file || !filePath) {
    sendText(res, 404, "not found");
    return;
  }
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) {
    sendText(res, 404, "not found");
    return;
  }
  const range = parseRange(req.headers.range, info.size);
  if (range === "invalid") {
    res.writeHead(416, {
      "Content-Range": `bytes */${info.size}`,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return;
  }
  const headers: Record<string, string | number> = {
    "Content-Type": file.mime === "text/plain" ? "text/plain; charset=utf-8" : file.mime,
    "Accept-Ranges": "bytes",
    "Content-Disposition": contentDisposition(file.name, file.mime),
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  };
  if (range === null) {
    res.writeHead(200, { ...headers, "Content-Length": info.size });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(filePath);
    pipeline(stream, res, () => undefined);
    return;
  }
  res.writeHead(206, {
    ...headers,
    "Content-Range": `bytes ${range.start}-${range.end}/${info.size}`,
    "Content-Length": range.end - range.start + 1,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = createReadStream(filePath, { start: range.start, end: range.end });
  pipeline(stream, res, () => undefined);
};

const handleLogin = async (req: IncomingMessage, res: ServerResponse, config: Config, limiter: LoginLimiter): Promise<void> => {
  if (!config.sharePassword) {
    sendJson(res, 200, { ok: true });
    return;
  }
  const ip = clientAddress(req, config);
  const retryAfter = limiter.retryAfter(ip);
  if (retryAfter > 0) {
    req.resume();
    res.setHeader("Retry-After", String(retryAfter));
    sendError(res, 429, "too many attempts");
    return;
  }
  const result = await readBody(req, 4096);
  if (result.kind === "too-large") {
    req.resume();
    sendError(res, 413, "too large");
    return;
  }
  if (result.kind === "error") {
    sendError(res, 400, "bad request");
    return;
  }
  const parsed = parseJson(result.body);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
    sendError(res, 400, "invalid json");
    return;
  }
  const password = (parsed.value as { password?: unknown }).password;
  if (typeof password !== "string" || !passwordMatches(password, config.sharePassword)) {
    limiter.recordFailure(ip);
    sendError(res, 401, "invalid password");
    return;
  }
  limiter.reset(ip);
  res.setHeader("Set-Cookie", `${AUTH_COOKIE}=${sessionToken(config.sharePassword)}; ${cookieAttributes(req, AUTH_MAX_AGE, config)}`);
  sendJson(res, 200, { ok: true });
};

const handleLogout = (req: IncomingMessage, res: ServerResponse, config: Config): void => {
  res.setHeader("Set-Cookie", `${AUTH_COOKIE}=; ${cookieAttributes(req, 0, config)}`);
  sendJson(res, 200, { ok: true });
};

const handleTextPost = async (req: IncomingMessage, res: ServerResponse, storage: Storage): Promise<void> => {
  const result = await readBody(req, MAX_JSON_BYTES);
  if (result.kind === "too-large") {
    req.resume();
    sendError(res, 413, "too large");
    return;
  }
  if (result.kind === "error") {
    sendError(res, 400, "bad request");
    return;
  }
  const parsed = parseJson(result.body);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null) {
    sendError(res, 400, "invalid json");
    return;
  }
  const text = (parsed.value as { text?: unknown }).text;
  if (typeof text !== "string" || text.trim().length === 0) {
    sendError(res, 400, "text required");
    return;
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    sendError(res, 413, "text too large");
    return;
  }
  const message = await storage.addText(text);
  sendJson(res, 201, message);
};

const handleFilePut = async (req: IncomingMessage, res: ServerResponse, storage: Storage, config: Config, url: URL): Promise<void> => {
  const name = url.searchParams.get("name") ?? "file";
  const contentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > config.maxUploadBytes) {
    req.resume();
    sendError(res, 413, "file too large");
    return;
  }
  try {
    const file = await storage.saveUpload(req, name, contentType, config.maxUploadBytes);
    try {
      const message = await storage.addFile(file);
      sendJson(res, 201, message);
    } catch (error) {
      await storage.discardFile(file.stored);
      throw error;
    }
  } catch (error) {
    if (error instanceof UploadTooLargeError) {
      req.resume();
      sendError(res, 413, "file too large");
      return;
    }
    process.stderr.write(`share-chat: upload failed: ${String(error)}\n`);
    if (!res.writableEnded && !res.destroyed) sendError(res, 500, "upload failed");
  }
};

const handleEvents = (req: IncomingMessage, res: ServerResponse, storage: Storage): void => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
  });
  res.write("retry: 3000\n\n");
  const unsubscribe = storage.subscribe((event) => {
    if (res.writableEnded) return;
    if (event.type === "message") {
      res.write(`id: ${event.message.id}\ndata: ${JSON.stringify(event.message)}\n\n`);
    } else {
      res.write("event: refresh\ndata: {}\n\n");
    }
  });
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, 15_000);
  keepAlive.unref();
  const cleanup = (): void => {
    clearInterval(keepAlive);
    unsubscribe();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
};

const handleRequest = async (
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  storage: Storage,
  limiter: LoginLimiter,
): Promise<void> => {
  const method = req.method ?? "GET";
  const isGet = method === "GET" || method === "HEAD";
  const headOnly = method === "HEAD";
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  if (isGet && pathname === "/") {
    await sendStatic(res, join(PUBLIC_DIR, "index.html"), "text/html; charset=utf-8", {
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
    }, headOnly);
    return;
  }
  if (isGet && pathname === "/style.css") {
    await sendStatic(res, join(PUBLIC_DIR, "style.css"), "text/css; charset=utf-8", {}, headOnly);
    return;
  }
  if (isGet && pathname === "/icon.svg") {
    await sendStatic(res, join(PUBLIC_DIR, "icon.svg"), "image/svg+xml", {}, headOnly);
    return;
  }
  if (isGet && pathname === "/manifest.webmanifest") {
    await sendStatic(res, join(PUBLIC_DIR, "manifest.webmanifest"), "application/manifest+json; charset=utf-8", {}, headOnly);
    return;
  }
  if (isGet && pathname === "/client.js") {
    await sendStatic(res, CLIENT_JS, "text/javascript; charset=utf-8", {}, headOnly);
    return;
  }
  if (isGet && pathname === "/protocol.js") {
    await sendStatic(res, PROTOCOL_JS, "text/javascript; charset=utf-8", {}, headOnly);
    return;
  }
  if (method === "POST" && pathname === "/api/login") {
    await handleLogin(req, res, config, limiter);
    return;
  }
  if (method === "POST" && pathname === "/api/logout") {
    handleLogout(req, res, config);
    return;
  }
  if ((pathname.startsWith("/api/") || pathname.startsWith("/files/")) && !isAuthenticated(req, config)) {
    req.resume();
    sendError(res, 401, "unauthorized");
    return;
  }
  if (method === "GET" && pathname === "/api/messages") {
    const afterRaw = url.searchParams.get("after");
    const beforeRaw = url.searchParams.get("before");
    if (afterRaw !== null && beforeRaw !== null) {
      sendError(res, 400, "after and before are exclusive");
      return;
    }
    let after: number | undefined;
    if (afterRaw !== null) {
      if (!/^\d+$/.test(afterRaw)) {
        sendError(res, 400, "invalid after");
        return;
      }
      after = Number(afterRaw);
    }
    let before: number | undefined;
    if (beforeRaw !== null) {
      if (!/^\d+$/.test(beforeRaw)) {
        sendError(res, 400, "invalid before");
        return;
      }
      before = Number(beforeRaw);
    }
    const query: MessageQuery = after !== undefined ? { after } : before !== undefined ? { before } : {};
    const page = storage.getMessagePage(query);
    sendJson(res, 200, { messages: page.messages, lastId: storage.getLastId(), hasMore: page.hasMore });
    return;
  }
  if (method === "POST" && pathname === "/api/messages") {
    await handleTextPost(req, res, storage);
    return;
  }
  if (method === "PUT" && pathname === "/api/files") {
    await handleFilePut(req, res, storage, config, url);
    return;
  }
  if (method === "GET" && pathname === "/api/events") {
    handleEvents(req, res, storage);
    return;
  }
  const fileMatch = /^\/files\/([^/]+)$/.exec(pathname);
  if (isGet && fileMatch) {
    let stored = "";
    try {
      stored = decodeURIComponent(fileMatch[1] ?? "");
    } catch {
      stored = "";
    }
    await serveStoredFile(req, res, storage, stored);
    return;
  }
  sendText(res, 404, "not found");
};

export const startChatServer = async (config: Config): Promise<RunningServer> => {
  const logRetentionFailure = (error: unknown): void => {
    process.stderr.write(`share-chat: retention failed: ${String(error)}\n`);
  };
  const storage = new Storage(config.dataDir);
  await storage.init();
  if (config.retentionDays > 0) await storage.prune(config.retentionDays).catch(logRetentionFailure);

  const limiter = new LoginLimiter();
  const server = createServer((req, res) => {
    handleRequest(req, res, config, storage, limiter).catch(() => {
      if (!res.headersSent) sendError(res, 500, "internal error");
      else res.destroy();
    });
  });
  const retentionTimer =
    config.retentionDays > 0
      ? setInterval(() => {
          storage.prune(config.retentionDays).catch(logRetentionFailure);
        }, 3_600_000)
      : null;
  retentionTimer?.unref();

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => rejectListen(error);
    server.once("error", onError);
    server.listen(config.port, config.host, () => {
      server.off("error", onError);
      resolveListen();
    });
  });

  const close = async (): Promise<void> => {
    if (retentionTimer) clearInterval(retentionTimer);
    const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server.closeAllConnections();
    await closed;
    await storage.close();
  };

  return { server, storage, close };
};

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const config = readConfig();
  const running = await startChatServer(config);
  process.stdout.write(`share-chat listening on http://${config.host}:${config.port}\n`);
  const shutdown = (): void => {
    running.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
