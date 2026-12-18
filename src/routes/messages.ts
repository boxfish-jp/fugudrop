import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../http/env.js";
import { readJson } from "../http/request.js";
import { sendJson } from "../http/response.js";
import type { MessageQuery, Storage } from "../storage.js";

const MAX_TEXT_BYTES = 100 * 1024;
const MAX_JSON_BYTES = MAX_TEXT_BYTES + 8 * 1024;

export const registerMessageRoutes = (app: Hono<AppEnv>, storage: Storage): void => {
  app.get("/api/messages", (c) => {
    const afterRaw = c.req.query("after");
    const beforeRaw = c.req.query("before");
    if (afterRaw !== undefined && beforeRaw !== undefined) {
      return sendJson(400, { error: "after and before are exclusive" });
    }
    let after: number | undefined;
    if (afterRaw !== undefined) {
      if (!/^\d+$/.test(afterRaw)) return sendJson(400, { error: "invalid after" });
      after = Number(afterRaw);
    }
    let before: number | undefined;
    if (beforeRaw !== undefined) {
      if (!/^\d+$/.test(beforeRaw)) return sendJson(400, { error: "invalid before" });
      before = Number(beforeRaw);
    }
    const query: MessageQuery = after !== undefined ? { after } : before !== undefined ? { before } : {};
    const page = storage.getMessagePage(query);
    return sendJson(200, { messages: page.messages, lastId: storage.getLastId(), hasMore: page.hasMore });
  });

  app.post(
    "/api/messages",
    bodyLimit({ maxSize: MAX_JSON_BYTES, onError: () => sendJson(413, { error: "too large" }) }),
    async (c) => {
      const result = await readJson(c.req);
      if (result.kind === "error") return sendJson(400, { error: "bad request" });
      if (result.kind === "invalid") return sendJson(400, { error: "invalid json" });
      const parsed = result.value;
      if (typeof parsed !== "object" || parsed === null) return sendJson(400, { error: "invalid json" });
      const text = (parsed as { text?: unknown }).text;
      if (typeof text !== "string" || text.trim().length === 0) return sendJson(400, { error: "text required" });
      if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return sendJson(413, { error: "text too large" });
      return sendJson(201, await storage.addText(text));
    },
  );
};
