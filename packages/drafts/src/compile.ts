import type { Json, JsonObject, PostDocument, TargetInput } from "@syndroo/core";

import { DraftError } from "./errors.js";
import { draftTargets, effectiveBody, type DraftFile, type DraftTarget } from "./draft.js";
import { fmGet, isFmMap, type FmMap, type FmValue } from "./frontmatter.js";

/**
 * Compile a Draft into the PostDocument Core publishes.
 *
 * The mapping follows each provider's own freeze contract, which is where
 * the conventions live today (the CLI takes a whole PostDocument as input
 * and adds no per-provider sugar of its own):
 *
 * - Bluesky and Mastodon read the post text from the shared content, so the
 *   body lands in `content.text` and a per-target `text` entry becomes a
 *   target-level content override.
 * - Threads reads its text from the target's `options.text`, and LinkedIn
 *   from `options.commentary`; compile copies the effective text (the
 *   target's override, else the body) into those options.
 * - DEV.to is the article target: the body becomes the `body_markdown`
 *   option, and `title`, `tags`, `canonical_url`, `description` travel as
 *   options from the target's frontmatter entries.
 * - A provider this layer does not know gets the generic mapping (shared
 *   content, a content override for `text`, options passed through), so a
 *   community provider's Draft still compiles; only its validation is
 *   deferred.
 *
 * Any other frontmatter entry on a target is passed through to the target's
 * publish options verbatim (Mastodon's `visibility`, LinkedIn's
 * `distribution`, ...). Compile is mechanical: it never invents a value a
 * provider requires — a missing `visibility` is validation's job to flag and
 * the provider's freeze to refuse, not a default to fabricate here.
 */

function fmToJson(value: FmValue): Json {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (isFmMap(value)) {
    const object: JsonObject = {};
    for (const entry of value.entries) {
      object[entry.key] = fmToJson(entry.value);
    }
    return object;
  }
  return value.map((item) => fmToJson(item));
}

function optionsOf(target: DraftTarget): JsonObject {
  const options: JsonObject = {};
  for (const entry of target.options.entries) {
    options[entry.key] = fmToJson(entry.value);
  }
  return options;
}

function stringOption(options: FmMap, key: string): string | undefined {
  const value = fmGet(options, key);
  return typeof value === "string" ? value : undefined;
}

/** The text a target will carry: its override when present, else the body. */
export function effectiveText(target: DraftTarget, body: string): string {
  return target.text ?? body;
}

function compileTarget(target: DraftTarget, body: string): TargetInput {
  const options = optionsOf(target);
  const compiled: { provider: string; connection?: string; content?: { text: string }; options?: JsonObject } = {
    provider: target.provider,
  };
  if (target.connection !== undefined) {
    compiled.connection = target.connection;
  }
  switch (target.provider) {
    case "threads":
      options["text"] = effectiveText(target, body);
      break;
    case "linkedin":
      options["commentary"] = effectiveText(target, body);
      break;
    case "devto": {
      const supplied = stringOption(target.options, "body_markdown");
      options["body_markdown"] = supplied ?? body;
      break;
    }
    default:
      if (target.text !== undefined) {
        compiled.content = { text: target.text };
      }
      break;
  }
  if (Object.keys(options).length > 0) {
    compiled.options = options;
  }
  return compiled;
}

/**
 * Compile a Draft into a PostDocument.
 *
 * Throws only on structural problems the accessors already police (a target
 * without a provider, a mistyped field); content problems belong to
 * `validateDraft` and, ultimately, to each provider's freeze.
 */
export function compileDraft(draft: DraftFile): PostDocument {
  const body = effectiveBody(draft);
  const targets = draftTargets(draft);
  if (targets.length === 0) {
    throw new DraftError("draft_targets_missing", "the Draft has no targets to compile");
  }
  return {
    content: body === "" ? {} : { text: body },
    targets: targets.map((target) => compileTarget(target, body)),
  };
}
