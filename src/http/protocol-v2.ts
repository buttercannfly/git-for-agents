import { concatBytes, isHexOid } from "../git/oid.js";
import { DELIM_PKT, FLUSH_PKT, PktLineParser, pktLine, sidebandFrames, sidebandText } from "../git/pktline.js";
import { RepoEngine } from "../repo/repo-engine.js";
import { resolveHeadOid, wantsAreAllTips } from "./protocol-v1.js";

const AGENT = "agent=git-for-agents/1.0";

export function renderInfoRefsV2(): Uint8Array {
  return concatBytes([
    pktLine("version 2\n"),
    pktLine(`${AGENT}\n`),
    pktLine("ls-refs=unborn\n"),
    pktLine("fetch=shallow\n"),
    FLUSH_PKT,
  ]);
}

export interface ParsedV2Request {
  command: "ls-refs" | "fetch" | null;
  caps: Set<string>;
  // ls-refs args
  symrefs: boolean;
  peel: boolean;
  unborn: boolean;
  refPrefixes: string[];
  // fetch args
  wants: string[];
  wantRefs: string[];
  haves: string[];
  clientShallows: string[];
  deepen: number;
  deepenSince?: number;
  deepenNot: string[];
  done: boolean;
  noProgress: boolean;
  includeTag: boolean;
}

export function parseUploadPackV2(body: Uint8Array): ParsedV2Request {
  const parser = new PktLineParser(body);
  const req: ParsedV2Request = {
    command: null,
    caps: new Set(),
    symrefs: false,
    peel: false,
    unborn: false,
    refPrefixes: [],
    wants: [],
    wantRefs: [],
    haves: [],
    clientShallows: [],
    deepen: 0,
    deepenNot: [],
    done: false,
    noProgress: false,
    includeTag: false,
  };

  let inArgs = false;
  for (let tok = parser.read(); tok !== null; tok = parser.read()) {
    if (tok.kind === "delim") {
      inArgs = true;
      continue;
    }
    if (tok.kind === "flush") {
      break;
    }
    if (tok.kind !== "data") continue;
    const line = tok.text;

    if (!inArgs) {
      if (line === "command=ls-refs") req.command = "ls-refs";
      else if (line === "command=fetch") req.command = "fetch";
      else req.caps.add(line);
      continue;
    }

    if (line === "symrefs") req.symrefs = true;
    else if (line === "peel") req.peel = true;
    else if (line === "unborn") req.unborn = true;
    else if (line.startsWith("ref-prefix ")) req.refPrefixes.push(line.slice(11));
    else if (line.startsWith("want ")) {
      const oid = line.slice(5, 45);
      if (isHexOid(oid)) req.wants.push(oid);
    } else if (line.startsWith("want-ref ")) {
      req.wantRefs.push(line.slice(9).trim());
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
    } else if (line === "no-progress") {
      req.noProgress = true;
    } else if (line === "include-tag") {
      req.includeTag = true;
    }
  }

  return req;
}

export async function handleLsRefsV2(engine: RepoEngine, req: ParsedV2Request): Promise<Uint8Array> {
  const snap = engine.getRefsSnapshotCached();
  const lines: Uint8Array[] = [];

  const matchesPrefix = (refName: string): boolean => {
    if (req.refPrefixes.length === 0) return true;
    return req.refPrefixes.some((p) => refName.startsWith(p));
  };

  if (matchesPrefix("HEAD")) {
    const headOid = resolveHeadOid(snap);
    if (headOid) {
      const sym = req.symrefs ? ` symref-target:${snap.head}` : "";
      lines.push(pktLine(`${headOid} HEAD${sym}\n`));
    } else if (req.unborn) {
      const sym = req.symrefs ? ` symref-target:${snap.head}` : "";
      lines.push(pktLine(`unborn HEAD${sym}\n`));
    }
  }

  const peeledMap = req.peel
    ? await engine.getPeeledTagTargets(snap.refs, snap.refsVersion)
    : new Map<string, string>();
  for (const r of snap.refs) {
    if (!matchesPrefix(r.name)) continue;
    const target = peeledMap.get(r.oidHex);
    const peeled = target ? ` peeled:${target}` : "";
    lines.push(pktLine(`${r.oidHex} ${r.name}${peeled}\n`));
  }

  lines.push(FLUSH_PKT);
  return concatBytes(lines);
}

