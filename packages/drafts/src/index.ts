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
 * folder is the draft box. The daemon that fires at the scheduled instant
 * lives in this package too (`daemon.js`): it consumes this layer and a
 * host-supplied publish function, so the package still holds no credentials
 * and no Core runtime. Every surface (CLI, TUI, desktop, Obsidian) shares
 * this one implementation of the format.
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
  DAEMON_LAUNCHD_LABEL,
  DAEMON_LOCK_FILE,
  DAEMON_LOG_FILE,
  DAEMON_MISSED_GRACE_MS,
  DAEMON_SCAN_INTERVAL_MS,
  DAEMON_STATE_FILE,
  daemonPlistPath,
  installDaemon,
  readDaemonStatus,
  renderDaemonPlist,
  runDaemon,
  scanDraftsOnce,
  uninstallDaemon,
  type DaemonInstallOptions,
  type DaemonInstallResult,
  type DaemonPlistOptions,
  type DaemonPublish,
  type DaemonPublishOutcome,
  type DaemonRunOptions,
  type DaemonScanEntry,
  type DaemonScanOptions,
  type DaemonScanReport,
  type DaemonStatus,
  type DaemonUninstallOptions,
  type DaemonUninstallResult,
  type LaunchctlCall,
  type LaunchctlRunner,
} from "./daemon.js";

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
