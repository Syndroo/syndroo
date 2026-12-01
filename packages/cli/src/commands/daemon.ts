import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { Command } from "commander";

import {
  DraftError,
  installDaemon,
  readDaemonStatus,
  runDaemon,
  uninstallDaemon,
  type DaemonPublish,
  type LaunchctlRunner,
} from "@syndroo/drafts";

import { CliError } from "../cli-error.js";
import { EXIT_CODE } from "../exit-codes.js";
import { callContext, usageError, type CommandContext } from "./context.js";

/**
 * `syndroo daemon` — the local Draft daemon's management surface.
 *
 * This module is registration and assembly only, following the server
 * command family's split: the engine (scan loop, digest gate, missed rule,
 * single-instance lock, launchd rendering) lives with the Draft layer in
 * `@syndroo/drafts`; what is composed here is the one host piece the layer
 * cannot own — a publish function built from the local runtime. It performs
 * an in-process prepare and immediately executes the intent that same
 * process just froze (the `publish --yes` model): the approval token is
 * born and spent inside this composition and never reaches the daemon, its
 * state file or its log.
 */

function mapDaemonError(error: unknown): unknown {
  if (error instanceof DraftError) {
    switch (error.code) {
      case "daemon_already_running":
        return new CliError(error.code, {
          code: "DAEMON_ALREADY_RUNNING",
          exitCode: EXIT_CODE.USAGE,
        });
      case "daemon_lock_unreadable":
        return new CliError(error.code, {
          code: "DAEMON_LOCK_UNREADABLE",
          exitCode: EXIT_CODE.FAILURE,
        });
      case "daemon_drafts_unreadable":
        return new CliError(error.code, {
          code: "DAEMON_DRAFTS_UNREADABLE",
          exitCode: EXIT_CODE.FAILURE,
        });
      case "daemon_install_invalid":
        return new CliError(error.code, {
          code: "DAEMON_INSTALL_INVALID",
          exitCode: EXIT_CODE.USAGE,
        });
    }
  }
  return error;
}

async function guarded<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw mapDaemonError(error);
  }
}

function resolveDraftsDir(ctx: CommandContext, options: Record<string, unknown>): string {
  const raw = options["drafts"];
  if (typeof raw !== "string" || raw.length === 0) {
    throw usageError("USAGE");
  }
  return path.resolve(ctx.io.cwd, raw);
}

/** The publish function the daemon fires with: prepare, then execute the same intent. */
function composeDaemonPublish(ctx: CommandContext): DaemonPublish {
  const runtime = ctx.runtime();
  return async (document, idempotencyKey) => {
    const prepared = await runtime.core.publish(
      { type: "prepare", content: document.content, targets: document.targets },
      callContext(ctx.io, idempotencyKey),
    );
    if (prepared.status !== "confirmation_required") {
      return { operationId: prepared.operationId, status: prepared.status };
    }
    const executed = await runtime.core.publish(
      { type: "execute", approvalToken: prepared.approvalToken },
      callContext(ctx.io),
    );
    return { operationId: executed.operationId, status: executed.status };
  };
}

/**
 * The installed CLI entry the plist must name, resolved the way the runtime
 * composition resolves the package root: walk up from this module to the
 * `@syndroo/cli` manifest, then take its `dist/bin.js`. In the published
 * bundle this module is inlined into `dist/`, so the walk ends at the same
 * package root an installed operator has.
 */