export function formatStreamingUploadResponseV2(args: {
  packStream: AsyncIterable<Uint8Array>;
  noProgress: boolean;
  objectCount: number | null;
}): AsyncIterable<Uint8Array> {
  const { packStream, noProgress, objectCount } = args;
  async function* gen(): AsyncIterable<Uint8Array> {
    yield pktLine("packfile\n");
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

export async function handleFetchV2(
  engine: RepoEngine,
  req: ParsedV2Request,
): Promise<{ chunks: Uint8Array[]; cacheMissComputed: boolean }> {
  const snap = engine.getRefsSnapshotCached();
  const wants = [...req.wants];
  const wantedRefsLines: Uint8Array[] = [];

  if (req.wantRefs.length > 0) {
    const refMap = new Map(snap.refs.map((r) => [r.name, r.oidHex]));
    for (const wr of req.wantRefs) {
      const oid = wr === "HEAD" ? resolveHeadOid(snap) : refMap.get(wr);
      if (!oid) {
        return {
          chunks: [sidebandText(3, `ERR unknown ref ${wr}\n`), FLUSH_PKT],
          cacheMissComputed: false,
        };
      }
      wants.push(oid);
      wantedRefsLines.push(pktLine(`${oid} ${wr}\n`));
    }
  }

  if (wants.length === 0) {
    return {
      chunks: [pktLine("acknowledgments\n"), pktLine("NAK\n"), FLUSH_PKT],
      cacheMissComputed: false,
    };
  }

  const rejectedWant = await engine.validateWants(wants);
  if (rejectedWant) {
    return {
      chunks: [sidebandText(3, `ERR upload-pack: not our ref ${rejectedWant}\n`), FLUSH_PKT],
      cacheMissComputed: false,
    };
  }

  // Negotiation-only round (without `done`)
  if (!req.done) {
    const common = await engine.findCommonHaves(req.haves);
    if (common.length === 0) {
      return {
        chunks: [pktLine("acknowledgments\n"), pktLine("NAK\n"), FLUSH_PKT],
        cacheMissComputed: false,
      };
    }
    // Check if client only sent haves and didn't send done -> send ACK(s) + NAK + FLUSH
    const acks: Uint8Array[] = [pktLine("acknowledgments\n")];
    for (const c of common) acks.push(pktLine(`ACK ${c}\n`));
    acks.push(FLUSH_PKT);
    return { chunks: acks, cacheMissComputed: false };
  }

  const hasDepth = req.deepen > 0 || (req.deepenSince ?? 0) > 0 || req.deepenNot.length > 0;
  const isFullClone =
    req.haves.length === 0 &&
    req.clientShallows.length === 0 &&
    !hasDepth &&
    wantsAreAllTips(snap, wants);

  if (isFullClone) {
    engine.cloneCacheMisses++;
  }

  const computed = await engine.computeUploadPack(
    {
      wants,
      haves: req.haves,
      clientShallows: req.clientShallows,
      deepen: req.deepen,
      deepenSince: req.deepenSince,
      deepenNot: req.deepenNot,
      includeTag: req.includeTag,
    },
    isFullClone,
  );

  const chunks: Uint8Array[] = [];

  if (hasDepth || computed.shallows.length > 0 || computed.unshallows.length > 0) {
    chunks.push(pktLine("shallow-info\n"));
    for (const s of computed.shallows) chunks.push(pktLine(`shallow ${s}`));
    for (const u of computed.unshallows) chunks.push(pktLine(`unshallow ${u}`));
    chunks.push(DELIM_PKT);
  }

  if (wantedRefsLines.length > 0) {
    chunks.push(pktLine("wanted-refs\n"));
    chunks.push(...wantedRefsLines);
    chunks.push(DELIM_PKT);
  }

  chunks.push(pktLine("packfile\n"));
  if (!req.noProgress) {
    chunks.push(sidebandText(2, `Enumerating objects: ${computed.objectCount}, done.\n`));
    chunks.push(
      sidebandText(
        2,
        `Total ${computed.objectCount} (delta ${computed.stats.rawCopiedRefDelta}), reused ${computed.stats.rawCopiedFull + computed.stats.rawCopiedRefDelta}\n`,
      ),
    );
  }
  for (const f of sidebandFrames(1, computed.packBytes)) {
    chunks.push(f);
  }
  chunks.push(FLUSH_PKT);

  return { chunks, cacheMissComputed: isFullClone };
}
