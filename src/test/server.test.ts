import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { FileMeta, Message } from "../protocol.js";
import { startChatServer, type Config } from "../server.js";
import type { Storage } from "../storage.js";

type TestApp = {
  baseUrl: string;
  dataDir: string;
  storage: Storage;
};

const baseUrlOf = (server: Server): string => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind to a port");
  return `http://127.0.0.1:${address.port}`;
};

const testConfig = (dataDir: string, overrides: Partial<Config> = {}): Config => ({
  port: 0,
  host: "127.0.0.1",
  dataDir,
  sharePassword: null,
  maxUploadBytes: 1024 * 1024,
  retentionDays: 0,
  ...overrides,
});

const startAt = async (t: TestContext, dataDir: string, overrides: Partial<Config> = {}): Promise<TestApp> => {
  const running = await startChatServer(testConfig(dataDir, overrides));
  t.after(async () => {
    await running.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { baseUrl: baseUrlOf(running.server), dataDir, storage: running.storage };
};

const startApp = async (t: TestContext, overrides: Partial<Config> = {}): Promise<TestApp> =>
  startAt(t, await mkdtemp(join(tmpdir(), "share-chat-")), overrides);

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

const uploadFile = async (baseUrl: string, name: string, body: Uint8Array, mime: string): Promise<Message> => {
  const response = await fetch(`${baseUrl}/api/files?name=${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": mime },
    body: body as unknown as BodyInit,
  });
  assert.equal(response.status, 201);
  return (await response.json()) as Message;
};

const login = (baseUrl: string, password: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${baseUrl}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ password }),
  });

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

test("テキストを投稿するとGETで取得できる", async (t) => {
  const app = await startApp(t);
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

  assert.equal((await fetch(`${app.baseUrl}/api/messages?after=abc`)).status, 400);
  assert.equal((await fetch(`${app.baseUrl}/api/messages?after=1&before=2`)).status, 400);
});

test("ファイルをアップロードすると内容を取得できRangeで206を返す", async (t) => {
  const app = await startApp(t);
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

  assert.equal((await login(app.baseUrl, "wrong")).status, 401);

  const loginResponse = await login(app.baseUrl, "secret", { "X-Forwarded-Proto": "https" });
  assert.equal(loginResponse.status, 200);
  const setCookie = loginResponse.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Secure/);
  const cookie = setCookie.split(";")[0] ?? "";

  const authorized = await fetch(`${app.baseUrl}/api/messages`, { headers: { Cookie: cookie } });
  assert.equal(authorized.status, 200);
});

test("パスワードの失敗が続くと429を返す", async (t) => {
  const app = await startApp(t, { sharePassword: "secret" });
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await login(app.baseUrl, "wrong")).status, 401);
  }
  const blocked = await login(app.baseUrl, "secret");
  assert.equal(blocked.status, 429);
  assert.ok(blocked.headers.get("retry-after"));
});

test("ファイル名にパスやbidi制御文字が含まれてもdata/filesの外に出ない", async (t) => {
  const app = await startApp(t);
  const message = await uploadFile(app.baseUrl, "../../etc/pass\u202Ewd.txt", Buffer.from("secret"), "text/plain");
  const file = fileOf(message);
  assert.equal(file.name.includes("/"), false);
  assert.equal(file.name.includes("\u202E"), false);
  assert.equal(file.stored.includes("/"), false);
  assert.equal(existsSync(join(app.dataDir, "files", file.stored)), true);
  assert.equal(existsSync(join(app.dataDir, "etc")), false);
});

test("不正なRangeは416を返す", async (t) => {
  const app = await startApp(t);
  const payload = Buffer.from("0123456789");
  const message = await uploadFile(app.baseUrl, "small.txt", payload, "text/plain");
  const file = fileOf(message);

  const response = await fetch(`${app.baseUrl}/files/${file.stored}`, {
    headers: { Range: "bytes=999-1000" },
  });
  assert.equal(response.status, 416);
  assert.equal(response.headers.get("content-range"), `bytes */${payload.length}`);
});

test("再起動すると履歴とlastIdを復元する", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  try {
    const config = testConfig(dataDir);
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
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("壊れた行と末尾の部分行を読み飛ばす", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  const validFirst: Message = { id: 3, ts: Date.now(), kind: "text", text: "first" };
  const validSecond: Message = { id: 1, ts: Date.now(), kind: "text", text: "second" };
  const partial = JSON.stringify({ id: 99, ts: Date.now(), kind: "text", text: "partial" });
  await writeFile(
    join(dataDir, "messages.jsonl"),
    `${JSON.stringify(validFirst)}\nnot json\n${JSON.stringify({ id: "bad" })}\n${JSON.stringify(validSecond)}\n${partial}`,
  );

  const app = await startAt(t, dataDir);
  const response = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number };
  assert.deepEqual(
    data.messages.map((message) => message.id),
    [3, 1],
  );
  assert.equal(data.lastId, 3);
  assert.equal(Number.isNaN(data.lastId), false);

  const persisted = await readFile(join(dataDir, "messages.jsonl"), "utf8");
  assert.equal(persisted.endsWith("\n"), true);
  assert.equal(persisted.includes("partial"), false);
});

test("prune後の再起動でもidを再利用しない", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  try {
    const old: Message = { id: 7, ts: Date.now() - 10 * 86_400_000, kind: "text", text: "old" };
    await writeFile(join(dataDir, "messages.jsonl"), `${JSON.stringify(old)}\n`);
    const config = testConfig(dataDir);

    const first = await startChatServer(config);
    try {
      await first.storage.prune(1);
      assert.equal(first.storage.getMessages().messages.length, 0);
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
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("pruneとaddが同時に走っても新着を消さない", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "share-chat-"));
  const filesDir = join(dataDir, "files");
  await mkdir(filesDir, { recursive: true });
  const stored = randomUUID();
  await writeFile(join(filesDir, stored), "old");
  const old: Message = {
    id: 1,
    ts: Date.now() - 10 * 86_400_000,
    kind: "file",
    file: { name: "old.txt", stored, size: 3, mime: "text/plain" },
  };
  await writeFile(join(dataDir, "messages.jsonl"), `${JSON.stringify(old)}\n`);

  const app = await startAt(t, dataDir);
  const events: string[] = [];
  const unsubscribe = app.storage.subscribe((event) => events.push(event.type));
  const [, added] = await Promise.all([app.storage.prune(1), app.storage.addText("fresh")]);
  unsubscribe();
  assert.deepEqual(events, ["refresh", "message"]);
  assert.equal(added.id, 2);
  assert.deepEqual(
    app.storage.getMessages().messages.map((message) => message.id),
    [2],
  );
  assert.equal(existsSync(join(filesDir, stored)), false);

  const persisted = (await readFile(join(dataDir, "messages.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Message);
  assert.deepEqual(
    persisted.map((message) => message.id),
    [2],
  );
  assert.equal((await app.storage.addText("next")).id, 3);
});

test("中断したアップロードは.partを残さない", async (t) => {
  const app = await startApp(t);
  const filesDir = join(app.dataDir, "files");
  const request = httpRequest(`${app.baseUrl}/api/files?name=partial.bin`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
  });
  request.on("error", () => undefined);
  request.write(Buffer.alloc(64 * 1024, 1));

  await waitFor(async () => (await readdir(filesDir)).some((name) => name.endsWith(".part")));
  request.destroy();
  await waitFor(async () => (await readdir(filesDir)).length === 0);

  const listed = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await listed.json()) as { messages: Message[] };
  assert.equal(data.messages.length, 0);
});

test("SSEで新着が届く", { timeout: 10_000 }, async (t) => {
  const app = await startApp(t);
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

test("100件超の履歴をbeforeで遡れる", async (t) => {
  const app = await startApp(t);
  for (let index = 0; index < 105; index += 1) {
    await app.storage.addText(`message ${index}`);
  }

  const response = await fetch(`${app.baseUrl}/api/messages`);
  const data = (await response.json()) as { messages: Message[]; lastId: number; hasMore: boolean };
  assert.equal(data.messages.length, 100);
  assert.equal(data.hasMore, true);
  assert.equal(data.messages[0]?.id, 6);
  assert.equal(data.messages.at(-1)?.id, 105);

  const older = await fetch(`${app.baseUrl}/api/messages?before=6`);
  const olderData = (await older.json()) as { messages: Message[]; hasMore: boolean };
  assert.deepEqual(
    olderData.messages.map((message) => message.id),
    [1, 2, 3, 4, 5],
  );
  assert.equal(olderData.hasMore, false);
});
