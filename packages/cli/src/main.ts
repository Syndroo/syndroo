import { Command, CommanderError } from "commander";

import { CliError } from "./cli-error.js";
import { loadConfig, resolveConfigPath } from "./config.js";
import { EXIT_CODE } from "./exit-codes.js";
import type { CliIo } from "./io.js";
import type { LocalRuntimeOverrides } from "./runtime/local/composition.js";
import { createCommandContext, usageError, type CommandContext } from "./commands/context.js";
import { runConnect, type ConnectOptions } from "./commands/connect.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { runFetch, type FetchOptions } from "./commands/fetch.js";
import { runPublish, type PublishOptions } from "./commands/publish.js";
import { runStatus, type StatusOptions } from "./commands/status.js";
import {
  classify,
  failureEnvelope,
  serverFailureEnvelope,
  staticMessage,
  type Operation,
  type ServerFailureDetails,
  type ServerSubcommand,
} from "./render/envelope.js";
import {
  registerServerCommands,
  type ServerOverrides,
} from "./server/index.js";
import { cliVersion } from "./version.js";

type DispatchOperation = Operation | "server";

const COMMANDS: readonly DispatchOperation[] = [
  "connect",
  "publish",
  "status",
  "fetch",
  "daemon",
  "server",
];

/**
 * Global flags, extracted before Commander sees the line.
 *
 * Commander parses options per command, so a root-level `--json` would be an
 * unknown option after `status`. Scanning them here also means a duplicate flag
 * is a usage error instead of a silent last-one-wins, and it removes the need
 * for Commander to echo any part of the invocation.
 */
type Globals = {
  readonly configPath?: string;
  readonly json: boolean;
  readonly verbose: boolean;
  readonly noColor: boolean;
  readonly help: boolean;
  readonly version: boolean;
  readonly rest: readonly string[];
};

function scanGlobals(argv: readonly string[]): Globals {
  const rest: string[] = [];
  let configPath: string | undefined;
  let json = false;
  let verbose = false;
  let noColor = false;
  let help = false;
  let version = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;

    if (token === "--") {
      rest.push(...argv.slice(index));
      break;
    }

    if (token === "--json") {
      if (json) {
        throw usageError("USAGE");
      }

      json = true;
      continue;
    }

    if (token === "--verbose") {
      if (verbose) {
        throw usageError("USAGE");
      }

      verbose = true;
      continue;
    }

    if (token === "--no-color") {
      if (noColor) {
        throw usageError("USAGE");
      }

      noColor = true;
      continue;
    }

    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }

    if (token === "--version") {
      version = true;
      continue;
    }

    if (token === "--config" || token.startsWith("--config=")) {
      if (configPath !== undefined) {
        throw usageError("USAGE");
      }

      const value = token === "--config" ? argv[index + 1] : token.slice("--config=".length);

      if (value === undefined || value.length === 0) {
        throw usageError("USAGE");
      }

      configPath = value;

      if (token === "--config") {
        index += 1;
      }

      continue;
    }

    rest.push(token);
  }

  return { ...(configPath === undefined ? {} : { configPath }), json, verbose, noColor, help, version, rest };
}

function detectOperation(rest: readonly string[]): DispatchOperation | undefined {
  for (const token of rest) {
    if (COMMANDS.includes(token as DispatchOperation)) {
      return token as DispatchOperation;
    }

    if (!token.startsWith("-")) {
      return undefined;
    }
  }

  return undefined;
}

function detectServerSubcommand(rest: readonly string[]): ServerSubcommand {
  const server = rest.indexOf("server");
  if (server < 0) return "server";
  const known = new Set<ServerSubcommand>([
    "init",
    "doctor",
    "deploy",
    "connect",
    "publish",
    "ci",
  ]);
  const candidate = rest
    .slice(server + 1)
    .find((token) => known.has(token as ServerSubcommand));
  return (candidate as ServerSubcommand | undefined) ?? "server";
}