function cliBinPath(): string {
  const origin = path.dirname(fileURLToPath(import.meta.url));
  let directory = origin;
  for (;;) {
    const manifest = path.join(directory, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
        if (parsed.name === "@syndroo/cli") {
          return path.join(directory, "dist", "bin.js");
        }
      } catch {
        // An unreadable manifest is not this package; keep walking.
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  throw new CliError("DAEMON_INSTALL_INVALID", {
    code: "DAEMON_INSTALL_INVALID",
    exitCode: EXIT_CODE.USAGE,
  });
}

/** launchctl through the real binary; the engine only invokes it on macOS. */
const launchctl: LaunchctlRunner = async (args) => {
  await new Promise<void>((resolve, reject) => {
    execFile("launchctl", [...args], (error) => {
      if (error === null) {
        resolve();
        return;
      }
      reject(
        new CliError("DAEMON_LAUNCHCTL_FAILED", {
          code: "DAEMON_LAUNCHCTL_FAILED",
          exitCode: EXIT_CODE.FAILURE,
        }),
      );
    });
  });
};

export function registerDaemonCommands(
  program: Command,
  ensureContext: () => Promise<CommandContext>,
  state: { exit: number },
): void {
  const daemon = program
    .command("daemon")
    .description("Operate the local Draft daemon: run it, install it under launchd, inspect it.")
    .action(() => {
      throw usageError("USAGE");
    });

  daemon
    .command("run")
    .description(
      "Run the daemon in the foreground: scan the draft folder every minute and publish due Drafts.",
    )
    .option("--drafts <dir>", "draft folder to serve")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const draftsDir = resolveDraftsDir(ctx, options);
      const totals = { scans: 0, published: 0, changed: 0, missed: 0, failed: 0, errors: 0 };

      await guarded(() =>
        runDaemon({
          draftsDir,
          publish: composeDaemonPublish(ctx),
          signal: ctx.io.signal,
          onScan: (report) => {
            totals.scans += 1;
            for (const entry of report.entries) {
              totals[entry.action === "error" ? "errors" : entry.action] += 1;
              if (!ctx.json) {
                const parts = [`daemon: ${path.basename(entry.file)} ${entry.action}`];
                if (entry.operationId !== undefined) parts.push(`operation ${entry.operationId}`);
                if (entry.reason !== undefined) parts.push(`reason ${entry.reason}`);
                ctx.io.stdout.write(`${parts.join(" ")}\n`);
              }
            }
          },
        }),
      );

      const result = { draftsDir, ...totals };
      ctx.report("daemon", result, [
        `Daemon stopped: ${totals.scans} scan(s), ${totals.published} published, ` +
          `${totals.changed} changed, ${totals.missed} missed, ${totals.failed} failed, ` +
          `${totals.errors} error(s).`,
      ]);
      state.exit = EXIT_CODE.SUCCESS;
    });

  daemon
    .command("install")
    .description("Install the daemon as a launchd agent (macOS) so it starts at login.")
    .option("--drafts <dir>", "draft folder the installed daemon will serve")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const draftsDir = resolveDraftsDir(ctx, options);
      const result = await guarded(() =>
        installDaemon({
          homeDir: ctx.io.env["HOME"] ?? "",
          draftsDir,
          nodePath: process.execPath,
          binPath: cliBinPath(),
          ...(ctx.config.exists ? { configPath: ctx.config.configFile } : {}),
          launchctl,
        }),
      );
      ctx.report(
        "daemon",
        { draftsDir, plistPath: result.plistPath, launchctl: result.launchctl },
        [
          `Daemon agent installed: ${result.plistPath}`,
          result.launchctl.ran
            ? "launchctl load: done"
            : "launchctl load: not run (the agent loads on macOS only)",
        ],
      );
      state.exit = EXIT_CODE.SUCCESS;
    });

  daemon
    .command("uninstall")
    .description("Unload and remove the daemon's launchd agent.")
    .action(async () => {
      const ctx = await ensureContext();
      const result = await guarded(() =>
        uninstallDaemon({ homeDir: ctx.io.env["HOME"] ?? "", launchctl }),
      );
      ctx.report(
        "daemon",
        { plistPath: result.plistPath, removed: result.removed },
        [
          result.removed
            ? `Daemon agent uninstalled: ${result.plistPath}`
            : "Daemon agent is not installed: nothing to remove.",
        ],
      );
      state.exit = EXIT_CODE.SUCCESS;
    });

  daemon
    .command("status")
    .description("Report whether the daemon runs, from its own state file.")
    .option("--drafts <dir>", "draft folder to inspect")
    .action(async (options: Record<string, unknown>) => {
      const ctx = await ensureContext();
      const draftsDir = resolveDraftsDir(ctx, options);
      const status = await guarded(() => readDaemonStatus(draftsDir));
      const result = { draftsDir, ...status };
      ctx.report("daemon", result, [
        status.running ? `Daemon: running (pid ${status.pid ?? "unknown"})` : "Daemon: not running",
        `Drafts: ${draftsDir}`,
        `Last scan: ${status.lastScanAt ?? "never"}`,
        `Pending: ${status.pendingCount} · Missed: ${status.missedCount}`,
      ]);
      state.exit = EXIT_CODE.SUCCESS;
    });
}
