import { ZERO_OID_HEX, concatBytes, isHexOid } from "../git/oid.js";
import { FLUSH_PKT, PktLineParser, pktLine, sidebandFrames, sidebandText } from "../git/pktline.js";
import { RepoEngine } from "../repo/repo-engine.js";
import { RefsSnapshot } from "../repo/write-actor.js";
import { RefUpdateCommand } from "../git/pack-parser.js";

const AGENT = "agent=git-for-agents/1.0";

export function resolveHeadOid(snap: RefsSnapshot): string | null {
  const exact = snap.refs.find((r) => r.name === snap.head);
  if (exact) return exact.oidHex;
  const fallback = snap.refs.find((r) => r.name === "refs/heads/main" || r.name === "refs/heads/master");
  if (fallback) return fallback.oidHex;
  return snap.refs[0]?.oidHex ?? null;
}

export function wantsAreAllTips(snap: RefsSnapshot, wants: string[]): boolean {
  if (snap.refs.length === 0 || wants.length === 0) return false;
  const tips = new Set(snap.refs.map((r) => r.oidHex));
  const wantSet = new Set(wants);
  if (wantSet.size !== tips.size) return false;
  for (const t of tips) {
    if (!wantSet.has(t)) return false;
  }
  return true;
}

export async function renderInfoRefsV1(
  engine: RepoEngine,
  service: "git-upload-pack" | "git-receive-pack",
): Promise<Uint8Array> {
  const snap = engine.getRefsSnapshotCached();
  const caps =
    service === "git-upload-pack"
      ? [
          "multi_ack_detailed",
          "no-done",
          "shallow",
          "side-band-64k",
          "ofs-delta",
          "include-tag",
          `symref=HEAD:${snap.head}`,
          AGENT,
        ].join(" ")
      : ["report-status", "delete-refs", "ofs-delta", "side-band-64k", "atomic", AGENT].join(" ");

  const lines: Uint8Array[] = [pktLine(`# service=${service}\n`), FLUSH_PKT];
  const entries: Array<{ name: string; oidHex: string }> = [];

  if (service === "git-upload-pack") {
    const headOid = resolveHeadOid(snap);
    if (headOid) {
      entries.push({ name: "HEAD", oidHex: headOid });
    }
    const peeledMap = await engine.getPeeledTagTargets(snap.refs, snap.refsVersion);
    for (const r of snap.refs) {
      entries.push({ name: r.name, oidHex: r.oidHex });
      const peeled = peeledMap.get(r.oidHex);
      if (peeled) {
        entries.push({ name: `${r.name}^{}`, oidHex: peeled });
      }
    }
  } else {
    for (const r of snap.refs) {
      entries.push({ name: r.name, oidHex: r.oidHex });
    }
  }

  if (entries.length === 0) {
    lines.push(pktLine(`${ZERO_OID_HEX} capabilities^{}\0${caps}\n`));
  } else {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      lines.push(
        pktLine(i === 0 ? `${e.oidHex} ${e.name}\0${caps}\n` : `${e.oidHex} ${e.name}\n`),
      );
    }
  }
  lines.push(FLUSH_PKT);
  return concatBytes(lines);
}

export interface ParsedUploadV1Request {
  wants: string[];
  haves: string[];
  clientShallows: string[];
  deepen: number;
  deepenSince?: number;
  deepenNot: string[];
  done: boolean;
  caps: Set<string>;
}

export function parseUploadPackV1(body: Uint8Array): ParsedUploadV1Request {
  const parser = new PktLineParser(body);
  const req: ParsedUploadV1Request = {
    wants: [],
    haves: [],
    clientShallows: [],
    deepen: 0,
    deepenNot: [],
    done: false,
    caps: new Set(),
  };

  for (let tok = parser.read(); tok !== null; tok = parser.read()) {
    if (tok.kind !== "data") continue;
    const line = tok.text;
    if (line.startsWith("want ")) {
      const oid = line.slice(5, 45);
      if (isHexOid(oid)) req.wants.push(oid);
      const rest = line.slice(45).trim();
      if (rest) {
        for (const c of rest.split(/\s+/)) {
          if (c) req.caps.add(c);
        }
      }
    } else if (line.startsWith("have ")) {
      const oid = line.slice(5, 45);
      if (isHexOid(oid)) req.haves.push(oid);
    } else if (line.startsWith("shallow ")) {
      const oid = line.slice(8, 48);
      if (isHexOid(oid)) req.clientShallows.push(oid);
    } else if (line.startsWith("deepen ")) {
      req.deepen = parseInt(line.slice(7).trim(), 10) || 0;
    } else if (line.startsWith("deepen-since ")) {
      req.deepenSince = parseInt(line.slice(13).trim(), 10) || 0;
    } else if (line.startsWith("deepen-not ")) {
      req.deepenNot.push(line.slice(11).trim());
    } else if (line === "done") {
      req.done = true;
    }
  }
  return req;
}

