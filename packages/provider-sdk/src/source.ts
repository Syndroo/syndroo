/**
 * The public Source contract: the read-side counterpart of the Provider
 * contract in `./types.js`.
 *
 * Architecture v1 providers are publish-only (`{ manifest, connect, freeze,
 * publish }`), so collecting posts from a platform is a separate contract,
 * added here as a deliberate protocol evolution rather than a widening of the
 * publish shape. The publish contract is untouched: nothing in `./types.js`
 * changes, and the root export does not re-export this module. A source
 * plugin is loaded only through this `./source` subpath, mirroring how
 * `./testing` stays off the production root surface.
 *
 * Like `./types.js`, this module is types only:
 *
 * - no Core imports, no Node imports and no runtime value imports (the
 *   imports below are type-only and erased at compile time);
 * - no schema compilation, no filesystem or network access, no side effects
 *   on load, so importing the subpath stays inert;
 * - strings with named aliases are still untrusted at runtime. TypeScript is
 *   not a trust boundary; the host validates a source plugin's manifest and
 *   outputs structurally before trusting them.
 */

import type {
  AccountIdentity,
  IsoTime,
  JsonObject,
  ProviderEgress,
  ProviderEvidence,
  ProviderId,
  Schema,
  VerifiedIdentity,
} from "./types.js";

/**
 * A source plugin's manifest, in the style of `ProviderManifest`.
 *
 * There are no declared capabilities and no content/publish schemas: a source
 * only reads. `egress` keeps the publish-side discipline — the host enforces
 * the declared network scope — and a transport that never touches the network
 * (for example one that reads a local platform data archive) declares
 * `fixedOrigins: []`.
 */
export type SourceManifest = {
  id: ProviderId; name: string; version: string; apiVersion: 1;
  egress: ProviderEgress;
  schemas: { connectOptions: Schema };
};

/** Types the source surface shares with the publish contract, re-exported so
 * a consumer of this subpath can name everything the contract mentions. */
export type {
  AccountIdentity,
  IsoTime,
  JsonObject,
  ProviderEgress,
  ProviderId,
  Schema,
  VerifiedIdentity,
};

/**
 * Context handed to a source plugin. Deliberately smaller than
 * `ProviderContext`: there is no transport, because how a source obtains its
 * records (local files, a future official API) is the plugin's own declared
 * business, bounded by its manifest `egress`.
 */
export type SourceContext = {
  now: IsoTime; signal: AbortSignal;
};

/**
 * Verifying a source is a single step: the plugin inspects whatever the
 * connect options point at (for an archive transport, the archive itself
 * carries the account identity) and returns the identity it proves. There is
 * no credential bundle and no resume flow; a source holds no secret.
 */
export interface SourceConnect {
  verify(options: JsonObject, context: SourceContext): Promise<VerifiedIdentity>;
}

/** One fetch request: the posts of one verified account in a time window. */
export type SourceFetchInput = {
  /** Inclusive lower bound on the post's creation time. */
  since: IsoTime;
  /** Exclusive upper bound on the post's creation time. */
  until: IsoTime;
  account: AccountIdentity;
  /**
   * Optional per-fetch configuration for the source plugin, in the plugin's
   * own vocabulary (for an archive transport, for example, an `archive`
   * value carrying the archive's text parts, read by the host, that this
   * fetch parses). This is the channel `connect` options cannot be:
   * `connect` binds an instance once, while a caller may need to point a
   * single fetch elsewhere without reconnecting. A plugin that defines
   * keys here documents them itself and fails closed on values it cannot
   * honor; absent keys fall back to whatever `connect` bound.
   * Like every plugin-boundary value it is untrusted at runtime and must be
   * validated structurally by the plugin, never assumed from the type.
   */
  sourceConfig?: JsonObject;
};

export type SourceMediaKind = "photo" | "video" | "animated_gif";

/**
 * One media attachment, normalized across transports.
 *
 * `remoteUrl` is the platform URL the source observed. `archiveFile` is set
 * only by transports that carry the bytes themselves (a data archive's media
 * directory); it is the entry name relative to that directory, never an
 * absolute path.
 */
export type SourceMedia = {
  kind: SourceMediaKind;
  mediaId: string;
  remoteUrl: string;
  archiveFile?: string;
};

/**
 * One normalized post record — the only shape the collect domain consumes.
 *
 * `createdAt` is an ISO 8601 instant; a transport whose platform records
 * times in a named zone converts before returning. `fullText` is the post's
 * own text only: a quoted post's trailing link to the quote target is not
 * part of it (the target is carried by `quotedStatusId` / `quotedUrl`).
 * Reply fields are present only when the platform record carries them, so a
 * missing `inReplyToStatusId` means "not a reply" only together with the
 * transport's documented fidelity.
 */
export type SourcePost = {
  id: string;
  authorId: string;
  createdAt: IsoTime;
  fullText: string;
  inReplyToStatusId?: string;
  inReplyToUserId?: string;
  isRetweet: boolean;
  isQuoteStatus: boolean;
  quotedStatusId?: string;
  quotedUrl?: string;
  media: readonly SourceMedia[];
};

export type SourceFetchResult = {
  /** Posts in ascending `createdAt` order. */
  posts: readonly SourcePost[];
  /** Non-fatal observations about the source data, safe to surface. */
  evidence?: readonly ProviderEvidence[];
};

/**
 * A read-side plugin. `connect` proves which account a source belongs to;
 * `fetch` returns that account's normalized posts for a window. A source
 * never writes to the platform.
 */
export interface SourcePlugin {
  manifest: SourceManifest;
  connect: SourceConnect;
  fetch(input: SourceFetchInput, context: SourceContext): Promise<SourceFetchResult>;
}
