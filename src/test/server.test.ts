import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { onTestFinished, test } from "vitest";
import { type Config, readConfig } from "../config.js";
import { MAX_JSON_BYTES, MAX_PAGE_BYTES, MAX_TEXT_BYTES } from "../limits.js";
import { S3ObjectStore, type S3Options } from "../object_store.js";
import type { FileMeta, Message } from "../protocol.js";
import { asMessage } from "../schemas.js";
import { startChatServer } from "../server.js";
import { Storage } from "../storage.js";
import { S3Mock } from "./s3_mock.js";

type TestApp = {
  baseUrl: string;
  dataDir: string;
  storage: Storage;
  s3: S3Mock;
};

const baseUrlOf = (server: Server): string => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  return `http://127.0.0.1:${address.port}`;
};

const s3Options = (endpoint: string): S3Options => ({
  endpoint,
  region: "us-east-1",
  bucket: "test-bucket",
  prefix: "",
  accessKeyId: "test",
  secretAccessKey: "test",
  forcePathStyle: true,
});

const testConfig = (dataDir: string, endpoint: string, overrides: Partial<Config> = {}): Config => ({
  port: 0,
  host: "127.0.0.1",
  dataDir,
  maxUploadBytes: 1024 * 1024,
  retentionDays: 0,
  s3: s3Options(endpoint),
  ...overrides,
});

const startMock = async (): Promise<S3Mock> => {
  const s3 = new S3Mock();
  await s3.start();
  return s3;
};

const createStorage = (s3: S3Mock, dataDir: string): Storage =>
  new Storage(new S3ObjectStore(s3Options(s3.url)), join(dataDir, "tmp"));

const messageKey = (id: number): string => `messages/${String(id).padStart(12, "0")}.json`;

const putObject = (s3: S3Mock, key: string, body: string | Buffer, lastModified?: Date): void => {
  s3.objects.set(key, {
    body: Buffer.from(body),
    contentType: "application/octet-stream",
    ...(lastModified === undefined ? {} : { lastModified }),
  });
};

const writeMessageObject = (s3: S3Mock, message: Message): void =>
  putObject(s3, messageKey(message.id), JSON.stringify(message));

const readMessageObjects = (s3: S3Mock): Message[] =>
  [...s3.objects.entries()]
    .filter(([key]) => key.startsWith("messages/"))
    .map(([, value]) => JSON.parse(value.body.toString("utf8")) as Message)
    .sort((left, right) => left.id - right.id);

const startAt = async (dataDir: string, overrides: Partial<Config> = {}, mock?: S3Mock): Promise<TestApp> => {
  const s3 = mock ?? (await startMock());
  const running = await startChatServer(testConfig(dataDir, s3.url, overrides));
  onTestFinished(async () => {
    await running.close();
    if (!mock) await s3.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { baseUrl: baseUrlOf(running.server), dataDir, storage: running.storage, s3 };
};

const startApp = async (overrides: Partial<Config> = {}): Promise<TestApp> =>
  startAt(await mkdtemp(join(tmpdir(), "fugudrop-")), overrides);

const textOf = (message: Message): string => {
  if (message.kind !== "text") throw new Error("expected a text message");
  return message.text;
};

const fileOf = (message: Message): FileMeta => {
  if (message.kind !== "file") throw new Error("expected a file message");
  return message.file;
};

const postText = async (baseUrl: string, text: string): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

const uploadFile = async (baseUrl: string, name: string, body: Uint8Array, mime?: string): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/files?name=${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: mime === undefined ? {} : { "Content-Type": mime },
    body: body as unknown as BodyInit,
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

const waitFor = async (check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for condition");
};

const readChunk = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> =>
  new Promise((resolveRead, rejectRead) => {
    const timer = setTimeout(() => rejectRead(new Error("timed out waiting for SSE")), timeoutMs);
    reader.read().then(
      (result) => {
        clearTimeout(timer);
        resolveRead(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        rejectRead(error);
      },
    );
  });

test("テキストを投稿するとGETで取得できる", async () => {
  const app = await startApp();
  const posted = await postText(app.baseUrl, "hello");
  assert.equal(posted.kind, "text");
  assert.equal(textOf(posted), "hello");

  const response = await fetch(`${app.baseUrl}/api/messages`);
  assert.equal(response.status, 200);
  const data = (await response.json()) as { messages: Message[]; lastId: number; hasMore: boolean };
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0] && textOf(data.messages[0]), "hello");
  assert.equal(data.lastId, posted.id);
  assert.equal(data.hasMore, false);
});

test("200KiBのテキストを投稿してGETで読み戻せる", async () => {
  const app = await startApp();
  const text = "a".repeat(200 * 1024);
  const posted = await postText(app.baseUrl, text);
  assert.equal(textOf(posted), text);

  const response = await fetch(`${app.baseUrl}/api/messages?after=0`);
  assert.equal(response.status, 200);
  const data = (await response.json()) as { messages: Message[] };
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0] && textOf(data.messages[0]), text);
});

