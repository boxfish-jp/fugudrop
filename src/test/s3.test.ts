import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vitest";
import type { Config } from "../config.js";
import type { FileMeta, Message } from "../protocol.js";
import { startChatServer, type RunningServer } from "../server.js";

type StoredObject = { body: Buffer; contentType: string; lastModified?: Date };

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

class S3Mock {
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

const baseUrlOf = (server: Server): string => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  return `http://127.0.0.1:${address.port}`;
};

const configFor = (dataDir: string, mock: S3Mock, overrides: Partial<Config> = {}): Config => ({
  port: 0,
  host: "127.0.0.1",
  dataDir,
  sharePassword: null,
  apiToken: null,
  maxUploadBytes: 1024 * 1024,
  retentionDays: 0,
  trustProxy: false,
  s3: {
    endpoint: mock.url,
    region: "us-east-1",
    bucket: "test-bucket",
    prefix: "share-chat/",
    accessKeyId: "test",
    secretAccessKey: "test",
    forcePathStyle: true,
  },
  ...overrides,
});

const postText = async (baseUrl: string, text: string): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

const uploadFile = async (baseUrl: string, name: string, body: Uint8Array): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/files?name=${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: body as unknown as BodyInit,
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

const fileOf = (message: Message): FileMeta => {
  if (message.kind !== "file") throw new Error("expected a file message");
  return message.file;
};

const startWithMock = async (dataDir: string, mock: S3Mock, overrides: Partial<Config> = {}): Promise<RunningServer> =>
  startChatServer(configFor(dataDir, mock, overrides));

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error("timed out waiting for condition");
};

test("テキストをS3に保存してGETで取得できる", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const posted = await postText(baseUrlOf(running.server), "hello");
  assert.equal(posted.id, 1);
  assert.equal(mock.keys().includes("share-chat/messages/000000000001.json"), true);
  assert.equal(mock.objects.get("share-chat/last-id")?.body.toString(), "1\n");

  const response = await fetch(`${baseUrlOf(running.server)}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.equal(data.messages.length, 1);
  assert.equal(data.lastId, 1);
});

test("S3のファイルをRangeで取得できる", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const baseUrl = baseUrlOf(running.server);
  const payload = Buffer.from("0123456789abcdef");
  const message = await uploadFile(baseUrl, "photo.png", payload);
  const file = fileOf(message);
  assert.equal(mock.keys().includes(`share-chat/files/${file.stored}`), true);

  const whole = await fetch(`${baseUrl}/files/${file.stored}`);
  assert.equal(whole.status, 200);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), payload);

  const ranged = await fetch(`${baseUrl}/files/${file.stored}`, { headers: { Range: "bytes=2-5" } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 2-5/${payload.length}`);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), payload.subarray(2, 6));

  const suffix = await fetch(`${baseUrl}/files/${file.stored}`, { headers: { Range: "bytes=-4" } });
  assert.equal(suffix.status, 206);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(payload.length - 4));

  const multiple = await fetch(`${baseUrl}/files/${file.stored}`, { headers: { Range: "bytes=0-1,3-4" } });
  assert.equal(multiple.status, 200);
  assert.deepEqual(Buffer.from(await multiple.arrayBuffer()), payload);

  const head = await fetch(`${baseUrl}/files/${file.stored}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(payload.length));

  const headRange = await fetch(`${baseUrl}/files/${file.stored}`, {
    method: "HEAD",
    headers: { Range: "bytes=2-5" },
  });
  assert.equal(headRange.status, 206);
  assert.equal(headRange.headers.get("content-range"), `bytes 2-5/${payload.length}`);

  const invalid = await fetch(`${baseUrl}/files/${file.stored}`, { headers: { Range: "bytes=999-1000" } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), `bytes */${payload.length}`);
});

test("S3モードでも再起動相当で履歴とlastIdを復元する", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  onTestFinished(async () => {
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const first = await startWithMock(dataDir, mock);
  const firstUrl = baseUrlOf(first.server);
  const posted = await postText(firstUrl, "persisted");
  const uploaded = await uploadFile(firstUrl, "persist.bin", Buffer.from("keep"));
  await first.close();

  const second = await startWithMock(dataDir, mock);
  try {
    const response = await fetch(`${baseUrlOf(second.server)}/api/messages`);
    const data = (await response.json()) as { messages: Message[]; lastId: number };
    assert.equal(data.messages.length, 2);
    assert.equal(data.lastId, uploaded.id);
    assert.equal(data.lastId, posted.id + 1);

    const file = fileOf(uploaded);
    const fileResponse = await fetch(`${baseUrlOf(second.server)}/files/${file.stored}`);
    assert.equal(fileResponse.status, 200);
    assert.equal(await fileResponse.text(), "keep");
  } finally {
    await second.close();
  }
});

test("prune後もS3モードでidを再利用しない", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  onTestFinished(async () => {
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const old: Message = { id: 7, ts: Date.now() - 10 * 86_400_000, kind: "text", text: "old" };
  mock.objects.set("share-chat/messages/000000000007.json", {
    body: Buffer.from(JSON.stringify(old)),
    contentType: "application/json",
  });

  const first = await startWithMock(dataDir, mock);
  await first.storage.prune(1);
  assert.equal(mock.objects.has("share-chat/messages/000000000007.json"), false);
  assert.equal((await first.storage.addText("after prune")).id, 8);
  await first.close();

  const second = await startWithMock(dataDir, mock);
  try {
    assert.equal((await second.storage.addText("after restart")).id, 9);
  } finally {
    await second.close();
  }
});

test("壊れたメッセージオブジェクトをスキップする", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const valid: Message = { id: 3, ts: Date.now(), kind: "text", text: "valid" };
  mock.objects.set("share-chat/messages/000000000003.json", {
    body: Buffer.from(JSON.stringify(valid)),
    contentType: "application/json",
  });
  mock.objects.set("share-chat/messages/000000000005.json", {
    body: Buffer.from("not json"),
    contentType: "application/json",
  });

  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const response = await fetch(`${baseUrlOf(running.server)}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [3],
  );
  assert.equal(data.lastId, 3);
});

