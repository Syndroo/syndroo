import { promises as fs } from "node:fs";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { parseEnvelope, runCli, sandbox, type Sandbox } from "./support/harness.js";

/**
 * The `fetch` command family, end to end (S3).
 *
 * A synthetic official X data archive (the provider-x fixture shape: a
 * plain post, a thread, a photo post, a video post, a retweet) is zipped
 * with a minimal stored-entry writer and driven through the real CLI:
 * prepare freezes a plan and drafts, execute refuses while an English
 * draft still holds the placeholder, and after the agent fills the draft
 * and supplies the video poster, execute lands numbered files, media and
 * the ledger — and a second run of the same window assigns nothing new.
 */

const ACCOUNT_ID = "1234567890";

const ACCOUNT_JS = `window.YTD.account.part0 = [
  {
    "account" : {
      "email" : "owner@example.test",
      "createdAt" : "2009-01-01T00:00:00.000Z",
      "username" : "daiyanze",
      "accountId" : "${ACCOUNT_ID}",
      "createdVia" : "web"
    }
  }
]
`;

function tweet(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    retweeted: false,
    favorite_count: "0",
    retweet_count: "0",
    lang: "en",
    entities: { hashtags: [], symbols: [], user_mentions: [], urls: [] },
    ...overrides,
  };
}

