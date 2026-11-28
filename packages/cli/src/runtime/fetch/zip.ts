import { inflateRawSync } from "node:zlib";

/**
 * A bounded, fail-closed ZIP reader for one input kind: the official X data
 * archive a user downloads and hands to `syndroo fetch`.
 *
 * The repository has no ZIP dependency and this surface does not justify one:
 * the archive uses stored or deflated entries, and everything else — other
 * compression methods, encryption, multi-disk sets, symlinks, traversal
 * paths, zip bombs past the caps below — is refused rather than handled.
 * ZIP64 size/offset fields are honoured because a long-lived account's
 * archive legitimately crosses the 4 GiB and 65535-entry sentinels.
 *
 * Extraction is in-memory per entry (entries are media files and JSON-shaped
 * text; the per-entry cap bounds the largest single allocation), and every
 * entry's CRC-32 is verified against the central directory before its bytes
 * are handed back.
 */

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipError";
  }
}

const MAX_ENTRIES = 65_536;
const MAX_ENTRY_BYTES = 1_073_741_824; // 1 GiB per entry
const MAX_TOTAL_BYTES = 4_294_967_296; // 4 GiB across the archive

/**
 * Cap on the archive file itself, enforced by the caller against the
 * file's stat size before the file is read into memory: no archive whose
 * entries respect the total cap above needs a larger container.
 */
export const MAX_ARCHIVE_FILE_BYTES = MAX_TOTAL_BYTES;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export type ZipEntry = {
  /** Archive-relative path, `/`-separated, already traversal-checked. */
  readonly name: string;
  readonly isDirectory: boolean;
  readonly read: () => Buffer;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Rejects any entry name that could escape the extraction directory. */
function checkEntryName(name: string): void {
  if (
    name.length === 0 ||
    name.includes("\0") ||
    name.includes("\\") ||
    name.startsWith("/") ||
    /^[A-Za-z]:/.test(name)
  ) {
    throw new ZipError(`unsafe entry name in archive: ${JSON.stringify(name.slice(0, 64))}`);
  }
  for (const segment of name.split("/")) {
    if (segment === "..") {
      throw new ZipError(`unsafe entry name in archive: ${JSON.stringify(name.slice(0, 64))}`);
    }
  }
}

type CentralEntry = {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttributes: number;
  localHeaderOffset: number;
};

/** Parses the central directory; returns null when this is not a ZIP at all. */
function parseCentralDirectory(bytes: Buffer): CentralEntry[] | null {
  // The end-of-central-directory record sits in the last 64 KiB + 22 bytes.
  const windowStart = Math.max(0, bytes.length - (65_536 + 22));
  let eocd = -1;
  for (let i = bytes.length - 22; i >= windowStart; i -= 1) {
    if (bytes.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const diskNumber = bytes.readUInt16LE(eocd + 4);
  const cdDisk = bytes.readUInt16LE(eocd + 6);
  let entryCount = bytes.readUInt16LE(eocd + 10);
  let cdSize = bytes.readUInt32LE(eocd + 12);
  let cdOffset = bytes.readUInt32LE(eocd + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new ZipError("multi-disk archives are not supported");
  }

  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64: the locator sits immediately before the EOCD record.
    const locator = eocd - 20;
    if (locator < 0 || bytes.readUInt32LE(locator) !== ZIP64_LOCATOR_SIGNATURE) {
      throw new ZipError("zip64 end-of-central-directory locator is missing");
    }
    const zip64Offset = Number(bytes.readBigUInt64LE(locator + 8));
    if (
      zip64Offset + 56 > bytes.length ||
      bytes.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new ZipError("zip64 end-of-central-directory record is missing");
    }
    entryCount = Number(bytes.readBigUInt64LE(zip64Offset + 32));
    cdSize = Number(bytes.readBigUInt64LE(zip64Offset + 40));
    cdOffset = Number(bytes.readBigUInt64LE(zip64Offset + 48));
  }

  if (entryCount > MAX_ENTRIES) {
    throw new ZipError(`archive holds ${entryCount} entries, over the ${MAX_ENTRIES} cap`);
  }
  if (cdOffset + cdSize > bytes.length) {
    throw new ZipError("central directory overruns the archive");
  }

  const entries: CentralEntry[] = [];
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let total = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > cdEnd || bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError("central directory entry is malformed");
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    let compressedSize = bytes.readUInt32LE(cursor + 20);
    let uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const diskStart = bytes.readUInt16LE(cursor + 34);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    let localHeaderOffset = bytes.readUInt32LE(cursor + 42);

    if (diskStart !== 0 && diskStart !== 0xffff) {
      throw new ZipError("multi-disk archives are not supported");
    }

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    if (extraStart + extraLength > cdEnd) {
      throw new ZipError("central directory entry overruns the directory");
    }
    const name = bytes.toString("utf8", nameStart, extraStart);

    // ZIP64 extra field (0x0001): values appear, in order, for each field
    // the fixed record left at its sentinel.
    let extraCursor = extraStart;
    const extraEnd = extraStart + extraLength;
    while (extraCursor + 4 <= extraEnd) {
      const tag = bytes.readUInt16LE(extraCursor);
      const size = bytes.readUInt16LE(extraCursor + 2);
      const dataStart = extraCursor + 4;
      if (dataStart + size > extraEnd) break;
      if (tag === 0x0001) {
        let p = dataStart;
        const read64 = (): number => {
          const value = Number(bytes.readBigUInt64LE(p));
          p += 8;
          return value;
        };
        if (uncompressedSize === 0xffffffff) uncompressedSize = read64();
        if (compressedSize === 0xffffffff) compressedSize = read64();
        if (localHeaderOffset === 0xffffffff) localHeaderOffset = read64();
      }
      extraCursor = dataStart + size;
    }

    if (flags & 0x1) {
      throw new ZipError("encrypted archive entries are not supported");
    }
    if (method !== 0 && method !== 8) {
      throw new ZipError(`unsupported compression method ${method}`);
    }
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new ZipError(`entry ${name} exceeds the per-entry size cap`);
    }
    total += uncompressedSize;
    if (total > MAX_TOTAL_BYTES) {
      throw new ZipError("archive exceeds the total size cap");
    }
    // A unix symlink (file type 0120000 in the high mode bits) is refused:
    // extraction must never plant a link the later reads would follow.
    if (((externalAttributes >>> 16) & 0o170000) === 0o120000) {
      throw new ZipError(`entry ${name} is a symbolic link`);
    }
    checkEntryName(name);

    entries.push({
      name,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localHeaderOffset,
    });
    cursor = extraEnd + commentLength;
  }

  return entries;
}

