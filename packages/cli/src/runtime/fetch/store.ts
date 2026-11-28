import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import type { Ledger, NumberAssignment, PlannedMedia } from "@syndroo/core";

import {
  createOwnedFile,
  ensureOwnedDirectory,
  ensureStateRoot,
  listDirectoryNames,
  readOwnedFile,
  removeOwnedDirectory,
  replaceOwnedFile,
  requireStateRoot,
} from "../filesystem/atomic.js";
import { failure } from "../filesystem/errors.js";
import { acquireWriteLock, releaseWriteLock, withProcessQueue } from "../filesystem/lock.js";

/**
 * The local state of the `fetch` command family.
 *
 * Everything lives under `<stateRoot>/fetch/`, written with the same owned
 * file discipline as the rest of the local runtime (0700 directories, 0600
 * files, atomic replacement) and under the same single write lock:
 *
 * - `ledger.json` — the import ledger (head post id → file number/slug)
 *   plus the last successful import's summary;
 * - `plans/<planId>.json` — one frozen prepare plan, approval token included
 *   (the state root is the trust boundary, exactly as for publish approvals);
 * - `drafts/<planId>/…` — the draft workspace the agent edits between
 *   prepare and execute (zh files frozen by hash, en files and video
 *   posters filled in by the agent);
 * - `runs.json` — the bounded run history `status --fetch` reports;
 * - `scratch/<digest>/` — extracted archives, keyed by the zip's SHA-256.
 *
 * Draft files are the one exception to owned-file reads: the agent edits
 * them with ordinary tools between the two phases, so execute reads them
 * with plain bounded reads instead of the owned-file assertions.
 */

export const FETCH_PLAN_FORMAT = "syndroo-fetch-plan-v1";
export const FETCH_LEDGER_FORMAT = "syndroo-fetch-ledger-v1";
export const FETCH_RUNS_FORMAT = "syndroo-fetch-runs-v1";

const MAX_RUNS = 50;
const MAX_PLANS_SCANNED = 256;
const MAX_DRAFT_BYTES = 4_194_304;

export type FetchPlanFile = {
  readonly path: string;
  readonly sha256: string;
};

export type FetchExecuteSummary = {
  readonly files: number;
  readonly media: number;
  readonly ledgerCount: number;
  readonly lastNumber: number | null;
};

export type FetchPlanRecord = {
  readonly format: typeof FETCH_PLAN_FORMAT;
  readonly planId: string;
  readonly token: string;
  readonly createdAt: string;
  readonly status: "prepared" | "executed" | "unknown";
  /** Absolute directory the plan's media bytes are read from at execute. */
  readonly archiveDir: string;
  readonly account: { readonly accountId: string; readonly username: string };
  readonly window: { readonly since: string; readonly until: string };
  /** Absolute target repository directory, frozen at prepare. */
  readonly targetDir: string;
  readonly startNumber: number;
  readonly assignments: readonly NumberAssignment[];
  readonly files: readonly FetchPlanFile[];
  readonly media: readonly PlannedMedia[];
  /** Head post ids whose English draft still held the placeholder at prepare. */
  readonly pendingTranslations: readonly string[];
  /** Repo-relative poster targets the agent must supply into the drafts. */
  readonly pendingPosters: readonly string[];
  /** Repo-relative media targets whose archive bytes were absent at prepare. */
  readonly missingMedia: readonly string[];
  /** Digest of the ledger entries at prepare; execute refuses drift. */
  readonly ledgerDigest: string;
  /** The target repository's maximum file number at prepare. */
  readonly repoMaxNumber: number;
  /** JST calendar date of each assigned head post, for the ledger summary. */
  readonly headDates: Readonly<Record<string, string>>;
  readonly result?: FetchExecuteSummary;
};

export type FetchLedgerFile = {
  readonly format: typeof FETCH_LEDGER_FORMAT;
  readonly entries: Ledger;
  readonly lastImport?: {
    readonly postId: string;
    readonly number: number;
    /** JST calendar date (`YYYY-MM-DD`) of the last imported head post. */
    readonly date: string;
    readonly at: string;
  };
};

export type FetchRunRecord = {
  readonly at: string;
  readonly kind: "prepare" | "execute";
  /** `confirmation_required`, `dry_run`, `succeeded`, `unknown`, `failed`. */
  readonly status: string;
  readonly planId?: string;
  readonly posts?: number;
  readonly files?: number;
};

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Canonical digest of ledger entries: key order never affects it. */
export function ledgerDigest(entries: Ledger): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(entries).sort()) {
    sorted[key] = entries[key];
  }
  return sha256Hex(JSON.stringify(sorted));
}

