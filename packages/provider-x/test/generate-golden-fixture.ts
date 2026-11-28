/**
 * One-off generator for the core collect domain's golden fixture
 * (`packages/core/test/fixtures/collect/golden.json`) and its vendored
 * expected outputs (`expected/` beside it).
 *
 * The fixture's posts are the real provider-x parser's output over ONE
 * archive: `fixtures/parents-archive.json` in this directory (the 47 head
 * posts of the 2026-11-12 → 2026-11-26 grant-dai.com import, in archive
 * form) plus the 25 thread self-replies rebuilt into a second tweets part.
 * There is no second copy of the post data and no hand-rolled conversion:
 * if the parser changes what it extracts, regenerating moves the golden
 * fixture with it, and the golden test's byte assertions against the
 * vendored published files remain the independent witness.
 *
 * Sources (all under `~/workspace/x-import-2026-11-12-26/`):
 *
 * - `threads-transcribed.json` — the 25 thread parts (id, parent, text);
 * - `selfreplies-search.json` — each part's timestamp, by part id;
 * - `fx-full.json` — the real account id the archive fixture's placeholder
 *   `account.js` lacks (patched in before parsing);
 * - `staging3/` + `assets/tweets/` — the published files and media listing
 *   copied into `expected/`.
 *
 * Carried verbatim from the previous golden.json, because no archive can
 * supply them: `editorial` (the agent-supplied titles/tags/translations,
 * including the one approved zh correction on post 68) and `numbers` (the
 * import's ledger). One deliberate data note: post 63's first thread part
 * carries a photo in the published files, but the collection retained no
 * media record for parts, so its archive media entry is synthesized the
 * same way the retired generator synthesized it (id `790630`, a
 * `synthesized-` remote URL the golden test never fetches). One expected
 * difference from the retired hand-built fixture: post 62's media kind is
 * the parser's `video` where the old fixture said `animated_gif` — the
 * archive record itself says video, and `convert` treats both kinds
 * identically (poster branch), so the published bytes are unaffected.
 *
 * Run from the repository root, after `npm run build` (the parser is
 * imported from this package's built output):
 *
 *   node packages/provider-x/test/generate-golden-fixture.ts
 */

import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";

import { parseArchive } from "../dist/index.js";

const WORKSPACE = new URL("../../../../x-import-2026-11-12-26/", import.meta.url);
const ARCHIVE_FIXTURE = new URL("./fixtures/parents-archive.json", import.meta.url);
const GOLDEN_DIR = new URL("../../core/test/fixtures/collect/", import.meta.url);
const GOLDEN_PATH = new URL("golden.json", GOLDEN_DIR);
const EXPECTED_DIR = new URL("expected/", GOLDEN_DIR);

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

type Json = Record<string, unknown>;

async function readJson<T>(url: URL): Promise<T> {
  return JSON.parse(await readFile(url, "utf8")) as T;
}

const workspaceFile = (name: string): URL => new URL(name, WORKSPACE);

// --- The archive: heads from the one archive fixture, parts rebuilt. ------

const archiveFixture = await readJson<{ accountJs: string; tweetsJs: string }>(ARCHIVE_FIXTURE);

const fxFull = await readJson<Record<string, { author: { id: string; screen_name: string } }>>(
  workspaceFile("fx-full.json"),
);
const fxAuthors = new Map(Object.values(fxFull).map((post) => [post.author.id, post.author.screen_name]));
if (fxAuthors.size !== 1) throw new Error("fx-full.json must carry exactly one author");
const [accountId, username] = [...fxAuthors.entries()][0] as [string, string];
const accountJs = archiveFixture.accountJs.replace('"accountId":"0000000000"', `"accountId":"${accountId}"`);
if (accountJs === archiveFixture.accountJs) throw new Error("accountId placeholder not found in accountJs");

const currentGolden = await readJson<{
  editorial: Record<string, Json>;
  numbers: Record<string, number>;
}>(GOLDEN_PATH);
const numberByPostId = new Map(Object.entries(currentGolden.numbers).map(([id, n]) => [id, n]));

const threadParts = await readJson<{ threads: { id: string; parent: string; text: string }[] }>(
  workspaceFile("threads-transcribed.json"),
);
const selfReplies = await readJson<{ id: string; time: string }[]>(
  workspaceFile("selfreplies-search.json"),
);
const partTimeById = new Map(selfReplies.map((entry) => [entry.id, entry.time]));
const partsByParent = new Map<string, { id: string; text: string }[]>();
for (const part of threadParts.threads) {
  const list = partsByParent.get(part.parent) ?? [];
  list.push({ id: part.id, text: part.text });
  partsByParent.set(part.parent, list);
}