export function formatStreamingUploadResponseV1(args: {
  packStream: AsyncIterable<Uint8Array>;
  noProgress: boolean;
  objectCount: number | null;
}): AsyncIterable<Uint8Array> {
  const { packStream, noProgress, objectCount } = args;
  async function* gen(): AsyncIterable<Uint8Array> {
    yield pktLine("NAK\n");
    if (!noProgress && objectCount !== null) {
      yield sidebandText(2, `Enumerating objects: ${objectCount}, done.\n`);
    }
    for await (const chunk of packStream) {
      for (const frame of sidebandFrames(1, chunk)) {
        yield frame;
      }
    }
    yield FLUSH_PKT;
  }
  return gen();
}

export async function handleUploadPackV1(
  engine: RepoEngine,
  req: ParsedUploadV1Request,
): Promise<{ chunks: Uint8Array[]; cacheMissComputed: boolean }> {
  const noProgress = req.caps.has("no-progress");
  const useSideband = req.caps.has("side-band-64k") || req.caps.has("side-band");
  const multiAckDetailed = req.caps.has("multi_ack_detailed");
  const multiAck = req.caps.has("multi_ack");
  const hasDepth = req.deepen > 0 || (req.deepenSince ?? 0) > 0 || req.deepenNot.length > 0;

  if (req.wants.length === 0) {
    return { chunks: [FLUSH_PKT], cacheMissComputed: false };
  }

  // Validate wanted OIDs are advertised or reachable from current tips
  const rejectedWant = await engine.validateWants(req.wants);
  if (rejectedWant) {
    const msg = `ERR upload-pack: not our ref ${rejectedWant}\n`;
    return {
      chunks: [useSideband ? sidebandText(3, msg) : pktLine(msg), FLUSH_PKT],
      cacheMissComputed: false,
    };
  }

  // Multi-round negotiation when client has NOT sent `done` yet
  if (!req.done) {
    const out: Uint8Array[] = [];
    if (hasDepth) {
      const sh = await engine.computeShallowUpdates({
        wants: req.wants,
        haves: req.haves,
        clientShallows: req.clientShallows,
        deepen: req.deepen,
        deepenSince: req.deepenSince,
        deepenNot: req.deepenNot,
      });
      for (const s of sh.shallows) out.push(pktLine(`shallow ${s}\n`));
      for (const u of sh.unshallows) out.push(pktLine(`unshallow ${u}\n`));
      out.push(FLUSH_PKT);
      return { chunks: out, cacheMissComputed: false };
    }
    const common = await engine.findCommonHaves(req.haves);
    if (common.length === 0) {
      out.push(pktLine("NAK\n"));
    } else if (multiAckDetailed) {
      for (const c of common) out.push(pktLine(`ACK ${c} common\n`));
      out.push(pktLine("NAK\n"));
    } else if (multiAck) {
      for (const c of common) out.push(pktLine(`ACK ${c} continue\n`));
      out.push(pktLine("NAK\n"));
    } else {
      out.push(pktLine(`ACK ${common[0]}\n`));
    }
    return { chunks: out, cacheMissComputed: false };
  }

  const snap = engine.getRefsSnapshotCached();
  const isFullClone =
    req.haves.length === 0 &&
    req.clientShallows.length === 0 &&
    !hasDepth &&
    wantsAreAllTips(snap, req.wants);

  if (isFullClone) {
    engine.cloneCacheMisses++;
  }

  const computed = await engine.computeUploadPack(
    {
      wants: req.wants,
      haves: req.haves,
      clientShallows: req.clientShallows,
      deepen: req.deepen,
      deepenSince: req.deepenSince,
      deepenNot: req.deepenNot,
      includeTag: req.caps.has("include-tag"),
    },
    isFullClone,
  );

  const chunks: Uint8Array[] = [];
  if (hasDepth || computed.shallows.length > 0 || computed.unshallows.length > 0) {
    for (const s of computed.shallows) chunks.push(pktLine(`shallow ${s}`));
    for (const u of computed.unshallows) chunks.push(pktLine(`unshallow ${u}`));
    chunks.push(FLUSH_PKT);
  }

  if (computed.acks.length === 0) {
    chunks.push(pktLine("NAK\n"));
  } else if (multiAckDetailed) {
    for (const a of computed.acks) chunks.push(pktLine(`ACK ${a} common\n`));
    chunks.push(pktLine(`ACK ${computed.acks[computed.acks.length - 1]}\n`));
  } else if (multiAck) {
    for (const a of computed.acks) chunks.push(pktLine(`ACK ${a} continue\n`));
    chunks.push(pktLine(`ACK ${computed.acks[computed.acks.length - 1]}\n`));
  } else {
    chunks.push(pktLine(`ACK ${computed.acks[0]}\n`));
  }

  if (useSideband) {
    if (!noProgress) {
      chunks.push(sidebandText(2, `Enumerating objects: ${computed.objectCount}, done.\n`));
      chunks.push(sidebandText(2, `Total ${computed.objectCount} (delta ${computed.stats.rawCopiedRefDelta}), reused ${computed.stats.rawCopiedFull + computed.stats.rawCopiedRefDelta}\n`));
    }
    for (const f of sidebandFrames(1, computed.packBytes)) {
      chunks.push(f);
    }
    chunks.push(FLUSH_PKT);
  } else {
    chunks.push(computed.packBytes);
  }

  return { chunks, cacheMissComputed: isFullClone };
}