function resolveHelpCommand(program: Command, tokens: readonly string[]): Command {
  let current = program;
  let index = 0;

  while (index < tokens.length) {
    const token = tokens[index] as string;
    if (token === "--") break;
    if (token.startsWith("-")) {
      const name = token.split("=", 1)[0] as string;
      const option = current.options.find(
        (candidate) => candidate.long === name || candidate.short === name,
      );
      index += option !== undefined && (option.required || option.optional) && !token.includes("=")
        ? 2
        : 1;
      continue;
    }
    const child = current.commands.find((command) => command.name() === token);
    if (child !== undefined) current = child;
    index += 1;
  }

  return current;
}

function safeNextAction(error: unknown): string | undefined {
  if (!(error instanceof CliError)) {
    return undefined;
  }
  const value = error.details?.["nextAction"];
  return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
    ? value
    : undefined;
}

function safeId(value: unknown, maximum = 256): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximum &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
    ? value
    : undefined;
}

function safeResource(value: unknown): { name: string; id?: string } | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = safeId(record["name"], 128);
  const id = record["id"] === undefined ? undefined : safeId(record["id"]);
  if (name === undefined || (record["id"] !== undefined && id === undefined)) return undefined;
  return { name, ...(id === undefined ? {} : { id }) };
}

const EVIDENCE_STAGE = new Set(["deploy", "verification"] as const);
const PROCESS_STATUS = new Set([
  "exited",
  "timed_out",
  "output_limit",
  "spawn_error",
] as const);
const RECEIPT_CLASS = new Set([
  "complete",
  "missing",
  "unreadable",
  "invalid",
  "incomplete",
  "mismatched_worker",
  "target_mismatch",
] as const);

function safeEvidence(
  value: unknown,
): ServerFailureDetails["evidence"] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const stage = typeof record["stage"] === "string" &&
    EVIDENCE_STAGE.has(record["stage"] as "deploy")
    ? (record["stage"] as "deploy" | "verification")
    : undefined;
  if (stage === undefined) return undefined;
  const processStatus = typeof record["processStatus"] === "string" &&
    PROCESS_STATUS.has(record["processStatus"] as "exited")
    ? (record["processStatus"] as
        | "exited"
        | "timed_out"
        | "output_limit"
        | "spawn_error")
    : undefined;
  const exitCode = record["processExitCode"];
  const processExitCode = exitCode === null
    ? null
    : typeof exitCode === "number" && Number.isSafeInteger(exitCode)
      ? exitCode
      : undefined;
  const receipt = typeof record["receipt"] === "string" &&
    RECEIPT_CLASS.has(record["receipt"] as "complete")
    ? (record["receipt"] as NonNullable<
        ServerFailureDetails["evidence"]
      >["receipt"])
    : undefined;
  return {
    stage,
    ...(processStatus === undefined ? {} : { processStatus }),
    ...(processExitCode === undefined ? {} : { processExitCode }),
    ...(record["receiptRetained"] === true ? { receiptRetained: true } : {}),
    ...(receipt === undefined ? {} : { receipt }),
  };
}