export function fetchDirectory(root: string): string {
  return path.join(root, "fetch");
}

export function planDraftsDirectory(root: string, planId: string): string {
  return path.join(fetchDirectory(root), "drafts", planId);
}

/**
 * Runs `work` under the state root's single write lock, creating the root
 * the same way every other local write does. The resolved root is handed to
 * `work`; every fetch path derives from it.
 */
export async function withFetchLock<T>(
  stateRoot: string,
  now: string,
  work: (root: string) => Promise<T>,
): Promise<T> {
  return withProcessQueue(path.resolve(stateRoot), async () => {
    const root = await ensureStateRoot(stateRoot);
    const held = await acquireWriteLock(root, now);
    try {
      return await work(root);
    } finally {
      await releaseWriteLock(root, held);
    }
  });
}

/** Creates the fetch layout under an already-resolved state root. */
export async function ensureFetchLayout(root: string): Promise<void> {
  const base = fetchDirectory(root);
  await ensureOwnedDirectory(base);
  await ensureOwnedDirectory(path.join(base, "plans"));
  await ensureOwnedDirectory(path.join(base, "drafts"));
  await ensureOwnedDirectory(path.join(base, "scratch"));
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  const bytes = await readOwnedFile(filePath);
  if (bytes === null) return null;
  try {
    return JSON.parse(bytes.toString("utf8")) as T;
  } catch {
    throw failure("STATE_RECOVERY_REQUIRED");
  }
}

export async function readLedgerFile(root: string): Promise<FetchLedgerFile> {
  const parsed = await readJsonFile<FetchLedgerFile>(
    path.join(fetchDirectory(root), "ledger.json"),
  );
  if (parsed === null) {
    return { format: FETCH_LEDGER_FORMAT, entries: {} };
  }
  if (parsed.format !== FETCH_LEDGER_FORMAT || typeof parsed.entries !== "object" || parsed.entries === null) {
    throw failure("STATE_RECOVERY_REQUIRED");
  }
  return parsed;
}

export async function writeLedgerFile(root: string, file: FetchLedgerFile): Promise<void> {
  await replaceOwnedFile(
    fetchDirectory(root),
    "ledger.json",
    Buffer.from(`${JSON.stringify(file, null, 2)}\n`, "utf8"),
  );
}

export async function writePlan(root: string, plan: FetchPlanRecord): Promise<void> {
  await replaceOwnedFile(
    path.join(fetchDirectory(root), "plans"),
    `${plan.planId}.json`,
    Buffer.from(`${JSON.stringify(plan, null, 2)}\n`, "utf8"),
  );
}

export async function readPlan(root: string, planId: string): Promise<FetchPlanRecord | null> {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(planId)) return null;
  const parsed = await readJsonFile<FetchPlanRecord>(
    path.join(fetchDirectory(root), "plans", `${planId}.json`),
  );
  if (parsed === null) return null;
  if (parsed.format !== FETCH_PLAN_FORMAT || parsed.planId !== planId) {
    throw failure("STATE_RECOVERY_REQUIRED");
  }
  return parsed;
}

/**
 * Finds the plan an approval token belongs to. Tokens are bearer secrets of
 * the state root, so a linear scan over the bounded plan directory is the
 * whole lookup; an unknown token finds nothing and is refused by the caller.
 */
export async function findPlanByToken(root: string, token: string): Promise<FetchPlanRecord | null> {
  const plansDir = path.join(fetchDirectory(root), "plans");
  const names = (await listDirectoryNames(plansDir))
    .filter((name) => name.endsWith(".json"))
    .slice(0, MAX_PLANS_SCANNED);
  for (const name of names) {
    const plan = await readPlan(root, name.slice(0, -".json".length));
    if (plan !== null && plan.token === token) return plan;
  }
  return null;
}

/** Every plan record on disk, for maintenance passes over the store. */
export async function readPlans(root: string): Promise<FetchPlanRecord[]> {
  const plansDir = path.join(fetchDirectory(root), "plans");
  const names = (await listDirectoryNames(plansDir)).filter((name) => name.endsWith(".json"));
  const plans: FetchPlanRecord[] = [];
  for (const name of names) {
    const plan = await readPlan(root, name.slice(0, -".json".length));
    if (plan !== null) plans.push(plan);
  }
  return plans;
}

