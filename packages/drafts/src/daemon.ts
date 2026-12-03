import { promises as fs } from "node:fs";
import path from "node:path";

import type { PostDocument } from "@syndroo/core";

import { compileDraft } from "./compile.js";
import {
  draftId,
  draftScheduledAt,
  draftStatus,
  listDraftFiles,
  markChanged,
  markFailed,
  markMissed,
  readDraftFile,
  recordPublished,
  verifyDraftDigest,
  writeDraftFile,
  type DraftFile,
  type DraftStatus,
} from "./draft.js";
import { DraftError } from "./errors.js";

/**
 * The local Daemon: the firing stage of the Draft layer.
 *
 * The daemon owns no content and no credentials. It scans one draft folder
 * on a fixed cadence; every scheduled Draft whose instant has arrived is
 * digest-checked against the digest captured at scheduling time and, only
 * when the digest still matches, compiled and handed to a host-supplied
 * publish function. The host composes that function from Core (an in-process
 * prepare immediately followed by execute of the intent the same process
 * just froze — the `publish --yes` model), so the approval token never
 * reaches this layer, its state file or its log.
 *
 * Missed is a hard rule, not a fallback: a Draft whose instant is older
 * than the grace window when a scan first sees it — the machine slept, the
 * daemon was down — is marked `missed` and never sent unattended. A human
 * reschedules it or sends it deliberately.
 *
 * Everything the daemon keeps lives in the draft folder itself, next to
 * the Drafts: `daemon.lock` (the single-instance record), `daemon-state.json`
 * (the status record) and `daemon.log` (the append-only scan log). None of
 * it touches the runtime state root; the two lock domains never interact.
 */

/** One scan of the draft folder per minute. */
export const DAEMON_SCAN_INTERVAL_MS = 60_000;

/**
 * The line between "just due" and "missed", in milliseconds.
 *
 * A Draft first seen within two scan cycles of its instant is fired: a
 * running daemon sees a due Draft at most one cycle late, so two cycles of
 * slack absorbs scan jitter without ever reaching across a sleep or a
 * shutdown. Anything older is `missed`. The window is a named constant —
 * in the code, in the tests and in `docs/daemon.md` — never an implication.
 */
export const DAEMON_MISSED_GRACE_MS = 2 * DAEMON_SCAN_INTERVAL_MS;

/** The launchd label of the installed daemon. */
export const DAEMON_LAUNCHD_LABEL = "com.syndroo.daemon";

/** The daemon's own files, all inside the draft folder. */
export const DAEMON_LOG_FILE = "daemon.log";
export const DAEMON_LOCK_FILE = "daemon.lock";
export const DAEMON_STATE_FILE = "daemon-state.json";

/** The oldest Node the daemon installs under (the repository engine floor). */
const MIN_NODE_VERSION: readonly [number, number, number] = [24, 19, 0];

/**
 * The result of one unattended publication, as the daemon needs it.
 *
 * The host's publish function performs prepare -> execute against Core and
 * reports the Core operation id and the execution's final status. Only
 * `succeeded` publishes the Draft; every other status is a delivery failure
 * the operator can inspect through the operation record.
 */
export type DaemonPublishOutcome = {
  readonly operationId: string;
  readonly status: string;
};

/**
 * Publish one compiled PostDocument unattended.
 *
 * `idempotencyKey` is stable per Draft and scheduled instant, so a daemon
 * that crashes between execute and write-back replays the same logical call
 * after restart instead of sending twice. A rejection is a failed delivery
 * with the error's stable code as the reason; raw provider text never
 * crosses this boundary.
 */
export type DaemonPublish = (
  document: PostDocument,
  idempotencyKey: string,
) => Promise<DaemonPublishOutcome>;

/** What one scan did with one Draft (or failed to do with it). */
export type DaemonScanEntry = {
  readonly file: string;
  readonly id?: string;
  readonly action: "published" | "changed" | "missed" | "failed" | "error";
  readonly operationId?: string;
  /** A stable error code, never raw provider or filesystem text. */
  readonly reason?: string;
};

