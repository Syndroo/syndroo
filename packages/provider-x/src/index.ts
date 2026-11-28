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
 * - Archive plumbing: the parts are bound when the plugin instance is
 *   created (`createXArchiveSource`) or by the `connect` call that precedes
 *   `fetch` on the same instance. A single `fetch` may override them
 *   through the contract's `sourceConfig.archive`, which names the archive
 *   that one fetch reads without rebinding the instance; when
 *   `sourceConfig` carries no `archive`, the bound parts are used. Parts
 *   are validated structurally at the boundary and a present but malformed
 *   value fails closed rather than silently reading a different archive
 *   than the caller named.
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

import { parseArchive, XArchiveError } from "./archive.js";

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
      required: ["archive"],
      properties: {
        archive: {
          type: "object",
          additionalProperties: false,
          required: ["account", "tweetsParts"],
          properties: {
            account: { type: "string", minLength: 1 },
            tweetsParts: { type: "array", minItems: 1, items: { type: "string" } },
            mediaFiles: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates one archive-parts value at the plugin boundary. The shape is
 * the plugin's own vocabulary (connect options and `sourceConfig` alike):
 * anything present but malformed is a caller error, never a fallback.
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

/** The archive parts a connect call carries; the key itself is required. */
function connectPartsFrom(options: JsonObject): XArchiveParts {
  if (!("archive" in options)) {
    throw new XArchiveError("connect options must carry the archive parts under `archive`");
  }
  return archivePartsFrom(options["archive"], "connect options");
}

/**
 * The per-fetch archive override from `sourceConfig`, if any. Absent config
 * or an absent key means "no override"; a present key with a malformed
 * value is a caller error, not a fallback.
 */
function fetchPartsOverride(sourceConfig: JsonObject | undefined): XArchiveParts | undefined {
  if (!sourceConfig || !("archive" in sourceConfig)) return undefined;
  return archivePartsFrom(sourceConfig["archive"], "sourceConfig");
}

/**
 * Creates a Source plugin, optionally bound to one archive's parts. With
 * no argument, the parts come from the `connect` options of the same
 * instance.
 */
export function createXArchiveSource(boundParts?: XArchiveParts): SourcePlugin {
  let bound = boundParts === undefined ? undefined : archivePartsFrom(boundParts, "createXArchiveSource");
  return {
    manifest: X_SOURCE_MANIFEST,
    connect: {
      async verify(options: JsonObject, context: SourceContext): Promise<VerifiedIdentity> {
        bound = connectPartsFrom(options);
        const { account } = parseArchive(bound);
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
      const parts = fetchPartsOverride(input.sourceConfig) ?? bound;
      if (!parts) {
        throw new XArchiveError("fetch called before connect supplied archive parts and sourceConfig carried none");
      }
      const { posts } = parseArchive(parts);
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
