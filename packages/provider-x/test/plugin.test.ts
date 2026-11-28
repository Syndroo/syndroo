/**
 * Plugin-level tests: manifest honesty, connect identity, fetch windowing.
 * The host's side of the boundary is simulated by handing the plugin the
 * archive's text parts directly — the plugin itself performs no I/O, so
 * nothing here touches the filesystem or the network.
 */

import { describe, expect, it } from "vitest";

import plugin, { createXArchiveSource, XArchiveError } from "../src/index.js";
import type { XArchiveParts } from "../src/index.js";
import { ACCOUNT_ID, ACCOUNT_JS, MEDIA_FILES, TWEETS_PART0, TWEETS_PART1 } from "./fixtures.js";

const NOW = "2026-11-28T00:00:00.000Z";
const context = { now: NOW, signal: new AbortController().signal };
const ACCOUNT = { provider: "x", accountId: ACCOUNT_ID, origin: "https://x.com" };

/** The full synthetic archive (both tweets parts) as host-read parts. */
const FULL_PARTS: XArchiveParts = {
  account: ACCOUNT_JS,
  tweetsParts: [TWEETS_PART0, TWEETS_PART1],
  mediaFiles: [...MEDIA_FILES],
};

/** A smaller archive for the same account: part 0 only, 5 posts. */
const SMALL_PARTS: XArchiveParts = {
  account: ACCOUNT_JS,
  tweetsParts: [TWEETS_PART0],
};

describe("manifest", () => {
  it("declares zero network egress and the archive-parts connect option", () => {
    expect(plugin.manifest.id).toBe("x");
    expect(plugin.manifest.apiVersion).toBe(1);
    expect(plugin.manifest.egress).toEqual({ fixedOrigins: [] });
    expect(plugin.manifest.version).toBe("0.7.2");
    const schema = plugin.manifest.schemas.connectOptions as {
      required?: string[];
      properties?: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["archive"]);
    expect(schema.properties?.["archive"]).toBeDefined();
  });
});

describe("connect + fetch", () => {
  it("verifies the archive identity and fetches a window of its posts", async () => {
    const source = createXArchiveSource();
    const identity = await source.connect.verify({ archive: FULL_PARTS }, context);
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

  it("refuses fetch before connect supplied archive parts", async () => {
    const source = createXArchiveSource();
    await expect(
      source.fetch(
        { since: "2025-11-11T00:00:00.000Z", until: "2025-11-13T00:00:00.000Z", account: ACCOUNT },
        context,
      ),
    ).rejects.toThrow(XArchiveError);
  });

  it("refuses connect without archive parts", async () => {
    await expect(createXArchiveSource().connect.verify({}, context)).rejects.toThrow(XArchiveError);
  });

  it("fails closed on malformed connect archive parts", async () => {
    const source = createXArchiveSource();
    await expect(source.connect.verify({ archive: { account: 42, tweetsParts: [TWEETS_PART0] } }, context)).rejects.toThrow(
      XArchiveError,
    );
    await expect(source.connect.verify({ archive: { account: ACCOUNT_JS, tweetsParts: [] } }, context)).rejects.toThrow(
      XArchiveError,
    );
    await expect(
      source.connect.verify({ archive: { account: ACCOUNT_JS, tweetsParts: [TWEETS_PART0], mediaFiles: "nope" } }, context),
    ).rejects.toThrow(XArchiveError);
  });
});

describe("fetch sourceConfig.archive", () => {
  const WINDOW = { since: "2025-11-11T00:00:00.000Z", until: "2025-11-13T00:00:00.000Z", account: ACCOUNT };

  it("reads the archive sourceConfig names, without rebinding the instance", async () => {
    const source = createXArchiveSource();
    await source.connect.verify({ archive: FULL_PARTS }, context);

    const overridden = await source.fetch({ ...WINDOW, sourceConfig: { archive: SMALL_PARTS } }, context);
    expect(overridden.posts).toHaveLength(5);

    // The override is per-fetch: the connect-bound archive still answers.
    const fallback = await source.fetch(WINDOW, context);
    expect(fallback.posts).toHaveLength(9);
  });

  it("fetches from sourceConfig alone, with no preceding connect", async () => {
    const source = createXArchiveSource();
    const result = await source.fetch({ ...WINDOW, sourceConfig: { archive: SMALL_PARTS } }, context);
    expect(result.posts).toHaveLength(5);
  });

  it("fails closed on a malformed sourceConfig.archive instead of using the bound archive", async () => {
    const source = createXArchiveSource();
    await source.connect.verify({ archive: FULL_PARTS }, context);
    await expect(source.fetch({ ...WINDOW, sourceConfig: { archive: { account: "", tweetsParts: [] } } }, context)).rejects.toThrow(
      XArchiveError,
    );
    await expect(source.fetch({ ...WINDOW, sourceConfig: { archive: "not-parts" } }, context)).rejects.toThrow(XArchiveError);
  });

  it("ignores a sourceConfig without an archive key and uses the bound archive", async () => {
    const source = createXArchiveSource();
    await source.connect.verify({ archive: FULL_PARTS }, context);
    const result = await source.fetch({ ...WINDOW, sourceConfig: { unrelated: true } }, context);
    expect(result.posts).toHaveLength(9);
  });
});
