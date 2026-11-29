// W0-1 embed smoke: prove a new host shell (a future TUI / daemon) can drive
// the read -> preview -> freeze -> re-check chain using only the published
// library surface of @syndroo/cli and @syndroo/core. No command layer, no
// Commander, no new package exports.
//
// Steps 1-3 (line A) run on any machine and are the pass line when the
// machine has no connections. Steps 4-6 (line B) run only when at least one
// connection exists. Prepare is as far as this script ever goes: it never
// executes, so it never posts anything.
//
// Run from the repository root after `npm run build`:
//   node experiments/w0-embed-smoke/smoke.ts [absolute path to config.json]

import { createLocalRuntime, loadConfig, resolveConfigPath } from "@syndroo/cli";
import { LOCAL_PRINCIPAL_ID } from "@syndroo/cli/runtime";
import { previewDocument } from "@syndroo/core";
import type { CallContext, PostDocument, StatusRequest } from "@syndroo/core";

let currentStep = 0;

function print(line: Record<string, unknown>): void {
  console.log(JSON.stringify(line));
}

function report(step: number, name: string, detail: unknown): void {
  print({ step, name, ok: true, detail });
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`assertion failed at step ${currentStep}: ${message}`);
  }
}

async function main(): Promise<void> {
  const requestId = `w0-smoke:${new Date().toISOString()}`;
  const ctx: CallContext = {
    principalId: LOCAL_PRINCIPAL_ID,
    signal: new AbortController().signal,
    idempotencyKey: requestId,
  };

  // Step 1 - assemble: config selection -> config load -> local runtime.
  currentStep = 1;
  const selection = resolveConfigPath(process.env, process.argv[2]);
  const config = await loadConfig(selection, process.env);
  const runtime = createLocalRuntime(config);
  assert(typeof runtime.core === "object" && runtime.core !== null, "runtime has no core");
  assert(typeof runtime.stateRoot === "string" && runtime.stateRoot.length > 0, "runtime has no stateRoot");
  report(1, "assemble", {
    configFile: config.configFile,
    configExists: config.exists,
    stateRoot: runtime.stateRoot,
    configured: runtime.configured,
  });

  // Step 2 - overview: the read surface answers and stays serializable.
  currentStep = 2;
  const overviewRequest: StatusRequest = { type: "overview" };
  const overview = await runtime.core.status(overviewRequest, ctx);
  assert(typeof JSON.stringify(overview) === "string", "overview result is not serializable");
  report(2, "overview", overview);

  // Step 3 - connections: an empty list is a legal result (line A ends here).
  currentStep = 3;
  const connectionsResult = await runtime.core.status({ type: "connections" }, ctx);
  assert(connectionsResult.type === "connections", "connections result has the wrong type");
  assert(Array.isArray(connectionsResult.connections), "connections is not an array");
  report(3, "connections", {
    count: connectionsResult.connections.length,
    connections: connectionsResult.connections,
  });

  if (connectionsResult.connections.length === 0) {
    print({ line: "A", status: "pass", steps: [1, 2, 3], note: "no connections on this machine" });
    return;
  }

  // Step 4 - dry-run preview against the first connection. The content shape
  // is copied from the CLI's own publish fixtures (content: { text }).
  currentStep = 4;
  const first = connectionsResult.connections[0]!;
  const document: PostDocument = {
    content: { text: "w0 smoke" },
    targets: [{ provider: first.account.provider, connection: first.connectionId }],
  };
  const dryRun = await previewDocument(document, {
    providers: runtime.providers,
    connections: connectionsResult.connections,
    now: new Date().toISOString(),
    seed: "w0-smoke",
  });
  assert(dryRun.status === "preview", "preview did not return status preview");
  assert(dryRun.preview.length === document.targets.length, "preview length does not match target count");
  // `unverified` is part of the dry-run semantics; it is printed as returned.
  report(4, "preview", dryRun);

  // Step 5 - freeze a prepare. This stores an approval record only; nothing
  // is sent. The script stops here by design and never executes.
  currentStep = 5;
  const prepared = await runtime.core.publish(
    { type: "prepare", content: document.content, targets: document.targets },
    ctx,
  );
  assert(prepared.status === "confirmation_required", "prepare did not require confirmation");
  assert(
    typeof prepared.operationId === "string" && prepared.operationId.length > 0,
    "prepare returned no operationId",
  );
  // The approval token is deliberately not printed; it is a credential for a
  // later execute this script never performs.
  report(5, "prepare", {
    status: prepared.status,
    operationId: prepared.operationId,
    expiresAt: prepared.expiresAt,
    preview: prepared.preview,
  });

  // Step 6 - read the frozen operation back through the status surface.
  currentStep = 6;
  const operationResult = await runtime.core.status(
    { type: "operation", operationId: prepared.operationId },
    ctx,
  );
  assert(operationResult.type === "operation", "operation lookup returned the wrong type");
  report(6, "operation", operationResult);

  print({ line: "B", status: "pass", steps: [1, 2, 3, 4, 5, 6] });
}

main().then(
  () => {
    process.exit(0);
  },
  (error: unknown) => {
    print({
      step: currentStep,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  },
);
