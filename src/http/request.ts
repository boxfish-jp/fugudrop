import type { HonoRequest } from "hono";

export type JsonBody = { kind: "ok"; value: unknown } | { kind: "invalid" } | { kind: "error" };

export const readJson = async (req: HonoRequest): Promise<JsonBody> => {
  const raw = await req.text().catch(() => null);
  if (raw === null) return { kind: "error" };
  try {
    return { kind: "ok", value: JSON.parse(raw) };
  } catch {
    return { kind: "invalid" };
  }
};
