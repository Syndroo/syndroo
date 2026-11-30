/**
 * `@syndroo/drafts` — the host-side Draft layer.
 *
 * A Draft is a Markdown file in an operator-owned folder: frontmatter
 * carries `id`, `targets`, `scheduled_at` and `status`, the body is the
 * shared content, and scheduling captures a content digest the daemon
 * re-checks before sending. This package parses and renders that format,
 * compiles a Draft to the PostDocument Core publishes, validates it against
 * each target platform's own limits, and owns the status machine
 * (`draft -> scheduled -> published / failed / missed / changed`).
 *
 * It publishes nothing and holds no state outside the files themselves: the
 * folder is the draft box. Execution — the daemon that fires at the
 * scheduled instant — is W0-3 and consumes this layer; every surface (CLI,
 * TUI, desktop, Obsidian) shares this one implementation of the format.
 */

export { DraftError } from "./errors.js";

export {
  FmMap,
  fmDelete,
  fmGet,
  fmSet,
  isFmMap,
  parseFrontmatter,
  renderFrontmatter,
  type FmEntry,
  type FmScalar,
  type FmValue,
} from "./frontmatter.js";

export {
  DRAFT_STATUSES,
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
  type DraftFile,
  type DraftStatus,
  type DraftTarget,
} from "./draft.js";

export { compileDraft, effectiveText } from "./compile.js";

export {
  BLUESKY_MAX_TEXT_BYTES,
  BLUESKY_MAX_TEXT_GRAPHEMES,
  characterCount,
  graphemeCount,
  utf8ByteLength,
  validateDraft,
  type DraftIssue,
  type DraftIssueSeverity,
  type ValidateDraftOptions,
} from "./validate.js";