/** One full pass over the draft folder. */
export type DaemonScanReport = {
  readonly scannedAt: string;
  readonly entries: readonly DaemonScanEntry[];
  /** Drafts still in `scheduled` when the scan finished. */
  readonly pendingCount: number;
  /** Drafts in `missed` when the scan finished. */
  readonly missedCount: number;
};

/** The status record, as `daemon status` reports it. */
export type DaemonStatus = {
  readonly running: boolean;
  readonly pid?: number;
  readonly startedAt?: string;
  readonly lastScanAt?: string;
  readonly pendingCount: number;
  readonly missedCount: number;
};

export type DaemonScanOptions = {
  readonly draftsDir: string;
  readonly publish: DaemonPublish;
  /** The scan instant; the run loop passes its clock, tests pass a fixed one. */
  readonly now: Date;
  /** Overrides `DAEMON_MISSED_GRACE_MS`; the run loop leaves it at the default. */
  readonly graceMs?: number;
  /** The daemon process id recorded in the state file (default: this process). */
  readonly pid?: number;
  /** The daemon's start instant recorded in the state file. */
  readonly startedAt?: string;
};

export type DaemonRunOptions = {
  readonly draftsDir: string;
  readonly publish: DaemonPublish;
  /** Stops the loop between scans; a scan already running finishes. */
  readonly signal?: AbortSignal;
  /** Overrides `DAEMON_SCAN_INTERVAL_MS` (tests shrink it; hosts do not). */
  readonly scanIntervalMs?: number;
  /** Overrides `DAEMON_MISSED_GRACE_MS`. */
  readonly graceMs?: number;
  /** The clock; defaults to wall time. */
  readonly now?: () => Date;
  /** Observes each completed scan (the CLI renders progress from it). */
  readonly onScan?: (report: DaemonScanReport) => void;
};

// ---------------------------------------------------------------------------
// Small filesystem helpers (the layer's own, mirroring writeDraftFile)
// ---------------------------------------------------------------------------

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return "internal";
}

