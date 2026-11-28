import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * The host side of the provider-x boundary.
 *
 * Providers never reach for the filesystem (the repository's design rule),
 * so the CLI fetch runtime reads the archive directory itself and hands
 * the Source plugin what it needs through the contract's two call inputs:
 * the `account.js` body alone to `connect` (it proves the identity), and
 * the full text parts to `fetch` through `sourceConfig` — the body of
 * every `tweets*.js` part and the `tweets_media/` entry listing.
 * Media bytes never pass through the plugin — the listing only lets parsed
 * posts name their archive files, whose bytes this runtime resolves from
 * the same directory at execute time.
 */

export type FetchArchiveParts = {
  account: string;
  tweetsParts: string[];
  mediaFiles: string[];
};

const TWEETS_FILE_PATTERN = /^tweets(?:-part\d+)?\.js$/;

async function readOptionalDir(directory: string): Promise<string[]> {
  try {
    return await fs.readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Reads one extracted archive directory into its text parts. Throws on a
 * missing `account.js` or a data directory without any tweets part; the
 * caller maps every failure onto the family's archive-invalid refusal.
 */
export async function readArchiveParts(archiveDir: string): Promise<FetchArchiveParts> {
  const dataDir = path.join(archiveDir, "data");
  const account = await fs.readFile(path.join(dataDir, "account.js"), "utf8");
  const entries = (await readOptionalDir(dataDir)).filter((name) => TWEETS_FILE_PATTERN.test(name)).sort();
  if (entries.length === 0) throw new Error("archive: no tweets.js under data/");
  const tweetsParts = await Promise.all(entries.map((name) => fs.readFile(path.join(dataDir, name), "utf8")));
  const mediaFiles = await readOptionalDir(path.join(dataDir, "tweets_media"));
  return { account, tweetsParts, mediaFiles };
}
