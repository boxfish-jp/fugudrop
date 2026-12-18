import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startChatServer, type Config } from "../server.js";
import type { Message } from "../storage.js";

type TestApp = {
  baseUrl: string;
  dataDir: string;
};

const baseUrlOf = (server: Server): string => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  return `http://127.0.0.1:${address.port}`;
};

const startApp = async (t: TestContext, overrides: Partial<Config> = {}): Promise<TestApp> => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  const running = await startChatServer({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    sharePassword: null,
    maxUploadBytes: 1024 * 1024,
    retentionDays: 0,
    ...overrides,
  });
  t.after(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { baseUrl: baseUrlOf(running.server), dataDir };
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

const uploadFile = async (baseUrl: string, name: string, body: Uint8Array, mime: string): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/files?name=${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: body as unknown as BodyInit,
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

test("テキストを投稿するとGETで取得できる", async (t) => {
  const app = await startApp(t);
  const posted = await postText(app.baseUrl, "hello");
  assert.equal(posted.kind, "text");
  assert.equal(posted.text, "hello");

  const response = await fetch(`${app.baseUrl}/api/messages`);
  assert.equal(response.status, 200);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0]?.text, "hello");
  assert.equal(data.lastId, posted.id);
});

test("afterを指定すると指定IDより新しいメッセージだけを返す", async (t) => {
  const app = await startApp(t);
  const first = await postText(app.baseUrl, "first");
  const second = await postText(app.baseUrl, "second");

  const response = await fetch(`${app.baseUrl}/api/messages?after=${first.id}`);
  assert.equal(response.status, 200);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [second.id],
  );

  const invalid = await fetch(`${app.baseUrl}/api/messages?after=abc`);
  assert.equal(invalid.status, 400);
});

test("ファイルをアップロードすると内容を取得できRangeで206を返す", async (t) => {
  const app = await startApp(t);
  const payload = Buffer.from("0123456789abcdef");
  const message = await uploadFile(app.baseUrl, "photo.png", payload, "image/png");
  assert.ok(message.file);
  assert.equal(message.file.name, "photo.png");
  assert.equal(message.file.size, payload.length);
  assert.equal(message.file.mime, "image/png");

  const whole = await fetch(`${app.baseUrl}/files/${message.file.stored}`);
  assert.equal(whole.status, 200);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), payload);

  const ranged = await fetch(`${app.baseUrl}/files/${message.file.stored}`, {
    headers: { Range: "bytes=2-5" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 2-5/${payload.length}`);
  assert.equal(ranged.headers.get("accept-ranges"), "bytes");
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), payload.subarray(2, 6));

  const suffix = await fetch(`${app.baseUrl}/files/${message.file.stored}`, {
    headers: { Range: "bytes=-4" },
  });
  assert.equal(suffix.status, 206);
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), payload.subarray(payload.length - 4));
});

test("サイズ上限を超えたアップロードは413で残骸を残さない", async (t) => {
  const app = await startApp(t, { maxUploadBytes: 8 });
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

  assert.deepEqual(await readdir(join(app.dataDir, "files")), []);
  const listed = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await listed.json()) as { messages: Message[] };
  assert.equal(data.messages.length, 0);
});

test("パスワードありでは未認証が401でログイン後に200になる", async (t) => {
  const app = await startApp(t, { sharePassword: "secret" });

  const unauthorized = await fetch(`${app.baseUrl}/api/messages`);
  assert.equal(unauthorized.status, 401);

  const wrong = await fetch(`${app.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "wrong" }),
  });
  assert.equal(wrong.status, 401);

  const login = await fetch(`${app.baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "secret" }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie);
  const cookie = setCookie.split(";")[0] ?? "";

  const authorized = await fetch(`${app.baseUrl}/api/messages`, { headers: { Cookie: cookie } });
  assert.equal(authorized.status, 200);
});

test("ファイル名にパスが含まれてもdata/filesの外に出ない", async (t) => {
  const app = await startApp(t);
  const message = await uploadFile(app.baseUrl, "../../etc/passwd.txt", Buffer.from("secret"), "text/plain");
  assert.ok(message.file);
  assert.equal(message.file.name, "passwd.txt");
  assert.equal(message.file.stored.includes("/"), false);
  assert.equal(existsSync(join(app.dataDir, "files", message.file.stored)), true);
  assert.equal(existsSync(join(app.dataDir, "etc")), false);
});

test("不正なRangeは416を返す", async (t) => {
  const app = await startApp(t);
  const payload = Buffer.from("0123456789");
  const message = await uploadFile(app.baseUrl, "small.txt", payload, "text/plain");
  assert.ok(message.file);

  const response = await fetch(`${app.baseUrl}/files/${message.file.stored}`, {
    headers: { Range: "bytes=999-1000" },
  });
  assert.equal(response.status, 416);
  assert.equal(response.headers.get("content-range"), `bytes */${payload.length}`);
});

test("再起動すると履歴とlastIdを復元する", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config: Config = {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    sharePassword: null,
    maxUploadBytes: 1024,
    retentionDays: 0,
  };

  const first = await startChatServer(config);
  const firstUrl = baseUrlOf(first.server);
  const posted = await postText(firstUrl, "persisted");
  const uploaded = await uploadFile(firstUrl, "persist.txt", Buffer.from("keep"), "text/plain");
  await first.close();

  const second = await startChatServer(config);
  try {
    const secondUrl = baseUrlOf(second.server);
    const response = await fetch(`${secondUrl}/api/messages`);
    const data = (await response.json()) as { messages: Message[]; lastId: number };
    assert.equal(data.messages[0]?.text, "persisted");
    assert.equal(data.lastId, uploaded.id);
    assert.equal(data.lastId, posted.id + 1);

    assert.ok(uploaded.file);
    const file = await fetch(`${secondUrl}/files/${uploaded.file.stored}`);
    assert.equal(file.status, 200);
    assert.equal(await file.text(), "keep");
  } finally {
    await second.close();
  }
});