async function writeAtomically(filePath: string, text: string): Promise<void> {
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}`,
  );
  await fs.writeFile(temporary, text, "utf8");
  await fs.rename(temporary, filePath);
}

async function appendLog(draftsDir: string, lines: readonly string[]): Promise<void> {
  if (lines.length === 0) {
    return;
  }
  await fs.appendFile(path.join(draftsDir, DAEMON_LOG_FILE), `${lines.join("\n")}\n`, "utf8");
}

function logLine(at: string, text: string): string {
  return `${at} ${text}`;
}

// ---------------------------------------------------------------------------
// Single instance lock
// ---------------------------------------------------------------------------

type LockRecord = { readonly pid: number; readonly startedAt: string };

function lockPath(draftsDir: string): string {
  return path.join(draftsDir, DAEMON_LOCK_FILE);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but is not ours to signal: alive.
    return (error as { code?: string }).code === "EPERM";
  }
}

/**
 * Read the lock record.
 *
 * `undefined` when no lock exists. A lock whose owner record cannot be read
 * is fail-closed — the daemon refuses to start rather than deleting a lock
 * it cannot attribute, exactly like the runtime state lock.
 */
async function readLock(draftsDir: string): Promise<LockRecord | undefined> {
  let text: string;
  try {
    text = await fs.readFile(lockPath(draftsDir), "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw new DraftError("daemon_lock_unreadable", "the daemon lock could not be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DraftError(
      "daemon_lock_unreadable",
      "the daemon lock holds no readable owner record; refusing to reclaim it",
    );
  }
  const pid = (parsed as { pid?: unknown } | null)?.pid;
  const startedAt = (parsed as { startedAt?: unknown } | null)?.startedAt;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || typeof startedAt !== "string") {
    throw new DraftError(
      "daemon_lock_unreadable",
      "the daemon lock holds no readable owner record; refusing to reclaim it",
    );
  }
  return { pid, startedAt };
}

async function createLock(draftsDir: string, record: LockRecord): Promise<boolean> {
  let handle;
  try {
    handle = await fs.open(lockPath(draftsDir), "wx");
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") {
      return false;
    }
    throw error;
  }
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  return true;
}

/**
 * Take the single-instance lock for this process.
 *
 * A live holder refuses the start. A dead holder's lock is stale and is
 * reclaimed; an unreadable one is not (see `readLock`).
 */
async function acquireLock(draftsDir: string, startedAt: string): Promise<LockRecord> {
  const record: LockRecord = { pid: process.pid, startedAt };
  if (await createLock(draftsDir, record)) {
    return record;
  }
  const holder = await readLock(draftsDir);
  if (holder !== undefined && pidAlive(holder.pid)) {
    throw new DraftError(
      "daemon_already_running",
      `a daemon (pid ${holder.pid}) already runs for this draft folder`,
    );
  }
  // The holder is gone: its lock is stale. Remove it and take the lock once;
  // losing a race here means another daemon won, which is a refusal again.
  await fs.unlink(lockPath(draftsDir)).catch(() => undefined);
  if (await createLock(draftsDir, record)) {
    return record;
  }
  const winner = await readLock(draftsDir).catch(() => undefined);
  throw new DraftError(
    "daemon_already_running",
    `a daemon (pid ${winner?.pid ?? "unknown"}) already runs for this draft folder`,
  );
}

/** Release the lock, but only the record this process wrote. */
async function releaseLock(draftsDir: string): Promise<void> {
  const holder = await readLock(draftsDir).catch(() => undefined);
  if (holder !== undefined && holder.pid === process.pid) {
    await fs.unlink(lockPath(draftsDir)).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

type DaemonState = {
  readonly pid: number;
  readonly startedAt: string;
  readonly lastScanAt: string;
  readonly pendingCount: number;
  readonly missedCount: number;
};

function statePath(draftsDir: string): string {
  return path.join(draftsDir, DAEMON_STATE_FILE);
}

async function writeState(draftsDir: string, state: DaemonState): Promise<void> {
  await writeAtomically(statePath(draftsDir), `${JSON.stringify(state, null, 2)}\n`);
}

async function readState(draftsDir: string): Promise<DaemonState | undefined> {
  let text: string;
  try {
    text = await fs.readFile(statePath(draftsDir), "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Partial<DaemonState>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.startedAt !== "string" ||
      typeof parsed.lastScanAt !== "string" ||
      typeof parsed.pendingCount !== "number" ||
      typeof parsed.missedCount !== "number"
    ) {
      return undefined;
    }
    return parsed as DaemonState;
  } catch {
    return undefined;
  }
}

/**
 * Report the daemon's status from its own files.
 *
 * `running` is the lock holder's liveness, never the state file's say-so:
 * a crashed daemon leaves a state file behind, and status must not call it
 * alive. Counts and instants come from the last recorded scan.
 */
export async function readDaemonStatus(draftsDir: string): Promise<DaemonStatus> {
  const state = await readState(draftsDir);
  let holder: LockRecord | undefined;
  try {
    holder = await readLock(draftsDir);
  } catch {
    holder = undefined;
  }
  const running = holder !== undefined && pidAlive(holder.pid);
  return {
    running,
    ...(running && holder !== undefined ? { pid: holder.pid } : {}),
    ...(state?.startedAt === undefined ? {} : { startedAt: state.startedAt }),
    ...(state?.lastScanAt === undefined ? {} : { lastScanAt: state.lastScanAt }),
    pendingCount: state?.pendingCount ?? 0,
    missedCount: state?.missedCount ?? 0,
  };
}

// ---------------------------------------------------------------------------
// One scan
// ---------------------------------------------------------------------------

/**
 * The scheduled instant as it enters the idempotency key.
 *
 * Core accepts only `[A-Za-z0-9._:-]` in an idempotency key, so the raw
 * frontmatter text cannot go in verbatim: an offset form such as
 * `2026-12-03T22:17:54+09:00` carries a `+`, and Core refuses the publish
 * as INVALID_INPUT. Normalizing through Date.parse to the UTC `Z` form
 * keeps every character inside the alphabet, and the same instant written
 * under a different offset yields the same key. An instant that does not
 * parse keeps its raw text, exactly as before.
 */
function keyInstant(scheduledAt: string | undefined): string {
  if (scheduledAt === undefined) {
    return "";
  }
  const parsed = Date.parse(scheduledAt);
  return Number.isNaN(parsed) ? scheduledAt : new Date(parsed).toISOString();
}

/**
 * Fire one due Draft: digest gate first, then compile, then publish.
 *
 * Returns the scan entry and the Draft's status afterwards. Every failure
 * is contained here: a failed delivery is a `failed` Draft with a reason,
 * never a thrown scan.
 */
async function fireDraft(
  options: DaemonScanOptions,
  file: string,
  draft: DraftFile,
): Promise<{ entry: DaemonScanEntry; status: DraftStatus }> {
  const id = draftId(draft);
  const base = { file, ...(id === undefined ? {} : { id }) };

  const digest = verifyDraftDigest(draft);
  if (digest !== "match") {
    const reason = digest === "changed" ? "content_digest_mismatch" : "content_digest_missing";
    await writeDraftFile(file, markChanged(draft));
    return { entry: { ...base, action: "changed", reason }, status: "changed" };
  }

  let document: PostDocument;
  try {
    document = compileDraft(draft);
  } catch (error) {
    await writeDraftFile(file, markFailed(draft));
    return { entry: { ...base, action: "failed", reason: errorCodeOf(error) }, status: "failed" };
  }

  const key = `daemon:${id ?? path.basename(file)}:${keyInstant(draftScheduledAt(draft))}`;
  let outcome: DaemonPublishOutcome;
  try {
    outcome = await options.publish(document, key);
  } catch (error) {
    await writeDraftFile(file, markFailed(draft));
    return { entry: { ...base, action: "failed", reason: errorCodeOf(error) }, status: "failed" };
  }

  if (outcome.status === "succeeded") {
    await writeDraftFile(file, recordPublished(draft, outcome.operationId));
    return {
      entry: { ...base, action: "published", operationId: outcome.operationId },
      status: "published",
    };
  }

  await writeDraftFile(file, markFailed(draft));
  return {
    entry: { ...base, action: "failed", reason: `execution_${outcome.status}` },
    status: "failed",
  };
}

/**
 * Run one scan over the draft folder.
 *
 * Every scheduled Draft is classified against the scan instant: not yet due
 * (left alone), due within the grace window (digest gate, then publish), or
 * older than the grace window (`missed`, never sent). One Draft's failure —
 * an unreadable file, a refused compile, a failed delivery — is recorded
 * and the scan moves on; a single bad Draft never stops the round.
 *
 * The scan rewrites the state file and appends its dispositions to
 * `daemon.log`. It takes no lock: the run loop holds the lock, and a bare
 * scan is a host/test seam that stays the caller's responsibility.
 */
export async function scanDraftsOnce(options: DaemonScanOptions): Promise<DaemonScanReport> {
  const scannedAt = options.now.toISOString();
  const graceMs = options.graceMs ?? DAEMON_MISSED_GRACE_MS;
  let files: string[];
  try {
    files = await listDraftFiles(options.draftsDir);
  } catch {
    throw new DraftError(
      "daemon_drafts_unreadable",
      `the draft folder ${options.draftsDir} could not be listed`,
    );
  }

  const entries: DaemonScanEntry[] = [];
  const finalStatuses = new Map<string, DraftStatus>();

  for (const file of files) {
    let draft: DraftFile;
    try {
      draft = await readDraftFile(file);
    } catch (error) {
      entries.push({ file, action: "error", reason: errorCodeOf(error) });
      continue;
    }

    let status: DraftStatus;
    try {
      status = draftStatus(draft);
    } catch (error) {
      entries.push({ file, action: "error", reason: errorCodeOf(error) });
      continue;
    }
    finalStatuses.set(file, status);
    if (status !== "scheduled") {
      continue;
    }

    try {
      const scheduledAt = draftScheduledAt(draft);
      const instant = scheduledAt === undefined ? Number.NaN : Date.parse(scheduledAt);
      if (Number.isNaN(instant)) {
        await writeDraftFile(file, markFailed(draft));
        entries.push({
          file,
          ...(draftId(draft) === undefined ? {} : { id: draftId(draft) as string }),
          action: "failed",
          reason: "draft_scheduled_at_invalid",
        });
        finalStatuses.set(file, "failed");
        continue;
      }

      const ageMs = options.now.getTime() - instant;
      if (ageMs < 0) {
        continue; // Not yet due: stays scheduled and pending.
      }
      if (ageMs > graceMs) {
        await writeDraftFile(file, markMissed(draft));
        entries.push({
          file,
          ...(draftId(draft) === undefined ? {} : { id: draftId(draft) as string }),
          action: "missed",
        });
        finalStatuses.set(file, "missed");
        continue;
      }

      const fired = await fireDraft(options, file, draft);
      entries.push(fired.entry);
      finalStatuses.set(file, fired.status);
    } catch (error) {
      // The write-back itself failed (a vanished file, a full disk): record
      // it and keep scanning; the Draft keeps its previous on-disk status.
      entries.push({
        file,
        ...(draftId(draft) === undefined ? {} : { id: draftId(draft) as string }),
        action: "error",
        reason: errorCodeOf(error),
      });
    }
  }

  let pendingCount = 0;
  let missedCount = 0;
  for (const status of finalStatuses.values()) {
    if (status === "scheduled") pendingCount += 1;
    if (status === "missed") missedCount += 1;
  }

  const report: DaemonScanReport = { scannedAt, entries, pendingCount, missedCount };

  await writeState(options.draftsDir, {
    pid: options.pid ?? process.pid,
    startedAt: options.startedAt ?? scannedAt,
    lastScanAt: scannedAt,
    pendingCount,
    missedCount,
  });

  const lines = entries.map((entry) => {
    const parts = [`draft ${path.basename(entry.file)}`, entry.action];
    if (entry.operationId !== undefined) parts.push(`operation ${entry.operationId}`);
    if (entry.reason !== undefined) parts.push(`reason ${entry.reason}`);
    return logLine(scannedAt, parts.join(" "));
  });
  const counts = (action: DaemonScanEntry["action"]) =>
    entries.filter((entry) => entry.action === action).length;
  lines.push(
    logLine(
      scannedAt,
      `scan complete: ${files.length} draft(s), ${counts("published")} published, ` +
        `${counts("changed")} changed, ${counts("missed")} missed, ${counts("failed")} failed, ` +
        `${counts("error")} error(s); ${pendingCount} pending, ${missedCount} missed in box`,
    ),
  );
  await appendLog(options.draftsDir, lines);

  return report;
}

// ---------------------------------------------------------------------------
// The run loop
// ---------------------------------------------------------------------------

function waitForInterval(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Run the daemon until the signal stops it.
 *
 * Takes the single-instance lock, scans immediately (startup is where
 * overnight `missed` Drafts are marked), then scans on the cadence. A scan
 * that throws — the folder vanished mid-run — is logged and the loop
 * continues; the lock is released on every exit path.
 */
export async function runDaemon(options: DaemonRunOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const intervalMs = options.scanIntervalMs ?? DAEMON_SCAN_INTERVAL_MS;

  await acquireLock(options.draftsDir, startedAt);
  await appendLog(options.draftsDir, [
    logLine(startedAt, `daemon started (pid ${process.pid})`),
  ]).catch(() => undefined);

  try {
    for (;;) {
      const scanOptions: DaemonScanOptions = {
        draftsDir: options.draftsDir,
        publish: options.publish,
        now: now(),
        ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
        pid: process.pid,
        startedAt,
      };
      try {
        const report = await scanDraftsOnce(scanOptions);
        options.onScan?.(report);
      } catch (error) {
        await appendLog(options.draftsDir, [
          logLine(now().toISOString(), `scan failed: reason ${errorCodeOf(error)}`),
        ]).catch(() => undefined);
      }
      if (options.signal?.aborted) {
        break;
      }
      await waitForInterval(intervalMs, options.signal);
      if (options.signal?.aborted) {
        break;
      }
    }
  } finally {
    await appendLog(options.draftsDir, [
      logLine(now().toISOString(), "daemon stopped"),
    ]).catch(() => undefined);
    await releaseLock(options.draftsDir);
  }
}

// ---------------------------------------------------------------------------
// launchd install / uninstall
// ---------------------------------------------------------------------------

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function plistString(value: string): string {
  return `    <string>${xmlEscape(value)}</string>`;
}

/** The launchd agent file for the daemon: `~/Library/LaunchAgents/com.syndroo.daemon.plist`. */
export function daemonPlistPath(homeDir: string): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${DAEMON_LAUNCHD_LABEL}.plist`);
}

