import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { DraftError } from "./errors.js";
import {
  FmMap,
  fmDelete,
  fmGet,
  fmSet,
  isFmMap,
  parseFrontmatter,
  renderFrontmatter,
  type FmValue,
} from "./frontmatter.js";

/**
 * The Draft file model.
 *
 * A Draft is a Markdown file in an operator-owned folder: frontmatter carries
 * the target selections, the schedule and the status; the body is the shared
 * content. It is the editable source of a Post, never the frozen intent that
 * authorizes sending (see CONTEXT.md). This module owns the file format, the
 * status machine and the content digest captured at schedule time. It does
 * not publish, and it keeps no state outside the file itself: the folder is
 * the draft box, the file is the record.
 */

export const DRAFT_STATUSES = [
  "draft",
  "scheduled",
  "published",
  "failed",
  "missed",
  "changed",
] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];

/** One target selection inside a Draft, before compilation. */
export type DraftTarget = {
  /** The provider id, exactly as written (`bluesky`, `mastodon`, ...). */
  readonly provider: string;
  /** An explicit connection id, when the draft names one. */
  readonly connection?: string;
  /** A single-line per-target text override, when the draft carries one. */
  readonly text?: string;
  /**
   * The remaining frontmatter entries of the target, in file order. Compile
   * interprets the provider's known fields among them and passes the rest
   * through to the target's publish options.
   */
  readonly options: FmMap;
};

/** A parsed Draft file: the frontmatter map plus the verbatim body. */
export type DraftFile = {
  readonly frontmatter: FmMap;
  /** Everything after the closing fence, byte for byte. */
  readonly body: string;
};

const FENCE = "---";

/**
 * Parse a Draft file's text.
 *
 * A file without a frontmatter fence is a body with empty frontmatter (a
 * note that is not a Draft yet); the field accessors and validation report
 * what is missing instead of the parse failing.
 */
export function parseDraftFile(text: string): DraftFile {
  const firstBreak = text.indexOf("\n");
  const firstLine = (firstBreak === -1 ? text : text.slice(0, firstBreak)).replace(/\r$/, "");
  if (firstLine !== FENCE) {
    return { frontmatter: new FmMap([]), body: text };
  }
  if (firstBreak === -1) {
    throw new DraftError("frontmatter_unclosed", "the frontmatter fence is never closed");
  }
  let position = firstBreak + 1;
  for (;;) {
    const nextBreak = text.indexOf("\n", position);
    const line = text
      .slice(position, nextBreak === -1 ? text.length : nextBreak)
      .replace(/\r$/, "");
    if (line === FENCE) {
      const block = text.slice(firstBreak + 1, position);
      const body = nextBreak === -1 ? "" : text.slice(nextBreak + 1);
      return { frontmatter: parseFrontmatter(block), body };
    }
    if (nextBreak === -1) {
      throw new DraftError("frontmatter_unclosed", "the frontmatter fence is never closed");
    }
    position = nextBreak + 1;
  }
}

/**
 * Render a Draft back to file text.
 *
 * The frontmatter is rewritten in the canonical form; the body is preserved
 * byte for byte. A file the layer has written once is byte-stable under
 * parse -> render from then on.
 */
export function renderDraftFile(draft: DraftFile): string {
  if (draft.frontmatter.entries.length === 0) {
    return draft.body;
  }
  return `${FENCE}\n${renderFrontmatter(draft.frontmatter)}\n${FENCE}\n${draft.body}`;
}

/**
 * The body that counts as content: the verbatim body minus blank lines at
 * the edges. Digests and compilation use this, so reformatting the edges of
 * a file never flips a scheduled Draft to `changed`; editing a character in
 * the text always does.
 */
export function effectiveBody(draft: DraftFile): string {
  return draft.body.replace(/^(?:[ \t]*\r?\n)+/, "").replace(/[ \t\r\n]+$/, "");
}

