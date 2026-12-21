import { Hono } from "hono";
import type { Config } from "./config.js";
import type { AppEnv } from "./http/env.js";
import { sendJson, sendText } from "./http/response.js";
import { registerEventRoutes } from "./routes/events.js";
import { registerFileRoutes } from "./routes/files.js";
import { registerMessageRoutes } from "./routes/messages.js";
import { registerStaticRoutes } from "./routes/static.js";
import type { Storage } from "./storage.js";

export type AppDependencies = {
  config: Config;
  storage: Storage;
};

export const createApp = ({ config, storage }: AppDependencies): Hono<AppEnv> => {
  const app = new Hono<AppEnv>();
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
