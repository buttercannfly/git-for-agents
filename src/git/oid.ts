export const ZERO_OID_HEX = "0".repeat(40);
export const ZERO_OID_BYTES = new Uint8Array(20);

const HEX_RE = /^[0-9a-f]{40}$/i;

export function isHexOid(s: string): boolean {
  return HEX_RE.test(s);
}

export function hexToBytes(hex: string): Uint8Array {
  if (!HEX_RE.test(hex)) {
    throw new Error(`Invalid 40-char SHA-1 OID hex: ${hex}`);
  }
  const out = new Uint8Array(20);
  for (let i = 0; i < 20; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  if (bytes.byteLength !== 20) {
    throw new Error(`Expected 20-byte OID, got ${bytes.byteLength}`);
  }
  let hex = "";
  for (let i = 0; i < 20; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function oidsEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isZeroOidBytes(b: Uint8Array): boolean {
  if (b.byteLength !== 20) return false;
  for (let i = 0; i < 20; i++) {
    if (b[i] !== 0) return false;
  }
  return true;
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Validate Git ref names strictly according to `git check-ref-format`.
 */
export function isValidRefName(name: string): boolean {
  if (!name.startsWith("refs/")) return false;
  if (name.length > 512) return false;
  if (name.startsWith("/") || name.endsWith("/")) return false;
  if (name.endsWith(".")) return false;
  if (name.includes("//") || name.includes("..") || name.includes("@{")) return false;
  if (name === "@") return false;

  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
    const ch = name[i];
    if (ch === " " || ch === "~" || ch === "^" || ch === ":" || ch === "?" || ch === "*" || ch === "[" || ch === "\\") {
      return false;
    }
  }

  const parts = name.split("/");
  if (parts.length < 2) return false;
  for (const part of parts) {
    if (!part) return false;
    if (part.startsWith(".") || part.endsWith(".lock")) return false;
  }
  return true;
}
