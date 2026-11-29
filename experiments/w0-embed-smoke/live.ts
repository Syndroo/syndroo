// W0-1 live acceptance harness: the line-B smoke (connect -> read ->
// preview -> freeze -> re-check) driven by real platform credentials from
// the environment, for manual runs in GitHub Actions (see LIVE-CI.md).
//
// It uses only the published library surface of @syndroo/cli and
// @syndroo/core, exactly like smoke.ts. It never executes a publish:
// prepare is as far as it goes, so nothing is ever posted.
//
// Credentials come from SYNDROO_LIVE_* variables (one group per provider).
// A provider whose group is incomplete is skipped. State lives in a fresh
// temporary directory per run and is deleted afterwards; the real state
// root is never touched (guarded by an assertion, not by convention).
//
// Mastodon runs the same local flow through its token-import entrance: the
// connect start takes the instance as an option and answers with the OAuth
// authorization action, which this harness never opens - it resumes with
// { instance, accessToken } instead, and the provider verifies the token
// remotely before a connection exists. (This needs the provider change on
// feat/mastodon-token-connect; against an older provider the group fails
// cleanly at the resume step.)
//
// Mastodon is additionally verified through the server probe: when
// SYNDROO_LIVE_SERVER_ORIGIN, SYNDROO_LIVE_SERVER_BEARER and
// SYNDROO_LIVE_MASTODON_CONNECTION are all set, the harness sends one
// publish prepare (never execute) to that connection on the user's own
// deployed Worker, through @syndroo/sdk - the same public client the CLI
// server commands use. Prepare re-verifies the stored credential against
// the instance, so a confirmation_required response proves the connection
// is live without posting anything.
//
// Every printed line is passed through a redactor that removes the exact
// secret values supplied in the environment, so tokens and passwords
// cannot appear in the output even inside an error message.
//
// Run from the repository root after `npm run build`:
//   node experiments/w0-embed-smoke/live.ts

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLocalRuntime, loadConfig, resolveConfigPath } from "@syndroo/cli";
import { LOCAL_PRINCIPAL_ID } from "@syndroo/cli/runtime";
import { previewDocument } from "@syndroo/core";
import type { CallContext, JsonObject, PostDocument } from "@syndroo/core";
import { Syndroo } from "@syndroo/sdk";

type Runtime = ReturnType<typeof createLocalRuntime>;

// ---------------------------------------------------------------------------
// Redacted output. Secret values are registered as soon as they are read
// from the environment, before anything can print them.
// ---------------------------------------------------------------------------

const secretValues: string[] = [];

function registerSecret(value: string | undefined): void {
  if (value !== undefined && value.length > 0) {
    secretValues.push(value);
  }
}

function redact(text: string): string {
  let out = text;
  for (const secret of secretValues) {
    out = out.split(secret).join("***");
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) {
      out = out.split(escaped).join("***");
    }
  }
  return out;
}

function print(line: Record<string, unknown>): void {
  console.log(redact(JSON.stringify(line)));
}

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Provider groups from the environment.
// ---------------------------------------------------------------------------

type CredentialGroup = {
  readonly provider: string;
  readonly credentials: Readonly<Record<string, string>>;
  /** Connect start options, for providers whose start declares them. */
  readonly startOptions?: JsonObject;
  /** The action a successful start answers with for this provider. */
  readonly firstAction: string;
  readonly document: (connectionId: string) => PostDocument;
};

type GroupOutcome =
  | { readonly kind: "ready"; readonly group: CredentialGroup }
  | { readonly kind: "skipped"; readonly provider: string; readonly missing: readonly string[] };

const FROZEN_TEXT = "syndroo live acceptance: frozen by the harness, never posted";

function readGroup(
  provider: string,
  vars: readonly string[],
): { values: Readonly<Record<string, string>>; missing: string[] } {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of vars) {
    const value = process.env[name];
    registerSecret(value);
    if (value === undefined || value.length === 0) {
      missing.push(name);
    } else {
      values[name] = value;
    }
  }
  return { values, missing };
}

