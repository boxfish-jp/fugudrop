import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "./config.js";

const AUTH_COOKIE = "share_auth";
const AUTH_MAX_AGE = 31_536_000;
const BEARER_PREFIX = "Bearer ";

export const LOGIN_PATH = "/api/login";
export const LOGOUT_PATH = "/api/logout";

export const isAuthExempt = (method: string, path: string): boolean =>
  method === "POST" && (path === LOGIN_PATH || path === LOGOUT_PATH);

export class LoginLimiter {
  private readonly _attempts = new Map<string, { failures: number; blockedUntil: number }>();

  retryAfter(ip: string): number {
    const state = this._attempts.get(ip);
    if (!state) return 0;
    const remaining = state.blockedUntil - Date.now();
    if (remaining > 0) return Math.ceil(remaining / 1000);
    if (state.blockedUntil > 0) this._attempts.delete(ip);
    return 0;
  }

  recordFailure(ip: string): void {
    const state = this._attempts.get(ip) ?? { failures: 0, blockedUntil: 0 };
    state.failures += 1;
    if (state.failures >= 5) {
      state.failures = 0;
      state.blockedUntil = Date.now() + 30_000;
    }
    this._attempts.set(ip, state);
    if (this._attempts.size > 1000) {
      for (const [key, value] of this._attempts) {
        if (value.blockedUntil > 0 && value.blockedUntil <= Date.now()) this._attempts.delete(key);
      }
    }
  }

  reset(ip: string): void {
    this._attempts.delete(ip);
  }
}

const passwordDigest = (password: string): Buffer => createHmac("sha256", "share-chat-password").update(password).digest();

export const passwordMatches = (provided: string, expected: string): boolean =>
  timingSafeEqual(passwordDigest(provided), passwordDigest(expected));

const tokenDigest = (token: string): Buffer => createHmac("sha256", "share-chat-api-token").update(token).digest();

const apiTokenMatches = (provided: string, expected: string): boolean =>
  timingSafeEqual(tokenDigest(provided), tokenDigest(expected));

const bearerToken = (req: IncomingMessage): string | null => {
  const header = req.headers.authorization;
  if (header === undefined || !header.startsWith(BEARER_PREFIX)) return null;
  const token = header.slice(BEARER_PREFIX.length).trim();
  return token.length > 0 ? token : null;
};

const sessionToken = (password: string): string => createHmac("sha256", password).update("share-chat-session").digest("hex");

const constantTimeEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

const parseCookies = (header: string | undefined): Map<string, string> => {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    cookies.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return cookies;
};

export const isAuthenticated = (req: IncomingMessage, config: Config): boolean => {
  const bearer = bearerToken(req);
  if (bearer !== null && config.apiToken !== null && apiTokenMatches(bearer, config.apiToken)) return true;
  if (!config.sharePassword) return true;
  const cookie = parseCookies(req.headers.cookie).get(AUTH_COOKIE);
  return cookie !== undefined && constantTimeEqual(cookie, sessionToken(config.sharePassword));
};

export const clientAddress = (req: IncomingMessage, config: Config): string => {
  if (!config.trustProxy) return req.socket.remoteAddress ?? "unknown";
  const forwarded = req.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const rightmost = value?.split(",").at(-1)?.trim();
  return rightmost && rightmost.length > 0 ? rightmost : req.socket.remoteAddress ?? "unknown";
};

export const isSecureRequest = (req: IncomingMessage, config: Config): boolean => {
  if ((req.socket as { encrypted?: boolean }).encrypted) return true;
  if (!config.trustProxy) return false;
  const forwarded = req.headers["x-forwarded-proto"];
  const proto = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (proto ?? "").split(",")[0]?.trim().toLowerCase() === "https";
};

const cookieAttributes = (req: IncomingMessage, maxAge: number, config: Config): string =>
  `HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isSecureRequest(req, config) ? "; Secure" : ""}`;

export const sessionCookie = (req: IncomingMessage, password: string, config: Config): string =>
  `${AUTH_COOKIE}=${sessionToken(password)}; ${cookieAttributes(req, AUTH_MAX_AGE, config)}`;

export const logoutCookie = (req: IncomingMessage, config: Config): string =>
  `${AUTH_COOKIE}=; ${cookieAttributes(req, 0, config)}`;
