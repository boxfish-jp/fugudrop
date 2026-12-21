import type { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import type { ByteRange } from "./http/range.js";

export type ListedObject = {
  key: string;
  lastModified: Date | undefined;
};

export type GetResult = {
  body: Readable;
  totalSize: number;
  range: ByteRange | undefined;
};

export type HeadResult = {
  size: number;
};

export type PutOptions = {
  contentType?: string;
  size?: number;
};

export interface ObjectStore {
  get(key: string, range?: string): Promise<GetResult | null>;
  head(key: string): Promise<HeadResult | null>;
  put(key: string, body: Readable | Buffer, options?: PutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<ListedObject[]>;
  close(): Promise<void>;
}

export class InvalidRangeError extends Error {
  readonly size: number;

  constructor(size: number) {
    super("invalid range");
    this.name = "InvalidRangeError";
    this.size = size;
  }
}

const isMissing = (error: unknown): boolean => {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return value.name === "NoSuchKey" || value.name === "NotFound" || value.$metadata?.httpStatusCode === 404;
};

const isInvalidRange = (error: unknown): boolean => {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return value.name === "InvalidRange" || value.$metadata?.httpStatusCode === 416;
};


export type S3Options = {
  endpoint: string | undefined;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string | undefined;
  secretAccessKey: string | undefined;
  forcePathStyle: boolean;
};

export class S3ObjectStore implements ObjectStore {
  private readonly _client: S3Client;
  private readonly _bucket: string;
  private readonly _prefix: string;

  constructor(options: S3Options) {
    this._bucket = options.bucket;
    const prefix = options.prefix.replace(/^\/+/, "");
    this._prefix = prefix.length === 0 || prefix.endsWith("/") ? prefix : `${prefix}/`;

    const config: S3ClientConfig = {
      region: options.region,
      forcePathStyle: options.forcePathStyle,
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    };
    if (options.endpoint !== undefined) config.endpoint = options.endpoint;
    if (options.accessKeyId !== undefined && options.secretAccessKey !== undefined) {
      config.credentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey };
    }
    this._client = new S3Client(config);
  }

  private _key(key: string): string {
    return `${this._prefix}${key}`;
  }

  private _stripPrefix(key: string): string {
    return key.startsWith(this._prefix) ? key.slice(this._prefix.length) : key;
  }

  async get(key: string, range?: string): Promise<GetResult | null> {
    try {
      const output = await this._client.send(
        new GetObjectCommand({
          Bucket: this._bucket,
          Key: this._key(key),
          ...(range === undefined ? {} : { Range: range }),
        }),
      );
      if (!output.Body) return null;
      const body = output.Body as Readable;
      const contentRange = output.ContentRange;
      const match = contentRange === undefined ? null : /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
      if (match) {
        const start = Number(match[1]);
        const end = Number(match[2]);
        const total = Number(match[3]);
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number.isSafeInteger(total)) {
          return { body, totalSize: total, range: { start, end } };
        }
      }
      return { body, totalSize: output.ContentLength ?? 0, range: undefined };
    } catch (error) {
      if (isMissing(error)) return null;
      if (isInvalidRange(error)) throw new InvalidRangeError((await this.head(key))?.size ?? 0);
      throw error;
    }
  }

  async head(key: string): Promise<HeadResult | null> {
    try {
      const output = await this._client.send(new HeadObjectCommand({ Bucket: this._bucket, Key: this._key(key) }));
      return { size: output.ContentLength ?? 0 };
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  async put(key: string, body: Readable | Buffer, options: PutOptions = {}): Promise<void> {
    await this._client.send(
      new PutObjectCommand({
        Bucket: this._bucket,
        Key: this._key(key),
        Body: body,
        ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
        ...(options.size === undefined ? {} : { ContentLength: options.size }),
      }),
    );
  }

  async delete(key: string): Promise<void> {
    try {
      await this._client.send(new DeleteObjectCommand({ Bucket: this._bucket, Key: this._key(key) }));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async list(prefix: string): Promise<ListedObject[]> {
    const found: ListedObject[] = [];
    let token: string | undefined;
    do {
      const output = await this._client.send(
        new ListObjectsV2Command({
          Bucket: this._bucket,
          Prefix: this._key(prefix),
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      );
      for (const item of output.Contents ?? []) {
        if (item.Key) found.push({ key: this._stripPrefix(item.Key), lastModified: item.LastModified });
      }
      token = output.IsTruncated ? output.NextContinuationToken : undefined;
    } while (token);
    return found.sort((left, right) => left.key.localeCompare(right.key));
  }

  async close(): Promise<void> {
    this._client.destroy();
  }
}