test("テキスト上限ちょうどは投稿でき1バイト超過は413になる", async () => {
  const app = await startApp();
  const atLimit = await postText(app.baseUrl, "a".repeat(MAX_TEXT_BYTES));
  assert.equal(Buffer.byteLength(textOf(atLimit), "utf8"), MAX_TEXT_BYTES);

  const response = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "a".repeat(MAX_TEXT_BYTES + 1) }),
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "text too large" });
});

test("JSONエスケープで膨らむ制御文字でもテキスト上限内なら投稿できる", async () => {
  const app = await startApp();
  const text = "\u0001".repeat(MAX_TEXT_BYTES);
  const response = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  assert.equal(response.status, 201);
  assert.equal(textOf((await response.json()) as Message), text);
});

test("2MiBの境界をまたぐマルチバイト文字は413になる", async () => {
  const app = await startApp();
  const fits = `${"a".repeat(MAX_TEXT_BYTES - 3)}あ`;
  assert.equal(Buffer.byteLength(fits, "utf8"), MAX_TEXT_BYTES);
  await postText(app.baseUrl, fits);

  const over = `${"a".repeat(MAX_TEXT_BYTES - 1)}あ`;
  const response = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: over }),
  });
  assert.equal(response.status, 413);
});

test("JSON本文が上限を超えるとbodyLimitで413を返す", async () => {
  const app = await startApp();
  const response = await fetch(`${app.baseUrl}/api/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "ok", padding: "a".repeat(MAX_JSON_BYTES) }),
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "text too large" });
});

test("afterを指定すると指定IDより新しいメッセージだけを返す", async () => {
  const app = await startApp();
  const first = await postText(app.baseUrl, "first");
  const second = await postText(app.baseUrl, "second");

  const response = await fetch(`${app.baseUrl}/api/messages?after=${first.id}`);
  assert.equal(response.status, 200);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [second.id],
  );

  assert.equal((await fetch(`${app.baseUrl}/api/messages?after=abc`)).status, 400);
  assert.equal((await fetch(`${app.baseUrl}/api/messages?after=1&before=2`)).status, 400);
});

// H2 の fd リークは再現が不安定なため自動テストしない（Readable.toWeb の cancel で read stream を破棄する）。
test("ファイルをアップロードすると内容を取得できRangeで206を返す", async () => {
  const app = await startApp();
  const payload = Buffer.from("0123456789abcdef");
  const message = await uploadFile(app.baseUrl, "photo.png", payload, "image/png");
  const file = fileOf(message);
  assert.equal(file.name, "photo.png");
  assert.equal(file.size, payload.length);
  assert.equal(file.mime, "image/png");

  const whole = await fetch(`${app.baseUrl}/files/${file.stored}`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.match(whole.headers.get("content-disposition") ?? "", /^inline;/);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), payload);

  const ranged = await fetch(`${app.baseUrl}/files/${file.stored}`, {
    headers: { Range: "bytes=2-5" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 2-5/${payload.length}`);
  assert.equal(ranged.headers.get("accept-ranges"), "bytes");
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), payload.subarray(2, 6));

  const suffix = await fetch(`${app.baseUrl}/files/${file.stored}`, {
    headers: { Range: "bytes=-4" },
  });
  assert.equal(suffix.status, 206);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(payload.length - 4));

  const multiple = await fetch(`${app.baseUrl}/files/${file.stored}`, {
    headers: { Range: "bytes=0-1,3-4" },
  });
  assert.equal(multiple.status, 200);
  assert.deepEqual(Buffer.from(await multiple.arrayBuffer()), payload);

  const head = await fetch(`${app.baseUrl}/files/${file.stored}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(payload.length));
  assert.equal(await head.text(), "");

  const pageHead = await fetch(`${app.baseUrl}/`, { method: "HEAD" });
  assert.equal(pageHead.status, 200);
  assert.match(pageHead.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(await pageHead.text(), "");
});

test("動画とテキストはinlineで返しHTMLはソースとして返す", async () => {
  const app = await startApp();
  const mov = fileOf(await uploadFile(app.baseUrl, "clip.mov", Buffer.from("movie"), "video/quicktime"));
  const movResponse = await fetch(`${app.baseUrl}/files/${mov.stored}`);
  assert.equal(movResponse.headers.get("content-type"), "video/quicktime");
  assert.match(movResponse.headers.get("content-disposition") ?? "", /^inline;/);
  assert.equal(movResponse.headers.get("x-content-type-options"), "nosniff");

  const markdown = fileOf(await uploadFile(app.baseUrl, "note.md", Buffer.from("# title"), "text/markdown"));
  const markdownResponse = await fetch(`${app.baseUrl}/files/${markdown.stored}`);
  assert.equal(markdownResponse.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(markdownResponse.headers.get("content-disposition") ?? "", /^inline;/);

  const htmlBody = "<script>alert(1)</script>";
  const html = fileOf(await uploadFile(app.baseUrl, "page.html", Buffer.from(htmlBody), "text/html"));
  const htmlResponse = await fetch(`${app.baseUrl}/files/${html.stored}`);
  assert.equal(htmlResponse.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(htmlResponse.headers.get("content-disposition") ?? "", /^inline;/);
  assert.equal(await htmlResponse.text(), htmlBody);
});

test("宣言MIMEが無いかoctet-streamならUTF-8のテキストをtext/plainにしバイナリはoctet-streamのままにする", async () => {
  const app = await startApp();
  const text = fileOf(await uploadFile(app.baseUrl, "memo.md", Buffer.from("# title\n")));
  assert.equal(text.mime, "text/plain");
  const textResponse = await fetch(`${app.baseUrl}/files/${text.stored}`);
  assert.equal(textResponse.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(textResponse.headers.get("content-disposition") ?? "", /^inline;/);

  const unknown = fileOf(await uploadFile(app.baseUrl, "memo", Buffer.from("plain"), "application/octet-stream"));
  assert.equal(unknown.mime, "text/plain");

  const binary = fileOf(await uploadFile(app.baseUrl, "data.bin", Buffer.from([0x00, 0x01, 0x02])));
  assert.equal(binary.mime, "application/octet-stream");
  const binaryResponse = await fetch(`${app.baseUrl}/files/${binary.stored}`);
  assert.equal(binaryResponse.headers.get("content-type"), "application/octet-stream");
  assert.match(binaryResponse.headers.get("content-disposition") ?? "", /^attachment;/);

  const declared = fileOf(await uploadFile(app.baseUrl, "archive", Buffer.from("text"), "application/zip"));
  assert.equal(declared.mime, "application/zip");
  const declaredResponse = await fetch(`${app.baseUrl}/files/${declared.stored}`);
  assert.match(declaredResponse.headers.get("content-disposition") ?? "", /^attachment;/);
});

test("UTF-8でないテキストはoctet-streamとして保存しattachmentで返す", async () => {
  const app = await startApp();
  const cp932 = Buffer.from([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
  const message = fileOf(await uploadFile(app.baseUrl, "legacy.txt", cp932, "text/plain"));
  assert.equal(message.mime, "application/octet-stream");

  const response = await fetch(`${app.baseUrl}/files/${message.stored}`);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.match(response.headers.get("content-disposition") ?? "", /^attachment;/);
});

test("サイズ上限を超えたアップロードは413で残骸を残さない", async () => {
  const app = await startApp({ maxUploadBytes: 8 });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32));
      controller.close();
    },
  });
  const response = await fetch(`${app.baseUrl}/api/files?name=big.bin`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body,
    duplex: "half",
  } as RequestInit & { duplex: "half" });
  assert.equal(response.status, 413);

  assert.equal(
    app.s3.keys().some((key) => key.startsWith("files/")),
    false,
  );
  assert.deepEqual(await readdir(join(app.dataDir, "tmp")), []);
  const listed = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await listed.json()) as { messages: Message[] };
  assert.equal(data.messages.length, 0);
});

test("ファイル名にパスやbidi制御文字が含まれてもdata/filesの外に出ない", async () => {
  const app = await startApp();
  const message = await uploadFile(app.baseUrl, "../../etc/pass\u202Ewd.txt", Buffer.from("secret"), "text/plain");
  const file = fileOf(message);
  assert.equal(file.name.includes("/"), false);
  assert.equal(file.name.includes("\u202E"), false);
  assert.equal(file.stored.includes("/"), false);
  assert.equal(app.s3.objects.has(`files/${file.stored}`), true);
  assert.equal(
    app.s3.keys().some((key) => key.includes("etc") || key.includes("..")),
    false,
  );

  const longMessage = await uploadFile(app.baseUrl, `${"😀".repeat(250)}.txt`, Buffer.from("x"), "text/plain");
  const longFile = fileOf(longMessage);
  assert.equal(Array.from(longFile.name).length, 200);
  assert.equal(longFile.name.includes("\uFFFD"), false);
});

test("不正なRangeは416を返す", async () => {
  const app = await startApp();
  const payload = Buffer.from("0123456789");
  const message = await uploadFile(app.baseUrl, "small.txt", payload, "text/plain");
  const file = fileOf(message);

  const response = await fetch(`${app.baseUrl}/files/${file.stored}`, {
    headers: { Range: "bytes=999-1000" },
  });
  assert.equal(response.status, 416);
  assert.equal(response.headers.get("content-range"), `bytes */${payload.length}`);
});

test("再起動すると履歴とlastIdを復元する", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  try {
    const config = testConfig(dataDir, s3.url);
    const first = await startChatServer(config);
    let firstUrl = "";
    let posted: Message;
    let uploaded: Message;
    try {
      firstUrl = baseUrlOf(first.server);
      posted = await postText(firstUrl, "persisted");
      uploaded = await uploadFile(firstUrl, "persist.txt", Buffer.from("keep"), "text/plain");
    } finally {
      await first.close();
    }

    const second = await startChatServer(config);
    try {
      const secondUrl = baseUrlOf(second.server);
      const response = await fetch(`${secondUrl}/api/messages`);
      const data = (await response.json()) as { messages: Message[]; lastId: number };
      assert.equal(data.messages[0] && textOf(data.messages[0]), "persisted");
      assert.equal(data.lastId, uploaded.id);
      assert.equal(data.lastId, posted.id + 1);

      const file = fileOf(uploaded);
      const fileResponse = await fetch(`${secondUrl}/files/${file.stored}`);
      assert.equal(fileResponse.status, 200);
      assert.equal(await fileResponse.text(), "keep");
    } finally {
      await second.close();
    }
  } finally {
    await s3.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("壊れたオブジェクトを読み飛ばし重複idは先のオブジェクトを残して昇順に並べる", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  onTestFinished(() => s3.stop());
  const validFirst: Message = { id: 3, ts: Date.now(), kind: "text", text: "first" };
  const validSecond: Message = { id: 1, ts: Date.now(), kind: "text", text: "second" };
  const duplicate: Message = { id: 3, ts: Date.now(), kind: "text", text: "later" };
  writeMessageObject(s3, validFirst);
  writeMessageObject(s3, validSecond);
  putObject(s3, "messages/000000000099.json", JSON.stringify(duplicate));
  putObject(s3, "messages/000000000100.json", "not json");
  putObject(s3, "messages/000000000101.json", JSON.stringify({ id: "bad" }));

  const app = await startAt(dataDir, {}, s3);
  const response = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [1, 3],
  );
  assert.equal(data.messages[1] && textOf(data.messages[1]), "first");
  assert.equal(data.lastId, 3);
  assert.equal(Number.isNaN(data.lastId), false);
});

test("last-idがメッセージ最大idより大きければ次はその続きから採番する", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  onTestFinished(() => s3.stop());
  writeMessageObject(s3, { id: 4, ts: Date.now(), kind: "text", text: "kept" });
  putObject(s3, "last-id", "10\n");

  const app = await startAt(dataDir, {}, s3);
  const response = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [4],
  );
  assert.equal(data.lastId, 10);
  assert.equal((await app.storage.addText("next")).id, 11);
});

test("prune後の再起動でもidを再利用しない", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  try {
    const old: Message = { id: 7, ts: Date.now() - 10 * 86_400_000, kind: "text", text: "old" };
    writeMessageObject(s3, old);
    const config = testConfig(dataDir, s3.url);

    const first = await startChatServer(config);
    try {
      await first.storage.prune(1);
      assert.equal(first.storage.getMessagePage().messages.length, 0);
      const added = await first.storage.addText("after prune");
      assert.equal(added.id, 8);
    } finally {
      await first.close();
    }

    const second = await startChatServer(config);
    try {
      const added = await second.storage.addText("after restart");
      assert.equal(added.id, 9);
    } finally {
      await second.close();
    }
  } finally {
    await s3.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("pruneとaddが同時に走っても新着を消さない", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  onTestFinished(() => s3.stop());
  const stored = randomUUID();
  putObject(s3, `files/${stored}`, "old");
  const old: Message = {
    id: 1,
    ts: Date.now() - 10 * 86_400_000,
    kind: "file",
    file: { name: "old.txt", stored, size: 3, mime: "text/plain" },
  };
  writeMessageObject(s3, old);

  const app = await startAt(dataDir, {}, s3);
  const events: string[] = [];
  const unsubscribe = app.storage.subscribe((event) => events.push(event.type));
  const [, added] = await Promise.all([app.storage.prune(1), app.storage.addText("fresh")]);
  unsubscribe();
  assert.deepEqual(events, ["refresh", "message"]);
  assert.equal(added.id, 2);
  assert.deepEqual(
    app.storage.getMessagePage().messages.map((message) => message.id),
    [2],
  );
  assert.equal(s3.objects.has(`files/${stored}`), false);

  const persisted = readMessageObjects(s3);
  assert.deepEqual(
    persisted.map((message) => message.id),
    [2],
  );
  assert.equal((await app.storage.addText("next")).id, 3);
});

test("中断したアップロードは一時ファイルを残さない", async () => {
  const app = await startApp();
  const tempDir = join(app.dataDir, "tmp");
  const request = httpRequest(`${app.baseUrl}/api/files?name=partial.bin`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
  });
  request.on("error", () => undefined);
  request.write(Buffer.alloc(64 * 1024, 1));

  await waitFor(async () => (await readdir(tempDir)).length > 0);
  request.destroy();
  await waitFor(async () => (await readdir(tempDir)).length === 0);
  assert.equal(
    app.s3.keys().some((key) => key.startsWith("files/")),
    false,
  );

  const listed = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await listed.json()) as { messages: Message[] };
  assert.equal(data.messages.length, 0);
});

test("起動時に残った一時ファイルを削除する", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  await mkdir(join(dataDir, "tmp"), { recursive: true });
  await writeFile(join(dataDir, "tmp", "leftover.part"), "x");

  const app = await startAt(dataDir);
  assert.deepEqual(await readdir(join(dataDir, "tmp")), []);
  assert.equal((await fetch(`${app.baseUrl}/api/messages`)).status, 200);
});

test("壊れたメッセージがあると孤児掃除をしない", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  onTestFinished(() => s3.stop());
  const referenced = randomUUID();
  const orphan = randomUUID();
  putObject(s3, `files/${referenced}`, "referenced");
  putObject(s3, `files/${orphan}`, "orphan", new Date(Date.now() - 48 * 3_600_000));
  putObject(
    s3,
    "messages/000000000042.json",
    JSON.stringify({ id: 42, ts: Date.now(), kind: "file", file: { stored: referenced } }),
  );

  await startAt(dataDir, {}, s3);
  assert.equal(s3.objects.has(`files/${referenced}`), true);
  assert.equal(s3.objects.has(`files/${orphan}`), true);
});

test("孤児掃除は古い未参照ファイルだけを消す", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  onTestFinished(() => s3.stop());
  const oldOrphan = randomUUID();
  const newOrphan = randomUUID();
  putObject(s3, `files/${oldOrphan}`, "old", new Date(Date.now() - 48 * 3_600_000));
  putObject(s3, `files/${newOrphan}`, "new", new Date());

  await startAt(dataDir, {}, s3);
  assert.equal(s3.objects.has(`files/${oldOrphan}`), false);
  assert.equal(s3.objects.has(`files/${newOrphan}`), true);
});

test("initを二度呼んでも状態を二重に読み込まない", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  try {
    const storage = createStorage(s3, dataDir);
    await storage.init();
    await storage.addText("once");
    await storage.init();
    assert.deepEqual(
      storage.getMessagePage().messages.map((message) => message.id),
      [1],
    );
    assert.equal(storage.getLastId(), 1);
    await storage.close();
  } finally {
    await s3.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("S3の認証情報はペアで揃っていないと起動エラーになる", () => {
  assert.throws(() => readConfig({ S3_BUCKET: "bucket", S3_ACCESS_KEY_ID: "key" }), /S3_ACCESS_KEY_ID/);
  assert.throws(
    () => readConfig({ S3_BUCKET: "bucket", S3_ACCESS_KEY_ID: "key", AWS_SECRET_ACCESS_KEY: "secret" }),
    /S3_ACCESS_KEY_ID/,
  );
  assert.throws(() => readConfig({ S3_BUCKET: "bucket", AWS_ACCESS_KEY_ID: "key" }), /AWS_ACCESS_KEY_ID/);
  assert.equal(
    readConfig({ S3_BUCKET: "bucket", S3_ACCESS_KEY_ID: "key", S3_SECRET_ACCESS_KEY: "secret" }).s3.accessKeyId,
    "key",
  );
  assert.equal(
    readConfig({ S3_BUCKET: "bucket", AWS_ACCESS_KEY_ID: "key", AWS_SECRET_ACCESS_KEY: "secret" }).s3.accessKeyId,
    "key",
  );
});

test("S3_REGIONが空なら既定のリージョンを使う", () => {
  assert.equal(readConfig({ S3_BUCKET: "bucket", S3_REGION: "" }).s3.region, "us-east-1");
  assert.equal(readConfig({ S3_BUCKET: "bucket", S3_REGION: "ap-northeast-1" }).s3.region, "ap-northeast-1");
});

test("5GiBを超える上限は起動エラーになる", () => {
  assert.throws(() => readConfig({ S3_BUCKET: "bucket", MAX_UPLOAD_MB: "5121" }), /5120/);
  assert.equal(readConfig({ S3_BUCKET: "bucket", MAX_UPLOAD_MB: "5120" }).maxUploadBytes, 5120 * 1024 * 1024);
});

test("S3_BUCKETは必須", () => {
  assert.throws(() => readConfig({}), /S3_BUCKET/);
});

test("appendに失敗したメッセージはメモリに残らない", async () => {
  const app = await startApp();
  const first = await app.storage.addText("first");
  const failedKey = messageKey(first.id + 1);
  app.s3.failedPuts.add(failedKey);
  await assert.rejects(app.storage.addText("fails"));
  app.s3.failedPuts.delete(failedKey);
  assert.deepEqual(
    app.storage.getMessagePage().messages.map((message) => message.id),
    [first.id],
  );
  assert.equal((await app.storage.addText("next")).id, first.id + 1);
});

test("addFileに失敗したアップロードは保存ファイルを残さない", async () => {
  const app = await startApp();
  const text = await app.storage.addText("create the log");
  const failedKey = messageKey(text.id + 1);
  app.s3.failedPuts.add(failedKey);
  const response = await fetch(`${app.baseUrl}/api/files?name=orphan.txt`, {
    method: "PUT",
    headers: { "Content-Type": "text/plain" },
    body: "orphan",
  });
  assert.equal(response.status, 500);
  app.s3.failedPuts.delete(failedKey);
  assert.equal(
    app.s3.keys().some((key) => key.startsWith("files/")),
    false,
  );
});

test("closeは進行中のアップロードを待つ", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "fugudrop-"));
  const s3 = await startMock();
  try {
    const storage = createStorage(s3, dataDir);
    await storage.init();
    const input = new PassThrough();
    const saving = storage.saveUpload(input, "pending.bin", "application/octet-stream", 1024);
    input.write(Buffer.from("partial"));
    let closed = false;
    const closing = storage.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closed, false);
    input.end(Buffer.from("done"));
    await saving;
    await closing;
    assert.equal(closed, true);
  } finally {
    await s3.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("SSEで新着が届く", { timeout: 10_000 }, async () => {
  const app = await startApp();
  const response = await fetch(`${app.baseUrl}/api/events`);
  assert.equal(response.status, 200);
  const body = response.body;
  if (!body) throw new Error("missing SSE body");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const readUntil = async (needle: string): Promise<void> => {
    while (!buffer.includes(needle)) {
      const { value, done } = await readChunk(reader, 3000);
      if (done) throw new Error("SSE stream closed");
      buffer += decoder.decode(value, { stream: true });
    }
  };

  await readUntil("retry: 3000");
  await postText(app.baseUrl, "hello-sse");
  await readUntil("hello-sse");
  await reader.cancel();
});

test("100件超の履歴をbeforeで遡れる", async () => {
  const app = await startApp();
  for (let index = 0; index < 205; index += 1) {
    await app.storage.addText(`message ${index}`);
  }

  const response = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number; hasMore: boolean };
  assert.equal(data.messages.length, 100);
  assert.equal(data.hasMore, true);
  assert.equal(data.messages[0]?.id, 106);
  assert.equal(data.messages.at(-1)?.id, 205);

  const middle = await fetch(`${app.baseUrl}/api/messages?before=106`);
  const middleData = (await middle.json()) as { messages: Message[]; hasMore: boolean };
  assert.equal(middleData.messages[0]?.id, 6);
  assert.equal(middleData.messages.at(-1)?.id, 105);
  assert.equal(middleData.hasMore, true);

  const oldest = await fetch(`${app.baseUrl}/api/messages?before=6`);
  const oldestData = (await oldest.json()) as { messages: Message[]; hasMore: boolean };
  assert.deepEqual(
    oldestData.messages.map((message) => message.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(oldestData.hasMore, false);
});

test("ページはバイト予算を超えずhasMoreで残りを示す", async () => {
  const app = await startApp();
  const text = "a".repeat(MAX_TEXT_BYTES);
  for (let index = 0; index < 6; index += 1) await postText(app.baseUrl, text);

  let before: number | undefined;
  let total = 0;
  let pages = 0;
  for (;;) {
    const url = before === undefined ? `${app.baseUrl}/api/messages` : `${app.baseUrl}/api/messages?before=${before}`;
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const data = (await response.json()) as { messages: Message[]; hasMore: boolean };
    pages += 1;
    total += data.messages.length;
    const bytes = data.messages.reduce((sum, message) => sum + Buffer.byteLength(JSON.stringify(message), "utf8"), 0);
    assert.ok(data.messages.length >= 1);
    assert.ok(bytes <= MAX_PAGE_BYTES || data.messages.length === 1);
    if (!data.hasMore) break;
    before = data.messages[0]?.id;
    assert.notEqual(before, undefined);
  }
  assert.equal(total, 6);
  assert.ok(pages > 1);
});

test("未知のパスは404を返す", async () => {
  const app = await startApp();
  const response = await fetch(`${app.baseUrl}/unknown`);
  assert.equal(response.status, 404);
  assert.equal(await response.text(), "not found");
});

test("HEAD /api/eventsは購読を残さない", async () => {
  const app = await startApp();
  const response = await fetch(`${app.baseUrl}/api/events`, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-cache, no-transform");
  assert.equal(app.storage.listenerCount(), 0);
  await postText(app.baseUrl, "after-head");
  assert.equal(app.storage.listenerCount(), 0);
});

test("HEAD /api/messagesはGETと同じヘッダーで空の本文を返す", async () => {
  const app = await startApp();
  await postText(app.baseUrl, "head-check");
  const response = await fetch(`${app.baseUrl}/api/messages`, { method: "HEAD" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.equal(await response.text(), "");
});

test("client.jsがimportするスクリプトはすべて配信される", async () => {
  const app = await startApp();
  const seen = new Set<string>();
  const visit = async (name: string): Promise<void> => {
    if (seen.has(name)) return;
    seen.add(name);
    const response = await fetch(`${app.baseUrl}/${name}`);
    assert.equal(response.status, 200, name);
    const source = await response.text();
    for (const match of source.matchAll(/(?:from\s+|import\s+)"\.\/([^"]+\.js)"/g)) {
      if (match[1]) await visit(match[1]);
    }
  };
  await visit("client.js");
  assert.ok(seen.size > 1);
});

test("OpenAPIの仕様書とAPIリファレンスを配信する", async () => {
  const app = await startApp();
  const specResponse = await fetch(`${app.baseUrl}/openapi.json`);
  assert.equal(specResponse.status, 200);
  const spec = (await specResponse.json()) as { openapi: string; paths: Record<string, unknown> };
  assert.equal(spec.openapi, "3.1.0");
  for (const path of ["/api/messages", "/api/files", "/files/{stored}", "/api/events"]) {
    assert.ok(spec.paths[path], path);
  }

  const docsResponse = await fetch(`${app.baseUrl}/docs`);
  assert.equal(docsResponse.status, 200);
  assert.match(docsResponse.headers.get("content-type") ?? "", /text\/html/);
});

test("OpenAPIのMessageスキーマはプロトコルのMessageと一致する", () => {
  const message: Message = { id: 1, ts: 1, kind: "text", text: "hello" };
  assert.deepEqual(asMessage(message), message);
  assert.equal(asMessage({ id: 0, ts: 1, kind: "text", text: "x" }), null);
  assert.equal(asMessage({ id: 1, ts: 1, kind: "file" }), null);
});

test("不正なJSONや空のテキストは400になる", async () => {
  const app = await startApp();
  const post = (body: string): Promise<Response> =>
    fetch(`${app.baseUrl}/api/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });

  assert.equal((await post("{")).status, 400);
  assert.equal((await post(JSON.stringify({ text: "   " }))).status, 400);
  assert.equal((await post(JSON.stringify({}))).status, 400);
});