export type DaemonPlistOptions = {
  /** Absolute path of the installed Node (launchd has no user PATH). */
  readonly nodePath: string;
  /** Absolute path of the installed CLI entry (`dist/bin.js`). */
  readonly binPath: string;
  /** Absolute path of the draft folder the daemon serves. */
  readonly draftsDir: string;
  /** Where launchd sends the daemon's stdout/stderr (default: the folder's daemon.log). */
  readonly logPath?: string;
  /** An explicit `--config` the daemon run must use, when install recorded one. */
  readonly configPath?: string;
  /** A state-neutral working directory (default: `/`). */
  readonly workingDirectory?: string;
};

/**
 * Render the launchd agent plist.
 *
 * Every path is absolute and written as install resolved it: launchd starts
 * the agent with no user PATH and an arbitrary working directory, so nothing
 * here may be relative or searched for at fire time. `RunAtLoad` starts the
 * daemon at login and `KeepAlive` restarts it if it ever exits.
 */
export function renderDaemonPlist(options: DaemonPlistOptions): string {
  const logPath = options.logPath ?? path.join(options.draftsDir, DAEMON_LOG_FILE);
  const args = [
    options.nodePath,
    options.binPath,
    ...(options.configPath === undefined ? [] : ["--config", options.configPath]),
    "daemon",
    "run",
    "--drafts",
    options.draftsDir,
  ];
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  <string>${DAEMON_LAUNCHD_LABEL}</string>`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    ...args.map((arg) => plistString(arg)),
    `  </array>`,
    `  <key>RunAtLoad</key>`,
    `  <true/>`,
    `  <key>KeepAlive</key>`,
    `  <true/>`,
    `  <key>WorkingDirectory</key>`,
    `  <string>${xmlEscape(options.workingDirectory ?? "/")}</string>`,
    `  <key>StandardOutPath</key>`,
    `  <string>${xmlEscape(logPath)}</string>`,
    `  <key>StandardErrorPath</key>`,
    `  <string>${xmlEscape(logPath)}</string>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}