/** Lists the archive's entries; throws `ZipError` on anything unsupported. */
export function listZipEntries(bytes: Buffer): ZipEntry[] {
  const central = parseCentralDirectory(bytes);
  if (central === null) {
    throw new ZipError("the file is not a ZIP archive");
  }

  return central.map((entry) => ({
    name: entry.name,
    isDirectory: entry.name.endsWith("/"),
    read: () => {
      const offset = entry.localHeaderOffset;
      if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== LOCAL_SIGNATURE) {
        throw new ZipError(`local header for ${entry.name} is malformed`);
      }
      const nameLength = bytes.readUInt16LE(offset + 26);
      const extraLength = bytes.readUInt16LE(offset + 28);
      const dataStart = offset + 30 + nameLength + extraLength;
      const dataEnd = dataStart + entry.compressedSize;
      if (dataEnd > bytes.length) {
        throw new ZipError(`entry ${entry.name} overruns the archive`);
      }
      const raw = bytes.subarray(dataStart, dataEnd);
      // Inflation is bounded by the declared size: a header that lies
      // about it is refused during inflation, not after the allocation.
      let data: Buffer;
      if (entry.method === 0) {
        data = Buffer.from(raw);
      } else {
        try {
          data = inflateRawSync(raw, { maxOutputLength: entry.uncompressedSize });
        } catch {
          throw new ZipError(`entry ${entry.name} could not be decompressed within its declared size`);
        }
      }
      if (data.length !== entry.uncompressedSize) {
        throw new ZipError(`entry ${entry.name} decompressed to an unexpected size`);
      }
      if (crc32(data) !== entry.crc) {
        throw new ZipError(`entry ${entry.name} fails its CRC-32 check`);
      }
      return data;
    },
  }));
}
