import crypto from "node:crypto";
import { bytesToHex, hexToBytes } from "./oid.js";

export const OBJ_COMMIT = 1;
export const OBJ_TREE = 2;
export const OBJ_BLOB = 3;
export const OBJ_TAG = 4;
export const OBJ_OFS_DELTA = 6;
export const OBJ_REF_DELTA = 7;

export type BaseObjectTypeNum = typeof OBJ_COMMIT | typeof OBJ_TREE | typeof OBJ_BLOB | typeof OBJ_TAG;
export type GitObjectTypeName = "commit" | "tree" | "blob" | "tag";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function typeNumToName(typeNum: number): GitObjectTypeName {
  switch (typeNum) {
    case OBJ_COMMIT:
      return "commit";
    case OBJ_TREE:
      return "tree";
    case OBJ_BLOB:
      return "blob";
    case OBJ_TAG:
      return "tag";
    default:
      throw new Error(`Invalid base Git object type number: ${typeNum}`);
  }
}

export function typeNameToNum(name: GitObjectTypeName): BaseObjectTypeNum {
  switch (name) {
    case "commit":
      return OBJ_COMMIT;
    case "tree":
      return OBJ_TREE;
    case "blob":
      return OBJ_BLOB;
    case "tag":
      return OBJ_TAG;
  }
}

export function hashGitObject(typeNum: number, body: Uint8Array): Uint8Array {
  const header = encoder.encode(`${typeNumToName(typeNum)} ${body.byteLength}\0`);
  const hash = crypto.createHash("sha1");
  hash.update(header);
  hash.update(body);
  return new Uint8Array(hash.digest());
}

export interface ParsedCommit {
  treeOid: Uint8Array;
  treeHex: string;
  parents: Uint8Array[];
  parentHexes: string[];
  committerTs: number;
}

export function parseCommit(body: Uint8Array): ParsedCommit {
  const text = decoder.decode(body);
  const headerEnd = text.indexOf("\n\n");
  const header = headerEnd >= 0 ? text.slice(0, headerEnd) : text;
  const lines = header.split("\n");

  let treeHex = "";
  const parentHexes: string[] = [];
  let committerTs = 0;

  for (const line of lines) {
    if (line.startsWith("tree ")) {
      treeHex = line.slice(5).trim();
    } else if (line.startsWith("parent ")) {
      parentHexes.push(line.slice(7).trim());
    } else if (line.startsWith("committer ")) {
      const m = line.match(/ (\d+) [+-]\d{4}$/);
      if (m) {
        committerTs = parseInt(m[1], 10) || 0;
      }
    }
  }

  if (!treeHex || treeHex.length !== 40) {
    throw new Error(`Malformed commit: missing valid tree OID`);
  }

  return {
    treeOid: hexToBytes(treeHex),
    treeHex,
    parents: parentHexes.map(hexToBytes),
    parentHexes,
    committerTs,
  };
}

export interface ParsedTreeEntry {
  mode: string;
  name: string;
  oid: Uint8Array;
  oidHex: string;
}

export function isGitlinkMode(mode: string): boolean {
  return mode === "160000";
}

export function isTreeMode(mode: string): boolean {
  return mode === "40000" || mode === "040000";
}

export function parseTree(body: Uint8Array): ParsedTreeEntry[] {
  const entries: ParsedTreeEntry[] = [];
  let pos = 0;
  while (pos < body.byteLength) {
    const spaceIdx = body.indexOf(0x20, pos);
    if (spaceIdx < 0) {
      throw new Error(`Malformed tree entry at ${pos}: missing space`);
    }
    const mode = decoder.decode(body.subarray(pos, spaceIdx));
    const nulIdx = body.indexOf(0x00, spaceIdx + 1);
    if (nulIdx < 0) {
      throw new Error(`Malformed tree entry at ${pos}: missing NUL byte`);
    }
    const name = decoder.decode(body.subarray(spaceIdx + 1, nulIdx));
    const oidStart = nulIdx + 1;
    const oidEnd = oidStart + 20;
    if (oidEnd > body.byteLength) {
      throw new Error(`Truncated tree entry OID at ${pos}`);
    }
    const oid = new Uint8Array(body.subarray(oidStart, oidEnd));
    entries.push({
      mode,
      name,
      oid,
      oidHex: bytesToHex(oid),
    });
    pos = oidEnd;
  }
  return entries;
}

export interface ParsedTag {
  objectOid: Uint8Array;
  objectHex: string;
  objectType: GitObjectTypeName;
  tagName: string;
}

export function parseTag(body: Uint8Array): ParsedTag {
  const text = decoder.decode(body);
  const headerEnd = text.indexOf("\n\n");
  const header = headerEnd >= 0 ? text.slice(0, headerEnd) : text;
  const lines = header.split("\n");

  let objectHex = "";
  let objectType: GitObjectTypeName | "" = "";
  let tagName = "";

  for (const line of lines) {
    if (line.startsWith("object ")) {
      objectHex = line.slice(7).trim();
    } else if (line.startsWith("type ")) {
      const t = line.slice(5).trim();
      if (t === "commit" || t === "tree" || t === "blob" || t === "tag") {
        objectType = t;
      }
    } else if (line.startsWith("tag ")) {
      tagName = line.slice(4).trim();
    }
  }

  if (!objectHex || objectHex.length !== 40 || !objectType) {
    throw new Error("Malformed annotated tag object");
  }

  return {
    objectOid: hexToBytes(objectHex),
    objectHex,
    objectType,
    tagName,
  };
}