/** One launchctl invocation the install/uninstall performed or would perform. */
export type LaunchctlCall = {
  readonly args: readonly string[];
  readonly ran: boolean;
};

/** A launchctl runner; the CLI supplies one backed by the real binary. */
export type LaunchctlRunner = (args: readonly string[]) => Promise<void>;

export type DaemonInstallOptions = DaemonPlistOptions & {
  /** The operator's home directory; the plist lands under it. */
  readonly homeDir: string;
  /** Defaults to the running platform; launchctl runs only on `darwin`. */
  readonly platform?: string;
  /** The Node version to check against the engine floor (default: this process). */
  readonly nodeVersion?: string;
  /** Runs launchctl on macOS; without a runner the call is only reported. */
  readonly launchctl?: LaunchctlRunner;
};

export type DaemonInstallResult = {
  readonly plistPath: string;
  readonly launchctl: LaunchctlCall;
};

function parseVersion(version: string): [number, number, number] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function versionAtLeast(version: string, floor: readonly [number, number, number]): boolean {
  const parsed = parseVersion(version);
  if (parsed === undefined) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    if (parsed[index]! > floor[index]!) return true;
    if (parsed[index]! < floor[index]!) return false;
  }
  return true;
}

async function requireFile(filePath: string, what: string): Promise<void> {
  const stat = await fs.stat(filePath).catch(() => undefined);
  if (stat === undefined || !stat.isFile()) {
    throw new DraftError("daemon_install_invalid", `${what} does not exist as a file: ${filePath}`);
  }
}

