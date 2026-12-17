function readDeltaVarint(buf: Uint8Array, state: { pos: number }): number {
  let result = 0;
  let multiplier = 1;
  while (true) {
    if (state.pos >= buf.byteLength) {
      throw new Error("Truncated varint in Git delta stream");
    }
    const b = buf[state.pos++];
    result += (b & 0x7f) * multiplier;
    if ((b & 0x80) === 0) break;
    multiplier *= 128;
  }
  return result;
}

/**
 * Apply a Git binary delta stream onto `base`.
 * Strictly enforces base size, bounds checks, non-zero opcodes, and `size === 0 -> 0x10000` copy semantics.
 */
export function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const state = { pos: 0 };
  const expectedBaseLen = readDeltaVarint(delta, state);
  if (expectedBaseLen !== base.byteLength) {
    throw new Error(
      `Delta base length mismatch: expected ${expectedBaseLen}, got ${base.byteLength}`,
    );
  }
  const resultLen = readDeltaVarint(delta, state);
  const out = new Uint8Array(resultLen);
  let outPos = 0;

  while (state.pos < delta.byteLength) {
    const cmd = delta[state.pos++];
    if (cmd & 0x80) {
      // Copy instruction from base
      let copyOffset = 0;
      let copySize = 0;
      if (cmd & 0x01) copyOffset += delta[state.pos++];
      if (cmd & 0x02) copyOffset += delta[state.pos++] * 256;
      if (cmd & 0x04) copyOffset += delta[state.pos++] * 65536;
      if (cmd & 0x08) copyOffset += delta[state.pos++] * 16777216;
      if (cmd & 0x10) copySize += delta[state.pos++];
      if (cmd & 0x20) copySize += delta[state.pos++] * 256;
      if (cmd & 0x40) copySize += delta[state.pos++] * 65536;
      if (state.pos > delta.byteLength) {
        throw new Error("Truncated copy instruction in Git delta stream");
      }
      if (copySize === 0) {
        copySize = 0x10000;
      }
      if (copyOffset + copySize > base.byteLength) {
        throw new Error(
          `Delta copy out of base bounds: offset=${copyOffset}, size=${copySize}, baseLen=${base.byteLength}`,
        );
      }
      if (outPos + copySize > resultLen) {
        throw new Error(
          `Delta copy out of result bounds: outPos=${outPos}, size=${copySize}, resultLen=${resultLen}`,
        );
      }
      out.set(base.subarray(copyOffset, copyOffset + copySize), outPos);
      outPos += copySize;
    } else if (cmd > 0) {
      // Insert literal bytes from delta
      if (state.pos + cmd > delta.byteLength) {
        throw new Error(`Truncated insert instruction in Git delta stream`);
      }
      if (outPos + cmd > resultLen) {
        throw new Error(`Delta insert out of result bounds`);
      }
      out.set(delta.subarray(state.pos, state.pos + cmd), outPos);
      state.pos += cmd;
      outPos += cmd;
    } else {
      throw new Error("Invalid opcode 0x00 in Git delta stream");
    }
  }

  if (outPos !== resultLen) {
    throw new Error(`Delta result length mismatch: wrote ${outPos}, expected ${resultLen}`);
  }
  return out;
}
