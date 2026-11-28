import type { StatusRequest } from "@syndroo/core";

import { EXIT_CODE } from "../exit-codes.js";
import { renderFetchStatus } from "../render/fetch.js";
import { renderStatus } from "../render/human.js";
import { renderPublication } from "../render/publication.js";
import { publicationView } from "../render/publication-view.js";
import { readFetchSummary } from "../runtime/fetch/store.js";
import { callContext, renderOptions, usageError, type CommandContext } from "./context.js";
import type { FetchStatusResult } from "./fetch-types.js";

/** Raw option values as Commander hands them over. */
export type StatusOptions = {
  readonly provider?: string;
  readonly connections?: boolean;
  readonly operation?: string;
  readonly operations?: boolean;
  readonly fetch?: boolean;
  readonly limit?: string;
  readonly cursor?: string;
};

/**
 * `syndroo status` — the read-only query surface.
 *
 * Exactly one of `--connections`, `--operation`, `--operations` and `--fetch`
 * may be used. `--provider` alone asks about one provider and may also filter
 * `--connections`. `--limit` and `--cursor` belong only to `--operations`. With
 * no selector, the overview is returned. Nothing here creates the state root,
 * takes a write lock or reads a secret: reads never mutate and never repair.
 */
export async function runStatus(
  ctx: CommandContext,
  options: StatusOptions,
): Promise<number> {
  if (options.fetch === true) {
    return await runFetchStatus(ctx, options);
  }

  const request = buildStatusRequest(options);
  const runtime = ctx.runtime();
  const result = await runtime.core.status(request, callContext(ctx.io));

  if (options.operation !== undefined && result.type === "operation") {
    // One operation is one shared display: the same target view a live round
    // uses, in `recorded` mode so an unfinished history reads as what was
    // recorded instead of as a live check. It stays read-only: one stored
    // lookup and one projection, no provider, no input file, no write.
    ctx.report(
      "status",
      result,
      renderPublication(publicationView(result.operation, "recorded"), renderOptions(ctx)),
    );

    return EXIT_CODE.SUCCESS;
  }

  ctx.report("status", result, renderStatus(result, { color: ctx.color }));

  return EXIT_CODE.SUCCESS;
}

/**
 * The fetch ledger view: a read of the CLI-local fetch store, not a Core
 * status request — the collect domain has no wire operation. Read-only in
 * the same sense as every other status view: it creates nothing, takes no
 * lock and repairs nothing; a machine that never fetched reports an empty
 * ledger.
 */
async function runFetchStatus(
  ctx: CommandContext,
  options: StatusOptions,
): Promise<number> {
  if (
    options.provider !== undefined ||
    options.connections === true ||
    options.operation !== undefined ||
    options.operations === true ||
    options.limit !== undefined ||
    options.cursor !== undefined
  ) {
    throw usageError("USAGE");
  }

  const summary = await readFetchSummary(ctx.runtime().stateRoot);
  const entries = summary?.ledger.entries ?? {};
  const numbers = Object.values(entries).map((entry) => entry.number);
  const lastImport = summary?.ledger.lastImport;
  const result: FetchStatusResult = {
    type: "fetch",
    ledger: {
      count: Object.keys(entries).length,
      lastNumber: numbers.length > 0 ? Math.max(...numbers) : null,
      lastPostId: lastImport?.postId ?? null,
      lastPostDate: lastImport?.date ?? null,
    },
    runs: summary?.runs ?? [],
  };

  ctx.report("status", result, renderFetchStatus(result));

  return EXIT_CODE.SUCCESS;
}

function parseLimit(raw: string): number {
  if (!/^[0-9]{1,3}$/.test(raw)) {
    throw usageError("USAGE");
  }

  const value = Number.parseInt(raw, 10);

  if (value < 1 || value > 100) {
    throw usageError("USAGE");
  }

  return value;
}

function buildStatusRequest(options: StatusOptions): StatusRequest {
  const selectors = [
    options.connections === true,
    options.operation !== undefined,
    options.operations === true,
  ].filter((selected) => selected).length;

  if (selectors > 1) {
    throw usageError("USAGE");
  }

  if (
    options.provider !== undefined &&
    (options.operation !== undefined || options.operations === true)
  ) {
    throw usageError("USAGE");
  }

  if (
    (options.limit !== undefined || options.cursor !== undefined) &&
    options.operations !== true
  ) {
    throw usageError("USAGE");
  }

  if (options.connections === true) {
    return options.provider === undefined
      ? { type: "connections" }
      : { type: "connections", provider: options.provider };
  }

  if (options.operations === true) {
    const limit = options.limit === undefined ? undefined : parseLimit(options.limit);
    const cursor = options.cursor;

    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 1024)) {
      throw usageError("USAGE");
    }

    return {
      type: "operations",
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
    };
  }

  if (options.operation !== undefined) {
    if (options.operation.length === 0 || options.operation.length > 1024) {
      throw usageError("USAGE");
    }

    return { type: "operation", operationId: options.operation };
  }

  if (options.provider !== undefined) {
    return { type: "provider", provider: options.provider };
  }

  return { type: "overview" };
}
