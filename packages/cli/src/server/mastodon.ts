import { randomUUID as systemRandomUUID } from "node:crypto";

import { Syndroo, type FetchLike } from "@syndroo/sdk";

import { CliError } from "../cli-error.js";
import { EXIT_CODE } from "../exit-codes.js";
import type { CliIo } from "../io.js";
import {
  claimMastodonConnectDraftLocked,
  clearMastodonConnectDraftIfMatchesLocked,
  loadMastodonConnectDraftLocked,
} from "./ci-state.js";
import {
  loadServerConfig,
  updateServerConfig,
  type LoadedServerConfig,
} from "./config.js";
import {
  loadDeploymentCredentials,
  loadDeploymentState,
  withDeploymentStateLock,
  type DeploymentState,
} from "./deployment-state.js";
import {
  ThreadsCiError,
  assertRequestId,
  parseCanonicalHttpsOrigin,
} from "./threads-flow.js";
import {
  parseMastodonInstance,
  runMastodonBootstrap,
  type MastodonBootstrapResult,
  type MastodonCiSdk,
} from "./mastodon-flow.js";

const MAX_SECRET_BYTES = 8_192;
const CLIENT_ID = /^[^\s\u0000-\u001f\u007f]{1,512}$/;

export type MastodonClientFactory = (
  origin: string,
  token: string,
) => MastodonCiSdk;

export type MastodonCommandDependencies = {
  readonly io: CliIo;
  readonly projectDirectory: string;
  readonly stateRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly json: boolean;
  readonly sleepMs: number;
  readonly waitTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly clientFactory?: MastodonClientFactory;
  readonly fetch?: FetchLike;
  readonly randomUUID?: () => string;
  readonly now?: () => number;
};

export type ServerMastodonConnectOptions = {
  readonly instance?: string;
  readonly scopes?: readonly string[];
  readonly clientId?: string;
  readonly clientSecretStdin: boolean;
  readonly requestId?: string;
  readonly restart: boolean;
};

export type ServerMastodonConnectResult = MastodonBootstrapResult & {
  readonly subcommand: "connect";
  readonly requestId: string;
};

type ConnectBinding = {
  readonly projectId: string;
  readonly origin: string;
  readonly instance: string;
  readonly accountId: string;
  readonly workerName: string;
  readonly workerTag: string;
  readonly versionId: string;
};

type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

function commandError(
  code: string,
  nextAction: string,
  exitCode: ExitCode = EXIT_CODE.USAGE,
  extra: Readonly<Record<string, unknown>> = {},
): CliError {
  return new CliError(code, {
    code,
    exitCode,
    details: { ...extra, nextAction },
  });
}

function defaultClientFactory(
  fetch: FetchLike | undefined,
): MastodonClientFactory {
  return (origin, token) =>
    new Syndroo({
      baseUrl: origin,
      apiKey: token,
      ...(fetch === undefined ? {} : { fetch }),
    });
}