/** Thread parts that carry media in the published files: post number → part index → asset names. */
const PART_MEDIA: Record<number, Record<number, string[]>> = { 63: { 0: ["63-3.jpg"] } };

const partTweets: Json[] = [];
for (const [parentId, parts] of partsByParent) {
  const number = numberByPostId.get(parentId);
  if (number === undefined) throw new Error(`thread parent ${parentId} has no golden number`);
  let previousId = parentId;
  parts.forEach((part, index) => {
    const time = partTimeById.get(part.id);
    if (time === undefined) throw new Error(`no self-reply timestamp for part ${part.id}`);
    const mediaNames = PART_MEDIA[number]?.[index] ?? [];
    const media = mediaNames.map((name, mediaIndex) => {
      const mediaId = `7${9000 + number}${mediaIndex}`;
      const ext = name.slice(name.lastIndexOf(".") + 1);
      return {
        id_str: mediaId,
        type: "photo",
        media_url_https: `https://pbs.twimg.com/media/synthesized-${part.id}-${mediaIndex}.${ext}`,
      };
    });
    partTweets.push({
      tweet: {
        id_str: part.id,
        created_at: archiveDate(Date.parse(time) / 1000),
        full_text: part.text,
        in_reply_to_status_id_str: previousId,
        in_reply_to_user_id_str: accountId,
        entities: {
          hashtags: [],
          symbols: [],
          user_mentions: [],
          urls: [],
          ...(media.length > 0 ? { media } : {}),
        },
        ...(media.length > 0 ? { extended_entities: { media } } : {}),
      },
    });
    previousId = part.id;
  });
}
const tweetsPart1 = `window.YTD.tweets.part1 = ${JSON.stringify(partTweets)}\n`;

// The media listing a real archive's tweets_media/ would carry, derived
// from the archive records themselves: `<tweetId>-<mediaId>.<ext>`.
const headTweets = JSON.parse(
  archiveFixture.tweetsJs.slice(archiveFixture.tweetsJs.indexOf("=") + 1),
) as { tweet: { id_str: string; extended_entities?: { media: { id_str: string; media_url_https: string }[] } } }[];
const mediaFiles = [...headTweets, ...partTweets].flatMap((entry) => {
  const tweet = entry.tweet as {
    id_str: string;
    extended_entities?: { media: { id_str: string; media_url_https: string }[] };
  };
  return (tweet.extended_entities?.media ?? []).map((media) => {
    const path = media.media_url_https.split("?", 1)[0] as string;
    const ext = path.slice(path.lastIndexOf(".") + 1);
    return `${tweet.id_str}-${media.id_str}.${ext}`;
  });
});
const { account, posts } = parseArchive({
  account: accountJs,
  tweetsParts: [archiveFixture.tweetsJs, tweetsPart1],
  mediaFiles,
});
if (account.accountId !== accountId || account.username !== username) {
  throw new Error("parsed account does not match the fx-full.json author");
}

// --- Write the golden fixture (compact: one record per line). -------------

const records = <T,>(entries: [string, T][]): string[] =>
  entries.map(
    ([key, value], index) =>
      `    ${JSON.stringify(key)}: ${JSON.stringify(value)}${index < entries.length - 1 ? "," : ""}`,
  );
const lines = [
  "{",
  `  "accountId": ${JSON.stringify(account.accountId)},`,
  `  "username": ${JSON.stringify(account.username)},`,
  '  "posts": [',
  ...posts.map((post, index) => `    ${JSON.stringify(post)}${index < posts.length - 1 ? "," : ""}`),
  "  ],",
  '  "editorial": {',
  ...records(Object.entries(currentGolden.editorial)),
  "  },",
  `  "numbers": { ${Object.entries(currentGolden.numbers)
    .map(([key, value]) => `${JSON.stringify(key)}: ${value}`)
    .join(", ")} }`,
  "}",
];
await writeFile(GOLDEN_PATH, `${lines.join("\n")}\n`, "utf8");

// --- Refresh the vendored expected outputs from the published files. ------

await rm(EXPECTED_DIR, { recursive: true, force: true });
await mkdir(EXPECTED_DIR, { recursive: true });
for (const language of ["zh", "en"]) {
  await cp(new URL(`staging3/${language}/`, WORKSPACE), new URL(`${language}/`, EXPECTED_DIR), {
    recursive: true,
  });
}
const assetNames = (await readdir(new URL("assets/tweets/", WORKSPACE))).sort();
await writeFile(new URL("assets-tweets.txt", EXPECTED_DIR), `${assetNames.join("\n")}\n`, "utf8");

console.log(
  `wrote ${posts.length} posts (${partTweets.length} thread parts) and ${assetNames.length} asset names`,
);
