/**
 * Pure parser for the official X data archive.
 *
 * An archive the user downloads from X ("Settings → Download an archive of
 * your data") carries, under `data/`:
 *
 * - `account.js` — `window.YTD.account.part0 = [ { "account": { … } } ]`;
 * - `tweets.js` (split into `tweets-part<N>.js` files on large accounts) —
 *   `window.YTD.tweets.part<N> = [ { "tweet": { … } }, … ]`;
 * - `tweets_media/` — one file per media attachment, named
 *   `<tweetId>-<mediaId>.<ext>`.
 *
 * Every function here is pure: text in, normalized records out. No filesystem,
 * no network, no clock — the plugin wrapper in `./index.js` does the reading.
 * All posts in an archive belong to the archive's own account, so `authorId`
 * comes from `account.js`, not from the tweet records (which carry no author).
 *
 * Format judgements, made where the archive format is not publicly specified:
 *
 * - A retweet is detected by the `RT @` prefix of `full_text`. The archive
 *   export does not embed a `retweeted_status` object; the prefixed text is
 *   the only retweet marker it preserves.
 * - A quote tweet's `full_text` ends with a `t.co` link to the quoted post.
 *   That link is not part of the author's own text, so when it can be tied to
 *   the detected quote target it is stripped from `fullText`.
 * - For video and animated GIF media, `remoteUrl` is the highest-bitrate
 *   `video/mp4` variant (the playable file); `media_url_https` is only a
 *   poster frame there. For photos it is the image itself.
 */

import type { SourceMedia, SourceMediaKind, SourcePost } from "@syndroo/provider-sdk/source";

/** The account identity an archive proves about its owner. */
export type XArchiveAccount = {
  accountId: string;
  username: string;
};

/** A stable, content-free parse failure. Messages name a file role, never data. */
export class XArchiveError extends Error {
  readonly code = "archive_parse_failed";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Parses one `window.YTD.<collection>.part<N> = [ … ];` file body into the
 * JSON array it assigns. Anything else is rejected rather than repaired.
 */
export function parseYtdArray(text: string, role: string): unknown[] {
  const eq = text.indexOf("=");
  if (eq < 0) throw new XArchiveError(`${role}: missing YTD assignment`);
  const jsonText = text.slice(eq + 1).trim().replace(/;$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new XArchiveError(`${role}: body is not valid JSON`);
  }
  if (!Array.isArray(parsed)) throw new XArchiveError(`${role}: body is not an array`);
  return parsed;
}

/** Reads the owner identity out of an `account.js` body. */
export function parseArchiveAccount(text: string): XArchiveAccount {
  const entries = parseYtdArray(text, "account.js");
  for (const entry of entries) {
    if (!isRecord(entry) || !isRecord(entry["account"])) continue;
    const accountId = stringField(entry["account"], "accountId");
    const username = stringField(entry["account"], "username");
    if (accountId && username) return { accountId, username };
  }
  throw new XArchiveError("account.js: no account record with accountId and username");
}

const ARCHIVE_DATE_PATTERN =
  /^([A-Za-z]{3}) ([A-Za-z]{3}) (\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-]\d{4}) (\d{4})$/;
const MONTH_INDEX: Readonly<Record<string, number>> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

/** Parses the archive's `Tue Nov 11 22:16:24 +0000 2025` date format. */
export function parseArchiveDate(value: string): Date {
  const match = ARCHIVE_DATE_PATTERN.exec(value);
  if (!match) throw new XArchiveError("tweet: unrecognized created_at format");
  const [, , monthName, day, hour, minute, second, offset, year] = match;
  const month = MONTH_INDEX[monthName ?? ""];
  if (month === undefined) throw new XArchiveError("tweet: unrecognized created_at month");
  const offsetSign = (offset ?? "+0000").startsWith("-") ? -1 : 1;
  const offsetMinutes =
    offsetSign * (Number((offset ?? "+0000").slice(1, 3)) * 60 + Number((offset ?? "+0000").slice(3, 5)));
  const utcMs =
    Date.UTC(Number(year), month, Number(day), Number(hour), Number(minute), Number(second)) -
    offsetMinutes * 60_000;
  return new Date(utcMs);
}

const TOKYO_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Formats an instant as an ISO 8601 timestamp in Asia/Tokyo (`+09:00`). */
export function toTokyoIso(instant: Date): string {
  const parts: Record<string, string> = {};
  for (const part of TOKYO_FORMAT.formatToParts(instant)) parts[part.type] = part.value;
  return `${parts["year"]}-${parts["month"]}-${parts["day"]}T${parts["hour"]}:${parts["minute"]}:${parts["second"]}+09:00`;
}

const STATUS_URL_PATTERN = /^https:\/\/(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d+)(?:[/?#].*)?$/;

type RawUrlEntity = { url?: string; expandedUrl?: string };

function urlEntities(tweet: Record<string, unknown>): RawUrlEntity[] {
  const entities = tweet["entities"];
  if (!isRecord(entities) || !Array.isArray(entities["urls"])) return [];
  const out: RawUrlEntity[] = [];
  for (const entry of entities["urls"]) {
    if (!isRecord(entry)) continue;
    const url = stringField(entry, "url");
    const expandedUrl = stringField(entry, "expanded_url");
    out.push({
      ...(url ? { url } : {}),
      ...(expandedUrl ? { expandedUrl } : {}),
    });
  }
  return out;
}

function mediaIndexByKey(mediaFiles: readonly string[]): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const name of mediaFiles) {
    const dot = name.lastIndexOf(".");
    if (dot > 0) index.set(name.slice(0, dot), name);
  }
  return index;
}

