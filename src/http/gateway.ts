import http from "node:http";
import zlib from "node:zlib";
import { GitForAgentsConfig, createConfig } from "../config.js";
import { PackWorkerPool } from "../git/pack-parser.js";
import { concatBytes } from "../git/oid.js";
import { RepoResolver } from "../repo/repo-resolver.js";
import { DisposableDiskCacheObjectStore } from "../storage/cached-object-store.js";
import { ObjectStore } from "../storage/object-store.js";
import { S3ObjectStore } from "../storage/s3-object-store.js";
import {
  formatStreamingUploadResponseV1,
  handleReceivePack,
  handleUploadPackV1,
  parseUploadPackV1,
  renderInfoRefsV1,
  wantsAreAllTips,
} from "./protocol-v1.js";
import {
  formatStreamingUploadResponseV2,
  handleFetchV2,
  handleLsRefsV2,
  parseUploadPackV2,
  renderInfoRefsV2,
} from "./protocol-v2.js";

async function readRequestBody(req: http.IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks);
  const enc = (req.headers["content-encoding"] ?? "").toString().toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") {
    const gunzipped = zlib.gunzipSync(raw);
    return new Uint8Array(gunzipped.buffer, gunzipped.byteOffset, gunzipped.byteLength);
  }
  if (enc === "deflate") {
    const inflated = zlib.inflateSync(raw);
    return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  }
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function isProtocolV2(req: http.IncomingMessage): boolean {
  const hdr = req.headers["git-protocol"];
  const val = Array.isArray(hdr) ? hdr.join(" ") : hdr ?? "";
  return val.includes("version=2");
}

function parseRepoRoute(pathname: string): { repoId: string; endpoint: string } | null {
  // Match /<repoId>.git/info/refs or /<repoId>/info/refs etc.
  const m = pathname.match(/^\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
  if (!m) return null;
  return { repoId: decodeURIComponent(m[1]), endpoint: m[2] };
}

/**
 * Read the 12-byte pack header from an async stream to extract `objectCount`,
 * and return an async iterable yielding the full unmodified byte stream.
 */
async function prepareStreamingPack(src: AsyncIterable<Uint8Array>): Promise<{
  objectCount: number | null;
  packStream: AsyncIterable<Uint8Array>;
}> {
  const iter = src[Symbol.asyncIterator]();
  const prefix: Uint8Array[] = [];
  let prefixLen = 0;

  while (prefixLen < 12) {
    const step = await iter.next();
    if (step.done) break;
    prefix.push(step.value);
    prefixLen += step.value.byteLength;
  }

  const headBuf = concatBytes(prefix);
  let objectCount: number | null = null;
  if (headBuf.byteLength >= 12) {
    const view = new DataView(headBuf.buffer, headBuf.byteOffset, headBuf.byteLength);
    objectCount = view.getUint32(8, false);
  }

  async function* replay(): AsyncIterable<Uint8Array> {
    if (headBuf.byteLength > 0) {
      yield headBuf;
    }
    while (true) {
      const step = await iter.next();
      if (step.done) break;
      yield step.value;
    }
  }

  return { objectCount, packStream: replay() };
}

async function writeChunk(res: http.ServerResponse, chunk: Uint8Array): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    throw new Error("Client disconnected before response completed");
  }
  if (res.write(chunk)) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      res.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Response stream closed while waiting for drain"));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    res.once("error", onError);
  });
}

export class GitForAgentsGateway {
  public readonly server: http.Server;

