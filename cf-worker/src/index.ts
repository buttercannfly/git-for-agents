import zlib from "node:zlib";
import { bytesToHex } from "../../src/git/oid.js";
import { PackWorkerResult, parseAndVerifyPackSync } from "../../src/git/pack-core.js";
import {
  DO_FLUSH_INLINE_BYTES,
  DO_FLUSH_INLINE_COUNT,
  DO_INLINE_PACK_THRESHOLD,
  DO_MAX_DELTA_DEPTH,
  RepoDurableObject,
} from "./repo-do.js";
import {
  createR2StreamingUploadResponse,
  formatReceivePackReport,
  parseReceivePackRequest,
  parseUploadPackV1,
  parseUploadPackV2,
  renderInfoRefsV2,
  wantsAreAllTips,
} from "./protocol.js";

export { RepoDurableObject };

function parseRepoRoute(pathname: string): { repoId: string; endpoint: string } | null {
  const m = pathname.match(/^\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/);
  if (!m) return null;
  const repoId = decodeURIComponent(m[1]);
  if (!repoId || repoId.includes("..") || repoId.includes("/") || repoId.includes("\\") || repoId.includes("\0")) {
    return null;
  }
  return { repoId, endpoint: m[2] };
}

function isProtocolV2(req: Request): boolean {
  const val = req.headers.get("git-protocol") ?? "";
  return val.includes("version=2");
}

