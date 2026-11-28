/**
 * Plugin-level tests: manifest honesty, connect identity, fetch windowing.
 * The archive is written to a fresh temp directory per test; nothing here
 * touches the network.
 */

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import plugin, { createXArchiveSource, XArchiveError } from "../src/index.js";
import { ACCOUNT_ID, ACCOUNT_JS, MEDIA_FILES, TWEETS_PART0, TWEETS_PART1 } from "./fixtures.js";

const NOW = "2026-11-28T00:00:00.000Z";
const context = { now: NOW, signal: new AbortController().signal };
const ACCOUNT = { provider: "x", accountId: ACCOUNT_ID, origin: "https://x.com" };

async function writeArchive(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "syndroo-provider-x-"));
  const data = join(root, "data");
  await mkdir(join(data, "tweets_media"), { recursive: true });
  await writeFile(join(data, "account.js"), ACCOUNT_JS);
  await writeFile(join(data, "tweets.js"), TWEETS_PART0);
  await writeFile(join(data, "tweets-part1.js"), TWEETS_PART1);
  for (const name of MEDIA_FILES) await writeFile(join(data, "tweets_media", name), "");
  return root;
}

describe("manifest", () => {
  it("declares zero network egress and the archiveDir connect option", () => {
    expect(plugin.manifest.id).toBe("x");
    expect(plugin.manifest.apiVersion).toBe(1);
    expect(plugin.manifest.egress).toEqual({ fixedOrigins: [] });
    expect(plugin.manifest.version).toBe("0.7.2");
  });
});

describe("connect + fetch", () => {
  it("verifies the archive identity and fetches a window of its posts", async () => {
    const archiveDir = await writeArchive();
    const source = createXArchiveSource();
    const identity = await source.connect.verify({ archiveDir }, context);
    expect(identity.account).toEqual(ACCOUNT);
    expect(identity.presentation).toEqual({
      accountName: "daiyanze",
      profileUrl: "https://x.com/daiyanze",
    });

    const all = await source.fetch(
      { since: "2025-11-11T00:00:00.000Z", until: "2025-11-13T00:00:00.000Z", account: ACCOUNT },
      context,
    );
    expect(all.posts).toHaveLength(9);
    expect(all.posts[0]?.createdAt).toBe("2025-11-12T07:16:24+09:00");

    const morning = await source.fetch(
      { since: "2025-11-12T00:00:00.000Z", until: "2025-11-12T03:00:00.000Z", account: ACCOUNT },
      context,
    );
    expect(morning.posts.map((post) => post.id)).toEqual(["1002", "1003", "1004"]);
  });

  it("refuses fetch before connect supplied an archive", async () => {
    const source = createXArchiveSource();
    await expect(
      source.fetch(
        { since: "2025-11-11T00:00:00.000Z", until: "2025-11-13T00:00:00.000Z", account: ACCOUNT },
        context,
      ),
    ).rejects.toThrow(XArchiveError);
  });

  it("refuses connect without an archiveDir", async () => {
    await expect(createXArchiveSource().connect.verify({}, context)).rejects.toThrow(XArchiveError);
  });
});

describe("fetch sourceConfig.archiveDir", () => {
  /** A second, smaller archive (part 0 only: 5 posts) for the same account. */
  async function writeSmallArchive(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "syndroo-provider-x-small-"));
    const data = join(root, "data");
    await mkdir(data, { recursive: true });
    await writeFile(join(data, "account.js"), ACCOUNT_JS);
    await writeFile(join(data, "tweets.js"), TWEETS_PART0);
    return root;
  }

  const WINDOW = { since: "2025-11-11T00:00:00.000Z", until: "2025-11-13T00:00:00.000Z", account: ACCOUNT };

  it("reads the archive sourceConfig names, without rebinding the instance", async () => {
    const bound = await writeArchive();
    const other = await writeSmallArchive();
    const source = createXArchiveSource();
    await source.connect.verify({ archiveDir: bound }, context);

    const overridden = await source.fetch({ ...WINDOW, sourceConfig: { archiveDir: other } }, context);
    expect(overridden.posts).toHaveLength(5);

    // The override is per-fetch: the connect-bound archive still answers.
    const fallback = await source.fetch(WINDOW, context);
    expect(fallback.posts).toHaveLength(9);
  });

  it("fetches from sourceConfig alone, with no preceding connect", async () => {
    const other = await writeSmallArchive();
    const source = createXArchiveSource();
    const result = await source.fetch({ ...WINDOW, sourceConfig: { archiveDir: other } }, context);
    expect(result.posts).toHaveLength(5);
  });

  it("fails closed on a malformed sourceConfig.archiveDir instead of using the bound archive", async () => {
    const bound = await writeArchive();
    const source = createXArchiveSource();
    await source.connect.verify({ archiveDir: bound }, context);
    await expect(source.fetch({ ...WINDOW, sourceConfig: { archiveDir: "" } }, context)).rejects.toThrow(XArchiveError);
    await expect(source.fetch({ ...WINDOW, sourceConfig: { archiveDir: 42 } }, context)).rejects.toThrow(XArchiveError);
  });
});
