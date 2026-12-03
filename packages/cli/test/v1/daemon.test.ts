import { promises as fs } from "node:fs";
import { existsSync } from "node:fs";
import path from "node:path";

import type { ProviderTransport } from "@syndroo/provider-sdk";
import { afterEach, describe, expect, it } from "vitest";

import {
  draftStatus,
  parseDraftFile,
  renderDraftFile,
  scheduleDraft,
} from "@syndroo/drafts";

import { FAKE_SECRET_CANARY } from "../../../../tests/fixtures/providers/fake.js";
import { createLocalRuntime, loadConfig, resolveConfigPath } from "../../src/index.js";
import { LOCAL_PRINCIPAL_ID } from "../../src/runtime/local/composition.js";
import { parseEnvelope, runCli, sandbox, type Sandbox } from "./support/harness.js";
import { fakeRegistry } from "./support/registry.js";

/**
 * The W0-3 daemon, end to end against the fake provider.
 *
 * One scan of a real draft folder through the real CLI composition: a due
 * Draft is published (exactly one transport request, the operation id
 * written back), an edited Draft is marked `changed` unsent, and a Draft
 * whose instant passed while nothing ran is marked `missed` unsent. The
 * management commands (status / install / uninstall) are covered against a
 * temporary HOME; launchctl never runs off macOS.
 */

const boxes: Sandbox[] = [];

afterEach(async () => {
  await Promise.all(boxes.splice(0).map((created) => created.cleanup()));
});

function draftText(id: string, body: string): string {
  return `---\nid: ${id}\ntargets:\n  - provider: fake\nstatus: draft\n---\n\n${body}\n`;
}

async function writeScheduledDraft(
  dir: string,
  name: string,
  scheduledAt: string,
  body: string,
): Promise<string> {
  const file = path.join(dir, name);
  const scheduled = scheduleDraft(parseDraftFile(draftText(name.replace(/\.md$/, ""), body)), scheduledAt);
  await fs.writeFile(file, renderDraftFile(scheduled), "utf8");
  return file;
}

async function statusOf(file: string): Promise<string> {
  return draftStatus(parseDraftFile(await fs.readFile(file, "utf8")));
}

/** The same instant rendered with a +09:00 offset, as a JST operator's file carries it. */
function jstIso(date: Date): string {
  const shifted = new Date(date.getTime() + 9 * 3_600_000);
  return shifted.toISOString().replace(/Z$/, "+09:00");
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not met before the deadline");
}

