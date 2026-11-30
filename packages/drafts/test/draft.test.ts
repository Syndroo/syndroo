import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DraftError,
  contentDigestOf,
  draftContentDigest,
  draftId,
  draftOperationId,
  draftScheduledAt,
  draftStatus,
  draftTargets,
  effectiveBody,
  listDraftFiles,
  markChanged,
  markFailed,
  markMissed,
  parseDraftFile,
  readDraftFile,
  recordPublished,
  renderDraftFile,
  scheduleDraft,
  transitionDraft,
  unscheduleDraft,
  verifyDraftDigest,
  writeDraftFile,
} from "../src/index.js";

const CANONICAL = `---
id: 2026-11-29-hello
targets:
  - provider: bluesky
  - provider: mastodon
    visibility: public
status: draft
---

Hello from the draft layer.
`;

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "syndroo-drafts-"));
  directories.push(directory);
  return directory;
}

describe("draft files", () => {
  it("parses the canonical file and reads its fields", () => {
    const draft = parseDraftFile(CANONICAL);
    expect(draftId(draft)).toBe("2026-11-29-hello");
    expect(draftStatus(draft)).toBe("draft");
    expect(draftScheduledAt(draft)).toBeUndefined();
    expect(effectiveBody(draft)).toBe("Hello from the draft layer.");
    const targets = draftTargets(draft);
    expect(targets.map((target) => target.provider)).toEqual(["bluesky", "mastodon"]);
    expect(targets[1]?.connection).toBeUndefined();
  });

  it("round-trips the canonical file byte for byte", () => {
    expect(renderDraftFile(parseDraftFile(CANONICAL))).toBe(CANONICAL);
  });

  it("is byte-stable after the first write-back of a non-canonical file", () => {
    const messy = "---\nid: x\ntags: [ai, agents]\nstatus: draft\n---\nBody.\n";
    const once = renderDraftFile(parseDraftFile(messy));
    expect(once).toContain("tags:\n  - ai\n  - agents");
    expect(renderDraftFile(parseDraftFile(once))).toBe(once);
  });

  it("treats a fence-less file as a body with no frontmatter", () => {
    const draft = parseDraftFile("Just a note.\n");
    expect(draftId(draft)).toBeUndefined();
    expect(draftStatus(draft)).toBe("draft");
    expect(draftTargets(draft)).toEqual([]);
    expect(renderDraftFile(draft)).toBe("Just a note.\n");
  });

  it("refuses an unclosed fence", () => {
    expect(() => parseDraftFile("---\nid: x\n")).toThrowError(DraftError);
  });

  it("writes, lists and re-reads draft files in a folder", async () => {
    const directory = await tempDir();
    const file = path.join(directory, "hello.md");
    await writeDraftFile(file, parseDraftFile(CANONICAL));
    await fs.writeFile(path.join(directory, "ignore.txt"), "not a draft");
    expect(await listDraftFiles(directory)).toEqual([file]);
    const reread = await readDraftFile(file);
    expect(draftId(reread)).toBe("2026-11-29-hello");
    expect(renderDraftFile(reread)).toBe(CANONICAL);
  });
});

describe("scheduling and the content digest", () => {
  it("captures the digest of the effective body at schedule time", () => {
    const draft = scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");
    expect(draftStatus(draft)).toBe("scheduled");
    expect(draftScheduledAt(draft)).toBe("2026-11-30T09:00:00+09:00");
    expect(draftContentDigest(draft)).toBe(contentDigestOf("Hello from the draft layer."));
    expect(verifyDraftDigest(draft)).toBe("match");
    // The scheduled file still round-trips byte for byte.
    const rendered = renderDraftFile(draft);
    expect(renderDraftFile(parseDraftFile(rendered))).toBe(rendered);
  });

  it("reports changed after a one-character body edit", () => {
    const draft = scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");
    const edited = parseDraftFile(renderDraftFile(draft).replace("Hello", "Jello"));
    expect(verifyDraftDigest(edited)).toBe("changed");
    expect(draftStatus(markChanged(edited))).toBe("changed");
  });

  it("does not flip to changed for blank lines added at the edges", () => {
    const draft = scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");
    const padded = { ...draft, body: `\n\n${draft.body}\n\n` };
    expect(verifyDraftDigest(padded)).toBe("match");
  });

  it("reports not_scheduled when no digest was captured", () => {
    expect(verifyDraftDigest(parseDraftFile(CANONICAL))).toBe("not_scheduled");
  });

  it("refuses an unparseable schedule instant", () => {
    expect(() => scheduleDraft(parseDraftFile(CANONICAL), "next Tuesday-ish")).toThrowError(
      DraftError,
    );
  });

  it("unscheduling clears the instant and the digest", () => {
    const scheduled = scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");
    const cleared = unscheduleDraft(scheduled);
    expect(draftStatus(cleared)).toBe("draft");
    expect(draftScheduledAt(cleared)).toBeUndefined();
    expect(draftContentDigest(cleared)).toBeUndefined();
  });

  it("re-scheduling a changed draft recaptures the digest", () => {
    const scheduled = scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");
    const edited = parseDraftFile(renderDraftFile(scheduled).replace("Hello", "Jello"));
    const changed = markChanged(edited);
    const rescheduled = scheduleDraft(changed, "2026-12-01T09:00:00+09:00");
    expect(draftStatus(rescheduled)).toBe("scheduled");
    expect(verifyDraftDigest(rescheduled)).toBe("match");
  });
});

describe("the status machine", () => {
  const scheduled = () => scheduleDraft(parseDraftFile(CANONICAL), "2026-11-30T09:00:00+09:00");

  it("allows the scheduled outcomes and records the operation id", () => {
    expect(draftStatus(markMissed(scheduled()))).toBe("missed");
    expect(draftStatus(markFailed(scheduled()))).toBe("failed");
    const published = recordPublished(scheduled(), "op_123");
    expect(draftStatus(published)).toBe("published");
    expect(draftOperationId(published)).toBe("op_123");
  });

  it("refuses illegal moves", () => {
    const draft = parseDraftFile(CANONICAL);
    expect(() => recordPublished(draft, "op_1")).toThrowError(DraftError);
    expect(() => markMissed(draft)).toThrowError(DraftError);
    expect(() => transitionDraft(draft, "failed")).toThrowError(DraftError);
    const published = recordPublished(scheduled(), "op_1");
    expect(() => transitionDraft(published, "draft")).toThrowError(DraftError);
    expect(() => scheduleDraft(published, "2026-12-01T09:00:00+09:00")).toThrowError(DraftError);
    expect(() => markFailed(published)).toThrowError(DraftError);
  });

  it("lets missed and failed drafts return to draft or be rescheduled", () => {
    const missed = markMissed(scheduled());
    expect(draftStatus(transitionDraft(missed, "draft"))).toBe("draft");
    expect(draftStatus(scheduleDraft(missed, "2026-12-02T09:00:00+09:00"))).toBe("scheduled");
    const failed = markFailed(scheduled());
    expect(draftStatus(transitionDraft(failed, "draft"))).toBe("draft");
  });
});
