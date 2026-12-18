import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientAddress, LoginLimiter, logoutCookie, passwordMatches, sessionCookie } from "../auth.js";
import type { Config } from "../config.js";
import type { AppEnv } from "../http/env.js";
import { sendJson } from "../http/response.js";

const LOGIN_BODY_LIMIT = 4096;

export const registerAuthRoutes = (app: Hono<AppEnv>, config: Config, limiter: LoginLimiter): void => {
  app.post(
    "/api/login",
    bodyLimit({ maxSize: LOGIN_BODY_LIMIT, onError: () => sendJson(413, { error: "too large" }) }),
    async (c) => {
      const expected = config.sharePassword;
      if (!expected) return sendJson(200, { ok: true });
      const ip = clientAddress(c.env.incoming, config);
      const retryAfter = limiter.retryAfter(ip);
      if (retryAfter > 0) return sendJson(429, { error: "too many attempts" }, { "Retry-After": String(retryAfter) });
      const parsed = await c.req.json().catch(() => undefined);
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

  app.post("/api/logout", (c) =>
    sendJson(200, { ok: true }, { "Set-Cookie": logoutCookie(c.env.incoming, config) }),
  );
};