describe("daemon run (fake provider, one scan)", () => {
  it("publishes the due Draft, marks the edited one changed and the overdue one missed", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);

    let sent = 0;
    const transport: ProviderTransport = {
      async request() {
        sent += 1;
        return { type: "response", status: 200, headers: {}, body: "{}" };
      },
    };
    const overrides = { providers: fakeRegistry(), transport };

    // Connect the fake provider into the sandbox state root first, through
    // the same composition the daemon will use.
    const config = await loadConfig(resolveConfigPath(box.env, undefined), box.env);
    const runtime = createLocalRuntime(config, overrides);
    const ctx = {
      principalId: LOCAL_PRINCIPAL_ID,
      signal: new AbortController().signal,
      idempotencyKey: "daemon-test-connect",
    };
    const started = await runtime.core.connect({ type: "start", provider: "fake" }, ctx);
    if (started.status !== "action_required") {
      throw new Error("fake connect did not ask for credentials");
    }
    const connected = await runtime.core.connect(
      {
        type: "resume",
        connectSessionId: started.connectSessionId,
        stepRevision: started.stepRevision,
        input: { type: "credentials", credentials: { canary: FAKE_SECRET_CANARY } },
      },
      ctx,
    );
    expect(connected.status).toBe("done");

    const draftsDir = path.join(box.root, "drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    const now = Date.now();
    const dueFile = await writeScheduledDraft(
      draftsDir,
      "due.md",
      new Date(now - 30_000).toISOString(),
      "Due and unchanged.",
    );
    const changedFile = await writeScheduledDraft(
      draftsDir,
      "changed.md",
      new Date(now - 30_000).toISOString(),
      "Edited after scheduling.",
    );
    const editedText = (await fs.readFile(changedFile, "utf8")).replace("Edited", "Edited!");
    await fs.writeFile(changedFile, editedText, "utf8");
    const missedFile = await writeScheduledDraft(
      draftsDir,
      "missed.md",
      new Date(now - 3_600_000).toISOString(),
      "Slept through.",
    );

    const controller = new AbortController();
    const running = runCli(["daemon", "run", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
      overrides,
      signal: controller.signal,
    });

    await waitFor(async () => (await statusOf(dueFile)) === "published");
    controller.abort();
    const result = await running;

    expect(result.exit).toBe(0);
    expect(result.stdout).toContain("Daemon stopped:");
    // Exactly one Draft of the three may have sent anything.
    expect(sent).toBe(1);

    const dueText = await fs.readFile(dueFile, "utf8");
    expect(dueText).toMatch(/operation_id: \S+/);
    expect(await statusOf(changedFile)).toBe("changed");
    expect(await statusOf(missedFile)).toBe("missed");

    const state = JSON.parse(
      await fs.readFile(path.join(draftsDir, "daemon-state.json"), "utf8"),
    ) as { pendingCount: number; missedCount: number };
    expect(state.pendingCount).toBe(0);
    expect(state.missedCount).toBe(1);
    // The lock is released when the daemon stops.
    expect(existsSync(path.join(draftsDir, "daemon.lock"))).toBe(false);
    const log = await fs.readFile(path.join(draftsDir, "daemon.log"), "utf8");
    expect(log).toContain("daemon started");
    expect(log).toContain("published");
    expect(log).not.toContain(FAKE_SECRET_CANARY);
  }, 60_000);

  it("publishes a due Draft whose scheduled_at carries a +09:00 offset", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);

    let sent = 0;
    const transport: ProviderTransport = {
      async request() {
        sent += 1;
        return { type: "response", status: 200, headers: {}, body: "{}" };
      },
    };
    const overrides = { providers: fakeRegistry(), transport };

    // Same connect preamble as the three-Draft scan above: the fake
    // provider must be connected before the daemon can publish for it.
    const config = await loadConfig(resolveConfigPath(box.env, undefined), box.env);
    const runtime = createLocalRuntime(config, overrides);
    const ctx = {
      principalId: LOCAL_PRINCIPAL_ID,
      signal: new AbortController().signal,
      idempotencyKey: "daemon-test-connect",
    };
    const started = await runtime.core.connect({ type: "start", provider: "fake" }, ctx);
    if (started.status !== "action_required") {
      throw new Error("fake connect did not ask for credentials");
    }
    const connected = await runtime.core.connect(
      {
        type: "resume",
        connectSessionId: started.connectSessionId,
        stepRevision: started.stepRevision,
        input: { type: "credentials", credentials: { canary: FAKE_SECRET_CANARY } },
      },
      ctx,
    );
    expect(connected.status).toBe("done");

    const draftsDir = path.join(box.root, "drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    // The Mac acceptance shape: the instant is 30 s past, but written with
    // a +09:00 offset instead of Z. The daemon's raw key carried that `+`
    // into Core, whose key alphabet refuses it as INVALID_INPUT.
    const dueFile = await writeScheduledDraft(
      draftsDir,
      "due-jst.md",
      jstIso(new Date(Date.now() - 30_000)),
      "Due, written with a +09:00 offset.",
    );

    const controller = new AbortController();
    const running = runCli(["daemon", "run", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
      overrides,
      signal: controller.signal,
    });

    await waitFor(async () => (await statusOf(dueFile)) === "published");
    controller.abort();
    const result = await running;

    expect(result.exit).toBe(0);
    expect(sent).toBe(1);
    const dueText = await fs.readFile(dueFile, "utf8");
    expect(dueText).toMatch(/operation_id: \S+/);
  }, 60_000);

  it("refuses to start when a live daemon holds the folder lock", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);
    const draftsDir = path.join(box.root, "drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    const lockPath = path.join(draftsDir, "daemon.lock");
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      "utf8",
    );

    const result = await runCli(["daemon", "run", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
    });

    expect(result.exit).toBe(2);
    expect(result.stderr).toContain("A daemon already runs for this draft folder.");
    // The refusal never touches the live holder's lock.
    expect(existsSync(lockPath)).toBe(true);
  });
});

describe("daemon management commands", () => {
  it("status reports a never-run folder as not running, in human and JSON modes", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);
    const draftsDir = path.join(box.root, "drafts");
    await fs.mkdir(draftsDir, { recursive: true });

    const human = await runCli(["daemon", "status", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
    });
    expect(human.exit).toBe(0);
    expect(human.stdout).toContain("Daemon: not running");
    expect(human.stdout).toContain("Pending: 0 · Missed: 0");

    const machine = await runCli(["--json", "daemon", "status", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
    });
    expect(machine.exit).toBe(0);
    const envelope = parseEnvelope(machine);
    expect(envelope["operation"]).toBe("daemon");
    expect(envelope["ok"]).toBe(true);
    expect((envelope["result"] as { running: boolean }).running).toBe(false);
  });

  it("install writes the plist under the sandbox HOME and uninstall removes it", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);
    const draftsDir = path.join(box.root, "drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    const plistPath = path.join(
      box.home,
      "Library",
      "LaunchAgents",
      "com.syndroo.daemon.plist",
    );

    const installed = await runCli(["daemon", "install", "--drafts", draftsDir], {
      env: box.env,
      cwd: box.root,
    });
    expect(installed.exit).toBe(0);
    expect(installed.stdout).toContain("Daemon agent installed:");
    expect(existsSync(plistPath)).toBe(true);
    const plist = await fs.readFile(plistPath, "utf8");
    expect(plist).toContain(`<string>${process.execPath}</string>`);
    expect(plist).toContain("dist/bin.js");
    expect(plist).toContain(`<string>${draftsDir}</string>`);
    expect(plist).toContain("<key>RunAtLoad</key>");

    const removed = await runCli(["daemon", "uninstall"], { env: box.env, cwd: box.root });
    expect(removed.exit).toBe(0);
    expect(removed.stdout).toContain("Daemon agent uninstalled:");
    expect(existsSync(plistPath)).toBe(false);

    const again = await runCli(["daemon", "uninstall"], { env: box.env, cwd: box.root });
    expect(again.exit).toBe(0);
    expect(again.stdout).toContain("not installed");
  });

  it("a bare `daemon` is a usage error", async () => {
    const box = await sandbox("syndroo-cli-daemon-");
    boxes.push(box);
    const result = await runCli(["daemon"], { env: box.env, cwd: box.root });
    expect(result.exit).toBe(2);
  });
});
