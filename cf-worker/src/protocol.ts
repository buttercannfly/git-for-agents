import { ZERO_OID_HEX, concatBytes, isHexOid } from "../../src/git/oid.js";
import { RefUpdateCommand } from "../../src/git/push-prepare.js";
import { DELIM_PKT, FLUSH_PKT, PktLineParser, pktLine, sidebandFrames, sidebandText } from "../../src/git/pktline.js";
import { DoRefsSnapshot } from "./do-sql.js";

export const AGENT = "agent=git-for-agents-cf-do/1.0";

export function resolveHeadOid(snap: DoRefsSnapshot): string | null {
  const exact = snap.refs.find((r) => r.name === snap.head);
  if (exact) return exact.oidHex;
  const fallback = snap.refs.find((r) => r.name === "refs/heads/main" || r.name === "refs/heads/master");
  if (fallback) return fallback.oidHex;
  return snap.refs[0]?.oidHex ?? null;
}

export function wantsAreAllTips(snap: DoRefsSnapshot, wants: string[]): boolean {
  if (snap.refs.length === 0 || wants.length === 0) return false;
  const tips = new Set(snap.refs.map((r) => r.oidHex));
  const wantSet = new Set(wants);
  if (wantSet.size !== tips.size) return false;
  for (const t of tips) {
    if (!wantSet.has(t)) return false;
  }
  return true;
}

export function renderInfoRefsV2(): Uint8Array {
  return concatBytes([
    pktLine("version 2\n"),
    pktLine(`${AGENT}\n`),
    pktLine("ls-refs=unborn\n"),
    pktLine("fetch=shallow\n"),
    FLUSH_PKT,
  ]);
}

export function formatInfoRefsV1(
  snap: DoRefsSnapshot,
  peeledMap: Map<string, string>,
  service: "git-upload-pack" | "git-receive-pack",
): Uint8Array {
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

export interface ParsedV2Request {
  command: "ls-refs" | "fetch" | null;
  caps: string[];
  symrefs: boolean;
  peel: boolean;
  unborn: boolean;
  refPrefixes: string[];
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
  const caps: string[] = [];
  const req: ParsedV2Request = {
    command: null,
    caps,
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
      else caps.push(line);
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

export interface ParsedReceivePackRequest {
  commands: RefUpdateCommand[];
  atomic: boolean;
  reportStatus: boolean;
  sideband: boolean;
  packSlice: Uint8Array | null;
}

export function parseReceivePackRequest(body: Uint8Array): ParsedReceivePackRequest {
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
  return {
    commands,
    atomic: caps.has("atomic"),
    reportStatus: caps.has("report-status") || caps.has("report-status-v2"),
    sideband: caps.has("side-band-64k") || caps.has("side-band"),
    packSlice,
  };
}

export function formatReceivePackReport(args: {
  reportStatus: boolean;
  sideband: boolean;
  results?: Array<{ refName: string; ok: boolean; reason?: string }>;
  errorMsg?: string;
  commands: RefUpdateCommand[];
}): Uint8Array {
  if (!args.reportStatus) {
    return new Uint8Array(0);
  }
  const statusLines: Uint8Array[] = [];
  if (args.errorMsg) {
    const clean = args.errorMsg.replace(/[\r\n]+/g, " ");
    statusLines.push(pktLine(`unpack ${clean}\n`));
    for (const c of args.commands) {
      statusLines.push(pktLine(`ng ${c.refName} unpack failed\n`));
    }
  } else {
    statusLines.push(pktLine("unpack ok\n"));
    for (const r of args.results ?? []) {
      if (r.ok) {
        statusLines.push(pktLine(`ok ${r.refName}\n`));
      } else {
        statusLines.push(pktLine(`ng ${r.refName} ${r.reason ?? "rejected"}\n`));
      }
    }
  }
  statusLines.push(FLUSH_PKT);
  const reportBytes = concatBytes(statusLines);
  if (args.sideband) {
    return concatBytes([...sidebandFrames(1, reportBytes), FLUSH_PKT]);
  }
  return reportBytes;
}

/**
 * Stream an R2 full-clone cache pack directly in Smart HTTP side-band-64k framing
 * without touching SQLite or buffering the packfile in JS memory.
 */
export function createR2StreamingUploadResponse(args: {
  r2Body: ReadableStream<Uint8Array>;
  protocol: "v1" | "v2";
  noProgress: boolean;
}): ReadableStream<Uint8Array> {
  const { r2Body, protocol, noProgress } = args;
  const reader = r2Body.getReader();

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // Read prefix >= 12 bytes to inspect pack header object count cleanly
        const prefix: Uint8Array[] = [];
        let prefixLen = 0;
        while (prefixLen < 12) {
          const step = await reader.read();
          if (step.done) break;
          if (step.value && step.value.byteLength > 0) {
            prefix.push(step.value);
            prefixLen += step.value.byteLength;
          }
        }
        const headBuf = concatBytes(prefix);
        let objectCount: number | null = null;
        if (headBuf.byteLength >= 12) {
          const dv = new DataView(headBuf.buffer, headBuf.byteOffset, headBuf.byteLength);
          objectCount = dv.getUint32(8, false);
        }

        controller.enqueue(pktLine(protocol === "v2" ? "packfile\n" : "NAK\n"));
        if (!noProgress && objectCount !== null) {
          controller.enqueue(sidebandText(2, `Enumerating objects: ${objectCount}, done.\n`));
        }

        if (headBuf.byteLength > 0) {
          for (const f of sidebandFrames(1, headBuf)) {
            controller.enqueue(f);
          }
        }
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          if (step.value && step.value.byteLength > 0) {
            for (const f of sidebandFrames(1, step.value)) {
              controller.enqueue(f);
            }
          }
        }
        controller.enqueue(FLUSH_PKT);
        controller.close();
      } catch (err) {
        controller.error(err);
      } finally {
        reader.releaseLock();
      }
    },
    async cancel() {
      await reader.cancel();
    },
  });
}

export { DELIM_PKT, FLUSH_PKT, pktLine, sidebandFrames, sidebandText };