function safeServerDetails(
  error: unknown,
  subcommand: ServerSubcommand,
): ServerFailureDetails {
  if (!(error instanceof CliError)) return { subcommand };
  const raw = error.details ?? {};
  const nextAction = safeNextAction(error);
  const operationId = safeId(raw["operationId"]);
  const failedStep = typeof raw["failedStep"] === "string" &&
    ["planned", "resources-ready", "deploy-pending", "deployed"].includes(raw["failedStep"])
    ? raw["failedStep"]
    : undefined;
  let confirmedResources: ServerFailureDetails["confirmedResources"];
  if (typeof raw["confirmedResources"] === "object" && raw["confirmedResources"] !== null) {
    const value = raw["confirmedResources"] as Record<string, unknown>;
    const d1 = safeResource(value["d1"]);
    const queues = Array.isArray(value["queues"])
      ? value["queues"].flatMap((entry) => {
          const queue = safeResource(entry);
          return queue === undefined ? [] : [queue];
        })
      : undefined;
    const workerValue = value["worker"];
    const worker = workerValue === null
      ? null
      : typeof workerValue === "object" && workerValue !== null
        ? (() => {
            const record = workerValue as Record<string, unknown>;
            const name = safeId(record["name"], 128);
            const tag = safeId(record["tag"]);
            return name !== undefined && tag !== undefined ? { name, tag } : undefined;
          })()
        : undefined;
    if (d1 !== undefined || queues !== undefined || worker !== undefined) {
      confirmedResources = {
        ...(d1 === undefined ? {} : { d1 }),
        ...(queues === undefined ? {} : { queues }),
        ...(worker === undefined ? {} : { worker }),
      };
    }
  }
  let machineRecord: ServerFailureDetails["machineRecord"];
  if (typeof raw["machineRecord"] === "object" && raw["machineRecord"] !== null) {
    const value = raw["machineRecord"] as Record<string, unknown>;
    const status = typeof value["status"] === "string" && /^[a-z_]{1,32}$/.test(value["status"])
      ? value["status"]
      : undefined;
    const workerTag = safeId(value["workerTag"]);
    const versionId = safeId(value["versionId"]);
    const targets = Array.isArray(value["targets"])
      ? value["targets"].flatMap((target) => {
          if (typeof target !== "string" || target.length > 2_048) return [];
          try {
            const url = new URL(target);
            return url.protocol === "https:" ? [url.toString()] : [];
          } catch {
            return [];
          }
        })
      : undefined;
    if (status !== undefined || workerTag !== undefined || versionId !== undefined || targets !== undefined) {
      machineRecord = {
        ...(status === undefined ? {} : { status }),
        ...(workerTag === undefined ? {} : { workerTag }),
        ...(versionId === undefined ? {} : { versionId }),
        ...(targets === undefined ? {} : { targets }),
      };
    }
  }
  const evidence = safeEvidence(raw["evidence"]);
  return {
    subcommand,
    ...(nextAction === undefined ? {} : { nextAction }),
    ...(operationId === undefined ? {} : { operationId }),
    ...(failedStep === undefined ? {} : { failedStep }),
    ...(confirmedResources === undefined ? {} : { confirmedResources }),
    ...(raw["receiptRetained"] === true ? { receiptRetained: true } : {}),
    ...(machineRecord === undefined ? {} : { machineRecord }),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

/**
 * Extra human lines for server failures. Everything here comes from the same
 * allowlisted details the JSON envelope reports, so a hint can never echo raw
 * tool output, a path, or a secret. Guidance follows the reported `nextAction`
 * instead of prescribing one remedy for every failure.
 */
function humanHints(
  operation: DispatchOperation | undefined,
  error: unknown,
): readonly string[] {
  if (operation !== "server" || !(error instanceof CliError)) return [];
  const hints: string[] = [];

  if (error.code === "SERVER_DEPLOY_ACCOUNT_SELECTION_REQUIRED") {
    hints.push(
      "syndroo: run `./node_modules/.bin/wrangler whoami` in the project and choose an accessible ACCOUNT ID.",
      "syndroo: pass it as `server deploy --account <ACCOUNT_ID>`; an account ID is not a member ID.",
      "syndroo: retry the login only if that check reports the session itself failed.",
    );
    return hints;
  }

  const evidence = safeEvidence(error.details?.["evidence"]);
  if (evidence !== undefined) {
    if (evidence.receipt === "missing") {
      hints.push(
        "syndroo: the machine receipt holds no usable record; the remote result is unknown.",
      );
    } else if (
      evidence.receipt === "invalid" ||
      evidence.receipt === "incomplete" ||
      evidence.receipt === "unreadable"
    ) {
      hints.push(
        `syndroo: the machine receipt is ${evidence.receipt}; the remote result is unknown.`,
      );
    } else if (evidence.receipt === "mismatched_worker") {
      hints.push(
        "syndroo: the machine receipt names a different Worker; it is not evidence for this project.",
      );
    } else if (evidence.receipt === "target_mismatch") {
      hints.push(
        "syndroo: the machine receipt does not name the configured public origin.",
      );
    }
    if (evidence.processStatus === "timed_out") {
      hints.push(
        "syndroo: the deploy subprocess timed out; do not assume the version was rejected.",
      );
    } else if (evidence.processStatus === "output_limit") {
      hints.push(
        "syndroo: the deploy subprocess exceeded its bounded output size.",
      );
    } else if (evidence.processStatus === "spawn_error") {
      hints.push("syndroo: the deploy subprocess could not be started.");
    }
  }

  // Guidance follows the reported action even when no optional evidence exists,
  // so a receipt or identity failure still explains recovery.
  const nextAction = safeNextAction(error);
  if (nextAction === "PROVIDE_DEPLOY_RECOVERY") {
    hints.push(
      'syndroo: supply --recover <path|-> with at least {"workerTag":"<VERIFIED_WORKER_TAG>","versionId":"<VERIFIED_VERSION_ID>"}',
      "syndroo: the read-only procedure is in the Syndroo Skill reference references/server.md (packages/cli/skills/syndroo/references/server.md).",
      "syndroo: never adopt evidence from the Worker name or a `/health` check; --recover only establishes the baseline, then authorization is needed for a new deploy.",
    );
  } else if (nextAction === "RERUN_DEPLOY_TO_RECONCILE") {
    hints.push(
      "syndroo: rerun the same project to reconcile. If the receipt holds no usable record, that rerun asks for explicit recovery evidence.",
    );
  } else if (nextAction === "RETRY_DEPLOY") {
    if (evidence?.stage === "deploy" && evidence.processStatus === "spawn_error") {
      hints.push(
        "syndroo: the deploy did not start; fix the local install and retry.",
      );
    } else {
      hints.push(
        "syndroo: retry the deployment after checking the reported failure.",
      );
    }
  }
  return hints;
}

function reportFailure(
  io: CliIo,
  json: boolean,
  operation: DispatchOperation | undefined,
  rest: readonly string[],
  error: unknown,
): number {
  const failure = classify(error);

  io.stderr.write(`syndroo: ${staticMessage(failure.code)}\n`);

  for (const hint of humanHints(operation, error)) {
    io.stderr.write(`${hint}\n`);
  }

  if (json && operation !== undefined) {
    io.stdout.write(
      `${JSON.stringify(
        operation === "server"
          ? serverFailureEnvelope(
              failure.code,
              safeServerDetails(error, detectServerSubcommand(rest)),
            )
          : failureEnvelope(operation, failure.code),
      )}\n`,
    );
  }

  return failure.exit;
}

function buildProgram(io: CliIo): Command {
  const program = new Command();

  program
    .name("syndroo")
    .description("Local-first publish client: connect, prepare, execute and query status; fetch collects posts from a data archive.")
    .exitOverride()
    .helpOption("-h, --help", "display help for command")
    .allowExcessArguments(false)
    .showHelpAfterError(false)
    .showSuggestionAfterError(false);

  program.configureOutput({
    // Help goes to the real stdout; Commander's own error text is suppressed
    // because it can echo an argv token that was meant to stay secret.
    writeOut: (chunk: string) => {
      io.stdout.write(chunk);
    },
    writeErr: () => undefined,
  });

  return program;
}

function attachCommands(
  program: Command,
  ensureContext: () => Promise<CommandContext>,
  state: { exit: number },
): void {
  program
    .command("connect")
    .description("Connect, update or disconnect a provider account.")
    .argument("[provider]", "provider id, for example bluesky")
    .option("--label <label>", "connection label")
    .option("--connection <connectionId>", "reconnect or refresh an existing connection")
    .option("--from-env", "import credentials from SYNDROO_CREDENTIALS")
    .option("--credential-file <path>", "import credentials from a JSON file")
    .option("--update <connectionId>", "change a connection's label or default flag")
    .option("--disconnect <connectionId>", "disconnect a stored connection")
    .option("--input <file>", "machine ConnectRequest; '-' reads standard input")
    .option("--redirect-uri <uri>", "OAuth redirect URI (default: a loopback URI)")
    .option("--callback-url <url>", "redirected URL to verify; '-' reads it from standard input")
    .option("--default", "mark the connection as default")
    .option("--no-default", "clear the default flag")
    .action(async (provider: string | undefined, options: Record<string, unknown>, command: Command) => {
      const ctx = await ensureContext();
      const source = command.getOptionValueSource("default");
      const defaultFlag =
        source === "cli" && typeof options["default"] === "boolean"
          ? options["default"]
          : undefined;
      const connectOptions: ConnectOptions = {
        ...(typeof options["label"] === "string" ? { label: options["label"] } : {}),
        ...(typeof options["connection"] === "string" ? { connection: options["connection"] } : {}),
        ...(options["fromEnv"] === true ? { fromEnv: true } : {}),
        ...(typeof options["credentialFile"] === "string" ? { credentialFile: options["credentialFile"] } : {}),
        ...(typeof options["update"] === "string" ? { update: options["update"] } : {}),
        ...(typeof options["disconnect"] === "string" ? { disconnect: options["disconnect"] } : {}),
        ...(typeof options["input"] === "string" ? { input: options["input"] } : {}),
        ...(typeof options["redirectUri"] === "string" ? { redirectUri: options["redirectUri"] } : {}),
        ...(typeof options["callbackUrl"] === "string" ? { callbackUrl: options["callbackUrl"] } : {}),
        ...(defaultFlag === undefined ? {} : { default: defaultFlag }),
      };

      state.exit = await runConnect(ctx, provider, connectOptions);
    });

  program
    .command("publish")
    .description("Prepare, execute or retry a publication.")
    .option("--input <file>", "request document; '-' reads standard input")
    .option("--data <json>", "inline request document")
    .option("--retry <operationId>", "retry an operation's eligible targets")
    .option("--to <connectionId>", "retry target connection (repeatable)", collectTo, [])
    .option("--request-id <id>", "stable request identity for this logical call")
    .option("--dry-run", "offline preview; no state, credential or network access")
    .option("--yes", "auto-confirm the frozen intent this process just prepared")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const publishOptions: PublishOptions = {
        ...(typeof options["input"] === "string" ? { input: options["input"] } : {}),
        ...(typeof options["data"] === "string" ? { data: options["data"] } : {}),
        ...(typeof options["retry"] === "string" ? { retry: options["retry"] } : {}),
        ...(Array.isArray(options["to"]) ? { to: options["to"] as string[] } : {}),
        ...(typeof options["requestId"] === "string" ? { requestId: options["requestId"] } : {}),
        ...(options["dryRun"] === true ? { dryRun: true } : {}),
        ...(options["yes"] === true ? { yes: true } : {}),
      };

      state.exit = await runPublish(ctx, publishOptions);
    });

  program
    .command("status")
    .description("Query providers, connections and operations.")
    .option("--provider <providerId>", "one provider")
    .option("--connections", "list stored connections")
    .option("--operation <operationId>", "one operation")
    .option("--operations", "page through operation summaries")
    .option("--fetch", "fetch ledger summary")
    .option("--limit <count>", "page size for --operations (1-100)")
    .option("--cursor <cursor>", "opaque cursor for --operations")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const statusOptions: StatusOptions = {
        ...(typeof options["provider"] === "string" ? { provider: options["provider"] } : {}),
        ...(options["connections"] === true ? { connections: true } : {}),
        ...(typeof options["operation"] === "string" ? { operation: options["operation"] } : {}),
        ...(options["operations"] === true ? { operations: true } : {}),
        ...(options["fetch"] === true ? { fetch: true } : {}),
        ...(typeof options["limit"] === "string" ? { limit: options["limit"] } : {}),
        ...(typeof options["cursor"] === "string" ? { cursor: options["cursor"] } : {}),
      };

      state.exit = await runStatus(ctx, statusOptions);
    });

  program
    .command("fetch")
    .description("Collect posts from an official X data archive into a content repository.")
    .option("--archive <path>", "the X data archive: a .zip file or an extracted directory")
    .option("--since <date>", "first JST date to collect (YYYY-MM-DD)")
    .option("--until <date>", "last JST date to collect (YYYY-MM-DD, inclusive)")
    .option("--target <dir>", "the grantdai-data repository to write into")
    .option("--editorial <file>", "agent-supplied editorial JSON (slugs, titles, tags, translations)")
    .option("--execute", "execute a prepared plan; the approval token arrives as JSON on standard input")
    .option("--request-id <id>", "stable request identity for this logical call")
    .option("--dry-run", "prepare only; writes no state and keeps no plan")
    .option("--yes", "execute the plan this process just prepared, without bypassing any check")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const fetchOptions: FetchOptions = {
        ...(typeof options["archive"] === "string" ? { archive: options["archive"] } : {}),
        ...(typeof options["since"] === "string" ? { since: options["since"] } : {}),
        ...(typeof options["until"] === "string" ? { until: options["until"] } : {}),
        ...(typeof options["target"] === "string" ? { target: options["target"] } : {}),
        ...(typeof options["editorial"] === "string" ? { editorial: options["editorial"] } : {}),
        ...(options["execute"] === true ? { execute: true } : {}),
        ...(typeof options["requestId"] === "string" ? { requestId: options["requestId"] } : {}),
        ...(options["dryRun"] === true ? { dryRun: true } : {}),
        ...(options["yes"] === true ? { yes: true } : {}),
      };

      state.exit = await runFetch(ctx, fetchOptions);
    });

  registerDaemonCommands(program, ensureContext, state);
}

