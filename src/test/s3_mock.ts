import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type StoredObject = { body: Buffer; contentType: string; lastModified?: Date };

const escapeXml = (value: string): string =>
  value.replace(/[<>&'"]/g, (character) => {
    const entities: Record<string, string> = { "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" };
    return entities[character] ?? character;
  });

const errorXml = (code: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message><RequestId>mock</RequestId></Error>`;

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const parseMockRange = (header: string, size: number): { start: number; end: number } | "invalid" | null => {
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
  const end = rawEnd.length === 0 ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isSafeInteger(end) || start > end) return "invalid";
  return { start, end };
};

export class S3Mock {
  private readonly _objects = new Map<string, StoredObject>();
  private readonly _server: Server;
  private readonly _holds = new Map<string, Promise<void>>();
  private readonly _releases = new Map<string, () => void>();
  private readonly _failedPuts = new Set<string>();
  private _pageSize = 1000;
  private _url = "";

  constructor() {
    this._server = createServer((request, response) => {
      this._handle(request, response).catch(() => {
        if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/xml" });
        response.end(errorXml("InternalError"));
      });
    });
  }

  get url(): string {
    return this._url;
  }

  get objects(): Map<string, StoredObject> {
    return this._objects;
  }

  get failedPuts(): Set<string> {
    return this._failedPuts;
  }

  set pageSize(value: number) {
    this._pageSize = value;
  }

  keys(): string[] {
    return [...this._objects.keys()].sort();
  }

  hold(key: string): void {
    const hold = new Promise<void>((resolveHold) => this._releases.set(key, resolveHold));
    this._holds.set(key, hold);
  }

  release(key: string): void {
    this._releases.get(key)?.();
    this._releases.delete(key);
    this._holds.delete(key);
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveListen) => this._server.listen(0, "127.0.0.1", resolveListen));
    const address = this._server.address();
    if (!address || typeof address === "string") throw new Error("mock S3 did not bind to a port");
    this._url = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolveClose) => {
      this._server.close(() => resolveClose());
      this._server.closeAllConnections();
    });
  }

  private async _handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://mock");
    const segments = decodeURIComponent(url.pathname).replace(/^\/+/, "").split("/");
    const bucket = segments.shift() ?? "";
    const key = segments.join("/");
    if (bucket !== "test-bucket") {
      response.writeHead(404, { "Content-Type": "application/xml" }).end(errorXml("NoSuchBucket"));
      return;
    }

    if (request.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...this._objects.keys()].filter((name) => name.startsWith(prefix)).sort();
      const token = url.searchParams.get("continuation-token");
      const requested = token === null ? 0 : Number(Buffer.from(token, "base64").toString("utf8"));
      const start = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0;
      const end = Math.min(start + this._pageSize, keys.length);
      const page = keys.slice(start, end);
      const truncated = end < keys.length;
      const nextToken = truncated ? Buffer.from(String(end)).toString("base64") : "";
      const contents = page
        .map((name) => {
          const object = this._objects.get(name);
          const lastModified = object?.lastModified ?? new Date(0);
          return `<Contents><Key>${escapeXml(name)}</Key><LastModified>${lastModified.toISOString()}</LastModified><Size>${object?.body.length ?? 0}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
        })
        .join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${this._pageSize}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`;
      response.writeHead(200, { "Content-Type": "application/xml" }).end(xml);
      return;
    }

    const object = this._objects.get(key);

    if (request.method === "PUT") {
      if (this._failedPuts.has(key)) {
        response.writeHead(500, { "Content-Type": "application/xml" }).end(errorXml("InternalError"));
        return;
      }
      const hold = this._holds.get(key);
      if (hold) await hold;
      const body = await readBody(request);
      this._objects.set(key, {
        body,
        contentType: request.headers["content-type"] ?? "application/octet-stream",
        lastModified: new Date(),
      });
      const etag = createHash("md5").update(body).digest("hex");
      response.writeHead(200, { ETag: `"${etag}"` }).end();
      return;
    }

    if (request.method === "HEAD") {
      if (!object) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, {
          "Content-Length": String(object.body.length),
          "Content-Type": object.contentType,
          "Accept-Ranges": "bytes",
        })
        .end();
      return;
    }

    if (request.method === "GET") {
      if (!object) {
        response.writeHead(404, { "Content-Type": "application/xml" }).end(errorXml("NoSuchKey"));
        return;
      }
      const rangeHeader = request.headers.range;
      if (rangeHeader !== undefined) {
        const range = parseMockRange(rangeHeader, object.body.length);
        if (range === "invalid") {
          response
            .writeHead(416, { "Content-Range": `bytes */${object.body.length}`, "Content-Type": "application/xml" })
            .end(errorXml("InvalidRange"));
          return;
        }
        if (range !== null) {
          const slice = object.body.subarray(range.start, range.end + 1);
          response
            .writeHead(206, {
              "Content-Length": String(slice.length),
              "Content-Type": object.contentType,
              "Content-Range": `bytes ${range.start}-${range.end}/${object.body.length}`,
              "Accept-Ranges": "bytes",
            })
            .end(slice);
          return;
        }
      }
      response
        .writeHead(200, {
          "Content-Length": String(object.body.length),
          "Content-Type": object.contentType,
          "Accept-Ranges": "bytes",
        })
        .end(object.body);
      return;
    }

    if (request.method === "DELETE") {
      this._objects.delete(key);
      response.writeHead(204).end();
      return;
    }

    response.writeHead(405).end();
  }
}