function collectGroups(): GroupOutcome[] {
  const outcomes: GroupOutcome[] = [];

  const bluesky = readGroup("bluesky", [
    "SYNDROO_LIVE_BLUESKY_HANDLE",
    "SYNDROO_LIVE_BLUESKY_APP_PASSWORD",
  ]);
  if (bluesky.missing.length > 0) {
    outcomes.push({ kind: "skipped", provider: "bluesky", missing: bluesky.missing });
  } else {
    outcomes.push({
      kind: "ready",
      group: {
        provider: "bluesky",
        credentials: {
          identifier: bluesky.values["SYNDROO_LIVE_BLUESKY_HANDLE"]!,
          password: bluesky.values["SYNDROO_LIVE_BLUESKY_APP_PASSWORD"]!,
        },
        firstAction: "credential_input",
        document: (connectionId) => ({
          content: { text: FROZEN_TEXT },
          targets: [{ provider: "bluesky", connection: connectionId }],
        }),
      },
    });
  }

  const devto = readGroup("devto", ["SYNDROO_LIVE_DEVTO_API_KEY"]);
  if (devto.missing.length > 0) {
    outcomes.push({ kind: "skipped", provider: "devto", missing: devto.missing });
  } else {
    outcomes.push({
      kind: "ready",
      group: {
        provider: "devto",
        credentials: { apiKey: devto.values["SYNDROO_LIVE_DEVTO_API_KEY"]! },
        firstAction: "credential_input",
        document: (connectionId) => ({
          content: { text: FROZEN_TEXT },
          targets: [
            {
              provider: "devto",
              connection: connectionId,
              options: {
                title: "Syndroo live acceptance (never posted)",
                body_markdown: "Frozen by the W0-1 live acceptance harness; never executed.",
              },
            },
          ],
        }),
      },
    });
  }

  const mastodon = readGroup("mastodon", [
    "SYNDROO_LIVE_MASTODON_INSTANCE",
    "SYNDROO_LIVE_MASTODON_ACCESS_TOKEN",
  ]);
  if (mastodon.missing.length > 0) {
    outcomes.push({ kind: "skipped", provider: "mastodon", missing: mastodon.missing });
  } else {
    // Token import: the start declares the instance (and a redirect URI the
    // harness never opens - no browser exists in CI) and answers open_url;
    // the resume then carries { instance, accessToken }, which the provider
    // verifies remotely before storing. The instance value must be the full
    // https origin, exactly as the provider's own normalization expects.
    const instance = mastodon.values["SYNDROO_LIVE_MASTODON_INSTANCE"]!;
    outcomes.push({
      kind: "ready",
      group: {
        provider: "mastodon",
        credentials: {
          instance,
          accessToken: mastodon.values["SYNDROO_LIVE_MASTODON_ACCESS_TOKEN"]!,
        },
        startOptions: {
          instance,
          redirectUri: "http://127.0.0.1:8765/oauth/callback/mastodon",
          scopes: ["read:accounts", "write:statuses"],
        },
        firstAction: "open_url",
        document: (connectionId) => ({
          content: { text: FROZEN_TEXT },
          targets: [
            {
              provider: "mastodon",
              connection: connectionId,
              options: { visibility: "private" },
            },
          ],
        }),
      },
    });
  }

  return outcomes;
}

// ---------------------------------------------------------------------------
// One provider's line-B flow: connect (remote-validated by the provider),
// read back, preview (offline by design), prepare (which re-verifies the
// stored credentials against the platform), and operation re-check.
// ---------------------------------------------------------------------------

function context(kind: string, provider: string): CallContext {
  return {
    principalId: LOCAL_PRINCIPAL_ID,
    signal: new AbortController().signal,
    idempotencyKey: `w0-live:${provider}:${kind}:${new Date().toISOString()}`,
  };
}

