export type S3Config = {
  endpoint: string | undefined;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
  forcePathStyle: boolean;
};

export type Config = {
  port: number;
  host: string;
  dataDir: string;
  sharePassword: string | null;
  apiToken: string | null;
  maxUploadBytes: number;
  retentionDays: number;
  trustProxy: boolean;
  s3: S3Config | null;
};

const numberFrom = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`invalid number: ${value}`);
  return parsed;
};

const optional = (value: string | undefined): string | undefined =>
  value === undefined || value.length === 0 ? undefined : value;

export const readConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const port = numberFrom(env.PORT, 8080);
  if (!Number.isInteger(port) || port > 65_535) throw new Error(`invalid PORT: ${port}`);
  const password = env.SHARE_PASSWORD ?? "";
  const bucket = optional(env.S3_BUCKET);
  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    dataDir: env.DATA_DIR ?? "./data",
    sharePassword: password.length > 0 ? password : null,
    apiToken: optional(env.API_TOKEN) ?? null,
    maxUploadBytes: Math.floor(numberFrom(env.MAX_UPLOAD_MB, 1024) * 1024 * 1024),
    retentionDays: numberFrom(env.RETENTION_DAYS, 0),
    trustProxy: env.TRUST_PROXY === "true" || env.TRUST_PROXY === "1",
    s3:
      bucket === undefined
        ? null
        : {
            endpoint: optional(env.S3_ENDPOINT),
            region: env.S3_REGION ?? "us-east-1",
            bucket,
            prefix: env.S3_PREFIX ?? "share-chat/",
            accessKeyId: optional(env.S3_ACCESS_KEY_ID) ?? optional(env.AWS_ACCESS_KEY_ID),
            secretAccessKey: optional(env.S3_SECRET_ACCESS_KEY) ?? optional(env.AWS_SECRET_ACCESS_KEY),
            forcePathStyle: env.S3_FORCE_PATH_STYLE !== "false",
          },
  };
};
