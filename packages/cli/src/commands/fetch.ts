import { randomBytes } from "node:crypto";
import { constants as FS, promises as fs, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  assemble,
  assignNumbers,
  CollectError,
  convert,
  validatePlan,
} from "@syndroo/core";
import type {
  EditorialMeta,
  FilePlan,
  Ledger,
  LedgerEntry,
  PublicationUnit,
} from "@syndroo/core";
import { ProtocolError } from "@syndroo/core";
import type { SourceFetchResult, VerifiedIdentity } from "@syndroo/provider-sdk/source";
import { createXArchiveSource } from "@syndroo/provider-x";

import { CliError } from "../cli-error.js";
import { EXIT_CODE, type ExitCode } from "../exit-codes.js";
import { exitForExecution } from "../render/envelope.js";
import { renderFetchExecute, renderFetchPrepare } from "../render/fetch.js";
import {
  mintRequestId,
  RequestJournal,
  REQUEST_ID_PATTERN,
} from "../request-journal/journal.js";
import { ensureOwnedDirectory, replaceOwnedFile } from "../runtime/filesystem/atomic.js";
import { readArchiveParts } from "../runtime/fetch/archive.js";
import {
  ensureFetchLayout,
  ensureScratch,
  evictScratch,
  findPlanByToken,
  ledgerDigest,
  planDraftsDirectory,
  readDraftFile,
  readLedgerFile,
  readPlans,
  sha256Hex,
  withFetchLock,
  writeDraftFile,
  writeLedgerFile,
  writePlan,
  appendRun,
} from "../runtime/fetch/store.js";
import type { FetchPlanRecord } from "../runtime/fetch/store.js";
import { listZipEntries, MAX_ARCHIVE_FILE_BYTES, ZipError } from "../runtime/fetch/zip.js";
import { isRecord, readJsonSource, usageError, type CommandContext } from "./context.js";
import type {
  FetchExecuteResult,
  FetchPrepareResult,
} from "./fetch-types.js";

export type { FetchExecuteResult, FetchPrepareResult, FetchStatusResult } from "./fetch-types.js";

/**
 * The marker a prepared English draft carries where the editorial input had
 * no translation yet. Execute refuses while any English draft still holds
 * it, so a placeholder can never reach the repository as a translation.
 */
export const TRANSLATION_PLACEHOLDER = "<!-- syndroo:fetch translation pending -->";

export type FetchOptions = {
  readonly archive?: string;
  readonly since?: string;
  readonly until?: string;
  readonly target?: string;
  readonly editorial?: string;
  readonly execute?: boolean;
  readonly requestId?: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
};

function fetchError(code: string, exitCode: ExitCode = EXIT_CODE.USAGE): CliError {
  return new CliError(code, { code, exitCode });
}

/** Maps a collect-domain refusal onto the fetch family's stable codes. */
function collectFailure(error: CollectError): CliError {
  return fetchError(`FETCH_${error.code.toUpperCase()}`);
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function checkJstDate(value: string): string {
  if (!DATE_PATTERN.test(value)) {
    throw usageError("USAGE");
  }
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw usageError("USAGE");
  }
  return value;
}

function nextDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(year, month - 1, day) + 86_400_000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${probe.getUTCFullYear()}-${pad(probe.getUTCMonth() + 1)}-${pad(probe.getUTCDate())}`;
}

function jstToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

const JST_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The Asia/Tokyo calendar date of an ISO instant, for the ledger summary. */
function jstDateOf(iso: string): string {
  const parts: Record<string, string> = {};
  for (const part of JST_FORMAT.formatToParts(new Date(iso))) parts[part.type] = part.value;
  return `${parts["year"]}-${parts["month"]}-${parts["day"]}`;
}

/** The highest `<NN>.` file number in the target's tweets directories. */
async function scanRepoMaxNumber(targetDir: string): Promise<number> {
  let max = 0;
  for (const lang of ["zh", "en"] as const) {
    let names: string[];
    try {
      names = await fs.readdir(path.join(targetDir, "tweets", lang));
    } catch {
      throw fetchError("FETCH_TARGET_INVALID");
    }
    for (const name of names) {
      const match = /^(\d+)\./.exec(name);
      if (match) max = Math.max(max, Number(match[1]));
    }
  }
  return max;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

function pathExistsSync(target: string): boolean {
  try {
    statSync(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * `syndroo fetch` — collect one account's posts from its official X data
 * archive into a grantdai-data repository, in two phases like `publish`.
 *
 * Prepare reads the archive (a zip is extracted once — into the state
 * root's scratch area, or, for a dry run, into a temporary directory that
 * is removed when the run ends, so a dry run writes no state; a directory
 * is used in place), assembles and converts with the Core collect domain,
 * and freezes a plan plus a draft workspace under the state root: Chinese
 * drafts are final, English drafts carry the editorial translations (or
 * the placeholder where the editorial input has none yet), and video
 * posters are the agent's to supply. Nothing touches the target repository
 * until execute.
 *
 * Execute is reached either with `--yes` in the preparing process or later
 * with `--execute`, where the approval token arrives only inside a JSON
 * document on standard input — never from argv or a file, the same
 * discipline as `publish`. Before writing, execute re-verifies the frozen
 * plan: Chinese draft hashes, no placeholder left in an English draft,
 * posters present, media bytes present, and the ledger and repository
 * exactly where prepare left them. A moved repository is a refusal, never
 * a silent renumber.
 *
 * One deliberate deviation from publish's freeze, recorded in the design:
 * publish freezes all content at prepare, while fetch freezes the plan and
 * the Chinese sources and lets the agent finish the English drafts inside
 * the draft workspace. The hash and placeholder checks above are what make
 * that deviation safe.
 */
export async function runFetch(
  ctx: CommandContext,
  options: FetchOptions,
): Promise<number> {
  if (options.execute === true) {
    if (
      options.archive !== undefined ||
      options.since !== undefined ||
      options.until !== undefined ||
      options.target !== undefined ||
      options.editorial !== undefined ||
      options.dryRun === true ||
      options.yes === true
    ) {
      throw usageError("USAGE");
    }

    const document = await readJsonSource(ctx, "-");
    if (
      !isRecord(document) ||
      typeof document["approvalToken"] !== "string" ||
      document["approvalToken"].length === 0
    ) {
      throw usageError("INPUT_INVALID");
    }

    return await executeWithToken(ctx, document["approvalToken"]);
  }

  if (options.archive === undefined || options.target === undefined) {
    throw usageError("USAGE");
  }

  const requestId = options.requestId ?? mintRequestId();
  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw usageError("USAGE");
  }

  const journal = new RequestJournal(ctx.runtime().stateRoot);
  await journal.record({
    requestId,
    contentMetadata: { family: "fetch", kind: "prepare", targets: ["x"], bytes: 0 },
  });

  return await prepare(ctx, options);
}

type EditorialInput = Readonly<Record<string, Record<string, unknown>>>;

async function readEditorial(ctx: CommandContext, source: string): Promise<EditorialInput> {
  const absolute = path.resolve(ctx.io.cwd, source);
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(absolute);
  } catch {
    throw usageError("INPUT_UNREADABLE");
  }
  if (bytes.length > 4_194_304) {
    throw fetchError("FETCH_EDITORIAL_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw fetchError("FETCH_EDITORIAL_INVALID");
  }
  const map = isRecord(parsed) && isRecord(parsed["posts"]) ? parsed["posts"] : parsed;
  if (!isRecord(map)) {
    throw fetchError("FETCH_EDITORIAL_INVALID");
  }
  const out: Record<string, Record<string, unknown>> = {};
  for (const [postId, value] of Object.entries(map)) {
    if (!isRecord(value)) {
      throw fetchError("FETCH_EDITORIAL_INVALID");
    }
    out[postId] = value;
  }
  return out;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringListField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return undefined;
  }
  return value as string[];
}

/**
 * Builds the editorial map `convert` consumes for the new units. The fields
 * only a human/agent supplies at prepare (slug, titles, tags) must be
 * present and shaped; the translations are the one gap prepare tolerates,
 * filled with the placeholder and reported as pending.
 */
function buildEditorial(
  units: readonly PublicationUnit[],
  input: EditorialInput,
): { editorial: Record<string, EditorialMeta>; pending: string[] } {
  const editorial: Record<string, EditorialMeta> = {};
  const pending: string[] = [];

  for (const unit of units) {
    const raw = input[unit.head.id];
    if (raw === undefined) continue; // convert refuses with missing_editorial
    const slug = stringField(raw, "slug");
    const titleZh = stringField(raw, "titleZh");
    const titleEn = stringField(raw, "titleEn");
    const tags = stringListField(raw, "tags");
    if (slug === undefined || titleZh === undefined || titleEn === undefined || tags === undefined) {
      throw fetchError("FETCH_EDITORIAL_INVALID");
    }
    const enText = stringField(raw, "enText");
    const threadRaw = raw["threadEn"] === undefined ? [] : stringListField(raw, "threadEn");
    if (threadRaw === undefined) {
      throw fetchError("FETCH_EDITORIAL_INVALID");
    }
    const threadEn = [...threadRaw];
    let incomplete = enText === undefined;
    while (threadEn.length < unit.parts.length) {
      threadEn.push(TRANSLATION_PLACEHOLDER);
      incomplete = true;
    }
    if (incomplete) pending.push(unit.head.id);
    const zhText = stringField(raw, "zhText");
    editorial[unit.head.id] = {
      slug,
      titleZh,
      titleEn,
      tags,
      enText: enText ?? TRANSLATION_PLACEHOLDER,
      ...(unit.parts.length > 0 ? { threadEn } : {}),
      ...(zhText === undefined ? {} : { zhText }),
    };
  }

  return { editorial, pending };
}

/** Writes one extracted archive file inside the scratch directory. */
async function writeScratchFile(directory: string, name: string, bytes: Buffer): Promise<void> {
  const segments = name.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  let current = directory;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    await ensureOwnedDirectory(current);
  }
  await replaceOwnedFile(current, segments[segments.length - 1] as string, bytes);
}

type ResolvedArchive = {
  readonly dir: string;
  /** Removes a temporary extraction (dry runs only); absent otherwise. */
  readonly cleanup?: () => Promise<void>;
};

/** Extracts every file entry of a zip into `directory`. */
async function extractZipInto(bytes: Buffer, directory: string): Promise<void> {
  let entries;
  try {
    entries = listZipEntries(bytes);
  } catch (error) {
    if (error instanceof ZipError) throw fetchError("FETCH_ARCHIVE_INVALID");
    throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    try {
      await writeScratchFile(directory, entry.name, entry.read());
    } catch (error) {
      if (error instanceof ZipError) throw fetchError("FETCH_ARCHIVE_INVALID");
      throw error;
    }
  }
}

/**
 * Resolves `--archive` to the directory the fetch reads. A directory is
 * used in place. A zip is extracted once into the state root's scratch
 * area, keyed by the zip's SHA-256, and reused by later runs — except for
 * a dry run, which must write no state: it extracts into a fresh temporary
 * directory outside the state root and hands back its cleanup.
 */
async function resolveArchiveDir(
  ctx: CommandContext,
  archive: string,
  mode: "state" | "temp",
): Promise<ResolvedArchive> {
  const absolute = path.resolve(ctx.io.cwd, archive);
  let stat;
  try {
    stat = await fs.stat(absolute);
  } catch {
    throw usageError("INPUT_UNREADABLE");
  }
  if (stat.isDirectory()) {
    return { dir: absolute };
  }
  if (!stat.isFile()) {
    throw usageError("INPUT_UNREADABLE");
  }
  if (stat.size > MAX_ARCHIVE_FILE_BYTES) {
    throw fetchError("FETCH_ARCHIVE_INVALID");
  }

  const bytes = await fs.readFile(absolute);

  if (mode === "temp") {
    const directory = await fs.mkdtemp(path.join(tmpdir(), "syndroo-fetch-archive-"));
    try {
      await extractZipInto(bytes, directory);
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    return {
      dir: directory,
      cleanup: async () => {
        await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  const digest = sha256Hex(bytes).slice(0, 32);
  const now = new Date().toISOString();

  const dir = await withFetchLock(ctx.runtime().stateRoot, now, async (root) => {
    await ensureFetchLayout(root);
    return await ensureScratch(root, digest, async (directory) => {
      await extractZipInto(bytes, directory);
    });
  });
  return { dir };
}

async function prepare(ctx: CommandContext, options: FetchOptions): Promise<number> {
  const targetDir = path.resolve(ctx.io.cwd, options.target as string);
  if (
    !(await pathExists(path.join(targetDir, "tweets", "zh"))) ||
    !(await pathExists(path.join(targetDir, "tweets", "en")))
  ) {
    throw fetchError("FETCH_TARGET_INVALID");
  }

  const sinceDate = checkJstDate(options.since ?? "1970-01-01");
  const untilDate = checkJstDate(options.until ?? jstToday());
  if (sinceDate > untilDate) {
    throw usageError("USAGE");
  }
  const window = {
    since: `${sinceDate}T00:00:00+09:00`,
    until: `${nextDay(untilDate)}T00:00:00+09:00`,
  };
  const dates = { sinceDate, untilDate };

  const dryRun = options.dryRun === true;
  const resolved = await resolveArchiveDir(ctx, options.archive as string, dryRun ? "temp" : "state");
  try {
    return await prepareWithArchive(ctx, options, targetDir, window, dates, resolved.dir, dryRun);
  } finally {
    await resolved.cleanup?.();
  }
}

async function prepareWithArchive(
  ctx: CommandContext,
  options: FetchOptions,
  targetDir: string,
  window: { since: string; until: string },
  dates: { sinceDate: string; untilDate: string },
  archiveDir: string,
  dryRun: boolean,
): Promise<number> {
  const { sinceDate, untilDate } = dates;
  const source = createXArchiveSource();
  const sourceContext = { now: new Date().toISOString(), signal: ctx.io.signal };
  let identity: VerifiedIdentity;
  let fetched: SourceFetchResult;
  try {
    // The host reads the archive; the plugin receives its text parts and
    // performs no I/O of its own (the Source boundary's design rule).
    const parts = await readArchiveParts(archiveDir);
    identity = await source.connect.verify({ archive: parts }, sourceContext);
    fetched = await source.fetch(
      { since: window.since, until: window.until, account: identity.account, sourceConfig: { archive: parts } },
      sourceContext,
    );
  } catch {
    throw fetchError("FETCH_ARCHIVE_INVALID");
  }
  const username = identity.presentation?.accountName;
  if (username === undefined || username.length === 0) {
    throw fetchError("FETCH_ARCHIVE_INVALID");
  }
  const account = { accountId: identity.account.accountId, username };

  const units = assemble(fetched.posts, account.accountId);
  const editorialInput =
    options.editorial === undefined ? {} : await readEditorial(ctx, options.editorial);

  const stateRoot = ctx.runtime().stateRoot;
  const now = new Date().toISOString();

  const outcome = await withFetchLock(stateRoot, now, async (root) => {
    await ensureFetchLayout(root);
    if (!dryRun) {
      // Scratch housekeeping: an extraction only survives while a
      // non-terminal plan can still execute against it (or this prepare
      // is using it). Executed and unknown plans never read theirs again.
      const plans = await readPlans(root);
      const keep = new Set(
        plans.filter((plan) => plan.status === "prepared").map((plan) => plan.archiveDir),
      );
      keep.add(archiveDir);
      await evictScratch(root, keep);
    }
    const ledgerFile = await readLedgerFile(root);
    const ledger: Ledger = ledgerFile.entries;
    const repoMaxNumber = await scanRepoMaxNumber(targetDir);

    const newUnits = units.filter((unit) => ledger[unit.head.id] === undefined);
    const skipped = units.length - newUnits.length;

    if (newUnits.length === 0) {
      if (!dryRun) {
        await appendRun(root, { at: now, kind: "prepare", status: "succeeded", posts: 0, files: 0 });
      }
      const result: FetchPrepareResult = {
        status: dryRun ? "dry_run" : "succeeded",
        account,
        window: { since: sinceDate, until: untilDate },
        target: targetDir,
        posts: 0,
        skipped,
        files: 0,
        media: 0,
        pendingTranslations: [],
        pendingPosters: [],
        missingMedia: [],
      };
      return { kind: "report" as const, result };
    }

    const { editorial, pending } = buildEditorial(newUnits, editorialInput);
    const { assignments } = assignNumbers({
      units: newUnits,
      ledger,
      repoMaxNumber,
      slugFor: (postId) => {
        const slug = editorial[postId]?.slug;
        if (slug === undefined) {
          throw new CollectError("missing_editorial", `no editorial metadata for post ${postId}`);
        }
        return slug;
      },
    });
    const startNumber = (assignments[0] as { number: number }).number;

    const mediaPresent = (archiveFile: string): boolean => {
      // Synchronous existence probe: conversion is a pure, synchronous
      // domain call, and the archive directory is local by construction.
      try {
        return pathExistsSync(path.join(archiveDir, "data", "tweets_media", archiveFile));
      } catch {
        return false;
      }
    };

    let plan: FilePlan;
    try {
      plan = convert(newUnits, { editorial, startNumber, username, mediaPresent });
    } catch (error) {
      if (error instanceof CollectError) throw collectFailure(error);
      throw error;
    }

    const issues = validatePlan(plan, { startNumber });
    if (issues.length > 0) {
      for (const issue of issues) {
        ctx.diagnostic(`plan check ${issue.code} in ${issue.path}: ${issue.message}`);
      }
      throw fetchError("FETCH_VALIDATION_FAILED");
    }

    const missingMedia = plan.media
      .filter((entry) => entry.role === "media" && !entry.present)
      .map((entry) => entry.target);
    const pendingPosters = plan.media
      .filter((entry) => entry.role === "poster")
      .map((entry) => entry.target);
    const endNumber = startNumber + newUnits.length - 1;

    const summary = {
      account,
      window: { since: sinceDate, until: untilDate },
      target: targetDir,
      posts: newUnits.length,
      skipped,
      startNumber,
      endNumber,
      files: plan.files.length,
      media: plan.media.filter((entry) => entry.role === "media").length,
      pendingTranslations: pending,
      pendingPosters,
      missingMedia,
    };

    if (dryRun) {
      return { kind: "report" as const, result: { status: "dry_run", ...summary } as FetchPrepareResult };
    }

    const planId = `plan_${randomBytes(12).toString("base64url")}`;
    const token = randomBytes(32).toString("base64url");
    const record: FetchPlanRecord = {
      format: "syndroo-fetch-plan-v1",
      planId,
      token,
      createdAt: now,
      status: "prepared",
      archiveDir,
      account,
      window,
      targetDir,
      startNumber,
      assignments,
      files: plan.files.map((file) => ({ path: file.path, sha256: sha256Hex(file.content) })),
      media: plan.media,
      pendingTranslations: pending,
      pendingPosters,
      missingMedia,
      ledgerDigest: ledgerDigest(ledger),
      repoMaxNumber,
      headDates: Object.fromEntries(newUnits.map((unit) => [unit.head.id, jstDateOf(unit.head.createdAt)])),
    };
    await writePlan(root, record);
    for (const file of plan.files) {
      await writeDraftFile(root, planId, file.path, Buffer.from(file.content, "utf8"));
    }
    if (pendingPosters.length > 0) {
      const assetsDir = path.join(planDraftsDirectory(root, planId), "assets", "tweets");
      await ensureOwnedDirectory(path.join(planDraftsDirectory(root, planId), "assets"));
      await ensureOwnedDirectory(assetsDir);
    }
    await appendRun(root, {
      at: now,
      kind: "prepare",
      status: "confirmation_required",
      planId,
      posts: newUnits.length,
      files: plan.files.length,
    });

    const result: FetchPrepareResult = {
      status: "confirmation_required",
      planId,
      approvalToken: token,
      drafts: planDraftsDirectory(root, planId),
      ...summary,
    };
    return { kind: "prepared" as const, result, plan: record };
  });

  if (outcome.kind === "prepared" && options.yes === true) {
    return await executePlan(ctx, outcome.plan);
  }

  ctx.report("fetch", outcome.result, renderFetchPrepare(outcome.result));
  return EXIT_CODE.SUCCESS;
}

/** Executes a plan this process just prepared (`--yes`). */
async function executePlan(ctx: CommandContext, plan: FetchPlanRecord): Promise<number> {
  const result = await runExecute(ctx, plan);
  ctx.report("fetch", result, renderFetchExecute(result));
  return exitForExecution(result.status);
}

/** Executes the plan a stdin approval token names. */
async function executeWithToken(ctx: CommandContext, token: string): Promise<number> {
  const stateRoot = ctx.runtime().stateRoot;
  const now = new Date().toISOString();
  const plan = await withFetchLock(stateRoot, now, async (root) => {
    await ensureFetchLayout(root);
    return await findPlanByToken(root, token);
  });
  if (plan === null) {
    throw new ProtocolError("APPROVAL_INVALID");
  }
  return await executePlan(ctx, plan);
}

/**
 * The execute phase proper: re-verify the frozen plan against the drafts,
 * the ledger and the repository, then write. All preflight refusals happen
 * before the first target byte; a failure inside the write phase marks the
 * plan `unknown` instead of guessing how far it got.
 */
async function runExecute(ctx: CommandContext, plan: FetchPlanRecord): Promise<FetchExecuteResult> {
  const stateRoot = ctx.runtime().stateRoot;
  const now = new Date().toISOString();

  return await withFetchLock(stateRoot, now, async (root) => {
    await ensureFetchLayout(root);

    if (plan.status === "executed" && plan.result !== undefined) {
      // Idempotent replay: the same token re-presents the recorded result
      // and writes nothing again.
      return {
        status: "succeeded",
        planId: plan.planId,
        files: plan.result.files,
        media: plan.result.media,
        assignments: plan.assignments,
        ledger: { count: plan.result.ledgerCount, lastNumber: plan.result.lastNumber },
      } satisfies FetchExecuteResult;
    }
    if (plan.status === "unknown") {
      throw fetchError("FETCH_EXECUTION_UNKNOWN", EXIT_CODE.AMBIGUOUS);
    }

    // --- preflight: nothing below this line may write to the target ---
    const ledgerFile = await readLedgerFile(root);
    if (ledgerDigest(ledgerFile.entries) !== plan.ledgerDigest) {
      throw fetchError("FETCH_PLAN_STALE");
    }
    if ((await scanRepoMaxNumber(plan.targetDir)) !== plan.repoMaxNumber) {
      throw fetchError("FETCH_PLAN_STALE");
    }

    const draftContents = new Map<string, Buffer>();
    for (const file of plan.files) {
      const draft = await readDraftFile(root, plan.planId, file.path);
      if (draft === null) {
        throw fetchError("FETCH_DRAFT_CHANGED");
      }
      if (file.path.startsWith("tweets/zh/")) {
        if (sha256Hex(draft) !== file.sha256) {
          throw fetchError("FETCH_DRAFT_CHANGED");
        }
      } else if (draft.toString("utf8").includes(TRANSLATION_PLACEHOLDER)) {
        throw fetchError("FETCH_TRANSLATION_PENDING");
      }
      draftContents.set(file.path, draft);
    }

    // The English drafts are edited between the phases by design, so the
    // frozen hashes cannot vouch for them: re-run the plan's per-file
    // content checks (frontmatter parse and double-quoted title, tag
    // vocabulary, and the link/image scans including both importer red
    // lines) over the final draft contents, before any target byte is
    // written. An edit that introduces a forbidden construct is a refusal
    // here, not a write into the repository.
    const finalPlan: FilePlan = {
      files: plan.files.map((file) => ({
        path: file.path,
        content: (draftContents.get(file.path) as Buffer).toString("utf8"),
      })),
      media: plan.media,
    };
    const draftIssues = validatePlan(finalPlan, { startNumber: plan.startNumber });
    if (draftIssues.length > 0) {
      for (const issue of draftIssues) {
        ctx.diagnostic(`plan check ${issue.code} in ${issue.path}: ${issue.message}`);
      }
      throw fetchError("FETCH_VALIDATION_FAILED");
    }

    const posterBytes = new Map<string, Buffer>();
    for (const entry of plan.media) {
      if (entry.role !== "poster") continue;
      const poster = await readDraftFile(root, plan.planId, entry.target);
      if (poster === null || poster.length === 0) {
        throw fetchError("FETCH_POSTER_MISSING");
      }
      posterBytes.set(entry.target, poster);
    }

    if (plan.missingMedia.length > 0) {
      throw fetchError("FETCH_MEDIA_MISSING");
    }
    for (const entry of plan.media) {
      if (entry.role !== "media") continue;
      if (entry.archiveFile === undefined) {
        throw fetchError("FETCH_MEDIA_MISSING");
      }
      const source = path.join(plan.archiveDir, "data", "tweets_media", entry.archiveFile);
      if (!(await pathExists(source))) {
        throw fetchError("FETCH_MEDIA_MISSING");
      }
    }
    for (const file of plan.files) {
      if (await pathExists(path.join(plan.targetDir, file.path))) {
        throw fetchError("FETCH_PLAN_STALE");
      }
    }

    // --- write phase ---
    let writtenFiles = 0;
    let writtenMedia = 0;
    try {
      for (const file of plan.files) {
        const target = path.join(plan.targetDir, file.path);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, draftContents.get(file.path) as Buffer, { flag: "wx" });
        writtenFiles += 1;
      }
      for (const entry of plan.media) {
        const target = path.join(plan.targetDir, entry.target);
        await fs.mkdir(path.dirname(target), { recursive: true });
        if (entry.role === "poster") {
          await fs.writeFile(target, posterBytes.get(entry.target) as Buffer, { flag: "wx" });
        } else {
          const source = path.join(
            plan.archiveDir,
            "data",
            "tweets_media",
            entry.archiveFile as string,
          );
          await fs.copyFile(source, target, FS.COPYFILE_EXCL);
        }
        writtenMedia += 1;
      }
    } catch {
      await writePlan(root, { ...plan, status: "unknown" });
      await appendRun(root, {
        at: now,
        kind: "execute",
        status: "unknown",
        planId: plan.planId,
        files: writtenFiles,
      });
      return {
        status: "unknown",
        planId: plan.planId,
        files: writtenFiles,
        media: writtenMedia,
        assignments: plan.assignments,
        ledger: { count: Object.keys(ledgerFile.entries).length, lastNumber: plan.repoMaxNumber },
      } satisfies FetchExecuteResult;
    }

    const entries: Record<string, LedgerEntry> = { ...ledgerFile.entries };
    for (const assignment of plan.assignments) {
      entries[assignment.postId] = { number: assignment.number, slug: assignment.slug };
    }
    const last = plan.assignments[plan.assignments.length - 1];
    const updatedLedger = {
      format: "syndroo-fetch-ledger-v1" as const,
      entries,
      ...(last === undefined
        ? {}
        : {
            lastImport: {
              postId: last.postId,
              number: last.number,
              date: plan.headDates[last.postId] ?? "",
              at: now,
            },
          }),
    };
    await writeLedgerFile(root, updatedLedger);

    const result: FetchExecuteResult = {
      status: "succeeded",
      planId: plan.planId,
      files: writtenFiles,
      media: writtenMedia,
      assignments: plan.assignments,
      ledger: {
        count: Object.keys(entries).length,
        lastNumber: last?.number ?? plan.repoMaxNumber,
      },
    };
    await writePlan(root, {
      ...plan,
      status: "executed",
      result: {
        files: writtenFiles,
        media: writtenMedia,
        ledgerCount: result.ledger.count,
        lastNumber: result.ledger.lastNumber,
      },
    });
    await appendRun(root, {
      at: now,
      kind: "execute",
      status: "succeeded",
      planId: plan.planId,
      files: writtenFiles,
    });
    return result;
  });
}
