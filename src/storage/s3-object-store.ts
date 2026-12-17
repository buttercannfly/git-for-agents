import crypto from "node:crypto";
import {
  ObjectNotFoundError,
  ObjectStore,
  ObjectStoreMetrics,
  normalizeObjectKey,
  normalizePrefix,
} from "./object-store.js";

export interface S3ObjectStoreConfig {
  endpoint: string; // e.g. https://s3.us-east-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  keyPrefix?: string;
  forcePathStyle?: boolean;
}

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Uint8Array | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodePathSegments(pathStr: string): string {
  return pathStr
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function formatAmzDates(now = new Date()): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Dependency-free S3 / Cloudflare R2 ObjectStore using native `fetch` + AWS Signature V4.
 */
export class S3ObjectStore implements ObjectStore {
  private readonly cfg: S3ObjectStoreConfig;
  private readonly baseUrl: URL;
  private readonly keyPrefix: string;
  public readonly metrics: ObjectStoreMetrics = {
    puts: 0,
    putBytes: 0,
    gets: 0,
    getBytes: 0,
    getRanges: 0,
    rangeBytes: 0,
    deletes: 0,
    streamHits: 0,
  };

  constructor(cfg: S3ObjectStoreConfig) {
    this.cfg = cfg;
    this.baseUrl = new URL(cfg.endpoint);
    this.keyPrefix = cfg.keyPrefix ? normalizePrefix(cfg.keyPrefix) : "";
    if (this.keyPrefix && !this.keyPrefix.endsWith("/")) {
      this.keyPrefix += "/";
    }
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${normalizeObjectKey(key)}`;
  }

  private stripKeyPrefix(full: string): string {
    if (this.keyPrefix && full.startsWith(this.keyPrefix)) {
      return full.slice(this.keyPrefix.length);
    }
    return full;
  }

  private buildRequestUrl(keyPath: string | null, query: Record<string, string> = {}): {
    url: string;
    host: string;
    canonicalUri: string;
    canonicalQuery: string;
  } {
    const forcePathStyle = this.cfg.forcePathStyle ?? true;
    const basePath = this.baseUrl.pathname.replace(/\/+$/, "");
    let host = this.baseUrl.host;
    let rawUriPath: string;

    if (forcePathStyle) {
      rawUriPath = keyPath ? `${basePath}/${this.cfg.bucket}/${keyPath}` : `${basePath}/${this.cfg.bucket}`;
    } else {
      host = `${this.cfg.bucket}.${this.baseUrl.host}`;
      rawUriPath = keyPath ? `${basePath}/${keyPath}` : `${basePath}/`;
    }
    const canonicalUri = encodePathSegments(rawUriPath.startsWith("/") ? rawUriPath : `/${rawUriPath}`);

    const sortedQueryKeys = Object.keys(query).sort();
    const canonicalQuery = sortedQueryKeys
      .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(query[k])}`)
      .join("&");

    const url = `${this.baseUrl.protocol}//${host}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
    return { url, host, canonicalUri, canonicalQuery };
  }

  private async signedFetch(
    method: string,
    keyPath: string | null,
    opts: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: Uint8Array;
    } = {},
  ): Promise<Response> {
    const { url, host, canonicalUri, canonicalQuery } = this.buildRequestUrl(keyPath, opts.query);
    const { amzDate, dateStamp } = formatAmzDates();
    const payloadHash = sha256Hex(opts.body ?? new Uint8Array(0));

    const headers: Record<string, string> = {
      host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      ...(opts.headers ?? {}),
    };
    if (this.cfg.sessionToken) {
      headers["x-amz-security-token"] = this.cfg.sessionToken;
    }

    const lowerEntries = Object.entries(headers)
      .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const canonicalHeaders = lowerEntries.map(([k, v]) => `${k}:${v}\n`).join("");
    const signedHeaders = lowerEntries.map(([k]) => k).join(";");

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${this.cfg.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.cfg.region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = hmacSha256(kSigning, stringToSign).toString("hex");

    const authHeader =
      `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const fetchHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() !== "host") {
        fetchHeaders[k] = v;
      }
    }
    fetchHeaders.Authorization = authHeader;

    const bodyInit =
      opts.body === undefined
        ? undefined
        : opts.body.buffer instanceof ArrayBuffer
          ? new Uint8Array(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength)
          : new Uint8Array(opts.body);

    return fetch(url, {
      method,
      headers: fetchHeaders,
      body: bodyInit,
    });
  }

  async ensureBucket(): Promise<void> {
    const res = await this.signedFetch("PUT", null);
    const txt = await res.text().catch(() => "");
    if (res.ok || res.status === 409 || txt.includes("BucketAlreadyOwnedByYou") || txt.includes("BucketAlreadyExists")) {
      return;
    }
    throw new Error(`S3 CreateBucket ${this.cfg.bucket} failed (${res.status}): ${txt}`);
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const fk = this.fullKey(key);
    const res = await this.signedFetch("PUT", fk, {
      headers: { "content-type": "application/octet-stream" },
      body: data,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`S3 PUT ${fk} failed (${res.status}): ${txt}`);
    }
    await res.body?.cancel();
    this.metrics.puts++;
    this.metrics.putBytes += data.byteLength;
  }

  async get(key: string): Promise<Uint8Array> {
    const fk = this.fullKey(key);
    const res = await this.signedFetch("GET", fk);
    if (res.status === 404) {
      await res.body?.cancel();
      throw new ObjectNotFoundError(key);
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`S3 GET ${fk} failed (${res.status}): ${txt}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    this.metrics.gets++;
    this.metrics.getBytes += buf.byteLength;
    return buf;
  }

  async getRange(key: string, offset: number, len: number): Promise<Uint8Array> {
    if (len === 0) return new Uint8Array(0);
    const fk = this.fullKey(key);
    const end = offset + len - 1;
    const res = await this.signedFetch("GET", fk, {
      headers: { range: `bytes=${offset}-${end}` },
    });
    if (res.status === 404) {
      await res.body?.cancel();
      throw new ObjectNotFoundError(key);
    }
    if (res.status !== 206 && res.status !== 200) {
      const txt = await res.text().catch(() => "");
      throw new Error(`S3 GET Range ${fk} failed (${res.status}): ${txt}`);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    const slice = res.status === 200 ? buf.subarray(offset, offset + len) : buf;
    if (slice.byteLength !== len) {
      throw new Error(`S3 range short read for ${key}: got ${slice.byteLength}, expected ${len}`);
    }
    this.metrics.getRanges++;
    this.metrics.rangeBytes += len;
    return slice;
  }

  async delete(key: string): Promise<void> {
    const fk = this.fullKey(key);
    const res = await this.signedFetch("DELETE", fk);
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DELETE ${fk} failed (${res.status})`);
    }
    this.metrics.deletes++;
  }

  async exists(key: string): Promise<boolean> {
    const fk = this.fullKey(key);
    const res = await this.signedFetch("HEAD", fk);
    await res.body?.cancel();
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`S3 HEAD ${fk} failed (${res.status})`);
    return true;
  }

  async getStream(key: string): Promise<AsyncIterable<Uint8Array> | null> {
    const fk = this.fullKey(key);
    const res = await this.signedFetch("GET", fk);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`S3 stream GET ${fk} failed (${res.status})`);
    }
    this.metrics.streamHits++;
    const reader = res.body.getReader();
    async function* streamIter(): AsyncIterable<Uint8Array> {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    }
    return streamIter();
  }

  async listPrefix(prefix: string): Promise<string[]> {
    const norm = `${this.keyPrefix}${normalizePrefix(prefix)}`;
    const keys: string[] = [];
    let continuationToken: string | undefined;

    do {
      const query: Record<string, string> = {
        "list-type": "2",
        prefix: norm,
      };
      if (continuationToken) {
        query["continuation-token"] = continuationToken;
      }
      const res = await this.signedFetch("GET", null, { query });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`S3 ListObjectsV2 failed (${res.status}): ${txt}`);
      }
      const xml = await res.text();
      const keyMatches = xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g);
      for (const m of keyMatches) {
        keys.push(this.stripKeyPrefix(decodeXmlEntities(m[1])));
      }
      const truncatedMatch = xml.match(/<IsTruncated>(true|false)<\/IsTruncated>/);
      const tokenMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
      continuationToken = truncatedMatch?.[1] === "true" && tokenMatch
        ? decodeXmlEntities(tokenMatch[1])
        : undefined;
    } while (continuationToken);

    keys.sort();
    return keys;
  }
}
