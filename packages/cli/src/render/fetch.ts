import type {
  FetchExecuteResult,
  FetchPrepareResult,
  FetchStatusResult,
} from "../commands/fetch-types.js";
import { escapeControls } from "./human.js";

/**
 * Human renderers for the `fetch` command family and the `status --fetch`
 * view. Everything printed here comes from the same result objects the
 * `--json` envelope carries, so the two surfaces cannot disagree. Paths and
 * post ids pass through `escapeControls` like every other renderer.
 */

export function renderFetchPrepare(result: FetchPrepareResult): string[] {
  const lines = [
    result.status === "dry_run" ? "Fetch preview (dry run)" : "Fetch prepared",
    `  account: @${escapeControls(result.account.username)}`,
    `  window: ${result.window.since} to ${result.window.until} (JST)`,
    `  new posts: ${result.posts}`,
    `  already imported: ${result.skipped}`,
  ];

  if (result.startNumber !== undefined && result.endNumber !== undefined) {
    lines.push(`  file numbers: ${result.startNumber} to ${result.endNumber}`);
  }

  lines.push(`  files: ${result.files}`, `  media: ${result.media}`);

  if (result.pendingTranslations.length > 0) {
    lines.push(
      `  translations pending for posts: ${result.pendingTranslations.map(escapeControls).join(", ")}`,
    );
  }

  if (result.pendingPosters.length > 0) {
    lines.push(
      `  video posters to supply: ${result.pendingPosters.map(escapeControls).join(", ")}`,
    );
  }

  if (result.missingMedia.length > 0) {
    lines.push(
      `  media missing from the archive: ${result.missingMedia.map(escapeControls).join(", ")}`,
    );
  }

  if (result.status === "confirmation_required") {
    lines.push(
      `  plan: ${escapeControls(result.planId ?? "")}`,
      `  drafts: ${escapeControls(result.drafts ?? "")}`,
      "  fill the English drafts (and any video posters) in the drafts directory, then execute:",
      "    printf '%s' '{\"approvalToken\":\"<TOKEN>\"}' | syndroo fetch --execute",
      `  approval token: ${escapeControls(result.approvalToken ?? "")}`,
    );
  }

  if (result.status === "succeeded") {
    lines.push("  nothing new to import for this window");
  }

  return lines;
}

export function renderFetchExecute(result: FetchExecuteResult): string[] {
  if (result.status === "unknown") {
    return [
      "Fetch execution outcome unknown",
      `  plan: ${escapeControls(result.planId)}`,
      `  files written before the failure: ${result.files}`,
      "  inspect the target repository and the plan before doing anything else;",
      "  do not rerun the same plan blindly",
    ];
  }

  return [
    "Fetch executed",
    `  plan: ${escapeControls(result.planId)}`,
    `  files written: ${result.files}`,
    `  media written: ${result.media}`,
    ...result.assignments.map(
      (assignment) =>
        `  ${assignment.number}. ${escapeControls(assignment.slug)} (post ${escapeControls(assignment.postId)})`,
    ),
    `  ledger: ${result.ledger.count} posts, last number ${result.ledger.lastNumber ?? "none"}`,
  ];
}

export function renderFetchStatus(result: FetchStatusResult): string[] {
  const lines = [
    "Fetch ledger",
    `  imported posts: ${result.ledger.count}`,
    `  last number: ${result.ledger.lastNumber ?? "none"}`,
    `  last imported post: ${result.ledger.lastPostId === null ? "none" : escapeControls(result.ledger.lastPostId)}`,
    `  last imported date: ${result.ledger.lastPostDate ?? "none"}`,
    "  recent fetch runs:",
    ...(result.runs.length > 0
      ? result.runs.map(
          (run) =>
            `  ${escapeControls(run.at)} ${escapeControls(run.kind)} ${escapeControls(run.status)}` +
            (run.posts === undefined ? "" : ` posts=${run.posts}`) +
            (run.files === undefined ? "" : ` files=${run.files}`),
        )
      : ["  none"]),
  ];

  return lines;
}
