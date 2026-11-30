import {
  draftContentDigest,
  draftId,
  draftScheduledAt,
  draftStatus,
  draftTargets,
  effectiveBody,
  type DraftFile,
  type DraftTarget,
} from "./draft.js";
import { DraftError } from "./errors.js";
import { fmGet } from "./frontmatter.js";
import { effectiveText } from "./compile.js";

/**
 * Pre-flight validation of a Draft against its targets' platforms.
 *
 * The numbers here are the providers' own, never invented by this layer:
 *
 * - Bluesky enforces 300 graphemes and 3000 UTF-8 bytes in its freeze
 *   (`MAX_TEXT_GRAPHEMES` / `MAX_TEXT_BYTES` in `@syndroo/provider-bluesky`,
 *   counted with `Intl.Segmenter`). The constants are copied with that
 *   citation and pinned against the provider package by a test, so a
 *   provider change fails loudly here instead of drifting.
 * - Mastodon's character limit belongs to the instance and is learned by
 *   the provider at connect/verify time; there is deliberately no constant
 *   to copy. Validation checks a supplied limit (counted in Unicode code
 *   points, the provider's own measure) and otherwise reports the check as
 *   `deferred`, which is the provider's fail-closed posture one layer up.
 * - Threads' text maximum and LinkedIn's commentary maximum are UNRESOLVED
 *   upstream and deliberately not modelled by their providers; validation
 *   checks only what their freezes check (presence) and defers the rest.
 * - DEV.to's freeze requires a non-empty title and body, rejects a `tags`
 *   value that is not an array of non-empty strings, and refuses
 *   `published: false`; validation mirrors exactly those rules.
 *
 * An `error` issue is a refusal a provider's freeze would raise (or a Draft
 * format problem); a `deferred` issue names a check this layer cannot settle
 * offline. Unknown providers are deferred, never guessed at.
 */

export const BLUESKY_MAX_TEXT_BYTES = 3000;
export const BLUESKY_MAX_TEXT_GRAPHEMES = 300;

const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

/** User-perceived grapheme count, the Bluesky provider's own measure. */
export function graphemeCount(value: string): number {
  return [...GRAPHEME_SEGMENTER.segment(value)].length;
}

/** UTF-8 byte length, the Bluesky provider's other measure. */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Unicode code-point count, the Mastodon provider's own measure. */
export function characterCount(value: string): number {
  return [...value].length;
}

export type DraftIssueSeverity = "error" | "deferred";

export type DraftIssue = {
  readonly severity: DraftIssueSeverity;
  /** Stable machine code; the provider's own error code where one exists. */
  readonly code: string;
  readonly message: string;
  readonly provider?: string;
  readonly targetIndex?: number;
};

export type ValidateDraftOptions = {
  /**
   * The Mastodon instance character limit, when the caller knows it (from a
   * connection's verify observations). Without it the Mastodon length check
   * is deferred, never assumed.
   */
  readonly mastodonCharacterLimit?: number;
};

function error(
  issues: DraftIssue[],
  code: string,
  message: string,
  target?: DraftTarget,
  targetIndex?: number,
): void {
  issues.push({
    severity: "error",
    code,
    message,
    ...(target === undefined ? {} : { provider: target.provider }),
    ...(targetIndex === undefined ? {} : { targetIndex }),
  });
}

function deferred(
  issues: DraftIssue[],
  code: string,
  message: string,
  target: DraftTarget,
  targetIndex: number,
): void {
  issues.push({ severity: "deferred", code, message, provider: target.provider, targetIndex });
}

function validateBluesky(
  issues: DraftIssue[],
  target: DraftTarget,
  index: number,
  body: string,
): void {
  const text = effectiveText(target, body);
  const bytes = utf8ByteLength(text);
  if (bytes > BLUESKY_MAX_TEXT_BYTES) {
    error(
      issues,
      "text_too_many_bytes",
      `post text is ${bytes} UTF-8 bytes; the AT Protocol limit is ${BLUESKY_MAX_TEXT_BYTES} bytes`,
      target,
      index,
    );
  }
  const graphemes = graphemeCount(text);
  if (graphemes > BLUESKY_MAX_TEXT_GRAPHEMES) {
    error(
      issues,
      "text_too_many_graphemes",
      `post text is ${graphemes} graphemes; the AT Protocol limit is ${BLUESKY_MAX_TEXT_GRAPHEMES} graphemes`,
      target,
      index,
    );
  }
}

function validateMastodon(
  issues: DraftIssue[],
  target: DraftTarget,
  index: number,
  body: string,
  options: ValidateDraftOptions,
): void {
  const text = effectiveText(target, body);
  if (text === "") {
    error(issues, "text_missing", "the Mastodon target has no text", target, index);
  }
  if (typeof fmGet(target.options, "visibility") !== "string") {
    error(
      issues,
      "visibility_missing",
      "the Mastodon target needs a visibility option (the provider requires one)",
      target,
      index,
    );
  }
  if (options.mastodonCharacterLimit === undefined) {
    deferred(
      issues,
      "limit_unavailable",
      "the character limit belongs to the instance and is checked at prepare time",
      target,
      index,
    );
    return;
  }
  const length = characterCount(text);
  if (length > options.mastodonCharacterLimit) {
    error(
      issues,
      "text_too_long",
      `status text is ${length} characters; the instance allows ${options.mastodonCharacterLimit}`,
      target,
      index,
    );
  }
}