/** The SHA-256 of a body text, as lowercase hex (the repository's digest shape). */
export function contentDigestOf(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Field accessors
// ---------------------------------------------------------------------------

function stringField(draft: DraftFile, key: string): string | undefined {
  const value = fmGet(draft.frontmatter, key);
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new DraftError("draft_field_type", `frontmatter field "${key}" must be a string`);
  }
  return value;
}

/** The Draft's stable id, when it carries one. */
export function draftId(draft: DraftFile): string | undefined {
  return stringField(draft, "id");
}

/** The Draft's status. An absent `status` field means `draft`. */
export function draftStatus(draft: DraftFile): DraftStatus {
  const value = stringField(draft, "status");
  if (value === undefined) {
    return "draft";
  }
  if ((DRAFT_STATUSES as readonly string[]).includes(value)) {
    return value as DraftStatus;
  }
  throw new DraftError(
    "draft_status_invalid",
    `frontmatter status "${value}" is not one of ${DRAFT_STATUSES.join(", ")}`,
  );
}

/** The scheduled instant (ISO 8601 text), when the Draft is scheduled. */
export function draftScheduledAt(draft: DraftFile): string | undefined {
  return stringField(draft, "scheduled_at");
}

/** The content digest captured when the Draft was scheduled. */
export function draftContentDigest(draft: DraftFile): string | undefined {
  return stringField(draft, "content_digest");
}

/** The Core operation id recorded after publication. */
export function draftOperationId(draft: DraftFile): string | undefined {
  return stringField(draft, "operation_id");
}

/** The Draft's target selections, in file order. */
export function draftTargets(draft: DraftFile): readonly DraftTarget[] {
  const value = fmGet(draft.frontmatter, "targets");
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new DraftError("draft_field_type", `frontmatter field "targets" must be a list`);
  }
  return value.map((item, index) => {
    if (!isFmMap(item)) {
      throw new DraftError(
        "draft_target_invalid",
        `targets entry ${index + 1} must be a mapping with a provider`,
      );
    }
    const provider = fmGet(item, "provider");
    if (typeof provider !== "string" || provider === "") {
      throw new DraftError(
        "draft_target_invalid",
        `targets entry ${index + 1} has no provider string`,
      );
    }
    const connection = fmGet(item, "connection");
    const text = fmGet(item, "text");
    if (connection !== undefined && connection !== null && typeof connection !== "string") {
      throw new DraftError(
        "draft_target_invalid",
        `targets entry ${index + 1} has a non-string connection`,
      );
    }
    if (text !== undefined && text !== null && typeof text !== "string") {
      throw new DraftError(
        "draft_target_invalid",
        `targets entry ${index + 1} has a non-string text override`,
      );
    }
    const options = new FmMap(
      item.entries.filter(
        (entry) => entry.key !== "provider" && entry.key !== "connection" && entry.key !== "text",
      ),
    );
    return {
      provider,
      ...(typeof connection === "string" ? { connection } : {}),
      ...(typeof text === "string" ? { text } : {}),
      options,
    };
  });
}

// ---------------------------------------------------------------------------
// Status machine and scheduling
// ---------------------------------------------------------------------------

/**
 * The legal status moves. `published` is terminal. Re-scheduling is not a
 * row here: `scheduleDraft` is the one entry point for it and recomputes the
 * digest, so it is spelled out there instead.
 */
const TRANSITIONS: Readonly<Record<DraftStatus, readonly DraftStatus[]>> = {
  draft: ["scheduled"],
  scheduled: ["draft", "published", "failed", "missed", "changed"],
  changed: ["draft", "scheduled"],
  failed: ["draft", "scheduled"],
  missed: ["draft", "scheduled"],
  published: [],
};

function withFrontmatter(draft: DraftFile, frontmatter: FmMap): DraftFile {
  return { frontmatter, body: draft.body };
}

function setStatus(draft: DraftFile, status: DraftStatus): DraftFile {
  return withFrontmatter(draft, fmSet(draft.frontmatter, "status", status));
}