test("参照されない古いファイルだけを起動時に削除する", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const stored = randomUUID();
  mock.objects.set("share-chat/files/orphan", { body: Buffer.from("orphan"), contentType: "text/plain" });
  mock.objects.set("share-chat/files/new-orphan", {
    body: Buffer.from("new"),
    contentType: "text/plain",
    lastModified: new Date(),
  });
  mock.objects.set(`share-chat/files/${stored}`, { body: Buffer.from("keep"), contentType: "text/plain" });
  const message: Message = {
    id: 1,
    ts: Date.now(),
    kind: "file",
    file: { name: "keep.txt", stored, size: 4, mime: "text/plain" },
  };
  mock.objects.set("share-chat/messages/000000000001.json", {
    body: Buffer.from(JSON.stringify(message)),
    contentType: "application/json",
  });

  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  assert.equal(mock.objects.has("share-chat/files/orphan"), false);
  assert.equal(mock.objects.has("share-chat/files/new-orphan"), true);
  assert.equal(mock.objects.has(`share-chat/files/${stored}`), true);
  const response = await fetch(`${baseUrlOf(running.server)}/files/${stored}`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "keep");
});

test("S3モードでも上限超過と中断で一時ファイルを残さない", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const running = await startWithMock(dataDir, mock, { maxUploadBytes: 64 * 1024 });
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });
  const baseUrl = baseUrlOf(running.server);

  const tooLarge = await fetch(`${baseUrl}/api/files?name=big.bin`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(128 * 1024) as unknown as BodyInit,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(
    mock.keys().some((key) => key.startsWith("share-chat/files/")),
    false,
  );
  assert.deepEqual(await readdir(join(dataDir, "tmp")), []);

  const request = httpRequest(`${baseUrl}/api/files?name=partial.bin`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
  });
  request.on("error", () => undefined);
  request.write(Buffer.alloc(32 * 1024, 1));
  await waitFor(async () => (await readdir(join(dataDir, "tmp"))).length > 0);
  request.destroy();
  await waitFor(async () => (await readdir(join(dataDir, "tmp"))).length === 0);
  assert.equal(
    mock.keys().some((key) => key.startsWith("share-chat/files/")),
    false,
  );
});

test("ListObjectsV2のページングを越えて履歴を読む", async () => {
  const mock = new S3Mock();
  await mock.start();
  mock.pageSize = 2;
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  for (let id = 1; id <= 5; id += 1) {
    const message: Message = { id, ts: Date.now(), kind: "text", text: `message ${id}` };
    mock.objects.set(`share-chat/messages/${String(id).padStart(12, "0")}.json`, {
      body: Buffer.from(JSON.stringify(message)),
      contentType: "application/json",
    });
  }
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const response = await fetch(`${baseUrlOf(running.server)}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(data.lastId, 5);
});

test("S3にファイル本体がない場合は404を返し削除も失敗しない", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const stored = randomUUID();
  const message: Message = {
    id: 1,
    ts: Date.now(),
    kind: "file",
    file: { name: "missing.txt", stored, size: 1, mime: "text/plain" },
  };
  mock.objects.set("share-chat/messages/000000000001.json", {
    body: Buffer.from(JSON.stringify(message)),
    contentType: "application/json",
  });
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  const baseUrl = baseUrlOf(running.server);
  assert.equal((await fetch(`${baseUrl}/files/${stored}`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/files/${stored}`, { method: "HEAD" })).status, 404);
  await running.storage.discardFile(stored);
});

test("S3へのメッセージ保存に失敗したらメモリに残さない", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  mock.failedPuts.add("share-chat/messages/000000000001.json");
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  await assert.rejects(running.storage.addText("fails"));
  assert.equal(running.storage.getLastId(), 0);
  assert.equal(running.storage.getMessagePage().messages.length, 0);

  mock.failedPuts.delete("share-chat/messages/000000000001.json");
  assert.equal((await running.storage.addText("next")).id, 1);
});

test("lastIdはメッセージの配信準備ができてから進む", async () => {
  const mock = new S3Mock();
  await mock.start();
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-s3-"));
  const running = await startWithMock(dataDir, mock);
  onTestFinished(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
    await mock.stop();
  });

  mock.hold("share-chat/last-id");
  const adding = running.storage.addText("hello");
  await waitFor(async () => mock.objects.has("share-chat/messages/000000000001.json"));
  await waitFor(async () => running.storage.getLastId() === 1);
  assert.deepEqual(
    running.storage.getMessagePage().messages.map((message) => message.id),
    [1],
  );

  mock.release("share-chat/last-id");
  assert.equal((await adding).id, 1);
  await waitFor(async () => mock.objects.has("share-chat/last-id"));
  assert.equal(mock.objects.get("share-chat/last-id")?.body.toString(), "1\n");
});
