import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv } from "../http/env.js";
import { sendJson } from "../http/response.js";
import { MAX_JSON_BYTES, MAX_TEXT_BYTES } from "../limits.js";
import { ErrorSchema, MessagePageSchema, MessageQuerySchema, MessageSchema, TextPostSchema } from "../schemas.js";
import type { MessageQuery, Storage } from "../storage.js";

const getRoute = createRoute({
  method: "get",
  path: "/api/messages",
  summary: "Read message history",
  request: {
    query: MessageQuerySchema,
  },
  responses: {
    200: {
      description: "A page of messages",
      content: { "application/json": { schema: MessagePageSchema } },
    },
    400: {
      description: "Invalid query",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

const postRoute = createRoute({
  method: "post",
  path: "/api/messages",
  summary: "Post a text message",
  request: {
    body: {
      content: { "application/json": { schema: TextPostSchema } },
      required: true,
    },
  },
  responses: {
    201: {
      description: "The created message",
      content: { "application/json": { schema: MessageSchema } },
    },
    400: {
      description: "Invalid body",
      content: { "application/json": { schema: ErrorSchema } },
    },
    413: {
      description: "Text too large",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

export const registerMessageRoutes = (app: OpenAPIHono<AppEnv>, storage: Storage): void => {
  app.use(
    "/api/messages",
    bodyLimit({ maxSize: MAX_JSON_BYTES, onError: () => sendJson(413, { error: "text too large" }) }),
  );

  app.openapi(getRoute, (c) => {
    const query = c.req.valid("query");
    const parsed: MessageQuery =
      query.after !== undefined
        ? { after: Number(query.after) }
        : query.before !== undefined
          ? { before: Number(query.before) }
          : {};
    const page = storage.getMessagePage(parsed);
    return c.json({ messages: page.messages, lastId: storage.getLastId(), hasMore: page.hasMore }, 200);
  });

  app.openapi(postRoute, async (c) => {
    const { text } = c.req.valid("json");
    if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) return c.json({ error: "text too large" }, 413);
    return c.json(await storage.addText(text), 201);
  });
};
