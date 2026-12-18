export type Config = {
  port: number;
  host: string;
  dataDir: string;
  sharePassword: string | null;
  maxUploadBytes: number;
  retentionDays: number;
  trustProxy: boolean;
};

const numberFrom = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`invalid number: ${value}`);
  return parsed;
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const port = numberFrom(env.PORT, 8080);
  if (!Number.isInteger(port) || port > 65_535) throw new Error(`invalid PORT: ${port}`);
  const password = env.SHARE_PASSWORD ?? "";
  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    dataDir: env.DATA_DIR ?? "./data",
    sharePassword: password.length > 0 ? password : null,
    maxUploadBytes: Math.floor(numberFrom(env.MAX_UPLOAD_MB, 1024) * 1024 * 1024),
    retentionDays: numberFrom(env.RETENTION_DAYS, 0),
    trustProxy: env.TRUST_PROXY === "true" || env.TRUST_PROXY === "1",
  };
};