/** Writes one draft file, creating its directories under the plan's drafts. */
export async function writeDraftFile(
  root: string,
  planId: string,
  relativePath: string,
  bytes: Buffer,
): Promise<void> {
  const base = planDraftsDirectory(root, planId);
  await ensureOwnedDirectory(base);
  const segments = relativePath.split("/");
  let directory = base;
  for (const segment of segments.slice(0, -1)) {
    directory = path.join(directory, segment);
    await ensureOwnedDirectory(directory);
  }
  await replaceOwnedFile(directory, segments[segments.length - 1] as string, bytes);
}

/**
 * Reads one draft file with a plain bounded read, or null when absent.
 * Drafts are agent-edited between phases, so the owned-file assertions the
 * state store uses for its own records do not apply here.
 */
export async function readDraftFile(
  root: string,
  planId: string,
  relativePath: string,
): Promise<Buffer | null> {
  const target = path.join(planDraftsDirectory(root, planId), ...relativePath.split("/"));
  try {
    const stat = await fs.stat(target);
    if (!stat.isFile() || stat.size > MAX_DRAFT_BYTES) return null;
    return await fs.readFile(target);
  } catch {
    return null;
  }
}

export async function readRuns(root: string): Promise<readonly FetchRunRecord[]> {
  const parsed = await readJsonFile<{ format: string; runs: FetchRunRecord[] }>(
    path.join(fetchDirectory(root), "runs.json"),
  );
  if (parsed === null) return [];
  if (parsed.format !== FETCH_RUNS_FORMAT || !Array.isArray(parsed.runs)) {
    throw failure("STATE_RECOVERY_REQUIRED");
  }
  return parsed.runs;
}

export async function appendRun(root: string, run: FetchRunRecord): Promise<void> {
  const runs = [run, ...(await readRuns(root))].slice(0, MAX_RUNS);
  await replaceOwnedFile(
    fetchDirectory(root),
    "runs.json",
    Buffer.from(`${JSON.stringify({ format: FETCH_RUNS_FORMAT, runs }, null, 2)}\n`, "utf8"),
  );
}

/**
 * Ensures the scratch extraction of one archive digest exists, running
 * `extract` into a fresh directory when it does not. The `.complete` marker
 * is written last, so an interrupted extraction is never mistaken for a
 * whole one: it is removed and redone.
 */
export async function ensureScratch(
  root: string,
  digest: string,
  extract: (directory: string) => Promise<void>,
): Promise<string> {
  const scratchBase = path.join(fetchDirectory(root), "scratch");
  await ensureOwnedDirectory(scratchBase);
  const directory = path.join(scratchBase, digest);
  const marker = path.join(directory, ".complete");
  try {
    const stat = await fs.stat(marker);
    if (stat.isFile()) return directory;
  } catch {
    // Not extracted yet (or interrupted): fall through and (re)extract.
  }
  await removeOwnedDirectory(directory).catch(() => undefined);
  await ensureOwnedDirectory(directory);
  await extract(directory);
  await createOwnedFile(directory, ".complete", Buffer.from("ok\n", "utf8"));
  return directory;
}

/**
 * Evicts scratch extractions no live plan can still need: every directory
 * under `scratch/` whose absolute path is not in `keep` is removed. The
 * caller computes `keep` from the non-terminal (`prepared`) plans plus the
 * archive the current prepare is using. Eviction is best-effort
 * housekeeping — a directory that resists removal is left for the next
 * prepare rather than failing this one.
 */
export async function evictScratch(root: string, keep: ReadonlySet<string>): Promise<void> {
  const scratchBase = path.join(fetchDirectory(root), "scratch");
  const names = await listDirectoryNames(scratchBase).catch(() => [] as string[]);
  for (const name of names) {
    const directory = path.join(scratchBase, name);
    if (keep.has(directory)) continue;
    await removeOwnedDirectory(directory).catch(() => undefined);
  }
}

/**
 * The read-only summary `status --fetch` reports. Never creates the state
 * root and never repairs: a missing root is an empty summary, and a damaged
 * fetch store surfaces as the filesystem failure it is.
 */
export async function readFetchSummary(stateRoot: string): Promise<{
  ledger: FetchLedgerFile;
  runs: readonly FetchRunRecord[];
} | null> {
  try {
    const stat = await fs.stat(stateRoot);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }
  const root = await requireStateRoot(stateRoot);
  const ledger = await readLedgerFile(root);
  const runs = await readRuns(root);
  return { ledger, runs };
}