function safeAuthorizationText(value: string): string | undefined {
  if (value.length === 0 || value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) {
    return undefined;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function deploymentBinding(
  projectId: string,
  origin: string,
  instance: string,
  state: DeploymentState,
): ConnectBinding {
  if (
    state.step !== "deployed" ||
    state.origin !== origin ||
    state.worker === undefined ||
    state.versionId === undefined
  ) {
    throw commandError(
      "SERVER_MASTODON_DEPLOYMENT_MISMATCH",
      "RUN_SERVER_DOCTOR",
    );
  }
  return {
    projectId,
    origin,
    instance,
    accountId: state.accountId,
    workerName: state.workerName,
    workerTag: state.worker.tag,
    versionId: state.versionId,
  };
}

function bindingMatches(
  expected: ConnectBinding,
  loaded: LoadedServerConfig,
  state: DeploymentState | null,
): boolean {
  const configuredInstance = loaded.config.mastodon?.instance;
  return loaded.config.projectId === expected.projectId &&
    loaded.config.publicOrigin === expected.origin &&
    (configuredInstance === undefined || configuredInstance === expected.instance) &&
    state !== null &&
    state.step === "deployed" &&
    state.origin === expected.origin &&
    state.accountId === expected.accountId &&
    state.workerName === expected.workerName &&
    state.worker?.tag === expected.workerTag &&
    state.versionId === expected.versionId;
}

async function currentBindingMatches(
  dependencies: MastodonCommandDependencies,
  expected: ConnectBinding,
): Promise<boolean> {
  try {
    const loaded = await loadServerConfig(dependencies.projectDirectory);
    const state = await loadDeploymentState(
      dependencies.stateRoot,
      expected.projectId,
    );
    return bindingMatches(expected, loaded, state);
  } catch {
    return false;
  }
}

function mapMastodonError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (!(error instanceof ThreadsCiError)) {
    return commandError(
      "SERVER_MASTODON_FAILED",
      "INSPECT_MASTODON_SETUP",
      EXIT_CODE.FAILURE,
    );
  }
  const mapping: Record<ThreadsCiError["code"], { code: string; action: string }> = {
    INVALID_CONFIGURATION: {
      code: "SERVER_MASTODON_CONFIG_INVALID",
      action: "CHECK_MASTODON_CONFIGURATION",
    },
    INVALID_ARGUMENT: {
      code: "SERVER_MASTODON_ARGUMENT_INVALID",
      action: "FIX_MASTODON_ARGUMENTS",
    },
    INVALID_POST: {
      code: "SERVER_MASTODON_POST_INVALID",
      action: "FIX_POST_DOCUMENT",
    },
    INVALID_RESPONSE: {
      code: "SERVER_MASTODON_RESPONSE_INVALID",
      action: "INSPECT_MASTODON_RESPONSE",
    },
    AUTHORIZATION_EXPIRED: {
      code: "SERVER_MASTODON_AUTHORIZATION_EXPIRED",
      action: "RESTART_MASTODON_CONNECT",
    },
    CALLBACK_TIMEOUT: {
      code: "SERVER_MASTODON_CALLBACK_TIMEOUT",
      action: "RESUME_MASTODON_CONNECT",
    },
    CREDENTIALS_REQUIRED_AGAIN: {
      code: "SERVER_MASTODON_CREDENTIALS_REQUIRED",
      action: "RESTART_MASTODON_CONNECT",
    },
  };
  const selected = mapping[error.code];
  return commandError(
    selected.code,
    selected.action,
    error.exitCode === 1 ? EXIT_CODE.FAILURE : EXIT_CODE.USAGE,
  );
}

async function readSecretStdin(io: CliIo): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of io.stdin) {
    if (io.signal.aborted) {
      return undefined;
    }
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += bytes.length;
    if (total > MAX_SECRET_BYTES) {
      throw commandError("SERVER_MASTODON_SECRET_INVALID", "PROVIDE_MASTODON_CLIENT_SECRET");
    }
    chunks.push(bytes);
    if (bytes.includes(10)) break;
  }
  const line = Buffer.concat(chunks).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
  return line.length === 0 ? undefined : line;
}

async function readClientSecret(
  dependencies: MastodonCommandDependencies,
  clientSecretStdin: boolean,
): Promise<string> {
  const environmentValue = dependencies.env["MASTODON_CLIENT_SECRET"];
  let value: string | undefined;
  if (clientSecretStdin) {
    value = await readSecretStdin(dependencies.io);
    if (
      environmentValue !== undefined &&
      environmentValue !== "" &&
      environmentValue !== value
    ) {
      throw commandError(
        "SERVER_MASTODON_SECRET_CONFLICT",
        "PROVIDE_ONE_MASTODON_CLIENT_SECRET",
      );
    }
  } else {
    value = environmentValue;
    if (
      (value === undefined || value === "") &&
      !dependencies.json &&
      dependencies.io.hasTty() &&
      dependencies.io.readHiddenTtyLine !== undefined
    ) {
      dependencies.io.writeTty?.("Mastodon Client Secret: ");
      value = await dependencies.io.readHiddenTtyLine(
        600_000,
        dependencies.io.signal,
        () => dependencies.io.writeTty?.("Mastodon Client Secret: "),
      );
      dependencies.io.writeTty?.("\n");
    }
  }
  if (
    value === undefined ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES ||
    /[\u0000\r\n]/.test(value)
  ) {
    throw commandError(
      "SERVER_MASTODON_SECRET_REQUIRED",
      "PROVIDE_MASTODON_CLIENT_SECRET",
    );
  }
  return value;
}

