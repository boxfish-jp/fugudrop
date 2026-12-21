import type { S3Options } from "./object_store.js";

export type Config = {
  port: number;
  host: string;
  dataDir: string;
  maxUploadBytes: number;
  retentionDays: number;
  s3: S3Options | null;
};

const numberFrom = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`invalid number: ${value}`);
  return parsed;
};

const optional = (value: string | undefined): string | undefined =>
  value === undefined || value.length === 0 ? undefined : value;

const credentialsFrom = (env: NodeJS.ProcessEnv): { accessKeyId: string | undefined; secretAccessKey: string | undefined } => {
  const s3Key = optional(env.S3_ACCESS_KEY_ID);
  const s3Secret = optional(env.S3_SECRET_ACCESS_KEY);
  if (s3Key !== undefined || s3Secret !== undefined) {
    if (s3Key === undefined || s3Secret === undefined) {
      throw new Error("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together");
    }
    return { accessKeyId: s3Key, secretAccessKey: s3Secret };
  }

  const awsKey = optional(env.AWS_ACCESS_KEY_ID);
  const awsSecret = optional(env.AWS_SECRET_ACCESS_KEY);
  if (awsKey !== undefined || awsSecret !== undefined) {
    if (awsKey === undefined || awsSecret === undefined) {
      throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together");
    }
    return { accessKeyId: awsKey, secretAccessKey: awsSecret };
  }

  return { accessKeyId: undefined, secretAccessKey: undefined };
};

export const readConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  const port = numberFrom(env.PORT, 8080);
  if (!Number.isInteger(port) || port > 65_535) throw new Error(`invalid PORT: ${port}`);
  const maxUploadBytes = Math.floor(numberFrom(env.MAX_UPLOAD_MB, 1024) * 1024 * 1024);
  const bucket = optional(env.S3_BUCKET);
  if (bucket !== undefined && maxUploadBytes > 5 * 1024 * 1024 * 1024) {
    throw new Error("MAX_UPLOAD_MB must be 5120 or less in S3 mode");
  }
  const credentials =
    bucket === undefined ? { accessKeyId: undefined, secretAccessKey: undefined } : credentialsFrom(env);

  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    dataDir: env.DATA_DIR ?? "./data",
    maxUploadBytes,
    retentionDays: numberFrom(env.RETENTION_DAYS, 0),
    s3:
      bucket === undefined
        ? null
        : {
            endpoint: optional(env.S3_ENDPOINT),
            region: optional(env.S3_REGION) ?? "us-east-1",
            bucket,
            prefix: env.S3_PREFIX ?? "share-chat/",
            ...credentials,
            forcePathStyle: env.S3_FORCE_PATH_STYLE !== "false",
          },
  };
};
