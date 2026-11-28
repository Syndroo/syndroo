import { describe, expect, it } from "vitest";

import { parseArchive, parseArchiveDate, toTokyoIso, XArchiveError } from "../src/archive.js";
import { ACCOUNT_ID, ACCOUNT_JS, MEDIA_FILES, TWEETS_PART0, TWEETS_PART1 } from "./fixtures.js";

const parsed = parseArchive({
  account: ACCOUNT_JS,
  tweetsParts: [TWEETS_PART1, TWEETS_PART0], // part order must not matter
  mediaFiles: MEDIA_FILES,
});
const byId = new Map(parsed.posts.map((post) => [post.id, post]));

describe("parseArchive", () => {
  it("reads the owner identity from account.js", () => {
    expect(parsed.account).toEqual({ accountId: ACCOUNT_ID, username: "daiyanze" });
  });

  it("merges all parts and returns posts in ascending creation order", () => {
    expect(parsed.posts.map((post) => post.id)).toEqual([
      "1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "1009",
    ]);
  });

  it("normalizes a plain post and converts its time to Asia/Tokyo", () => {
    expect(byId.get("1001")).toEqual({
      id: "1001",
      authorId: ACCOUNT_ID,
      createdAt: "2025-11-12T07:16:24+09:00",
      fullText: "A plain post.",
      isRetweet: false,
      isQuoteStatus: false,
      media: [],
    });
  });

  it("keeps the self-reply chain links of a thread", () => {
    const part = byId.get("1003");
    expect(part?.inReplyToStatusId).toBe("1002");
    expect(part?.inReplyToUserId).toBe(ACCOUNT_ID);
    expect(byId.get("1002")?.inReplyToStatusId).toBeUndefined();
  });

  it("keeps a reply to another user distinct from a self-reply", () => {
    const reply = byId.get("1004");
    expect(reply?.inReplyToStatusId).toBe("9001");
    expect(reply?.inReplyToUserId).toBe("555");
    expect(reply?.inReplyToUserId).not.toBe(reply?.authorId);
  });

  it("detects a quote from the archive quote fields and strips the trailing link", () => {
    const quote = byId.get("1005");
    expect(quote?.isQuoteStatus).toBe(true);
    expect(quote?.quotedStatusId).toBe("777");
    expect(quote?.quotedUrl).toBe("https://x.com/otheruser/status/777");
    expect(quote?.fullText).toBe("My take on this.");
  });

  it("detects a quote from the URL-entity fallback when quote fields are absent", () => {
    const quote = byId.get("1006");
    expect(quote?.isQuoteStatus).toBe(true);
    expect(quote?.quotedStatusId).toBe("888");
    expect(quote?.quotedUrl).toBe("https://twitter.com/another/status/888");
    expect(quote?.fullText).toBe("Look at this");
  });

  it("matches a photo to its tweets_media file", () => {
    expect(byId.get("1007")?.media).toEqual([
      {
        kind: "photo",
        mediaId: "5001",
        remoteUrl: "https://pbs.twimg.com/media/AAA.jpg",
        archiveFile: "1007-5001.jpg",
      },
    ]);
  });

  it("picks the highest-bitrate mp4 variant as a video's remoteUrl", () => {
    expect(byId.get("1008")?.media).toEqual([
      {
        kind: "video",
        mediaId: "5002",
        remoteUrl: "https://video.twimg.com/BBB-high.mp4",
        archiveFile: "1008-5002.mp4",
      },
    ]);
  });

  it("picks the highest mp4 variant when bitrates are numbers, not strings", () => {
    // The API shape carries numeric bitrates, and the highest is not first:
    // a string-only read scores every variant 0 and keeps the first.
    const part = `window.YTD.tweets.part0 = ${JSON.stringify([
      {
        tweet: {
          id_str: "2001",
          created_at: "Wed Nov 12 08:00:00 +0000 2025",
          full_text: "Numeric bitrates.",
          entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
          extended_entities: {
            media: [
              {
                id_str: "6001",
                type: "video",
                media_url_https: "https://pbs.twimg.com/media/CCC.jpg",
                url: "https://t.co/vid002",
                video_info: {
                  variants: [
                    { content_type: "video/mp4", bitrate: 832000, url: "https://video.twimg.com/CCC-mid.mp4" },
                    { content_type: "video/mp4", bitrate: 2176000, url: "https://video.twimg.com/CCC-high.mp4" },
                    { content_type: "video/mp4", bitrate: 256000, url: "https://video.twimg.com/CCC-low.mp4" },
                  ],
                },
              },
            ],
          },
        },
      },
    ])}`;
    const numeric = parseArchive({ account: ACCOUNT_JS, tweetsParts: [part], mediaFiles: [] });
    expect(numeric.posts[0]?.media[0]?.remoteUrl).toBe("https://video.twimg.com/CCC-high.mp4");
  });

  it("does not treat a mere status link as a quote when is_quote_status is explicitly false", () => {
    const part = `window.YTD.tweets.part0 = ${JSON.stringify([
      {
        tweet: {
          id_str: "2002",
          created_at: "Wed Nov 12 09:00:00 +0000 2025",
          full_text: "Worth reading: https://t.co/xyz789",
          is_quote_status: false,
          entities: {
            hashtags: [],
            symbols: [],
            user_mentions: [],
            urls: [
              {
                url: "https://t.co/xyz789",
                expanded_url: "https://x.com/otheruser/status/999",
                display_url: "x.com/otheruser/status/999",
              },
            ],
          },
        },
      },
    ])}`;
    const linked = parseArchive({ account: ACCOUNT_JS, tweetsParts: [part], mediaFiles: [] });
    const post = linked.posts[0];
    expect(post?.isQuoteStatus).toBe(false);
    expect(post?.quotedStatusId).toBeUndefined();
    expect(post?.quotedUrl).toBeUndefined();
    expect(post?.fullText).toBe("Worth reading: https://t.co/xyz789");
  });

  it("flags a pure retweet by its RT prefix", () => {
    const retweet = byId.get("1009");
    expect(retweet?.isRetweet).toBe(true);
    expect(retweet?.isQuoteStatus).toBe(false);
  });

  it("rejects a malformed archive body instead of repairing it", () => {
    expect(() => parseArchive({ account: "not an assignment", tweetsParts: [] })).toThrow(XArchiveError);
    expect(() =>
      parseArchive({ account: ACCOUNT_JS, tweetsParts: ["window.YTD.tweets.part0 = {}"] }),
    ).toThrow(XArchiveError);
  });
});

describe("archive dates", () => {
  it("parses the archive date format and converts to JST", () => {
    expect(toTokyoIso(parseArchiveDate("Tue Nov 11 22:16:24 +0000 2025"))).toBe(
      "2025-11-12T07:16:24+09:00",
    );
  });

  it("rejects dates outside the archive format", () => {
    expect(() => parseArchiveDate("2025-11-11T22:16:24Z")).toThrow(XArchiveError);
  });
});
