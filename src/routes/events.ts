import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AppEnv } from "../http/env.js";
import type { Storage } from "../storage.js";

const KEEP_ALIVE_MS = 15_000;

export const registerEventRoutes = (app: Hono<AppEnv>, storage: Storage): void => {
  app.get("/api/events", (c) => {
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
    response.headers.set("Content-Type", "text/event-stream; charset=utf-8");
    response.headers.set("Cache-Control", "no-cache, no-transform");
    response.headers.set("X-Accel-Buffering", "no");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  });
};