  constructor(
    public readonly config: GitForAgentsConfig,
    public readonly objectStore: ObjectStore,
    public readonly workerPool: PackWorkerPool,
    public readonly resolver: RepoResolver,
  ) {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        console.error(`[git-for-agents] HTTP 500 on ${req.method} ${req.url}:`, err);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "text/plain" });
        }
        res.end(err instanceof Error ? err.message : String(err));
      });
    });
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 120_000;
  }

  async listen(port = this.config.port, host = this.config.host): Promise<{ port: number; host: string; baseUrl: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unexpected server address");
    }
    return {
      port: addr.port,
      host: addr.address,
      baseUrl: `http://${addr.address}:${addr.port}`,
    };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await this.resolver.closeAll();
    await this.workerPool.close();
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // Health check
    if (method === "GET" && url.pathname === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          activeRepos: this.resolver.activeRepoIds,
          objectStoreMetrics: this.objectStore.metrics,
          cacheStats:
            this.objectStore instanceof DisposableDiskCacheObjectStore
              ? this.objectStore.cacheStats
              : null,
        }),
      );
      return;
    }

    // Admin endpoints for maintenance, observability, and testing
    const adminMatch = url.pathname.match(/^\/_admin\/repos\/([^/]+)\/(flush|sweep|stats|evict)$/);
    if (adminMatch) {
      const repoId = decodeURIComponent(adminMatch[1]);
      const action = adminMatch[2];
      await this.handleAdmin(method, repoId, action, res);
      return;
    }

    const route = parseRepoRoute(url.pathname);
    if (!route) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }

    const { engine, release } = await this.resolver.acquire(route.repoId);
    try {
      // 1. GET /<repo>.git/info/refs?service=git-upload-pack|git-receive-pack
      if (method === "GET" && route.endpoint === "info/refs") {
        const service = url.searchParams.get("service");
        if (service !== "git-upload-pack" && service !== "git-receive-pack") {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("Unsupported or missing service query parameter");
          return;
        }

        const v2 = service === "git-upload-pack" && isProtocolV2(req);
        const body = v2 ? renderInfoRefsV2() : await renderInfoRefsV1(engine, service);
        res.writeHead(200, {
          "content-type": `application/x-${service}-advertisement`,
          "cache-control": "no-cache",
        });
        res.end(body);
        return;
      }

      // 2. POST /<repo>.git/git-receive-pack
      if (method === "POST" && route.endpoint === "git-receive-pack") {
        const body = await readRequestBody(req);
        const reply = await handleReceivePack(engine, body);
        res.writeHead(200, {
          "content-type": "application/x-git-receive-pack-result",
          "cache-control": "no-cache",
        });
        res.end(reply);
        return;
      }

      // 3. POST /<repo>.git/git-upload-pack
      if (method === "POST" && route.endpoint === "git-upload-pack") {
        const body = await readRequestBody(req);
        const v2 = isProtocolV2(req);

        if (v2) {
          const parsed = parseUploadPackV2(body);
          if (parsed.command === "ls-refs") {
            const out = await handleLsRefsV2(engine, parsed);
            res.writeHead(200, {
              "content-type": "application/x-git-upload-pack-result",
              "cache-control": "no-cache",
            });
            res.end(out);
            return;
          }
          if (parsed.command === "fetch") {
            // Full Clone Fast Path: check cached refsSnapshot + ObjectStore clone-cache WITHOUT touching SQLite!
            const snap = engine.getRefsSnapshotCached();
            const hasDepth =
              parsed.deepen > 0 || (parsed.deepenSince ?? 0) > 0 || parsed.deepenNot.length > 0;
            const isFastCandidate =
              parsed.done &&
              parsed.haves.length === 0 &&
              parsed.clientShallows.length === 0 &&
              !hasDepth &&
              parsed.wantRefs.length === 0 &&
              wantsAreAllTips(snap, parsed.wants) &&
              snap.refsVersion.length > 0;

            if (isFastCandidate) {
              const cacheKey = `repos/${engine.repoId}/clone-cache/${snap.refsVersion}.pack`;
              const stream = await this.objectStore.getStream(cacheKey);
              if (stream) {
                engine.cloneCacheHits++;
                const { objectCount, packStream } = await prepareStreamingPack(stream);
                res.writeHead(200, {
                  "content-type": "application/x-git-upload-pack-result",
                  "cache-control": "no-cache",
                  "x-pack-cache": "hit",
                });
                for await (const frame of formatStreamingUploadResponseV2({
                  packStream,
                  noProgress: parsed.noProgress,
                  objectCount,
                })) {
                  await writeChunk(res, frame);
                }
                res.end();
                return;
              }
            }

            const { chunks, cacheMissComputed } = await handleFetchV2(engine, parsed);
            res.writeHead(200, {
              "content-type": "application/x-git-upload-pack-result",
              "cache-control": "no-cache",
              ...(cacheMissComputed ? { "x-pack-cache": "miss" } : {}),
            });
            for (const c of chunks) {
              await writeChunk(res, c);
            }
            res.end();
            return;
          }
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("Unknown protocol v2 command");
          return;
        }

        // Protocol v1 upload-pack
        const parsedV1 = parseUploadPackV1(body);
        const snap = engine.getRefsSnapshotCached();
        const hasDepthV1 =
          parsedV1.deepen > 0 || (parsedV1.deepenSince ?? 0) > 0 || parsedV1.deepenNot.length > 0;
        const useSideband = parsedV1.caps.has("side-band-64k") || parsedV1.caps.has("side-band");
        const isFastCandidateV1 =
          parsedV1.done &&
          useSideband &&
          parsedV1.haves.length === 0 &&
          parsedV1.clientShallows.length === 0 &&
          !hasDepthV1 &&
          wantsAreAllTips(snap, parsedV1.wants) &&
          snap.refsVersion.length > 0;

        if (isFastCandidateV1) {
          const cacheKey = `repos/${engine.repoId}/clone-cache/${snap.refsVersion}.pack`;
          const stream = await this.objectStore.getStream(cacheKey);
          if (stream) {
            engine.cloneCacheHits++;
            const { objectCount, packStream } = await prepareStreamingPack(stream);
            res.writeHead(200, {
              "content-type": "application/x-git-upload-pack-result",
              "cache-control": "no-cache",
              "x-pack-cache": "hit",
            });
            for await (const frame of formatStreamingUploadResponseV1({
              packStream,
              noProgress: parsedV1.caps.has("no-progress"),
              objectCount,
            })) {
              await writeChunk(res, frame);
            }
            res.end();
            return;
          }
        }

        const { chunks, cacheMissComputed } = await handleUploadPackV1(engine, parsedV1);
        res.writeHead(200, {
          "content-type": "application/x-git-upload-pack-result",
          "cache-control": "no-cache",
          ...(cacheMissComputed ? { "x-pack-cache": "miss" } : {}),
        });
        for (const c of chunks) {
          await writeChunk(res, c);
        }
        res.end();
        return;
      }

      res.writeHead(405, { "content-type": "text/plain" });
      res.end("Method not allowed");
    } finally {
      release();
    }
  }

  private async handleAdmin(
    method: string,
    repoId: string,
    action: string,
    res: http.ServerResponse,
  ): Promise<void> {
    if (action === "stats" && method === "GET") {
      const engine = await this.resolver.get(repoId);
      const stats = await engine.getStats();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(stats));
      return;
    }
    if (action === "flush" && method === "POST") {
      const engine = await this.resolver.get(repoId);
      const outcome = await engine.flushInlinePacks();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(outcome));
      return;
    }
    if (action === "sweep" && method === "POST") {
      const engine = await this.resolver.get(repoId);
      const outcome = await engine.sweepOrphanPacks();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(outcome));
      return;
    }
    if (action === "evict" && method === "POST") {
      const evicted = await this.resolver.evict(repoId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ evicted }));
      return;
    }
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("Invalid admin request");
  }
}

