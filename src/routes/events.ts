import { z, type OpenAPIHono } from "@hono/zod-openapi";
import { streamSSE } from "hono/streaming";
import type { AppEnv } from "../http/env.js";
import type { Storage } from "../storage.js";

const KEEP_ALIVE_MS = 15_000;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "Connection": "keep-alive",
  "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff",
};

export const registerEventRoutes = (app: OpenAPIHono<AppEnv>, storage: Storage): void => {
  app.get("/api/events", (c) => {
    if (c.req.method === "HEAD") return new Response(null, { status: 200, headers: SSE_HEADERS });

    const response = streamSSE(c, async (stream) => {
      const aborted = new Promise<void>((resolveAbort) => {
        stream.onAbort(() => resolveAbort());
      });
      const unsubscribe = storage.subscribe((event) => {
        if (event.type === "message") {
          void stream.writeSSE({ id: String(event.message.id), data: JSON.stringify(event.message) });
        } else {
          void stream.writeSSE({ event: "refresh", data: "{}" });
        }
      });
      const keepAlive = setInterval(() => {
        void stream.write(": keep-alive\n\n");
      }, KEEP_ALIVE_MS);
      keepAlive.unref();
      try {
        await stream.write("retry: 3000\n\n");
        await aborted;
      } finally {
        clearInterval(keepAlive);
        unsubscribe();
      }
    });

    for (const [name, value] of Object.entries(SSE_HEADERS)) response.headers.set(name, value);
    return response;
  });

  app.openAPIRegistry.registerPath({
    method: "get",
    path: "/api/events",
    summary: "Subscribe to server-sent events",
    responses: {
      200: {
        description: "Message and refresh events",
        content: { "text/event-stream": { schema: z.string() } },
      },
    },
  });
};
