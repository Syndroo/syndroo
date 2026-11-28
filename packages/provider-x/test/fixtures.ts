/**
 * Fixtures for the X archive Source tests.
 *
 * The archive bodies are synthetic but shaped exactly like the files in a
 * real X data download: a `window.YTD.<collection>.part<N> =` assignment of
 * an array of single-key wrapper objects. Every instant is fixed, so the
 * suites perform no network, clock or random work.
 */

/** The archive owner's account id, as `account.js` would carry it. */
export const ACCOUNT_ID = "1234567890";
/** The archive owner's username. */
export const USERNAME = "daiyanze";

export const ACCOUNT_JS = `window.YTD.account.part0 = [
  {
    "account" : {
      "email" : "owner@example.test",
      "createdAt" : "2009-01-01T00:00:00.000Z",
      "username" : "${USERNAME}",
      "accountId" : "${ACCOUNT_ID}",
      "createdVia" : "web"
    }
  }
]
`;

type RawTweet = Record<string, unknown>;

function tweet(overrides: RawTweet): RawTweet {
  return {
    retweeted: false,
    favorite_count: "0",
    retweet_count: "0",
    lang: "en",
    ...overrides,
  };
}

/** Part 0: plain post, thread head, self-reply, reply to another user, quote via fields. */
export const TWEETS_PART0 = `window.YTD.tweets.part0 = ${JSON.stringify(
  [
    {
      tweet: tweet({
        id_str: "1001",
        created_at: "Tue Nov 11 22:16:24 +0000 2025",
        full_text: "A plain post.",
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      }),
    },
    {
      tweet: tweet({
        id_str: "1002",
        created_at: "Wed Nov 12 01:00:00 +0000 2025",
        full_text: "Thread head.",
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      }),
    },
    {
      tweet: tweet({
        id_str: "1003",
        created_at: "Wed Nov 12 01:05:00 +0000 2025",
        full_text: "Thread part two.",
        in_reply_to_status_id_str: "1002",
        in_reply_to_user_id_str: ACCOUNT_ID,
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      }),
    },
    {
      tweet: tweet({
        id_str: "1004",
        created_at: "Wed Nov 12 02:00:00 +0000 2025",
        full_text: "@someone Agreed, thanks.",
        in_reply_to_status_id_str: "9001",
        in_reply_to_user_id_str: "555",
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      }),
    },
    {
      tweet: tweet({
        id_str: "1005",
        created_at: "Wed Nov 12 03:00:00 +0000 2025",
        full_text: "My take on this. https://t.co/abc123",
        is_quote_status: true,
        quoted_status_id_str: "777",
        quoted_status_permalink: {
          url: "https://t.co/abc123",
          expanded: "https://x.com/otheruser/status/777",
          display: "x.com/otheruser/status/777",
        },
        entities: {
          hashtags: [],
          symbols: [],
          user_mentions: [],
          urls: [
            {
              url: "https://t.co/abc123",
              expanded_url: "https://x.com/otheruser/status/777",
              display_url: "x.com/otheruser/status/777",
            },
          ],
        },
      }),
    },
  ],
  null,
  2,
)}
`;

/** Part 1: quote via URL fallback, photo post, video post, pure retweet. */
export const TWEETS_PART1 = `window.YTD.tweets.part1 = ${JSON.stringify(
  [
    {
      tweet: tweet({
        id_str: "1006",
        created_at: "Wed Nov 12 04:00:00 +0000 2025",
        full_text: "Look at this https://t.co/def456",
        entities: {
          hashtags: [],
          symbols: [],
          user_mentions: [],
          urls: [
            {
              url: "https://t.co/def456",
              expanded_url: "https://twitter.com/another/status/888",
              display_url: "twitter.com/another/status/888",
            },
          ],
        },
      }),
    },
    {
      tweet: tweet({
        id_str: "1007",
        created_at: "Wed Nov 12 05:00:00 +0000 2025",
        full_text: "With a photo.",
        entities: {
          hashtags: [],
          symbols: [],
          user_mentions: [],
          urls: [],
          media: [
            {
              id_str: "5001",
              type: "photo",
              media_url_https: "https://pbs.twimg.com/media/AAA.jpg",
              url: "https://t.co/img001",
            },
          ],
        },
        extended_entities: {
          media: [
            {
              id_str: "5001",
              type: "photo",
              media_url_https: "https://pbs.twimg.com/media/AAA.jpg",
              url: "https://t.co/img001",
            },
          ],
        },
      }),
    },
    {
      tweet: tweet({
        id_str: "1008",
        created_at: "Wed Nov 12 06:00:00 +0000 2025",
        full_text: "With a video.",
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
        extended_entities: {
          media: [
            {
              id_str: "5002",
              type: "video",
              media_url_https: "https://pbs.twimg.com/media/BBB.jpg",
              url: "https://t.co/vid001",
              video_info: {
                variants: [
                  { content_type: "application/x-mpegURL", url: "https://video.twimg.com/BBB.m3u8" },
                  { content_type: "video/mp4", bitrate: "256000", url: "https://video.twimg.com/BBB-low.mp4" },
                  { content_type: "video/mp4", bitrate: "2176000", url: "https://video.twimg.com/BBB-high.mp4" },
                ],
              },
            },
          ],
        },
      }),
    },
    {
      tweet: tweet({
        id_str: "1009",
        created_at: "Wed Nov 12 07:00:00 +0000 2025",
        full_text: "RT @someone: their original words",
        entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
      }),
    },
  ],
  null,
  2,
)}
`;

/** The `tweets_media/` listing for the synthetic archive. */
export const MEDIA_FILES = ["1007-5001.jpg", "1008-5002.mp4"] as const;
