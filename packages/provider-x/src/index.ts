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
 *   socket.
 * - The plugin performs **no I/O at all** — no filesystem, no network, no
 *   clock beyond the context it is handed. The host (the CLI fetch runtime)
 *   reads the archive directory and hands the plugin the archive's text
 *   parts: the `account.js` body, every `tweets*.js` body, and the
 *   `tweets_media/` file listing. Media bytes never pass through the
 *   plugin; the listing exists only so parsed posts can name their
 *   `archiveFile`, whose bytes the host resolves itself.
 * - Identity needs no credential: the archive's own `account.js` is the
 *   proof, and `connect` returns it as the verified identity.
 * - Archive plumbing: the parts travel through exactly one channel —
 *   `fetch`'s `sourceConfig.archive`, the archive that one fetch reads.
 *   `connect` receives only the `account.js` body, which is all identity
 *   verification needs; the plugin keeps no per-instance archive state.
 *   Parts are validated structurally at the boundary and a missing or
 *   malformed value fails closed rather than silently reading a different
 *   archive than the caller named.
 *
 * The module is inert on import: nothing is read or parsed until `connect`
 * or `fetch` runs.
 */

import type {
  JsonObject,
  SourceContext,
  SourceFetchInput,
  SourceFetchResult,
  SourceManifest,
  SourcePlugin,
  VerifiedIdentity,
} from "@syndroo/provider-sdk/source";

import { isRecord, parseArchive, parseArchiveAccount, XArchiveError } from "./archive.js";

export { parseArchive, parseArchiveAccount, parseArchiveDate, parseYtdArray, toTokyoIso, XArchiveError } from "./archive.js";
export type { XArchiveAccount } from "./archive.js";

/** Package version. Must stay identical to `package.json` `version`. */
export const X_PROVIDER_VERSION = "0.7.2"; // x-release-please-version

/** Source id. Also the package-name suffix. */
export const X_SOURCE_ID = "x";

/** Public application origin a verified account is keyed to. */
export const X_ORIGIN = "https://x.com";

/**
 * The archive's text parts, as the host reads them from the archive
 * directory: the `account.js` body, the body of every `tweets*.js` part,
 * and the entry names under `tweets_media/` (possibly empty).
 */
export type XArchiveParts = {
  account: string;
  tweetsParts: string[];
  mediaFiles?: string[];
};

export const X_SOURCE_MANIFEST: SourceManifest = {
  id: X_SOURCE_ID,
  name: "X (official data archive)",
  version: X_PROVIDER_VERSION,
  apiVersion: 1,
  // The archive transport is handed local file contents by the host and
  // touches no network itself; it declares no egress.
  egress: { fixedOrigins: [] },
  schemas: {
    connectOptions: {
      type: "object",
      additionalProperties: false,
      required: ["account"],
      properties: {
        account: { type: "string", minLength: 1 },
      },
    },
  },
};

/**
 * Validates one archive-parts value at the plugin boundary. The shape is
 * the plugin's own vocabulary: anything malformed is a caller error,
 * never a fallback.
 */
function archivePartsFrom(value: unknown, role: string): XArchiveParts {
  if (!isRecord(value)) {
    throw new XArchiveError(`${role}: archive parts must be an object`);
  }
  const account = value["account"];
  if (typeof account !== "string" || account.length === 0) {
    throw new XArchiveError(`${role}: archive.account must be a non-empty string`);
  }
  const tweetsParts = value["tweetsParts"];
  if (
    !Array.isArray(tweetsParts) ||
    tweetsParts.length === 0 ||
    tweetsParts.some((part) => typeof part !== "string")
  ) {
    throw new XArchiveError(`${role}: archive.tweetsParts must be a non-empty array of strings`);
  }
  const mediaFiles = value["mediaFiles"];
  if (mediaFiles !== undefined && (!Array.isArray(mediaFiles) || mediaFiles.some((name) => typeof name !== "string"))) {
    throw new XArchiveError(`${role}: archive.mediaFiles must be an array of strings when present`);
  }
  return {
    account,
    tweetsParts: tweetsParts as string[],
    ...(mediaFiles === undefined ? {} : { mediaFiles: mediaFiles as string[] }),
  };
}

/**
 * The archive parts a fetch reads, from its `sourceConfig` — the one
 * channel parts travel through. An absent config or key is a caller
 * error: fetch never falls back to some other archive.
 */
function fetchPartsFrom(sourceConfig: JsonObject | undefined): XArchiveParts {
  if (!sourceConfig || !("archive" in sourceConfig)) {
    throw new XArchiveError("fetch requires the archive parts under sourceConfig.archive");
  }
  return archivePartsFrom(sourceConfig["archive"], "sourceConfig");
}

/**
 * Creates a Source plugin. The plugin is stateless: identity comes from
 * the `account.js` body handed to `connect`, and each `fetch` names its
 * archive through `sourceConfig`.
 */
export function createXArchiveSource(): SourcePlugin {
  return {
    manifest: X_SOURCE_MANIFEST,
    connect: {
      async verify(options: JsonObject, context: SourceContext): Promise<VerifiedIdentity> {
        const accountText = options["account"];
        if (typeof accountText !== "string" || accountText.length === 0) {
          throw new XArchiveError("connect options must carry the account.js body under `account`");
        }
        const account = parseArchiveAccount(accountText);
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
      const { posts } = parseArchive(fetchPartsFrom(input.sourceConfig));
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

/** The default plugin instance; it is stateless, so one serves every use. */
const plugin: SourcePlugin = createXArchiveSource();
export default plugin;
