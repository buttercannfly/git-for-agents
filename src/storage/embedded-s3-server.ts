import http from "node:http";

/**
 * Lightweight in-process S3-compatible HTTP server (AWS SigV4 auth header checked,
 * PUT/GET/Range/HEAD/DELETE/ListObjectsV2/CreateBucket) for unit tests and 5-pillar
 * formal verification against real `S3ObjectStore` + `DisposableDiskCacheObjectStore`.
 */
export class EmbeddedS3Server {
  private readonly buckets = new Map<string, Map<string, Buffer>>();
  private readonly server: http.Server;
  public endpoint = "";

  constructor(private readonly defaultBucket = "git-for-agents-test") {
    this.buckets.set(defaultBucket, new Map());
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address() as { port: number };
    this.endpoint = `http://127.0.0.1:${addr.port}`;
    return this.endpoint;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = req.headers.authorization ?? "";
    if (!auth.startsWith("AWS4-HMAC-SHA256")) {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code></Error>");
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const rawPath = url.pathname.replace(/^\/+/, "");
    const slashIdx = rawPath.indexOf("/");
    const bucketName = decodeURIComponent(slashIdx >= 0 ? rawPath.slice(0, slashIdx) : rawPath);
    const key = slashIdx >= 0 ? decodeURIComponent(rawPath.slice(slashIdx + 1)) : "";

    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const body = Buffer.concat(chunks);

    // CreateBucket: PUT /<bucket>
    if (req.method === "PUT" && !key) {
      if (!this.buckets.has(bucketName)) {
        this.buckets.set(bucketName, new Map());
      }
      res.writeHead(200);
      res.end();
      return;
    }

    const store = this.buckets.get(bucketName);
    if (!store) {
      res.writeHead(404, { "content-type": "application/xml" });
      res.end("<Error><Code>NoSuchBucket</Code></Error>");
      return;
    }

    // ListObjectsV2: GET /<bucket>?list-type=2&prefix=...
    if (req.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const maxKeys = parseInt(url.searchParams.get("max-keys") ?? "1000", 10) || 1000;
      const token = url.searchParams.get("continuation-token");
      const allKeys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .sort();
      const startIdx = token ? parseInt(token, 10) || 0 : 0;
      const page = allKeys.slice(startIdx, startIdx + maxKeys);
      const isTruncated = startIdx + page.length < allKeys.length;
      const nextToken = isTruncated ? String(startIdx + page.length) : "";
      const contents = page
        .map((k) => `<Contents><Key>${escapeXml(k)}</Key><Size>${store.get(k)!.byteLength}</Size></Contents>`)
        .join("");

      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(bucketName)}</Name><IsTruncated>${isTruncated}</IsTruncated>${isTruncated ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`,
      );
      return;
    }

    if (req.method === "PUT") {
      store.set(key, body);
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.method === "HEAD") {
      const val = store.get(key);
      if (!val) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-length": String(val.byteLength) });
      res.end();
      return;
    }

    if (req.method === "GET") {
      const val = store.get(key);
      if (!val) {
        res.writeHead(404, { "content-type": "application/xml" });
        res.end("<Error><Code>NoSuchKey</Code></Error>");
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = Math.min(val.byteLength - 1, parseInt(m[2], 10));
          const slice = val.subarray(start, end + 1);
          res.writeHead(206, {
            "content-range": `bytes ${start}-${end}/${val.byteLength}`,
            "content-length": String(slice.byteLength),
          });
          res.end(slice);
          return;
        }
      }
      res.writeHead(200, { "content-length": String(val.byteLength) });
      res.end(val);
      return;
    }

    if (req.method === "DELETE") {
      store.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  }
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