/**
 * Install the launchd agent.
 *
 * Validates the install-time resolutions the plist freezes — absolute node
 * and CLI paths that exist, a Node at or above the engine floor, an existing
 * draft folder — then writes the plist and, on macOS with a runner, loads
 * it. On any other platform the plist is still written and validated, and
 * the launchctl call is reported as not run: generation is testable
 * everywhere, activation is a Mac act.
 */
export async function installDaemon(options: DaemonInstallOptions): Promise<DaemonInstallResult> {
  for (const [value, what] of [
    [options.nodePath, "the node path"],
    [options.binPath, "the CLI entry path"],
    [options.draftsDir, "the draft folder"],
    [options.homeDir, "the home directory"],
  ] as const) {
    if (!path.isAbsolute(value)) {
      throw new DraftError("daemon_install_invalid", `${what} must be an absolute path: ${value}`);
    }
  }
  const nodeVersion = options.nodeVersion ?? process.version;
  if (!versionAtLeast(nodeVersion, MIN_NODE_VERSION)) {
    throw new DraftError(
      "daemon_install_invalid",
      `node ${nodeVersion} is below the required >=${MIN_NODE_VERSION.join(".")}`,
    );
  }
  await requireFile(options.nodePath, "the node binary");
  await requireFile(options.binPath, "the CLI entry");
  const draftsStat = await fs.stat(options.draftsDir).catch(() => undefined);
  if (draftsStat === undefined || !draftsStat.isDirectory()) {
    throw new DraftError(
      "daemon_install_invalid",
      `the draft folder does not exist: ${options.draftsDir}`,
    );
  }

  const plistPath = daemonPlistPath(options.homeDir);
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  await fs.writeFile(plistPath, renderDaemonPlist(options), "utf8");

  const args = ["load", plistPath] as const;
  const platform = options.platform ?? process.platform;
  let ran = false;
  if (platform === "darwin" && options.launchctl !== undefined) {
    await options.launchctl(args);
    ran = true;
  }
  return { plistPath, launchctl: { args, ran } };
}

export type DaemonUninstallOptions = {
  readonly homeDir: string;
  readonly platform?: string;
  readonly launchctl?: LaunchctlRunner;
};

export type DaemonUninstallResult = {
  readonly plistPath: string;
  /** False when no agent was installed: uninstall is then a no-op report. */
  readonly removed: boolean;
  readonly launchctl?: LaunchctlCall;
};

/**
 * Uninstall the launchd agent: unload it (macOS, with a runner), then
 * remove the plist. Removing the plist is what stops the daemon across
 * reboots; the unload stops the currently loaded agent.
 */
export async function uninstallDaemon(
  options: DaemonUninstallOptions,
): Promise<DaemonUninstallResult> {
  const plistPath = daemonPlistPath(options.homeDir);
  const exists = await fs.stat(plistPath).then(
    () => true,
    () => false,
  );
  if (!exists) {
    return { plistPath, removed: false };
  }
  const args = ["unload", plistPath] as const;
  const platform = options.platform ?? process.platform;
  let ran = false;
  if (platform === "darwin" && options.launchctl !== undefined) {
    await options.launchctl(args);
    ran = true;
  }
  await fs.unlink(plistPath);
  return { plistPath, removed: true, launchctl: { args, ran } };
}