/** Move a Draft to a new status, refusing any move the machine forbids. */
export function transitionDraft(draft: DraftFile, to: DraftStatus): DraftFile {
  const from = draftStatus(draft);
  if (from === to) {
    return draft;
  }
  if (!(TRANSITIONS[from] as readonly string[]).includes(to)) {
    throw new DraftError(
      "draft_transition_illegal",
      `a Draft in status "${from}" cannot move to "${to}"`,
    );
  }
  return setStatus(draft, to);
}

/**
 * Schedule a Draft for an ISO 8601 instant.
 *
 * Captures the content digest of the current body into the file: that digest
 * is the anti-edit guard the daemon checks before it sends. Scheduling is
 * allowed from `draft`, `changed`, `failed`, `missed` and `scheduled` itself
 * (a re-schedule moves the instant and recaptures the digest); a `published`
 * Draft is never scheduled again.
 */
export function scheduleDraft(draft: DraftFile, scheduledAt: string): DraftFile {
  const from = draftStatus(draft);
  if (from === "published") {
    throw new DraftError(
      "draft_transition_illegal",
      `a published Draft cannot be scheduled again`,
    );
  }
  if (Number.isNaN(Date.parse(scheduledAt))) {
    throw new DraftError(
      "draft_scheduled_at_invalid",
      `scheduled_at "${scheduledAt}" is not a parseable date/time`,
    );
  }
  let next = fmSet(draft.frontmatter, "scheduled_at", scheduledAt);
  next = fmSet(next, "content_digest", contentDigestOf(effectiveBody(draft)));
  next = fmSet(next, "status", "scheduled");
  return withFrontmatter(draft, next);
}

/** Return a scheduled Draft to `draft`, clearing the schedule and its digest. */
export function unscheduleDraft(draft: DraftFile): DraftFile {
  const cleared = transitionDraft(draft, "draft");
  return withFrontmatter(
    cleared,
    fmDelete(fmDelete(cleared.frontmatter, "scheduled_at"), "content_digest"),
  );
}

/**
 * Compare the stored digest against the current body.
 *
 * `not_scheduled` when no digest was ever captured; `changed` is the verdict
 * that keeps an edited Draft from being sent unattended.
 */
export function verifyDraftDigest(draft: DraftFile): "match" | "changed" | "not_scheduled" {
  const stored = draftContentDigest(draft);
  if (stored === undefined) {
    return "not_scheduled";
  }
  return stored === contentDigestOf(effectiveBody(draft)) ? "match" : "changed";
}

/** Mark a scheduled Draft `changed` after a digest mismatch. */
export function markChanged(draft: DraftFile): DraftFile {
  return transitionDraft(draft, "changed");
}

/** Mark a scheduled Draft `missed` (its instant passed while nothing ran). */
export function markMissed(draft: DraftFile): DraftFile {
  return transitionDraft(draft, "missed");
}

/** Mark a scheduled Draft `failed` (an attempted delivery failed). */
export function markFailed(draft: DraftFile): DraftFile {
  return transitionDraft(draft, "failed");
}

/**
 * Record a completed publication: the Draft becomes `published` and the Core
 * operation id is written back into the frontmatter, where a Receipt lookup
 * starts from.
 */
export function recordPublished(draft: DraftFile, operationId: string): DraftFile {
  const published = transitionDraft(draft, "published");
  return withFrontmatter(published, fmSet(published.frontmatter, "operation_id", operationId));
}

// ---------------------------------------------------------------------------
// Folder access
// ---------------------------------------------------------------------------

/** Read and parse one Draft file. */
export async function readDraftFile(filePath: string): Promise<DraftFile> {
  const text = await fs.readFile(filePath, "utf8");
  return parseDraftFile(text);
}

/**
 * Write a Draft file atomically enough for a human-edited folder: the new
 * text lands in a sibling temporary file and is renamed over the original,
 * so a crash never leaves a half-written Draft.
 */
export async function writeDraftFile(filePath: string, draft: DraftFile): Promise<void> {
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}`,
  );
  await fs.writeFile(temporary, renderDraftFile(draft), "utf8");
  await fs.rename(temporary, filePath);
}

/** The `.md` files of a draft folder, sorted by name. Parsing stays per file. */
export async function listDraftFiles(directory: string): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}
