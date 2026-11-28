/**
 * One-off generator for `fixtures/parents-archive.json`.
 *
 * Converts the 47 real posts collected for the 2026-11-12 → 2026-11-26
 * grant-dai.com import (`~/workspace/x-import-2026-11-12-26/parents.json`,
 * gathered from FxTwitter records) into the shape of an official X data
 * archive, so `equivalence.test.ts` can prove the archive parser reproduces
 * that known-good dataset. Run from the repository root:
 *
 *   node packages/provider-x/test/generate-equivalence-fixture.ts
 *
 * Gaps in parents.json that a real archive would not have (noted, not faked
 * away — the equivalence test only asserts what parents.json actually knows):
 *
 * - No account record: the collection was per-post, so `account.js` here
 *   carries Dai's real username but a placeholder accountId, and `authorId`
 *   is excluded from the equivalence assertions.
 * - No reply links: self-replies were merged into their parents upstream, so
 *   no `in_reply_to_*` fields exist to convert. Thread assembly is covered
 *   by the synthetic fixture instead.
 * - No retweets: pure reposts were excluded from the import by design.
 * - Media entries carry remote URLs only; the numeric media `id_str` a real
 *   archive pairs with each attachment was not retained by the collection,
 *   so ids are synthesized and only media counts are asserted.
 */

import { readFile, writeFile } from "node:fs/promises";

type ParentQuote = { id: string; url: string };
type Parent = {
  id: string;
  text: string;
  jst: string;
  ts: number;
  quote: ParentQuote | null;
  media: string[];
};

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number): string => String(n).padStart(2, "0");

/** Formats a Unix timestamp the way the archive writes `created_at`. */
function archiveDate(tsSeconds: number): string {
  const d = new Date(tsSeconds * 1000);
  return (
    `${DOW[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000 ${d.getUTCFullYear()}`
  );
}

const parentsUrl = new URL("../../../../x-import-2026-11-12-26/parents.json", import.meta.url);
const parents = JSON.parse(await readFile(parentsUrl, "utf8")) as Parent[];

const tweets = parents.map((parent, index) => {
  const media = parent.media.map((url, mediaIndex) => {
    const mediaId = `7${String(index).padStart(4, "0")}${mediaIndex}`;
    if (url.includes("video.twimg.com") || url.endsWith(".mp4")) {
      return {
        id_str: mediaId,
        type: "video",
        media_url_https: url,
        video_info: { variants: [{ content_type: "video/mp4", bitrate: "1000000", url }] },
      };
    }
    return { id_str: mediaId, type: "photo", media_url_https: url };
  });
  return {
    tweet: {
      id_str: parent.id,
      created_at: archiveDate(parent.ts),
      full_text: parent.text,
      ...(parent.quote
        ? {
            is_quote_status: true,
            quoted_status_id_str: parent.quote.id,
            quoted_status_permalink: {
              url: "https://t.co/equiv",
              expanded: parent.quote.url,
              display: parent.quote.url.replace("https://", ""),
            },
          }
        : {}),
      entities: {
        hashtags: [],
        symbols: [],
        user_mentions: [],
        urls: parent.quote
          ? [{ url: "https://t.co/equiv", expanded_url: parent.quote.url, display_url: "x.com" }]
          : [],
        ...(media.length > 0 ? { media } : {}),
      },
      ...(media.length > 0 ? { extended_entities: { media } } : {}),
    },
  };
});

const fixture = {
  accountJs:
    'window.YTD.account.part0 = [{"account":{"username":"daiyanze","accountId":"0000000000","createdVia":"web"}}]\n',
  tweetsJs: `window.YTD.tweets.part0 = ${JSON.stringify(tweets)}\n`,
  mediaFiles: [] as string[],
  expectations: parents.map((parent) => ({
    id: parent.id,
    text: parent.text,
    jst: parent.jst,
    quoteUrl: parent.quote?.url ?? null,
    mediaCount: parent.media.length,
  })),
};

// Compact layout: one expectation per line, the bulky string fields on
// their own lines. Tests only ever JSON.parse this file (and parse the
// embedded archive payloads, whose whitespace is equally free).
const lines = [
  "{",
  `  "accountJs": ${JSON.stringify(fixture.accountJs)},`,
  `  "tweetsJs": ${JSON.stringify(fixture.tweetsJs)},`,
  `  "mediaFiles": ${JSON.stringify(fixture.mediaFiles)},`,
  '  "expectations": [',
  ...fixture.expectations.map(
    (entry, index) =>
      `    ${JSON.stringify(entry)}${index < fixture.expectations.length - 1 ? "," : ""}`,
  ),
  "  ]",
  "}",
];

const outUrl = new URL("./fixtures/parents-archive.json", import.meta.url);
await writeFile(outUrl, `${lines.join("\n")}\n`);
console.log(`wrote ${parents.length} posts to ${outUrl.pathname}`);
