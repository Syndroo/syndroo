import {
  MAX_TEXT_BYTES,
  MAX_TEXT_GRAPHEMES,
  graphemeCount as providerGraphemeCount,
} from "@syndroo/provider-bluesky";
import { describe, expect, it } from "vitest";

import {
  BLUESKY_MAX_TEXT_BYTES,
  BLUESKY_MAX_TEXT_GRAPHEMES,
  graphemeCount,
  parseDraftFile,
  validateDraft,
  type DraftIssue,
} from "../src/index.js";

function draftWith(targets: string, body = "Body text."): string {
  return `---\nid: v\ntargets:\n${targets}\nstatus: draft\n---\n\n${body}\n`;
}

function errors(issues: readonly DraftIssue[]): DraftIssue[] {
  return issues.filter((issue) => issue.severity === "error");
}

function codes(issues: readonly DraftIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

describe("the Bluesky limits are the provider's own", () => {
  it("pins the copied constants against @syndroo/provider-bluesky", () => {
    expect(BLUESKY_MAX_TEXT_BYTES).toBe(MAX_TEXT_BYTES);
    expect(BLUESKY_MAX_TEXT_GRAPHEMES).toBe(MAX_TEXT_GRAPHEMES);
  });

  it("counts graphemes exactly as the provider does", () => {
    const samples = [
      "plain",
      "👨‍👩‍👧‍👦 family",
      "🇯🇵 flag",
      "é combining",
      "日本語のテキスト",
      "𐮷野家",
    ];
    for (const sample of samples) {
      expect(graphemeCount(sample)).toBe(providerGraphemeCount(sample));
    }
  });
});

describe("validateDraft", () => {
  it("accepts a valid Bluesky draft with no issues", () => {
    const issues = validateDraft(parseDraftFile(draftWith("  - provider: bluesky")));
    expect(issues).toEqual([]);
  });

  it("flags Bluesky text over the grapheme limit", () => {
    const issues = validateDraft(
      parseDraftFile(draftWith("  - provider: bluesky", "a".repeat(301))),
    );
    expect(codes(errors(issues))).toEqual(["text_too_many_graphemes"]);
  });

  it("flags Bluesky text over the byte limit without tripping the grapheme limit", () => {
    const family = "👨‍👩‍👧‍👦".repeat(130); // 130 graphemes, 3250 UTF-8 bytes
    const issues = validateDraft(parseDraftFile(draftWith("  - provider: bluesky", family)));
    expect(codes(errors(issues))).toEqual(["text_too_many_bytes"]);
  });

  it("requires a Mastodon visibility and defers its instance limit", () => {
    const issues = validateDraft(parseDraftFile(draftWith("  - provider: mastodon")));
    expect(codes(errors(issues))).toEqual(["visibility_missing"]);
    expect(codes(issues.filter((issue) => issue.severity === "deferred"))).toEqual([
      "limit_unavailable",
    ]);
  });

  it("checks a supplied Mastodon instance limit in code points", () => {
    const draft = parseDraftFile(
      draftWith("  - provider: mastodon\n    visibility: public", "x".repeat(501)),
    );
    const issues = validateDraft(draft, { mastodonCharacterLimit: 500 });
    expect(codes(errors(issues))).toEqual(["text_too_long"]);
    expect(validateDraft(draft, { mastodonCharacterLimit: 5000 })).toEqual([]);
  });

  it("flags an empty Mastodon text", () => {
    const draft = parseDraftFile(draftWith("  - provider: mastodon\n    visibility: public", ""));
    expect(codes(errors(validateDraft(draft)))).toContain("text_missing");
  });

  it("mirrors the DEV.to freeze rules", () => {
    const missing = validateDraft(parseDraftFile(draftWith("  - provider: devto")));
    expect(codes(errors(missing))).toEqual(["title_missing"]);

    const badTags = validateDraft(
      parseDraftFile(
        draftWith("  - provider: devto\n    title: T\n    tags: [ok, '']"),
      ),
    );
    expect(codes(errors(badTags))).toEqual(["tags_invalid"]);

    const unpublished = validateDraft(
      parseDraftFile(
        draftWith("  - provider: devto\n    title: T\n    published: false"),
      ),
    );
    expect(codes(errors(unpublished))).toEqual(["draft_not_supported"]);

    const valid = validateDraft(
      parseDraftFile(draftWith("  - provider: devto\n    title: T\n    tags: [ai]")),
    );
    expect(valid).toEqual([]);
  });

  it("defers the unresolved Threads and LinkedIn length limits", () => {
    const threads = validateDraft(parseDraftFile(draftWith("  - provider: threads")));
    expect(errors(threads)).toEqual([]);
    expect(codes(threads)).toEqual(["text_limit_unresolved"]);

    const linkedin = validateDraft(
      parseDraftFile(draftWith("  - provider: linkedin\n    visibility: PUBLIC")),
    );
    expect(errors(linkedin)).toEqual([]);
    expect(codes(linkedin)).toEqual(["commentary_limit_unresolved"]);
  });

  it("flags LinkedIn's missing visibility and unsupported author", () => {
    const missing = validateDraft(parseDraftFile(draftWith("  - provider: linkedin")));
    expect(codes(errors(missing))).toEqual(["visibility_missing"]);
    const author = validateDraft(
      parseDraftFile(
        draftWith("  - provider: linkedin\n    visibility: PUBLIC\n    author: organization"),
      ),
    );
    expect(codes(errors(author))).toEqual(["author_unsupported"]);
  });

  it("defers unknown providers instead of guessing", () => {
    const issues = validateDraft(parseDraftFile(draftWith("  - provider: fake")));
    expect(errors(issues)).toEqual([]);
    expect(codes(issues)).toEqual(["provider_unknown"]);
  });

  it("reports draft-level format problems", () => {
    const noId = validateDraft(parseDraftFile("---\ntargets:\n  - provider: bluesky\n---\n\nB.\n"));
    expect(codes(errors(noId))).toContain("id_missing");

    const noTargets = validateDraft(parseDraftFile("---\nid: x\n---\n\nB.\n"));
    expect(codes(errors(noTargets))).toContain("targets_missing");

    const badStatus = validateDraft(
      parseDraftFile("---\nid: x\ntargets:\n  - provider: bluesky\nstatus: bogus\n---\n\nB.\n"),
    );
    expect(codes(errors(badStatus))).toContain("draft_status_invalid");
  });

  it("requires a digest and a parseable instant on a scheduled draft", () => {
    const scheduled = parseDraftFile(
      "---\nid: x\ntargets:\n  - provider: bluesky\nstatus: scheduled\nscheduled_at: not-a-date\n---\n\nB.\n",
    );
    const found = codes(errors(validateDraft(scheduled)));
    expect(found).toContain("scheduled_at_invalid");
    expect(found).toContain("content_digest_missing");
  });
});