export async function runServerMastodonConnect(
  dependencies: MastodonCommandDependencies,
  options: ServerMastodonConnectOptions,
): Promise<ServerMastodonConnectResult> {
  const loaded = await loadServerConfig(dependencies.projectDirectory);
  if (loaded.config.publicOrigin === undefined) {
    throw commandError("SERVER_MASTODON_DEPLOYMENT_REQUIRED", "DEPLOY_SERVER_FIRST");
  }
  const origin = parseCanonicalHttpsOrigin(loaded.config.publicOrigin);
  const state = await loadDeploymentState(dependencies.stateRoot, loaded.config.projectId);
  if (
    state === null ||
    state.step !== "deployed" ||
    state.origin !== origin ||
    state.worker === undefined ||
    state.versionId === undefined
  ) {
    throw commandError("SERVER_MASTODON_DEPLOYMENT_MISMATCH", "RUN_SERVER_DOCTOR");
  }
  const credentials = await loadDeploymentCredentials(
    dependencies.stateRoot,
    loaded.config.projectId,
    { accountId: state.accountId, workerName: state.workerName },
  );
  if (credentials === null) {
    throw commandError(
      "SERVER_MASTODON_ADMIN_RECOVERY_REQUIRED",
      "RECOVER_DEPLOYMENT_CREDENTIALS",
    );
  }

  const configuredInstance = loaded.config.mastodon?.instance;
  let instance: string;
  if (options.instance !== undefined) {
    let normalized: string;
    try {
      normalized = parseMastodonInstance(options.instance);
    } catch (error) {
      throw mapMastodonError(error);
    }
    if (configuredInstance !== undefined && normalized !== configuredInstance) {
      throw commandError(
        "SERVER_MASTODON_INSTANCE_CONFLICT",
        "USE_CONFIGURED_MASTODON_INSTANCE",
      );
    }
    instance = normalized;
  } else if (configuredInstance !== undefined) {
    instance = configuredInstance;
  } else {
    throw commandError("SERVER_MASTODON_INSTANCE_REQUIRED", "PROVIDE_MASTODON_INSTANCE");
  }

  const clientId = options.clientId;
  if (clientId !== undefined && !CLIENT_ID.test(clientId)) {
    throw commandError("SERVER_MASTODON_CLIENT_INVALID", "PROVIDE_MASTODON_CLIENT_ID");
  }
  if (
    clientId === undefined &&
    (options.clientSecretStdin ||
      (dependencies.env["MASTODON_CLIENT_SECRET"] !== undefined &&
        dependencies.env["MASTODON_CLIENT_SECRET"] !== ""))
  ) {
    throw commandError(
      "SERVER_MASTODON_CLIENT_CONFLICT",
      "PROVIDE_MASTODON_CLIENT_PAIR",
    );
  }
  let clientSecret: string | undefined;
  if (clientId !== undefined) {
    clientSecret = await readClientSecret(dependencies, options.clientSecretStdin);
  }

  let requestedId: string | undefined;
  if (options.requestId !== undefined) {
    try {
      requestedId = assertRequestId(options.requestId);
    } catch (error) {
      throw mapMastodonError(error);
    }
  }
  const binding = deploymentBinding(
    loaded.config.projectId,
    origin,
    instance,
    state,
  );
  const now = dependencies.now ?? Date.now;
  const claim = await withDeploymentStateLock(dependencies.stateRoot, async () => {
    const currentConfig = await loadServerConfig(dependencies.projectDirectory);
    const currentState = await loadDeploymentState(
      dependencies.stateRoot,
      binding.projectId,
    );
    if (!bindingMatches(binding, currentConfig, currentState)) {
      throw commandError(
        "SERVER_MASTODON_BINDING_CHANGED",
        "RESTART_MASTODON_CONNECT",
        EXIT_CODE.FAILURE,
      );
    }
    return await claimMastodonConnectDraftLocked(dependencies.stateRoot, {
      projectId: binding.projectId,
      origin: binding.origin,
      instance: binding.instance,
      ...(requestedId === undefined ? {} : { requestId: requestedId }),
      restart: options.restart,
      newRequestId: dependencies.randomUUID ?? systemRandomUUID,
      now: () => new Date(now()).toISOString(),
    });
  });
  const requestId = claim.draft.requestId;

  const client = (dependencies.clientFactory ?? defaultClientFactory(dependencies.fetch))(
    origin,
    credentials.API_BEARER,
  );
  try {
    const result = await runMastodonBootstrap({
      client,
      syndrooUrl: origin,
      instance,
      ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
      ...(clientId === undefined
        ? {}
        : { clientId, clientSecret: clientSecret! }),
      requestId,
      timeoutMs: dependencies.sleepMs,
      intervalMs: dependencies.pollIntervalMs,
      now,
      onAuthorization: ({ url, expiresAt, callbackUrl }) => {
        const safeUrl = safeAuthorizationText(url);
        if (safeUrl !== undefined) {
          dependencies.io.stderr.write(
            `Open this Mastodon authorization URL in a browser:\n${safeUrl}\n`,
          );
        }
        dependencies.io.stderr.write(
          `The registered callback must be exactly ${callbackUrl}.\n` +
            `The authorization expires at ${expiresAt}.\n`,
        );
      },
    });
    await withDeploymentStateLock(dependencies.stateRoot, async () => {
      const currentConfig = await loadServerConfig(dependencies.projectDirectory);
      const currentState = await loadDeploymentState(
        dependencies.stateRoot,
        binding.projectId,
      );
      if (!bindingMatches(binding, currentConfig, currentState)) {
        throw commandError(
          "SERVER_MASTODON_BINDING_CHANGED",
          "INSPECT_MASTODON_CONNECT_STATE",
          EXIT_CODE.FAILURE,
        );
      }
      const currentDraft = await loadMastodonConnectDraftLocked(
        dependencies.stateRoot,
        binding.projectId,
      );
      if (
        currentDraft === null ||
        currentDraft.requestId !== requestId ||
        currentDraft.origin !== origin ||
        currentDraft.instance !== instance
      ) {
        throw commandError(
          "SERVER_MASTODON_STALE_CONNECT",
          "INSPECT_MASTODON_CONNECT_STATE",
          EXIT_CODE.FAILURE,
        );
      }
      await updateServerConfig(dependencies.projectDirectory, {
        mastodon: { instance, connectionId: result.connectionId },
      });
      const cleared = await clearMastodonConnectDraftIfMatchesLocked(
        dependencies.stateRoot,
        binding.projectId,
        requestId,
      );
      if (!cleared) {
        throw commandError(
          "SERVER_MASTODON_STALE_CONNECT",
          "INSPECT_MASTODON_CONNECT_STATE",
          EXIT_CODE.FAILURE,
        );
      }
    });
    return { subcommand: "connect", ...result, requestId };
  } catch (error) {
    if (
      error instanceof ThreadsCiError &&
      error.code === "AUTHORIZATION_EXPIRED"
    ) {
      await withDeploymentStateLock(dependencies.stateRoot, async () => {
        if (!await currentBindingMatches(dependencies, binding)) return;
        await clearMastodonConnectDraftIfMatchesLocked(
          dependencies.stateRoot,
          binding.projectId,
          requestId,
        );
      });
    }
    throw mapMastodonError(error);
  }
}