async function readDecompressedBody(req: Request): Promise<Uint8Array> {
  const ab = await req.arrayBuffer();
  const raw = new Uint8Array(ab);
  const enc = (req.headers.get("content-encoding") ?? "").toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") {
    const out = zlib.gunzipSync(raw);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  if (enc === "deflate") {
    const out = zlib.inflateSync(raw);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  return raw;
}

function toResponseBody(u8: Uint8Array): BodyInit {
  if (u8.buffer instanceof ArrayBuffer) {
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
      ? u8.buffer
      : u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
  }
  return new Uint8Array(u8);
}

interface TimingMeta {
  colo: string;
  parseMs: number;
  r2Ms: number;
  doMs: number;
  totalMs: number;
}

function withTimingHeaders(base: Record<string, string>, t: TimingMeta): Record<string, string> {
  return {
    ...base,
    "x-colo": t.colo,
    "x-parse-ms": t.parseMs.toFixed(2),
    "x-r2-ms": t.r2Ms.toFixed(2),
    "x-do-ms": t.doMs.toFixed(2),
    "x-total-ms": t.totalMs.toFixed(2),
    "server-timing": `parse;dur=${t.parseMs.toFixed(2)}, r2;dur=${t.r2Ms.toFixed(2)}, do;dur=${t.doMs.toFixed(2)}, total;dur=${t.totalMs.toFixed(2)}`,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const tReq0 = performance.now();
    const url = new URL(request.url);
    const colo = (request.cf && typeof request.cf.colo === "string" ? request.cf.colo : "LOCAL") as string;

    try {
      if (request.method === "GET" && url.pathname === "/healthz") {
        return Response.json(
          {
            ok: true,
            runtime: "cloudflare-workers-do-sqlite-r2",
            colo,
            inlineThresholdBytes: DO_INLINE_PACK_THRESHOLD,
            flushBytesThreshold: DO_FLUSH_INLINE_BYTES,
            flushCountThreshold: DO_FLUSH_INLINE_COUNT,
          },
          {
            headers: {
              "cache-control": "no-store",
              "x-colo": colo,
            },
          },
        );
      }

      const adminMatch = url.pathname.match(/^\/_admin\/repos\/([^/]+)\/(stats|flush|sweep|destroy)$/);
      if (adminMatch) {
        const repoId = decodeURIComponent(adminMatch[1]);
        const action = adminMatch[2];
        const stub = env.REPO_DO.getByName(repoId);

        if (action === "stats" && request.method === "GET") {
          const stats = await stub.getStats(repoId);
          return Response.json(stats, { headers: { "x-colo": colo, "cache-control": "no-store" } });
        }
        if (action === "flush" && request.method === "POST") {
          const outcome = await stub.flushInlinePacks(repoId);
          return Response.json(outcome, { headers: { "x-colo": colo } });
        }
        if (action === "sweep" && request.method === "POST") {
          const force = url.searchParams.get("force") === "1";
          const outcome = await stub.sweepOrphanPacks(repoId, force);
          return Response.json(outcome, { headers: { "x-colo": colo } });
        }
        if (action === "destroy" && (request.method === "POST" || request.method === "DELETE")) {
          const outcome = await stub.destroyRepo(repoId);
          return Response.json(outcome, { headers: { "x-colo": colo } });
        }
        return new Response("Invalid admin request", { status: 405 });
      }

      const route = parseRepoRoute(url.pathname);
      if (!route) {
        return new Response("Not found", { status: 404 });
      }

      // 1. GET /:repo(.git)?/info/refs
      if (request.method === "GET" && route.endpoint === "info/refs") {
        const service = url.searchParams.get("service");
        if (service !== "git-upload-pack" && service !== "git-receive-pack") {
          return new Response("Unsupported or missing service query parameter", { status: 400 });
        }

        if (service === "git-upload-pack" && isProtocolV2(request)) {
          // Protocol v2 capability advertisement is purely static at Edge (0 DO calls, 0 SQLite queries!)
          const body = renderInfoRefsV2();
          return new Response(toResponseBody(body), {
            status: 200,
            headers: withTimingHeaders(
              {
                "content-type": `application/x-${service}-advertisement`,
                "cache-control": "no-cache",
              },
              { colo, parseMs: 0, r2Ms: 0, doMs: 0, totalMs: performance.now() - tReq0 },
            ),
          });
        }

        const stub = env.REPO_DO.getByName(route.repoId);
        const tDo0 = performance.now();
        const body = await stub.getInfoRefsV1(route.repoId, service);
        const doMs = performance.now() - tDo0;
        return new Response(toResponseBody(body), {
          status: 200,
          headers: withTimingHeaders(
            {
              "content-type": `application/x-${service}-advertisement`,
              "cache-control": "no-cache",
            },
            { colo, parseMs: 0, r2Ms: 0, doMs, totalMs: performance.now() - tReq0 },
          ),
        });
      }

      // 2. POST /:repo(.git)?/git-receive-pack (off-DO parsing & >64KB R2 bypass!)
      if (request.method === "POST" && route.endpoint === "git-receive-pack") {
        const body = await readDecompressedBody(request);
        const req = parseReceivePackRequest(body);

        let parseMs = 0;
        let r2Ms = 0;
        let doMs = 0;

        try {
          const hasPack = Boolean(req.packSlice && req.packSlice.byteLength > 0);
          let parsed: Omit<PackWorkerResult, "id" | "ok"> | null = null;
          let isInline = true;
          let objectKey: string | null = null;
          const byteLen = req.packSlice?.byteLength ?? 0;

          if (hasPack && req.packSlice) {
            const tParse0 = performance.now();
            parsed = parseAndVerifyPackSync(req.packSlice, DO_MAX_DELTA_DEPTH);
            parseMs = performance.now() - tParse0;

            isInline = req.packSlice.byteLength <= DO_INLINE_PACK_THRESHOLD;
            if (!isInline) {
              const packSha1Hex = bytesToHex(parsed.packSha1);
              objectKey = `repos/${route.repoId}/packs/${packSha1Hex}.pack`;
              const tR20 = performance.now();
              await env.R2.put(objectKey, req.packSlice);
              r2Ms = performance.now() - tR20;
            }
          }

          const stub = env.REPO_DO.getByName(route.repoId);
          const tDo0 = performance.now();
          const outcome = await stub.commitPreparedPush(route.repoId, {
            commands: req.commands,
            atomic: req.atomic,
            hasPack,
            parsed,
            isInline,
            objectKey,
            byteLen,
            inlinePackBytes: isInline ? req.packSlice : null,
          });
          doMs = performance.now() - tDo0;

          const reply = formatReceivePackReport({
            reportStatus: req.reportStatus,
            sideband: req.sideband,
            results: outcome.results,
            commands: req.commands,
          });

          return new Response(toResponseBody(reply), {
            status: 200,
            headers: withTimingHeaders(
              {
                "content-type": "application/x-git-receive-pack-result",
                "cache-control": "no-cache",
                "x-pack-tier": hasPack ? (isInline ? "inline-sqlite" : "external-r2") : "empty",
              },
              { colo, parseMs, r2Ms, doMs, totalMs: performance.now() - tReq0 },
            ),
          });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const reply = formatReceivePackReport({
            reportStatus: req.reportStatus,
            sideband: req.sideband,
            errorMsg: msg,
            commands: req.commands,
          });
          return new Response(toResponseBody(reply), {
            status: 200,
            headers: withTimingHeaders(
              {
                "content-type": "application/x-git-receive-pack-result",
                "cache-control": "no-cache",
              },
              { colo, parseMs, r2Ms, doMs, totalMs: performance.now() - tReq0 },
            ),
          });
        }
      }

      // 3. POST /:repo(.git)?/git-upload-pack (v2 & v1 + R2 Full Clone Streaming Fast Path)
      if (request.method === "POST" && route.endpoint === "git-upload-pack") {
        const body = await readDecompressedBody(request);
        const v2 = isProtocolV2(request);
        const stub = env.REPO_DO.getByName(route.repoId);

        if (v2) {
          const parsed = parseUploadPackV2(body);
          if (parsed.command === "ls-refs") {
            const tDo0 = performance.now();
            const out = await stub.handleLsRefsV2(route.repoId, parsed);
            const doMs = performance.now() - tDo0;
            return new Response(toResponseBody(out), {
              status: 200,
              headers: withTimingHeaders(
                {
                  "content-type": "application/x-git-upload-pack-result",
                  "cache-control": "no-cache",
                },
                { colo, parseMs: 0, r2Ms: 0, doMs, totalMs: performance.now() - tReq0 },
              ),
            });
          }

          if (parsed.command === "fetch") {
            const tSnap0 = performance.now();
            const snap = await stub.getRefsSnapshot(route.repoId);
            const snapMs = performance.now() - tSnap0;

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
              const cacheKey = `repos/${route.repoId}/clone-cache/${snap.refsVersion}.pack`;
              const tR20 = performance.now();
              const r2Obj = await env.R2.get(cacheKey);
              const r2Ms = performance.now() - tR20;

              if (r2Obj && r2Obj.body) {
                ctx.waitUntil(stub.recordCloneCacheHit(route.repoId));
                const stream = createR2StreamingUploadResponse({
                  r2Body: r2Obj.body,
                  protocol: "v2",
                  noProgress: parsed.noProgress,
                });
                return new Response(stream, {
                  status: 200,
                  headers: withTimingHeaders(
                    {
                      "content-type": "application/x-git-upload-pack-result",
                      "cache-control": "no-cache",
                      "x-pack-cache": "hit",
                    },
                    { colo, parseMs: 0, r2Ms, doMs: snapMs, totalMs: performance.now() - tReq0 },
                  ),
                });
              }
            }

            const tDo0 = performance.now();
            const res = await stub.handleUploadPackV2(route.repoId, parsed);
            const doMs = performance.now() - tDo0;
            return new Response(toResponseBody(res.responseBytes), {
              status: 200,
              headers: withTimingHeaders(
                {
                  "content-type": "application/x-git-upload-pack-result",
                  "cache-control": "no-cache",
                  ...(res.cacheMissComputed ? { "x-pack-cache": "miss" } : {}),
                },
                { colo, parseMs: 0, r2Ms: 0, doMs, totalMs: performance.now() - tReq0 },
              ),
            });
          }

          return new Response("Unknown protocol v2 command", { status: 400 });
        }

        // Protocol v1 upload-pack
        const parsedV1 = parseUploadPackV1(body);
        const hasDepthV1 =
          parsedV1.deepen > 0 || (parsedV1.deepenSince ?? 0) > 0 || parsedV1.deepenNot.length > 0;
        const useSideband = parsedV1.caps.has("side-band-64k") || parsedV1.caps.has("side-band");

        let snapMs = 0;
        let isFastCandidateV1 = false;
        let snapRefsVersion = "";
        if (
          parsedV1.done &&
          useSideband &&
          parsedV1.haves.length === 0 &&
          parsedV1.clientShallows.length === 0 &&
          !hasDepthV1
        ) {
          const tSnap0 = performance.now();
          const snap = await stub.getRefsSnapshot(route.repoId);
          snapMs = performance.now() - tSnap0;
          snapRefsVersion = snap.refsVersion;
          isFastCandidateV1 = snap.refsVersion.length > 0 && wantsAreAllTips(snap, parsedV1.wants);
        }

        if (isFastCandidateV1) {
          const cacheKey = `repos/${route.repoId}/clone-cache/${snapRefsVersion}.pack`;
          const tR20 = performance.now();
          const r2Obj = await env.R2.get(cacheKey);
          const r2Ms = performance.now() - tR20;

          if (r2Obj && r2Obj.body) {
            ctx.waitUntil(stub.recordCloneCacheHit(route.repoId));
            const stream = createR2StreamingUploadResponse({
              r2Body: r2Obj.body,
              protocol: "v1",
              noProgress: parsedV1.caps.has("no-progress"),
            });
            return new Response(stream, {
              status: 200,
              headers: withTimingHeaders(
                {
                  "content-type": "application/x-git-upload-pack-result",
                  "cache-control": "no-cache",
                  "x-pack-cache": "hit",
                },
                { colo, parseMs: 0, r2Ms, doMs: snapMs, totalMs: performance.now() - tReq0 },
              ),
            });
          }
        }

        const tDo0 = performance.now();
        const res = await stub.handleUploadPackV1(route.repoId, {
          ...parsedV1,
          caps: Array.from(parsedV1.caps),
        });
        const doMs = performance.now() - tDo0;
        return new Response(toResponseBody(res.responseBytes), {
          status: 200,
          headers: withTimingHeaders(
            {
              "content-type": "application/x-git-upload-pack-result",
              "cache-control": "no-cache",
              ...(res.cacheMissComputed ? { "x-pack-cache": "miss" } : {}),
            },
            { colo, parseMs: 0, r2Ms: 0, doMs, totalMs: performance.now() - tReq0 },
          ),
        });
      }

      return new Response("Method not allowed", { status: 405 });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[git-for-agents-do] Unhandled error:", msg, err);
      return new Response(msg, { status: 500 });
    }
  },
};