function normalizeMedia(
  tweet: Record<string, unknown>,
  tweetId: string,
  mediaFilesByKey: ReadonlyMap<string, string>,
): SourceMedia[] {
  const extended = tweet["extended_entities"];
  const entities = tweet["entities"];
  const rawList =
    isRecord(extended) && Array.isArray(extended["media"])
      ? extended["media"]
      : isRecord(entities) && Array.isArray(entities["media"])
        ? entities["media"]
        : [];
  const media: SourceMedia[] = [];
  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const mediaId = stringField(entry, "id_str");
    const type = stringField(entry, "type");
    const posterUrl = stringField(entry, "media_url_https");
    if (!mediaId || !posterUrl) continue;
    const kind: SourceMediaKind | undefined =
      type === "photo" || type === "video" || type === "animated_gif" ? type : undefined;
    if (!kind) continue;
    let remoteUrl = posterUrl;
    if (kind !== "photo" && isRecord(entry["video_info"]) && Array.isArray(entry["video_info"]["variants"])) {
      let best: { bitrate: number; url: string } | undefined;
      for (const variant of entry["video_info"]["variants"]) {
        if (!isRecord(variant)) continue;
        const url = stringField(variant, "url");
        if (!url || stringField(variant, "content_type") !== "video/mp4") continue;
        // The API shape this export mirrors carries `bitrate` as a number;
        // some exports stringify it. Accept both, or every variant scores 0
        // and the first — not the highest-bitrate — mp4 would win.
        const rawBitrate = variant["bitrate"];
        const bitrate =
          typeof rawBitrate === "number" ? rawBitrate : typeof rawBitrate === "string" ? Number(rawBitrate) : 0;
        if (!best || bitrate > best.bitrate) best = { bitrate, url };
      }
      if (best) remoteUrl = best.url;
    }
    const archiveFile = mediaFilesByKey.get(`${tweetId}-${mediaId}`);
    media.push({
      kind,
      mediaId,
      remoteUrl,
      ...(archiveFile ? { archiveFile } : {}),
    });
  }
  return media;
}

function normalizeTweet(
  raw: Record<string, unknown>,
  account: XArchiveAccount,
  mediaFilesByKey: ReadonlyMap<string, string>,
): SourcePost {
  const id = stringField(raw, "id_str");
  const createdAtRaw = stringField(raw, "created_at");
  const fullTextRaw = stringField(raw, "full_text");
  if (!id || !createdAtRaw || fullTextRaw === undefined) {
    throw new XArchiveError("tweet: record is missing id_str, created_at or full_text");
  }
  const urls = urlEntities(raw);

  // Quote detection, primary path: the archive's own quote fields.
  let quotedStatusId = stringField(raw, "quoted_status_id_str");
  let quotedUrl: string | undefined;
  const permalink = raw["quoted_status_permalink"];
  if (isRecord(permalink)) quotedUrl = stringField(permalink, "expanded");
  let isQuoteStatus = raw["is_quote_status"] === true || quotedStatusId !== undefined;

  // Fallback path: a status URL among the expanded URL entities that is not
  // the post itself marks a quote (older exports omit the quote fields).
  // The fallback is gated on the quote fields being absent: when the export
  // explicitly records `is_quote_status: false`, a post that merely links
  // another post is not a quote, however its URLs look.
  if (!quotedStatusId && raw["is_quote_status"] !== false) {
    for (const entity of urls) {
      if (!entity.expandedUrl) continue;
      const match = STATUS_URL_PATTERN.exec(entity.expandedUrl);
      if (match && match[1] !== id) {
        quotedStatusId = match[1];
        quotedUrl = entity.expandedUrl;
        isQuoteStatus = true;
        break;
      }
    }
  }

  // The trailing t.co link to the quote target is not the author's text.
  let fullText = fullTextRaw;
  if (quotedUrl) {
    for (const entity of urls) {
      if (entity.expandedUrl === quotedUrl && entity.url && fullText.trimEnd().endsWith(entity.url)) {
        fullText = fullText.trimEnd().slice(0, -entity.url.length).trimEnd();
        break;
      }
    }
  }

  const inReplyToStatusId = stringField(raw, "in_reply_to_status_id_str");
  const inReplyToUserId = stringField(raw, "in_reply_to_user_id_str");
  return {
    id,
    authorId: account.accountId,
    createdAt: toTokyoIso(parseArchiveDate(createdAtRaw)),
    fullText,
    ...(inReplyToStatusId ? { inReplyToStatusId } : {}),
    ...(inReplyToUserId ? { inReplyToUserId } : {}),
    isRetweet: fullText.startsWith("RT @"),
    isQuoteStatus,
    ...(quotedStatusId ? { quotedStatusId } : {}),
    ...(quotedUrl ? { quotedUrl } : {}),
    media: normalizeMedia(raw, id, mediaFilesByKey),
  };
}

/**
 * Parses a whole archive from its text parts.
 *
 * `tweetsParts` is the body of every `tweets*.js` file, in any order;
 * `mediaFiles` is the name listing of `tweets_media/` (possibly empty).
 * Posts come back in ascending creation order.
 */
export function parseArchive(input: {
  account: string;
  tweetsParts: readonly string[];
  mediaFiles?: readonly string[];
}): { account: XArchiveAccount; posts: SourcePost[] } {
  const account = parseArchiveAccount(input.account);
  const mediaFilesByKey = mediaIndexByKey(input.mediaFiles ?? []);
  const posts: SourcePost[] = [];
  for (const part of input.tweetsParts) {
    for (const entry of parseYtdArray(part, "tweets.js")) {
      if (!isRecord(entry) || !isRecord(entry["tweet"])) {
        throw new XArchiveError("tweets.js: entry is missing its tweet record");
      }
      posts.push(normalizeTweet(entry["tweet"], account, mediaFilesByKey));
    }
  }
  posts.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
  return { account, posts };
}
