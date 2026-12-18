import type { HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import { isAuthenticated, LoginLimiter } from "./auth.js";
import type { Config } from "./config.js";
import { sendJson, sendText } from "./http/response.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerStaticRoutes } from "./routes/static.js";
import type { Storage } from "./storage.js";

export type AppDependencies = {
  config: Config;
  storage: Storage;
  limiter: LoginLimiter;
};

const AUTH_EXEMPT_PATHS = new Set(["/api/login", "/api/logout"]);

const isProtectedPath = (path: string): boolean => path.startsWith("/api/") || path.startsWith("/files/");

export const createApp = ({ config, storage, limiter }: AppDependencies): Hono<{ Bindings: HttpBindings }> => {
  const app = new Hono<{ Bindings: HttpBindings }>();

  app.use("*", async (c, next) => {
    if (
      isProtectedPath(c.req.path) &&
      !AUTH_EXEMPT_PATHS.has(c.req.path) &&
      !isAuthenticated(c.env.incoming, config)
    ) {
      return sendJson(401, { error: "unauthorized" });
    }
    await next();
  });

  registerAuthRoutes(app, config, limiter);
  registerStaticRoutes(app);
  registerMessageRoutes(app, storage);
  registerFileRoutes(app, storage, config);
  registerEventRoutes(app, storage);

  app.notFound(() => sendText(404, "not found"));
  app.onError((error) => {
    process.stderr.write(`share-chat: request failed: ${String(error)}\n`);
    return sendJson(500, { error: "internal error" });
  });

  return app;
};