export async function startGitForAgentsServer(
  overrides: Partial<GitForAgentsConfig> = {},
  objectStoreOverride?: ObjectStore,
): Promise<{
  gateway: GitForAgentsGateway;
  baseUrl: string;
  objectStore: ObjectStore;
  cacheStore: DisposableDiskCacheObjectStore | null;
  resolver: RepoResolver;
  close: () => Promise<void>;
}> {
  const config = createConfig(overrides);
  let objectStore: ObjectStore;
  let cacheStore: DisposableDiskCacheObjectStore | null = null;

  if (objectStoreOverride) {
    objectStore = objectStoreOverride;
    if (objectStoreOverride instanceof DisposableDiskCacheObjectStore) {
      cacheStore = objectStoreOverride;
    }
  } else {
    if (!config.s3) {
      throw new Error(
        "Git for Agents requires S3 configuration (`config.s3` or S3_ENDPOINT/S3_BUCKET env vars); durable local disk storage is disabled.",
      );
    }
    const s3 = new S3ObjectStore(config.s3);
    if (config.cacheDir) {
      cacheStore = new DisposableDiskCacheObjectStore(s3, config.cacheDir, config.cacheMaxBytes);
      objectStore = cacheStore;
    } else {
      objectStore = s3;
    }
  }

  const workerPool = new PackWorkerPool(config.workerPoolSize);
  const resolver = new RepoResolver(config, objectStore, workerPool);
  const gateway = new GitForAgentsGateway(config, objectStore, workerPool, resolver);
  const bound = await gateway.listen(config.port, config.host);

  return {
    gateway,
    baseUrl: bound.baseUrl,
    objectStore,
    cacheStore,
    resolver,
    close: () => gateway.close(),
  };
}

// Compatibility for callers using the original server API.
export { GitForAgentsGateway as DurableGitGateway, startGitForAgentsServer as startDurableGitServer };
