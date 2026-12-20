import { once } from "node:events";
import type { Server } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { readConfig, type Config } from "./config.js";
import { LocalObjectStore, S3ObjectStore } from "./object_store.js";
import { Storage } from "./storage.js";

export type RunningServer = {
  server: Server;
  storage: Storage;
  close: () => Promise<void>;
};

export const startChatServer = async (config: Config): Promise<RunningServer> => {
  if (config.apiToken !== null && config.sharePassword === null) {
    process.stderr.write(
      "share-chat: API_TOKEN is set but SHARE_PASSWORD is not; authentication stays disabled\n",
    );
  }
  const logRetentionFailure = (error: unknown): void => {
    process.stderr.write(`share-chat: retention failed: ${String(error)}\n`);
  };
  const store = config.s3 ? new S3ObjectStore(config.s3) : new LocalObjectStore(config.dataDir);
  const storage = new Storage(store, join(config.dataDir, "tmp"));
  await storage.init();
  if (config.retentionDays > 0) await storage.prune(config.retentionDays).catch(logRetentionFailure);

  const app = createApp({ config, storage });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }) as Server;
  if (!server.listening) await once(server, "listening");

  const retentionTimer =
    config.retentionDays > 0
      ? setInterval(() => {
          storage.prune(config.retentionDays).catch(logRetentionFailure);
        }, 3_600_000)
      : null;
  retentionTimer?.unref();

  const close = async (): Promise<void> => {
    if (retentionTimer) clearInterval(retentionTimer);
    const closed = new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server.closeAllConnections();
    await closed;
    await storage.close();
  };

  return { server, storage, close };
};

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const config = readConfig();
  const running = await startChatServer(config);
  process.stdout.write(`share-chat listening on http://${config.host}:${config.port}\n`);
  const shutdown = (): void => {
    running.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