async function runProvider(runtime: Runtime, group: CredentialGroup): Promise<void> {
  const provider = group.provider;
  let step = "connect_start";
  try {
    await runProviderSteps(runtime, group, (name) => {
      step = name;
    });
  } catch (error) {
    throw new Error(
      `${step}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function runProviderSteps(
  runtime: Runtime,
  group: CredentialGroup,
  setStep: (name: string) => void,
): Promise<void> {
  const provider = group.provider;
  let step = "connect_start";
  const advance = (name: string): void => {
    step = name;
    setStep(name);
  };

  const started = await runtime.core.connect(
    {
      type: "start",
      provider,
      ...(group.startOptions === undefined ? {} : { options: group.startOptions }),
    },
    context("connect", provider),
  );
  assert(started.status === "action_required", "connect start did not ask for input");
  assert(
    started.action.type === group.firstAction,
    `connect start asked for ${started.action.type}, not ${group.firstAction}`,
  );
  print({ provider, step, ok: true, detail: { actionType: started.action.type } });

  advance("connect_resume");
  const connected = await runtime.core.connect(
    {
      type: "resume",
      connectSessionId: started.connectSessionId,
      stepRevision: started.stepRevision,
      input: { type: "credentials", credentials: group.credentials },
    },
    context("connect", provider),
  );
  assert(connected.status === "done", "connect resume did not complete");
  const connection = connected.connection;
  print({
    provider,
    step,
    ok: true,
    detail: { connectionId: connection.connectionId, account: connection.account },
  });

  advance("overview");
  const overview = await runtime.core.status({ type: "overview" }, context("status", provider));
  assert(overview.type === "overview", "overview returned the wrong type");
  assert(overview.connectionCount >= 1, "overview does not count the new connection");
  print({ provider, step, ok: true, detail: { connectionCount: overview.connectionCount } });

  advance("connections");
  const listed = await runtime.core.status(
    { type: "connections", provider },
    context("status", provider),
  );
  assert(listed.type === "connections", "connections returned the wrong type");
  assert(
    listed.connections.some((entry) => entry.connectionId === connection.connectionId),
    "the new connection is missing from the connections list",
  );
  print({ provider, step, ok: true, detail: { count: listed.connections.length } });

  advance("preview");
  const document = group.document(connection.connectionId);
  const dryRun = await previewDocument(document, {
    providers: runtime.providers,
    connections: listed.connections,
    now: new Date().toISOString(),
    seed: "w0-live",
  });
  assert(dryRun.status === "preview", "preview did not return status preview");
  assert(dryRun.preview.length === document.targets.length, "preview length mismatch");
  // `unverified` is part of the dry-run semantics; printed exactly as returned.
  print({ provider, step, ok: true, detail: dryRun });

  advance("prepare");
  const prepared = await runtime.core.publish(
    { type: "prepare", content: document.content, targets: document.targets },
    context("publish", provider),
  );
  assert(prepared.status === "confirmation_required", "prepare did not require confirmation");
  assert(
    typeof prepared.operationId === "string" && prepared.operationId.length > 0,
    "prepare returned no operationId",
  );
  // The approval token is deliberately not printed; it is a credential for
  // an execute this harness never performs.
  print({
    provider,
    step,
    ok: true,
    detail: {
      status: prepared.status,
      operationId: prepared.operationId,
      expiresAt: prepared.expiresAt,
    },
  });

  advance("operation");
  const operation = await runtime.core.status(
    { type: "operation", operationId: prepared.operationId },
    context("status", provider),
  );
  assert(operation.type === "operation", "operation lookup returned the wrong type");
  print({ provider, step, ok: true, detail: { type: operation.type } });

  print({ provider, line: "B", status: "pass" });
}

// ---------------------------------------------------------------------------
// Server probe: Mastodon liveness through the user's own deployed Worker.
// The connection was created there by `syndroo server connect mastodon`;
// the admin bearer is the deployment credential from the server project.
// ---------------------------------------------------------------------------

type ServerProbe = {
  readonly origin: string;
  readonly bearer: string;
  readonly connection: string;
};

function collectServerProbe(): ServerProbe | { readonly missing: readonly string[] } {
  const group = readGroup("mastodon-server", [
    "SYNDROO_LIVE_SERVER_ORIGIN",
    "SYNDROO_LIVE_SERVER_BEARER",
    "SYNDROO_LIVE_MASTODON_CONNECTION",
  ]);
  if (group.missing.length > 0) {
    return { missing: group.missing };
  }
  return {
    origin: group.values["SYNDROO_LIVE_SERVER_ORIGIN"]!,
    bearer: group.values["SYNDROO_LIVE_SERVER_BEARER"]!,
    connection: group.values["SYNDROO_LIVE_MASTODON_CONNECTION"]!,
  };
}

async function runServerProbe(probe: ServerProbe): Promise<void> {
  const client = new Syndroo({ baseUrl: probe.origin, apiKey: probe.bearer });
  const prepared = await client.publish(
    {
      type: "prepare",
      content: { text: FROZEN_TEXT },
      targets: [
        {
          provider: "mastodon",
          connection: probe.connection,
          options: { visibility: "private" },
        },
      ],
    },
    {
      idempotencyKey: `w0-live:mastodon:server-prepare:${new Date().toISOString()}`,
    },
  );
  if (prepared.status !== "confirmation_required") {
    throw new Error(
      `server prepare returned ${String(prepared.status)}, not confirmation_required`,
    );
  }
  // The approval token is deliberately not printed; it is a credential for
  // an execute this harness never performs.
  print({
    provider: "mastodon",
    probe: "server",
    step: "server_prepare",
    ok: true,
    detail: {
      status: prepared.status,
      operationId: prepared.operationId,
      expiresAt: prepared.expiresAt,
    },
  });
  print({ provider: "mastodon", probe: "server", status: "pass" });
}

// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const outcomes = collectGroups();
  const ready = outcomes.filter(
    (outcome): outcome is Extract<GroupOutcome, { kind: "ready" }> => outcome.kind === "ready",
  );

  for (const outcome of outcomes) {
    if (outcome.kind === "skipped") {
      print({ provider: outcome.provider, status: "skipped", missing: outcome.missing });
    }
  }

  const probe = collectServerProbe();
  const probeConfigured = "origin" in probe;
  if (!probeConfigured) {
    print({
      provider: "mastodon",
      probe: "server",
      status: "skipped",
      missing: probe.missing,
    });
  }

  if (ready.length === 0 && !probeConfigured) {
    print({ live: "none", note: "no live providers configured" });
    return 0;
  }

  const passed: string[] = [];
  const failed: string[] = [];

  if (probeConfigured) {
    try {
      await runServerProbe(probe);
      passed.push("mastodon-server");
    } catch (error) {
      failed.push("mastodon-server");
      print({
        provider: "mastodon",
        probe: "server",
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (ready.length > 0) {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "syndroo-live-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        XDG_CONFIG_HOME: path.join(tempRoot, "config"),
        XDG_STATE_HOME: path.join(tempRoot, "state"),
      };
      const config = await loadConfig(resolveConfigPath(env), env);
      const runtime = createLocalRuntime(config);
      assert(
        runtime.stateRoot.startsWith(tempRoot),
        `state root ${runtime.stateRoot} is not inside the temporary directory`,
      );
      print({
        step: "assemble",
        ok: true,
        detail: { stateRoot: runtime.stateRoot, temporary: true },
      });

      for (const { group } of ready) {
        try {
          await runProvider(runtime, group);
          passed.push(group.provider);
        } catch (error) {
          failed.push(group.provider);
          print({
            provider: group.provider,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  }

  print({ live: "done", passed, failed });
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exit(code);
  },
  (error: unknown) => {
    print({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  },
);
