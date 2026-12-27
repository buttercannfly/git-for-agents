import { startGitForAgentsServer } from "./http/gateway.js";
import type { S3ObjectStoreConfig } from "./storage/s3-object-store.js";

const isMain = import.meta.url === `file://${process.argv[1]}`;

if (isMain) {
  const port = parseInt(process.env.PORT ?? "8787", 10);
  const host = process.env.HOST ?? "127.0.0.1";
  const dataDir = process.env.DATA_DIR;

  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const region = process.env.S3_REGION ?? "us-east-1";
  const accessKeyId = process.env.S3_ACCESS_KEY_ID;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    console.error(
      "Missing required S3 configuration. Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY.",
    );
    process.exit(1);
  }

  const s3: S3ObjectStoreConfig = {
    endpoint,
    bucket,
    region,
    accessKeyId,
    secretAccessKey,
    ...(process.env.S3_KEY_PREFIX ? { keyPrefix: process.env.S3_KEY_PREFIX } : {}),
    ...(process.env.S3_FORCE_PATH_STYLE === "false" ? { forcePathStyle: false } : {}),
  };

  const cacheEnv = process.env.CACHE_DIR;
  const cacheDir =
    cacheEnv === "none" || cacheEnv === "false"
      ? null
      : cacheEnv
        ? cacheEnv
        : undefined;
  const cacheMaxMb = parseInt(process.env.CACHE_MAX_MB ?? "256", 10);

  startGitForAgentsServer({
    port,
    host,
    ...(dataDir ? { dataDir } : {}),
    s3,
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    cacheMaxBytes: (Number.isFinite(cacheMaxMb) ? cacheMaxMb : 256) * 1024 * 1024,
  })
    .then(({ baseUrl, cacheStore, close }) => {
      console.log(
        `git-for-agents server listening at ${baseUrl} (SQLite + S3=${bucket}${cacheStore ? `, cache=${cacheStore.cacheDir}` : ", cache=disabled"})`,
      );
      const shutdown = async () => {
        await close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
    })
    .catch((err) => {
      console.error("Failed to start git-for-agents server:", err);
      process.exit(1);
    });
}