function tweetsJs(includeVideo: boolean): string {
  const tweets: Record<string, unknown>[] = [
    tweet({
      id_str: "1001",
      created_at: "Tue Nov 11 22:16:24 +0000 2025",
      full_text: "A plain post.",
    }),
    tweet({
      id_str: "1002",
      created_at: "Wed Nov 12 01:00:00 +0000 2025",
      full_text: "Thread head.",
    }),
    tweet({
      id_str: "1003",
      created_at: "Wed Nov 12 01:05:00 +0000 2025",
      full_text: "Thread part two.",
      in_reply_to_status_id_str: "1002",
      in_reply_to_user_id_str: ACCOUNT_ID,
    }),
    tweet({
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
  ];
  if (includeVideo) {
    tweets.push(
      tweet({
        id_str: "1008",
        created_at: "Wed Nov 12 06:00:00 +0000 2025",
        full_text: "With a video.",
        extended_entities: {
          media: [
            {
              id_str: "5002",
              type: "video",
              media_url_https: "https://pbs.twimg.com/media/BBB.jpg",
              url: "https://t.co/vid001",
              video_info: {
                variants: [
                  { content_type: "video/mp4", bitrate: "2176000", url: "https://video.twimg.com/BBB-high.mp4" },
                ],
              },
            },
          ],
        },
      }),
    );
  }
  tweets.push(
    tweet({
      id_str: "1009",
      created_at: "Wed Nov 12 07:00:00 +0000 2025",
      full_text: "RT @someone: their original words",
    }),
  );
  return `window.YTD.tweets.part0 = ${JSON.stringify(tweets.map((entry) => ({ tweet: entry })), null, 2)}\n`;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A minimal stored-entry ZIP writer: just enough for the CLI's reader. */
function buildZip(entries: readonly { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += 30 + name.length + entry.data.length;
  }
  const cdStart = offset;
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function archiveZip(includeVideo: boolean): Buffer {
  const entries = [
    { name: "data/account.js", data: Buffer.from(ACCOUNT_JS, "utf8") },
    { name: "data/tweets.js", data: Buffer.from(tweetsJs(includeVideo), "utf8") },
    { name: "data/tweets_media/1007-5001.jpg", data: Buffer.from("JPEGDATA", "utf8") },
  ];
  if (includeVideo) {
    entries.push({ name: "data/tweets_media/1008-5002.mp4", data: Buffer.from("MP4DATA", "utf8") });
  }
  return buildZip(entries);
}

type Editorial = Record<string, Record<string, unknown>>;

function editorial(completePhoto: boolean): Editorial {
  return {
    "1001": {
      slug: "plain-post",
      titleZh: "31. 普通帖子",
      titleEn: "31. A plain post",
      tags: ["ai"],
      enText: "A plain post in English.",
    },
    "1002": {
      slug: "thread-post",
      titleZh: "32. 串帖",
      titleEn: "32. A thread",
      tags: ["agents"],
      enText: "Thread head in English.",
      threadEn: ["Part two in English."],
    },
    "1007": {
      slug: "photo-post",
      titleZh: "33. 图片帖",
      titleEn: "33. A photo post",
      tags: ["engineering"],
      ...(completePhoto ? { enText: "With a photo, in English." } : {}),
    },
    "1008": {
      slug: "video-post",
      titleZh: "34. 视频帖",
      titleEn: "34. A video post",
      tags: ["games"],
      enText: "With a video, in English.",
    },
  };
}

type World = {
  box: Sandbox;
  target: string;
  archive: string;
  editorialFile: string;
};

const worlds: World[] = [];

async function makeWorld(includeVideo: boolean, completePhoto: boolean): Promise<World> {
  const box = await sandbox("syndroo-fetch-");
  const target = path.join(box.root, "grantdai-data");
  await fs.mkdir(path.join(target, "tweets", "zh"), { recursive: true });
  await fs.mkdir(path.join(target, "tweets", "en"), { recursive: true });
  await fs.writeFile(path.join(target, "tweets", "zh", "30.existing-post.md"), "old zh\n");
  await fs.writeFile(path.join(target, "tweets", "en", "30.existing-post.md"), "old en\n");
  const archive = path.join(box.root, "archive.zip");
  await fs.writeFile(archive, archiveZip(includeVideo));
  const editorialFile = path.join(box.root, "editorial.json");
  await fs.writeFile(editorialFile, `${JSON.stringify(editorial(completePhoto), null, 2)}\n`);
  const world = { box, target, archive, editorialFile };
  worlds.push(world);
  return world;
}

function prepareArgv(world: World, extra: readonly string[] = []): string[] {
  return [
    "fetch",
    "--archive",
    world.archive,
    "--target",
    world.target,
    "--editorial",
    world.editorialFile,
    "--since",
    "2025-11-12",
    "--until",
    "2025-11-12",
    "--json",
    ...extra,
  ];
}

async function targetFiles(world: World): Promise<string[]> {
  const found: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(child);
      else found.push(path.relative(world.target, child));
    }
  }
  await visit(world.target);
  return found.sort();
}

describe("fetch command family", () => {
  afterAll(async () => {
    for (const world of worlds) await world.box.cleanup();
  });

  it("prepares, refuses a placeholder draft, then executes the filled plan", async () => {
    const world = await makeWorld(true, false);
    const runOptions = { env: world.box.env, cwd: world.box.root };

    // Prepare: the photo post has no English text yet, so it is pending.
    const prepared = await runCli(prepareArgv(world), runOptions);
    expect(prepared.exit).toBe(0);
    const prepareEnvelope = parseEnvelope(prepared);
    expect(prepareEnvelope.operation).toBe("fetch");
    const plan = prepareEnvelope.result as Record<string, any>;
    expect(plan.status).toBe("confirmation_required");
    expect(plan.posts).toBe(4);
    expect(plan.skipped).toBe(0);
    expect(plan.startNumber).toBe(31);
    expect(plan.endNumber).toBe(34);
    expect(plan.pendingTranslations).toEqual(["1007"]);
    expect(plan.pendingPosters).toEqual(["assets/tweets/34-1.jpg"]);
    expect(await targetFiles(world)).toEqual([
      "tweets/en/30.existing-post.md",
      "tweets/zh/30.existing-post.md",
    ]);

    const token = plan.approvalToken as string;
    const executeArgv = ["fetch", "--execute", "--json"];
    const executeInput = JSON.stringify({ approvalToken: token });

    // Execute too early: the placeholder is still in the English draft.
    const refused = await runCli(executeArgv, { ...runOptions, stdin: executeInput });
    expect(refused.exit).toBe(2);
    expect(parseEnvelope(refused).error.code).toBe("FETCH_TRANSLATION_PENDING");
    expect(await targetFiles(world)).toEqual([
      "tweets/en/30.existing-post.md",
      "tweets/zh/30.existing-post.md",
    ]);

    // The agent fills the English draft and supplies the video poster.
    const drafts = plan.drafts as string;
    const enDraft = path.join(drafts, "tweets", "en", "33.photo-post.md");
    const draftText = await fs.readFile(enDraft, "utf8");
    expect(draftText).toContain("<!-- syndroo:fetch translation pending -->");
    await fs.writeFile(
      enDraft,
      draftText.replace(
        "<!-- syndroo:fetch translation pending -->",
        "With a photo, in English.",
      ),
    );
    await fs.writeFile(path.join(drafts, "assets", "tweets", "34-1.jpg"), "POSTERDATA");

    const executed = await runCli(executeArgv, { ...runOptions, stdin: executeInput });
    expect(executed.exit).toBe(0);
    const executeEnvelope = parseEnvelope(executed);
    const execution = executeEnvelope.result as Record<string, any>;
    expect(execution.status).toBe("succeeded");
    expect(execution.files).toBe(8);
    expect(execution.media).toBe(3);
    expect(execution.ledger).toEqual({ count: 4, lastNumber: 34 });

    expect(await targetFiles(world)).toEqual([
      "assets/tweets/33-1.jpg",
      "assets/tweets/34-1.jpg",
      "assets/tweets/34-1.mp4",
      "tweets/en/30.existing-post.md",
      "tweets/en/31.plain-post.md",
      "tweets/en/32.thread-post.md",
      "tweets/en/33.photo-post.md",
      "tweets/en/34.video-post.md",
      "tweets/zh/30.existing-post.md",
      "tweets/zh/31.plain-post.md",
      "tweets/zh/32.thread-post.md",
      "tweets/zh/33.photo-post.md",
      "tweets/zh/34.video-post.md",
    ]);
    expect(
      await fs.readFile(path.join(world.target, "assets", "tweets", "33-1.jpg"), "utf8"),
    ).toBe("JPEGDATA");
    expect(
      await fs.readFile(path.join(world.target, "assets", "tweets", "34-1.mp4"), "utf8"),
    ).toBe("MP4DATA");
    expect(
      await fs.readFile(path.join(world.target, "assets", "tweets", "34-1.jpg"), "utf8"),
    ).toBe("POSTERDATA");

    const zhThread = await fs.readFile(
      path.join(world.target, "tweets", "zh", "32.thread-post.md"),
      "utf8",
    );
    expect(zhThread).toContain("Thread head.");
    expect(zhThread).toContain("Thread part two.");
    const enThread = await fs.readFile(
      path.join(world.target, "tweets", "en", "32.thread-post.md"),
      "utf8",
    );
    expect(enThread).toContain("Thread head in English.");
    expect(enThread).toContain("Part two in English.");
    const zhVideo = await fs.readFile(
      path.join(world.target, "tweets", "zh", "34.video-post.md"),
      "utf8",
    );
    expect(zhVideo).toContain(
      "[![配图](../../assets/tweets/34-1.jpg)](https://x.com/daiyanze/status/1008)",
    );

    // Replaying the same token returns the recorded result, writing nothing.
    const replayed = await runCli(executeArgv, { ...runOptions, stdin: executeInput });
    expect(replayed.exit).toBe(0);
    expect((parseEnvelope(replayed).result as Record<string, any>).status).toBe("succeeded");

    // The ledger view in status reflects the import.
    const status = await runCli(["status", "--fetch", "--json"], runOptions);
    expect(status.exit).toBe(0);
    const statusResult = parseEnvelope(status).result as Record<string, any>;
    expect(statusResult.type).toBe("fetch");
    expect(statusResult.ledger.count).toBe(4);
    expect(statusResult.ledger.lastNumber).toBe(34);
    expect(statusResult.ledger.lastPostId).toBe("1008");
    expect(statusResult.ledger.lastPostDate).toBe("2025-11-12");
    expect(
      (statusResult.runs as Record<string, any>[]).some(
        (run) => run.kind === "execute" && run.status === "succeeded",
      ),
    ).toBe(true);

    // A second run of the same window assigns nothing new.
    const again = await runCli(prepareArgv(world), runOptions);
    expect(again.exit).toBe(0);
    const againResult = parseEnvelope(again).result as Record<string, any>;
    expect(againResult.status).toBe("succeeded");
    expect(againResult.posts).toBe(0);
    expect(againResult.skipped).toBe(4);
  });

  it("--yes executes in one call when the editorial input is complete", async () => {
    const world = await makeWorld(false, true);
    const runOptions = { env: world.box.env, cwd: world.box.root };

    const run = await runCli(prepareArgv(world, ["--yes"]), runOptions);
    expect(run.exit).toBe(0);
    const result = parseEnvelope(run).result as Record<string, any>;
    expect(result.status).toBe("succeeded");
    expect(result.files).toBe(6);
    expect(await fs.readFile(path.join(world.target, "tweets", "zh", "31.plain-post.md"), "utf8")).toContain(
      "A plain post.",
    );
  });

  it("--yes does not bypass the poster check for a video post", async () => {
    const world = await makeWorld(true, true);
    const runOptions = { env: world.box.env, cwd: world.box.root };

    const run = await runCli(prepareArgv(world, ["--yes"]), runOptions);
    expect(run.exit).toBe(2);
    expect(parseEnvelope(run).error.code).toBe("FETCH_POSTER_MISSING");
    expect(await targetFiles(world)).toEqual([
      "tweets/en/30.existing-post.md",
      "tweets/zh/30.existing-post.md",
    ]);
  });

  it("--dry-run freezes nothing and writes no plan", async () => {
    const world = await makeWorld(true, true);
    const runOptions = { env: world.box.env, cwd: world.box.root };

    const run = await runCli(prepareArgv(world, ["--dry-run"]), runOptions);
    expect(run.exit).toBe(0);
    const result = parseEnvelope(run).result as Record<string, any>;
    expect(result.status).toBe("dry_run");
    expect(result.posts).toBe(4);
    expect(result.planId).toBeUndefined();
    expect(result.approvalToken).toBeUndefined();

    const plansDir = path.join(world.box.stateRoot, "fetch", "plans");
    const plans = await fs.readdir(plansDir).catch(() => [] as string[]);
    expect(plans).toEqual([]);
    // A dry run writes no state: the zip was extracted to a temporary
    // directory outside the state root, so scratch stays empty too.
    const scratchDir = path.join(world.box.stateRoot, "fetch", "scratch");
    const scratch = await fs.readdir(scratchDir).catch(() => [] as string[]);
    expect(scratch).toEqual([]);
    const draftsDir = path.join(world.box.stateRoot, "fetch", "drafts");
    const drafts = await fs.readdir(draftsDir).catch(() => [] as string[]);
    expect(drafts).toEqual([]);
    expect(await targetFiles(world)).toEqual([
      "tweets/en/30.existing-post.md",
      "tweets/zh/30.existing-post.md",
    ]);
  });

  it("execute refuses an English draft edited into an importer red line", async () => {
    const world = await makeWorld(false, true);
    const runOptions = { env: world.box.env, cwd: world.box.root };

    const prepared = await runCli(prepareArgv(world), runOptions);
    expect(prepared.exit).toBe(0);
    const plan = parseEnvelope(prepared).result as Record<string, any>;
    expect(plan.status).toBe("confirmation_required");
    expect(plan.pendingTranslations).toEqual([]);

    // The agent's edit introduces the linked-image-to-local-file construct
    // the importer rejects wholesale; the placeholder check cannot see it,
    // so only the execute-time re-validation stands in its way.
    const drafts = plan.drafts as string;
    const enDraft = path.join(drafts, "tweets", "en", "33.photo-post.md");
    const draftText = await fs.readFile(enDraft, "utf8");
    await fs.writeFile(
      enDraft,
      `${draftText}\n[![alt](../../assets/tweets/33-1.jpg)](../../assets/tweets/33-1.jpg)\n`,
    );

    const refused = await runCli(["fetch", "--execute", "--json"], {
      ...runOptions,
      stdin: JSON.stringify({ approvalToken: plan.approvalToken as string }),
    });
    expect(refused.exit).toBe(2);
    expect(parseEnvelope(refused).error.code).toBe("FETCH_VALIDATION_FAILED");
    expect(await targetFiles(world)).toEqual([
      "tweets/en/30.existing-post.md",
      "tweets/zh/30.existing-post.md",
    ]);
  });

  it("a later prepare evicts the scratch of a terminal plan", async () => {
    const world = await makeWorld(true, true);
    const runOptions = { env: world.box.env, cwd: world.box.root };
    const scratchDir = path.join(world.box.stateRoot, "fetch", "scratch");
    const scratchNames = async (): Promise<string[]> =>
      (await fs.readdir(scratchDir).catch(() => [] as string[])).sort();

    // Prepare and execute the first archive: its plan turns terminal.
    const prepared = await runCli(prepareArgv(world), runOptions);
    expect(prepared.exit).toBe(0);
    const plan = parseEnvelope(prepared).result as Record<string, any>;
    const drafts = plan.drafts as string;
    await fs.writeFile(path.join(drafts, "assets", "tweets", "34-1.jpg"), "POSTERDATA");
    const executed = await runCli(["fetch", "--execute", "--json"], {
      ...runOptions,
      stdin: JSON.stringify({ approvalToken: plan.approvalToken as string }),
    });
    expect(executed.exit).toBe(0);
    const firstScratch = await scratchNames();
    expect(firstScratch).toHaveLength(1);

    // A second, distinct archive (one extra entry → a different digest):
    // its prepare evicts the executed plan's extraction and keeps its own.
    const variant = path.join(world.box.root, "archive-variant.zip");
    await fs.writeFile(
      variant,
      buildZip([
        { name: "data/account.js", data: Buffer.from(ACCOUNT_JS, "utf8") },
        { name: "data/tweets.js", data: Buffer.from(tweetsJs(true), "utf8") },
        { name: "data/tweets_media/1007-5001.jpg", data: Buffer.from("JPEGDATA", "utf8") },
        { name: "data/tweets_media/1008-5002.mp4", data: Buffer.from("MP4DATA", "utf8") },
        { name: "data/notes.txt", data: Buffer.from("second archive", "utf8") },
      ]),
    );
    const again = await runCli(
      prepareArgv({ ...world, archive: variant }),
      runOptions,
    );
    expect(again.exit).toBe(0);
    expect((parseEnvelope(again).result as Record<string, any>).posts).toBe(0);
    const secondScratch = await scratchNames();
    expect(secondScratch).toHaveLength(1);
    expect(secondScratch).not.toEqual(firstScratch);
  });
});
