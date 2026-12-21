import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { HTTPException } from "hono/http-exception";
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

export const createApp = ({ config, storage }: AppDependencies): OpenAPIHono<AppEnv> => {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) return c.json({ error: "invalid request" }, 400);
    },
  });

  registerStaticRoutes(app);
  registerMessageRoutes(app, storage);
  registerFileRoutes(app, storage, config);
  registerEventRoutes(app, storage);

  app.get("/docs", Scalar({ url: "/openapi.json" }));
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "Fugudrop API", version: "1.0.0" },
  });

  app.notFound(() => sendText(404, "not found"));
  app.onError((error) => {
    if (error instanceof HTTPException) return error.getResponse();
    if (error instanceof SyntaxError) return sendJson(400, { error: "invalid json" });
    process.stderr.write(`fugudrop: request failed: ${String(error)}\n`);
    return sendJson(500, { error: "internal error" });
  });

  return app;
};
