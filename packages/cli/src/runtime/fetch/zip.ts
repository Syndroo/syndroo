import { crc32, inflateRawSync } from "node:zlib";

/**
 * A bounded, fail-closed ZIP reader for one input kind: the official X data
 * archive a user downloads and hands to `syndroo fetch`.
 *
 * The repository has no ZIP dependency and this surface does not justify one:
 * the archive uses stored or deflated entries, and everything else — other
 * compression methods, encryption, multi-disk sets, symlinks, traversal
 * paths, zip bombs past the caps below — is refused rather than handled.
 * ZIP64 archives are refused too (see the note in `parseCentralDirectory`).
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
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

export type ZipEntry = {
  /** Archive-relative path, `/`-separated, already traversal-checked. */
  readonly name: string;
  readonly isDirectory: boolean;
  readonly read: () => Buffer;
};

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
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const cdSize = bytes.readUInt32LE(eocd + 12);
  const cdOffset = bytes.readUInt32LE(eocd + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new ZipError("multi-disk archives are not supported");
  }

  // ponytail: no ZIP64 — an archive over 4 GiB, over 65,535 entries, or with
  // ZIP64 size/offset fields is refused here, not misparsed. No real X
  // archive has crossed those ceilings yet; restore the ZIP64 locator,
  // record and extra-field parsing when one does.
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError(
      "zip64 archives are not supported (over 4 GiB, over 65535 entries, or zip64 size/offset fields)",
    );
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
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const diskStart = bytes.readUInt16LE(cursor + 34);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);

    // A sentinel in any size/offset field means the real value lives in a
    // ZIP64 extra field: refused, per the note at the EOCD check above.
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff ||
      diskStart === 0xffff
    ) {
      throw new ZipError(
        "zip64 archives are not supported (over 4 GiB, over 65535 entries, or zip64 size/offset fields)",
      );
    }
    if (diskStart !== 0) {
      throw new ZipError("multi-disk archives are not supported");
    }

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    if (extraStart + extraLength > cdEnd) {
      throw new ZipError("central directory entry overruns the directory");
    }
    const name = bytes.toString("utf8", nameStart, extraStart);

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
    cursor = extraStart + extraLength + commentLength;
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
