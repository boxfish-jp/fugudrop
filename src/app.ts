import { Hono } from "hono";
import { isAuthExempt, isAuthenticated, LoginLimiter } from "./auth.js";
import type { Config } from "./config.js";
import type { AppEnv } from "./http/env.js";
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
};

const isProtectedPath = (path: string): boolean => path.startsWith("/api/") || path.startsWith("/files/");

export const createApp = ({ config, storage }: AppDependencies): Hono<AppEnv> => {
  const app = new Hono<AppEnv>();
  const limiter = new LoginLimiter();

  app.use("*", async (c, next) => {
    if (
      isProtectedPath(c.req.path) &&
      !isAuthExempt(c.req.method, c.req.path) &&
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
