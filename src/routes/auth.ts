import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  clientAddress,
  LOGIN_PATH,
  LOGOUT_PATH,
  LoginLimiter,
  logoutCookie,
  passwordMatches,
  sessionCookie,
} from "../auth.js";
import type { Config } from "../config.js";
import type { AppEnv } from "../http/env.js";
import { readJson } from "../http/request.js";
import { sendJson } from "../http/response.js";

const LOGIN_BODY_LIMIT = 4096;

export const registerAuthRoutes = (app: Hono<AppEnv>, config: Config, limiter: LoginLimiter): void => {
  app.post(
    LOGIN_PATH,
    async (c, next) => {
      if (!config.sharePassword) return sendJson(200, { ok: true });
      const retryAfter = limiter.retryAfter(clientAddress(c.env.incoming, config));
      if (retryAfter > 0) return sendJson(429, { error: "too many attempts" }, { "Retry-After": String(retryAfter) });
      await next();
    },
    bodyLimit({ maxSize: LOGIN_BODY_LIMIT, onError: () => sendJson(413, { error: "too large" }) }),
    async (c) => {
      const expected = config.sharePassword;
      if (!expected) return sendJson(200, { ok: true });
      const ip = clientAddress(c.env.incoming, config);
      const result = await readJson(c.req);
      if (result.kind === "error") return sendJson(400, { error: "bad request" });
      if (result.kind === "invalid") return sendJson(400, { error: "invalid json" });
      const parsed = result.value;
      if (typeof parsed !== "object" || parsed === null) return sendJson(400, { error: "invalid json" });
      const password = (parsed as { password?: unknown }).password;
      if (typeof password !== "string" || !passwordMatches(password, expected)) {
        limiter.recordFailure(ip);
        return sendJson(401, { error: "invalid password" });
      }
      limiter.reset(ip);
      return sendJson(200, { ok: true }, { "Set-Cookie": sessionCookie(c.env.incoming, expected, config) });
    },
  );

  app.post(LOGOUT_PATH, (c) =>
    sendJson(200, { ok: true }, { "Set-Cookie": logoutCookie(c.env.incoming, config) }),
  );
};
