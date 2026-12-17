import { concatBytes } from "./oid.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const FLUSH_PKT = encoder.encode("0000");
export const DELIM_PKT = encoder.encode("0001");
export const RESPONSE_END_PKT = encoder.encode("0002");

export const MAX_PKT_PAYLOAD = 65516;
export const DEFAULT_SIDEBAND_CHUNK = 65500;

export function pktLine(data: string | Uint8Array): Uint8Array {
  const payload = typeof data === "string" ? encoder.encode(data) : data;
  if (payload.byteLength > MAX_PKT_PAYLOAD) {
    throw new Error(`pkt-line payload too large: ${payload.byteLength}`);
  }
  const len = payload.byteLength + 4;
  const header = encoder.encode(len.toString(16).padStart(4, "0"));
  const out = new Uint8Array(len);
  out.set(header, 0);
  out.set(payload, 4);
  return out;
}

export type PktToken =
  | { kind: "flush" }
  | { kind: "delim" }
  | { kind: "response-end" }
  | { kind: "data"; raw: Uint8Array; text: string };

/**
 * Incremental pkt-line parser exposing exact byte `offset` so `receive-pack`
 * can transition cleanly to the raw packfile stream right after the flush packet.
 */
export class PktLineParser {
  public offset = 0;

  constructor(private readonly buf: Uint8Array) {}

  get remaining(): number {
    return this.buf.byteLength - this.offset;
  }

  read(): PktToken | null {
    if (this.offset >= this.buf.byteLength) return null;
    if (this.buf.byteLength - this.offset < 4) {
      throw new Error(`Truncated pkt-line length prefix at offset ${this.offset}`);
    }
    const lenHex = decoder.decode(this.buf.subarray(this.offset, this.offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(lenHex)) {
      throw new Error(`Invalid pkt-line length hex: ${JSON.stringify(lenHex)} at offset ${this.offset}`);
    }
    const len = parseInt(lenHex, 16);
    this.offset += 4;
    if (len === 0) return { kind: "flush" };
    if (len === 1) return { kind: "delim" };
    if (len === 2) return { kind: "response-end" };
    if (len < 4) {
      throw new Error(`Invalid pkt-line length ${len} at offset ${this.offset - 4}`);
    }
    const payloadLen = len - 4;
    if (this.offset + payloadLen > this.buf.byteLength) {
      throw new Error(`Truncated pkt-line payload: need ${payloadLen}, have ${this.buf.byteLength - this.offset}`);
    }
    const raw = this.buf.subarray(this.offset, this.offset + payloadLen);
    this.offset += payloadLen;
    let text = decoder.decode(raw);
    if (text.endsWith("\n")) {
      text = text.slice(0, -1);
    }
    return { kind: "data", raw, text };
  }
}

export function sidebandFrames(
  band: 1 | 2 | 3,
  payload: Uint8Array,
  chunkSize = DEFAULT_SIDEBAND_CHUNK,
): Uint8Array[] {
  const frames: Uint8Array[] = [];
  if (payload.byteLength === 0) return frames;
  for (let off = 0; off < payload.byteLength; off += chunkSize) {
    const slice = payload.subarray(off, Math.min(payload.byteLength, off + chunkSize));
    const framed = new Uint8Array(slice.byteLength + 1);
    framed[0] = band;
    framed.set(slice, 1);
    frames.push(pktLine(framed));
  }
  return frames;
}

export function sidebandText(band: 2 | 3, msg: string): Uint8Array {
  return concatBytes(sidebandFrames(band, encoder.encode(msg)));
}
