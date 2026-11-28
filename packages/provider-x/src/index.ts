/**
 * `@syndroo/provider-x` — a read-only Source plugin for X, over the official
 * X data archive.
 *
 * This is deliberately **not** an architecture-v1 publish Provider: v1 has no
 * X support and this package does not add any. It implements the read-side
 * Source contract (`@syndroo/provider-sdk/source`) for the `fetch` command
 * family: `connect` verifies an archive, `fetch` returns the archive owner's
 * normalized posts.
 *
 * Honesty of scope:
 *
 * - The transport is the user-downloaded data archive only. There is no web
 *   scraping (X's terms prohibit it) and no API access (paid); the manifest
 *   therefore declares zero network egress and the module never opens a
 *   socket. The only I/O is reading the archive directory the user points at.
 * - Identity needs no credential: the archive's own `account.js` is the
 *   proof, and `connect` returns it as the verified identity.
 * - Archive location plumbing: the directory is bound when the plugin
 *   instance is created (`createXArchiveSource`) or by the `connect` call
 *   that precedes `fetch` on the same instance. A single `fetch` may
 *   override it through the contract's `sourceConfig.archiveDir`, which
 *   names the archive that one fetch reads without rebinding the instance;
 *   when `sourceConfig` carries no `archiveDir`, the bound directory is
 *   used. A present but malformed `archiveDir` fails closed rather than
 *   silently reading a different archive than the caller named.
 *
 * The module is inert on import: no filesystem, network or clock is touched
 * until `connect` or `fetch` runs.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  JsonObject,
  SourceContext,
  SourceFetchInput,
  SourceFetchResult,
  SourceManifest,
  SourcePlugin,
  VerifiedIdentity,
} from "@syndroo/provider-sdk/source";

import { parseArchive, XArchiveError } from "./archive.js";

export { parseArchive, parseArchiveAccount, parseArchiveDate, parseYtdArray, toTokyoIso, XArchiveError } from "./archive.js";
export type { XArchiveAccount } from "./archive.js";

/** Package version. Must stay identical to `package.json` `version`. */
export const X_SOURCE_VERSION = "0.7.2"; // x-release-please-version

/** Source id. Also the package-name suffix. */
export const X_SOURCE_ID = "x";

/** Public application origin a verified account is keyed to. */
export const X_ORIGIN = "https://x.com";

export const X_SOURCE_MANIFEST: SourceManifest = {
  id: X_SOURCE_ID,
  name: "X (official data archive)",
  version: X_SOURCE_VERSION,
  apiVersion: 1,
  // The archive transport reads local files only; it declares no egress.
  egress: { fixedOrigins: [] },
  schemas: {
    connectOptions: {
      type: "object",
      additionalProperties: false,
      required: ["archiveDir"],
      properties: {
        archiveDir: { type: "string", minLength: 1 },
      },
    },
  },
};

const TWEETS_FILE_PATTERN = /^tweets(?:-part\d+)?\.js$/;

async function readOptionalDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Reads one archive directory into the parser's text inputs. */
async function loadArchive(archiveDir: string) {
  const dataDir = join(archiveDir, "data");
  const account = await readFile(join(dataDir, "account.js"), "utf8");
  const entries = (await readOptionalDir(dataDir)).filter((name) => TWEETS_FILE_PATTERN.test(name)).sort();
  if (entries.length === 0) throw new XArchiveError("archive: no tweets.js under data/");
  const tweetsParts = await Promise.all(entries.map((name) => readFile(join(dataDir, name), "utf8")));
  const mediaFiles = await readOptionalDir(join(dataDir, "tweets_media"));
  return parseArchive({ account, tweetsParts, mediaFiles });
}

function archiveDirFrom(options: JsonObject): string {
  const value = options["archiveDir"];
  if (typeof value !== "string" || value.length === 0) {
    throw new XArchiveError("connect options must carry a non-empty archiveDir");
  }
  return value;
}

/**
 * The per-fetch archive override from `sourceConfig`, if any. Absent config
 * or an absent key means "no override"; a present key with a non-string or
 * empty value is a caller error, not a fallback.
 */
function archiveDirOverride(sourceConfig: JsonObject | undefined): string | undefined {
  if (!sourceConfig) return undefined;
  const value = sourceConfig["archiveDir"];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new XArchiveError("sourceConfig.archiveDir must be a non-empty string when present");
  }
  return value;
}

/**
 * Creates a Source plugin bound to one archive directory. With no argument,
 * the directory comes from the `connect` options of the same instance.
 */
export function createXArchiveSource(boundArchiveDir?: string): SourcePlugin {
  let archiveDir = boundArchiveDir;
  return {
    manifest: X_SOURCE_MANIFEST,
    connect: {
      async verify(options: JsonObject, context: SourceContext): Promise<VerifiedIdentity> {
        archiveDir = archiveDirFrom(options);
        const { account } = await loadArchive(archiveDir);
        return {
          account: { provider: X_SOURCE_ID, accountId: account.accountId, origin: X_ORIGIN },
          evidence: [
            {
              capability: "identity",
              value: "supported",
              source: "x-data-archive:account.js",
              verifiedAt: context.now,
            },
          ],
          presentation: {
            accountName: account.username,
            profileUrl: `${X_ORIGIN}/${account.username}`,
          },
        };
      },
    },
    async fetch(input: SourceFetchInput, _context: SourceContext): Promise<SourceFetchResult> {
      const dir = archiveDirOverride(input.sourceConfig) ?? archiveDir;
      if (!dir) {
        throw new XArchiveError("fetch called before connect supplied an archiveDir and sourceConfig carried none");
      }
      const { posts } = await loadArchive(dir);
      const sinceMs = Date.parse(input.since);
      const untilMs = Date.parse(input.until);
      return {
        posts: posts.filter((post) => {
          if (post.authorId !== input.account.accountId) return false;
          const at = Date.parse(post.createdAt);
          return at >= sinceMs && at < untilMs;
        }),
      };
    },
  };
}

/** The default plugin instance, configured per use through `connect`. */
const plugin: SourcePlugin = createXArchiveSource();
export default plugin;