function collectTo(value: string, previous: readonly string[]): readonly string[] {
  return [...previous, value];
}

function isCommanderHelp(error: unknown): boolean {
  return (
    error instanceof CommanderError &&
    (error.code === "commander.helpDisplayed" || error.code === "commander.help")
  );
}

/**
 * Run one invocation and return its exit code. This never throws: every failure
 * becomes a stable code, a static message on stderr, and an exit family.
 */
export async function run(
  argv: readonly string[],
  io: CliIo,
  overrides: LocalRuntimeOverrides = {},
  serverOverrides: ServerOverrides = {},
): Promise<number> {
  let globals: Globals;

  try {
    globals = scanGlobals(argv);
  } catch (error) {
    const operation = detectOperation(argv);
    const serverCommand = operation === "server";
    return reportFailure(
      io,
      serverCommand && argv.includes("--json"),
      operation,
      argv,
      error,
    );
  }

  const operation = detectOperation(globals.rest);
  const program = buildProgram(io);
  const state = { exit: EXIT_CODE.SUCCESS as number };
  let context: CommandContext | undefined;

  /**
   * Attaching the commands must happen before help is rendered, so `--help`
   * lists the real surface. Reading the configuration stays lazy: help, version
   * and a bare invocation must work on a machine that never configured Syndroo
   * and must create nothing.
   */
  async function ensureContext(): Promise<CommandContext> {
    if (context === undefined) {
      const config = await loadConfig(resolveConfigPath(io.env, globals.configPath), io.env);
      const color =
        !globals.noColor &&
        (io.env["NO_COLOR"] ?? "") === "" &&
        io.stdoutIsTty;

      context = createCommandContext({
        io,
        json: globals.json,
        verbose: globals.verbose,
        color,
        config,
        overrides,
      });
    }

    return context;
  }

  attachCommands(program, ensureContext, state);
  registerServerCommands(
    program,
    io,
    {
      json: globals.json,
      verbose: globals.verbose,
      ...(globals.configPath === undefined
        ? {}
        : { configPath: globals.configPath }),
    },
    state,
    serverOverrides,
  );

  if (globals.version) {
    io.stdout.write(`${cliVersion()} (node ${process.versions.node})\n`);

    return EXIT_CODE.SUCCESS;
  }

  if (globals.help) {
    try {
      resolveHelpCommand(program, globals.rest).outputHelp();
      return EXIT_CODE.SUCCESS;
    } catch (error) {
      return reportFailure(io, globals.json, operation, globals.rest, error);
    }
  }

  // A bare invocation answers from the help text and touches nothing.
  if (globals.rest.length === 0) {
    program.outputHelp();

    return EXIT_CODE.SUCCESS;
  }

  try {
    await program.parseAsync([...globals.rest], { from: "user" });
  } catch (error) {
    if (isCommanderHelp(error)) {
      return EXIT_CODE.SUCCESS;
    }

    // Commander raises `CommanderError` for its own refusals (an unknown
    // command or option, excess arguments). Those are reporting-free usage
    // errors. Anything else came out of a command body and already carries its
    // own stable code, so it must not be flattened into `USAGE`.
    return error instanceof CommanderError
      ? reportFailure(io, globals.json, operation, globals.rest, usageError("USAGE"))
      : reportFailure(io, globals.json, operation, globals.rest, error);
  }

  return state.exit;
}

export { CliError };
