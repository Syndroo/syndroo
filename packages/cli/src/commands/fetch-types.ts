import type { NumberAssignment } from "@syndroo/core";

import type { FetchRunRecord } from "../runtime/fetch/store.js";

/**
 * Result shapes of the `fetch` command family and the `status --fetch`
 * view. These are the `--json` envelope payloads; the human renderers in
 * `render/fetch.ts` draw from the same objects.
 */

export type FetchPrepareResult = {
  readonly status: "confirmation_required" | "dry_run" | "succeeded";
  readonly planId?: string;
  readonly approvalToken?: string;
  readonly account: { readonly accountId: string; readonly username: string };
  readonly window: { readonly since: string; readonly until: string };
  readonly target: string;
  /** Publication units this plan would import. */
  readonly posts: number;
  /** Units already in the ledger, skipped by this plan. */
  readonly skipped: number;
  readonly startNumber?: number;
  readonly endNumber?: number;
  readonly files: number;
  readonly media: number;
  readonly pendingTranslations: readonly string[];
  readonly pendingPosters: readonly string[];
  readonly missingMedia: readonly string[];
  /** Absolute drafts directory (prepare only, never for a dry run). */
  readonly drafts?: string;
};

export type FetchExecuteResult = {
  readonly status: "succeeded" | "unknown";
  readonly planId: string;
  readonly files: number;
  readonly media: number;
  readonly assignments: readonly NumberAssignment[];
  readonly ledger: {
    readonly count: number;
    readonly lastNumber: number | null;
  };
};

export type FetchStatusResult = {
  readonly type: "fetch";
  readonly ledger: {
    readonly count: number;
    readonly lastNumber: number | null;
    readonly lastPostId: string | null;
    readonly lastPostDate: string | null;
  };
  readonly runs: readonly FetchRunRecord[];
};