export async function handleReceivePack(engine: RepoEngine, body: Uint8Array): Promise<Uint8Array> {
  const parser = new PktLineParser(body);
  const commands: RefUpdateCommand[] = [];
  const caps = new Set<string>();

  for (let tok = parser.read(); tok !== null; tok = parser.read()) {
    if (tok.kind === "flush") {
      break;
    }
    if (tok.kind !== "data") continue;
    let line = tok.text;
    const nulIdx = line.indexOf("\0");
    if (nulIdx >= 0) {
      const capStr = line.slice(nulIdx + 1).trim();
      line = line.slice(0, nulIdx);
      for (const c of capStr.split(/\s+/)) {
        if (c) caps.add(c);
      }
    }
    const parts = line.trim().split(" ");
    if (parts.length !== 3) {
      throw new Error(`Malformed receive-pack command line: ${line}`);
    }
    commands.push({
      oldOidHex: parts[0],
      newOidHex: parts[1],
      refName: parts[2],
    });
  }

  const packSlice = parser.remaining > 0 ? body.subarray(parser.offset) : null;
  const atomic = caps.has("atomic");
  const reportStatus = caps.has("report-status") || caps.has("report-status-v2");
  const sideband = caps.has("side-band-64k") || caps.has("side-band");

  const statusLines: Uint8Array[] = [];
  try {
    const outcome = await engine.receivePack(commands, atomic, packSlice);
    statusLines.push(pktLine("unpack ok\n"));
    for (const r of outcome.results) {
      if (r.ok) {
        statusLines.push(pktLine(`ok ${r.refName}\n`));
      } else {
        statusLines.push(pktLine(`ng ${r.refName} ${r.reason ?? "rejected"}\n`));
      }
    }
  } catch (err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]+/g, " ");
    statusLines.push(pktLine(`unpack ${msg}\n`));
    for (const c of commands) {
      statusLines.push(pktLine(`ng ${c.refName} unpack failed\n`));
    }
  }

  if (!reportStatus) {
    return new Uint8Array(0);
  }

  statusLines.push(FLUSH_PKT);
  const reportBytes = concatBytes(statusLines);
  if (sideband) {
    return concatBytes([...sidebandFrames(1, reportBytes), FLUSH_PKT]);
  }
  return reportBytes;
}