function validateThreads(
  issues: DraftIssue[],
  target: DraftTarget,
  index: number,
  body: string,
): void {
  if (effectiveText(target, body) === "") {
    error(issues, "text_missing", "the Threads target has no text", target, index);
  }
  deferred(
    issues,
    "text_limit_unresolved",
    "the Threads text maximum is unresolved upstream and is not modelled",
    target,
    index,
  );
}

function validateLinkedin(
  issues: DraftIssue[],
  target: DraftTarget,
  index: number,
  body: string,
): void {
  if (effectiveText(target, body) === "") {
    error(issues, "commentary_missing", "the LinkedIn target has no commentary", target, index);
  }
  if (typeof fmGet(target.options, "visibility") !== "string") {
    error(
      issues,
      "visibility_missing",
      "the LinkedIn target needs a visibility option (the provider requires one)",
      target,
      index,
    );
  }
  const author = fmGet(target.options, "author");
  if (author !== undefined && author !== "member") {
    error(
      issues,
      "author_unsupported",
      "the LinkedIn author option only supports \"member\"",
      target,
      index,
    );
  }
  deferred(
    issues,
    "commentary_limit_unresolved",
    "the LinkedIn commentary maximum is unresolved upstream and is not modelled",
    target,
    index,
  );
}

function validateDevto(issues: DraftIssue[], target: DraftTarget, index: number, body: string): void {
  const title = fmGet(target.options, "title");
  if (typeof title !== "string" || title === "") {
    error(issues, "title_missing", "the DEV.to article needs a non-empty title", target, index);
  }
  const suppliedBody = fmGet(target.options, "body_markdown");
  const articleBody = typeof suppliedBody === "string" ? suppliedBody : body;
  if (articleBody === "") {
    error(issues, "body_missing", "the DEV.to article needs a non-empty body", target, index);
  }
  const tags = fmGet(target.options, "tags");
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string" || tag === ""))
  ) {
    error(
      issues,
      "tags_invalid",
      "the DEV.to article option `tags` must be an array of non-empty strings",
      target,
      index,
    );
  }
  if (fmGet(target.options, "published") === false) {
    error(
      issues,
      "draft_not_supported",
      "the DEV.to provider does not publish drafts; `published: false` is refused",
      target,
      index,
    );
  }
}

/**
 * Validate a Draft: format problems first, then one pass per target.
 *
 * Structural type errors the accessors police (a non-string `id`, a target
 * without a provider) propagate as `DraftError` rather than issues: the file
 * cannot be read as a Draft at all in that case.
 */
export function validateDraft(
  draft: DraftFile,
  options: ValidateDraftOptions = {},
): readonly DraftIssue[] {
  const issues: DraftIssue[] = [];
  const body = effectiveBody(draft);

  if (draftId(draft) === undefined) {
    error(issues, "id_missing", "the Draft has no id in its frontmatter");
  }
  const targets = draftTargets(draft);
  if (targets.length === 0) {
    error(issues, "targets_missing", "the Draft has no targets in its frontmatter");
  }

  let status: string;
  try {
    status = draftStatus(draft);
  } catch (caught) {
    if (caught instanceof DraftError) {
      error(issues, caught.code, caught.message);
      status = "draft";
    } else {
      throw caught;
    }
  }
  const scheduledAt = draftScheduledAt(draft);
  if (scheduledAt !== undefined && Number.isNaN(Date.parse(scheduledAt))) {
    error(issues, "scheduled_at_invalid", `scheduled_at "${scheduledAt}" is not a parseable date/time`);
  }
  if (status === "scheduled") {
    if (scheduledAt === undefined) {
      error(issues, "scheduled_at_missing", "a scheduled Draft needs a scheduled_at");
    }
    if (draftContentDigest(draft) === undefined) {
      error(
        issues,
        "content_digest_missing",
        "a scheduled Draft needs the content_digest captured at schedule time",
      );
    }
  }

  targets.forEach((target, index) => {
    switch (target.provider) {
      case "bluesky":
        validateBluesky(issues, target, index, body);
        break;
      case "mastodon":
        validateMastodon(issues, target, index, body, options);
        break;
      case "threads":
        validateThreads(issues, target, index, body);
        break;
      case "linkedin":
        validateLinkedin(issues, target, index, body);
        break;
      case "devto":
        validateDevto(issues, target, index, body);
        break;
      default:
        deferred(
          issues,
          "provider_unknown",
          `no offline checks exist for provider "${target.provider}"; its freeze decides at prepare time`,
          target,
          index,
        );
        break;
    }
  });

  return issues;
}
