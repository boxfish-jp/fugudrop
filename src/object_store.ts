import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { parseRange } from "./http/range.js";

export type GetResult = {
  body: Readable;
  size: number;
  contentType?: string;
  contentRange?: string;
};

export type HeadResult = {
  size: number;
  contentType?: string;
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
  list(prefix: string): Promise<string[]>;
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

export class LocalObjectStore implements ObjectStore {
  private readonly _root: string;

  constructor(root: string) {
    this._root = resolve(root);
  }

  private _path(key: string): string {
    const candidate = resolve(this._root, key);
    if (candidate !== this._root && !candidate.startsWith(`${this._root}${sep}`)) throw new Error(`invalid key: ${key}`);
    return candidate;
  }

  async get(key: string, range?: string): Promise<GetResult | null> {
    const path = this._path(key);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) return null;
    if (range === undefined) return { body: createReadStream(path), size: info.size };
    const parsed = parseRange(range, info.size);
    if (parsed === "invalid") throw new InvalidRangeError(info.size);
    if (parsed === null) return { body: createReadStream(path), size: info.size };
    return {
      body: createReadStream(path, { start: parsed.start, end: parsed.end }),
      size: parsed.end - parsed.start + 1,
      contentRange: `bytes ${parsed.start}-${parsed.end}/${info.size}`,
    };
  }

  async head(key: string): Promise<HeadResult | null> {
    const info = await stat(this._path(key)).catch(() => null);
    return info?.isFile() ? { size: info.size } : null;
  }

  async put(key: string, body: Readable | Buffer, _options: PutOptions = {}): Promise<void> {
    const path = this._path(key);
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      if (Buffer.isBuffer(body)) {
        await writeFile(temporary, body);
      } else {
        await pipeline(body, createWriteStream(temporary));
      }
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await unlink(this._path(key)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }

  async list(prefix: string): Promise<string[]> {
    const found: string[] = [];
    const walk = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch(() => null);
      if (!entries) return;
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walk(path);
        else found.push(relative(this._root, path).split(sep).join("/"));
      }
    };
    await walk(this._path(prefix));
    return found.sort();
  }
}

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
    if (options.accessKeyId && options.secretAccessKey) {
      config.credentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey };
    }
    this._client = new S3Client(config);
  }

  private _key(key: string): string {
    return `${this._prefix}${key}`;
  }

  private _logical(key: string): string {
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
      return {
        body: output.Body as Readable,
        size: output.ContentLength ?? 0,
        ...(output.ContentType === undefined ? {} : { contentType: output.ContentType }),
        ...(output.ContentRange === undefined ? {} : { contentRange: output.ContentRange }),
      };
    } catch (error) {
      if (isMissing(error)) return null;
      if (isInvalidRange(error)) throw new InvalidRangeError((await this.head(key))?.size ?? 0);
      throw error;
    }
  }

  async head(key: string): Promise<HeadResult | null> {
    try {
      const output = await this._client.send(new HeadObjectCommand({ Bucket: this._bucket, Key: this._key(key) }));
      return {
        size: output.ContentLength ?? 0,
        ...(output.ContentType === undefined ? {} : { contentType: output.ContentType }),
      };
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

  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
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
        if (item.Key) keys.push(this._logical(item.Key));
      }
      token = output.IsTruncated ? output.NextContinuationToken : undefined;
    } while (token);
    return keys.sort();
  }
}
