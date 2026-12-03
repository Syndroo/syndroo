import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DAEMON_MISSED_GRACE_MS,
  DAEMON_SCAN_INTERVAL_MS,
  daemonPlistPath,
  draftStatus,
  installDaemon,
  parseDraftFile,
  readDaemonStatus,
  renderDaemonPlist,
  renderDraftFile,
  runDaemon,
  scanDraftsOnce,
  scheduleDraft,
  uninstallDaemon,
  type DaemonPublish,
} from "../src/index.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/** A fixed scan instant: 2026-11-30T12:00:00Z. */
const NOW = new Date("2026-11-30T12:00:00.000Z");

function iso(date: Date): string {
  return date.toISOString();
}

async function writeScheduled(
  dir: string,
  name: string,
  scheduledAt: string,
  body = "Hello from the daemon.",
): Promise<string> {
  const file = path.join(dir, name);
  const draft = scheduleDraft(
    parseDraftFile(
      `---\nid: ${name.replace(/\.md$/, "")}\ntargets:\n  - provider: fake\nstatus: draft\n---\n\n${body}\n`,
    ),
    scheduledAt,
  );
  await fs.writeFile(file, renderDraftFile(draft), "utf8");
  return file;
}

async function statusOf(file: string): Promise<string> {
  return draftStatus(parseDraftFile(await fs.readFile(file, "utf8")));
}

function recordingPublish(calls: { count: number; keys: string[] }): DaemonPublish {
  return async (_document, key) => {
    calls.count += 1;
    calls.keys.push(key);
    return { operationId: "op-123", status: "succeeded" };
  };
}

const neverPublish: DaemonPublish = async () => {
  throw new Error("publish must not be called");
};

describe("daemon scan classification", () => {
  it("fires a Draft due within the grace window and writes back published + operation id", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const file = await writeScheduled(dir, "due.md", iso(new Date(NOW.getTime() - 30_000)));
    const calls = { count: 0, keys: [] as string[] };

    const report = await scanDraftsOnce({ draftsDir: dir, publish: recordingPublish(calls), now: NOW });

    expect(calls.count).toBe(1);
    expect(calls.keys).toEqual([expect.stringContaining("daemon:due:")]);
    expect(report.entries).toEqual([
      { file, id: "due", action: "published", operationId: "op-123" },
    ]);
    expect(report.pendingCount).toBe(0);
    const text = await fs.readFile(file, "utf8");
    expect(parseDraftFile(text).frontmatter).toBeDefined();
    expect(await statusOf(file)).toBe("published");
    expect(text).toContain("operation_id: op-123");
  });

  it("normalizes the key's scheduled instant: a +09:00 offset and the Z form of one instant give one Core-legal key", async () => {
    // 2026-11-30T11:59:30Z is NOW - 30 s: due, inside the grace window.
    // The second form is the same instant as a JST operator's file carries
    // it; before the normalization its `+` fell outside Core's idempotency
    // key alphabet and the publish was refused as INVALID_INPUT.
    const forms = ["2026-11-30T11:59:30.000Z", "2026-11-30T20:59:30+09:00"];
    const keys: string[] = [];
    for (const scheduledAt of forms) {
      const dir = await tempDir("syndroo-daemon-");
      const file = await writeScheduled(dir, "tz.md", scheduledAt);
      const calls = { count: 0, keys: [] as string[] };
      const report = await scanDraftsOnce({ draftsDir: dir, publish: recordingPublish(calls), now: NOW });
      expect(report.entries.find((entry) => entry.file === file)?.action).toBe("published");
      expect(calls.count).toBe(1);
      keys.push(calls.keys[0] ?? "");
    }
    expect(keys[0]).toBe("daemon:tz:2026-11-30T11:59:30.000Z");
    expect(keys[1]).toBe(keys[0]);
    // The alphabet Core's requestIdentity admits, at most 128 characters.
    expect(keys[0]).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(keys[0]).not.toContain("+");
  });

  it("treats the grace boundary exactly: at the window it fires, past it the Draft is missed", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const atBoundary = await writeScheduled(
      dir,
      "boundary.md",
      iso(new Date(NOW.getTime() - DAEMON_MISSED_GRACE_MS)),
    );
    const pastBoundary = await writeScheduled(
      dir,
      "past.md",
      iso(new Date(NOW.getTime() - DAEMON_MISSED_GRACE_MS - 1)),
    );
    const calls = { count: 0, keys: [] as string[] };

    const report = await scanDraftsOnce({ draftsDir: dir, publish: recordingPublish(calls), now: NOW });

    expect(calls.count).toBe(1);
    expect(report.entries.find((entry) => entry.file === atBoundary)?.action).toBe("published");
    expect(report.entries.find((entry) => entry.file === pastBoundary)?.action).toBe("missed");
    expect(await statusOf(pastBoundary)).toBe("missed");
    expect(report.missedCount).toBe(1);
  });

  it("marks a long-overdue Draft missed at scan time and never publishes it", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const file = await writeScheduled(dir, "old.md", "2026-11-29T12:00:00.000Z");

    const report = await scanDraftsOnce({ draftsDir: dir, publish: neverPublish, now: NOW });

    expect(report.entries).toEqual([{ file, id: "old", action: "missed" }]);
    expect(await statusOf(file)).toBe("missed");
  });

  it("leaves a future Draft scheduled and pending", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const file = await writeScheduled(dir, "future.md", iso(new Date(NOW.getTime() + 3_600_000)));

    const report = await scanDraftsOnce({ draftsDir: dir, publish: neverPublish, now: NOW });

    expect(report.entries).toEqual([]);
    expect(report.pendingCount).toBe(1);
    expect(await statusOf(file)).toBe("scheduled");
  });

  it("refuses to send a Draft edited after scheduling: changed, zero publishes", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const file = await writeScheduled(dir, "edited.md", iso(new Date(NOW.getTime() - 10_000)));
    const text = await fs.readFile(file, "utf8");
    await fs.writeFile(file, text.replace("Hello", "Jello"), "utf8");
    const calls = { count: 0, keys: [] as string[] };

    const report = await scanDraftsOnce({ draftsDir: dir, publish: recordingPublish(calls), now: NOW });

    expect(calls.count).toBe(0);
    expect(report.entries).toEqual([
      { file, id: "edited", action: "changed", reason: "content_digest_mismatch" },
    ]);
    expect(await statusOf(file)).toBe("changed");
  });

  it("marks a failed delivery failed with the execution status as reason, and keeps scanning", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const bad = await writeScheduled(dir, "bad.md", iso(new Date(NOW.getTime() - 10_000)));
    const good = await writeScheduled(dir, "good.md", iso(new Date(NOW.getTime() - 10_000)));
    // Files scan in name order, so the first call is bad.md: it fails, and
    // the scan must still deliver good.md afterwards.
    let calls = 0;
    const ordered: DaemonPublish = async () => {
      calls += 1;
      return calls === 1
        ? { operationId: "op-bad", status: "failed" }
        : { operationId: "op-good", status: "succeeded" };
    };

    const report = await scanDraftsOnce({ draftsDir: dir, publish: ordered, now: NOW });

    expect(report.entries.find((entry) => entry.file === bad)).toEqual({
      file: bad,
      id: "bad",
      action: "failed",
      reason: "execution_failed",
    });
    expect(report.entries.find((entry) => entry.file === good)?.action).toBe("published");
    expect(await statusOf(bad)).toBe("failed");
    expect(await statusOf(good)).toBe("published");
  });

  it("records a throwing publish as failed with the error's stable code, never its message", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const file = await writeScheduled(dir, "boom.md", iso(new Date(NOW.getTime() - 10_000)));
    const publish: DaemonPublish = async () => {
      const error = new Error("provider said no with a secret inside") as Error & { code: string };
      error.code = "PROVIDER_UNAVAILABLE";
      throw error;
    };

    const report = await scanDraftsOnce({ draftsDir: dir, publish, now: NOW });

    expect(report.entries).toEqual([
      { file, id: "boom", action: "failed", reason: "PROVIDER_UNAVAILABLE" },
    ]);
    const log = await fs.readFile(path.join(dir, "daemon.log"), "utf8");
    expect(log).not.toContain("secret");
    expect(log).toContain("reason PROVIDER_UNAVAILABLE");
  });

  it("writes the state file and a scan log line per scan", async () => {
    const dir = await tempDir("syndroo-daemon-");
    await writeScheduled(dir, "due.md", iso(new Date(NOW.getTime() - 10_000)));
    const calls = { count: 0, keys: [] as string[] };

    await scanDraftsOnce({ draftsDir: dir, publish: recordingPublish(calls), now: NOW });

    const state = JSON.parse(await fs.readFile(path.join(dir, "daemon-state.json"), "utf8")) as {
      lastScanAt: string;
      pendingCount: number;
    };
    expect(state.lastScanAt).toBe(NOW.toISOString());
    expect(state.pendingCount).toBe(0);
    const log = await fs.readFile(path.join(dir, "daemon.log"), "utf8");
    expect(log).toContain("draft due.md published operation op-123");
    expect(log).toContain("scan complete:");
  });
});

describe("daemon single instance", () => {
  it("refuses a second run while a live daemon holds the lock", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const controller = new AbortController();
    const calls = { count: 0, keys: [] as string[] };
    const running = runDaemon({
      draftsDir: dir,
      publish: recordingPublish(calls),
      signal: controller.signal,
      scanIntervalMs: 10,
      now: () => NOW,
    });
    // Let the first daemon take the lock and finish its first scan.
    await new Promise((resolve) => setTimeout(resolve, 50));

    await expect(
      runDaemon({ draftsDir: dir, publish: neverPublish, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ code: "daemon_already_running" });

    controller.abort();
    await running;
    // The lock is released on exit: status reports not running.
    const status = await readDaemonStatus(dir);
    expect(status.running).toBe(false);
  });

  it("takes over a stale lock whose owner is dead", async () => {
    const dir = await tempDir("syndroo-daemon-");
    await fs.writeFile(
      path.join(dir, "daemon.lock"),
      `${JSON.stringify({ pid: 999_999_999, startedAt: "2026-11-29T00:00:00.000Z" })}\n`,
      "utf8",
    );
    const controller = new AbortController();
    const running = runDaemon({
      draftsDir: dir,
      publish: neverPublish,
      signal: controller.signal,
      scanIntervalMs: 10,
      now: () => NOW,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = await readDaemonStatus(dir);
    expect(status.running).toBe(true);
    expect(status.pid).toBe(process.pid);
    controller.abort();
    await running;
  });

  it("refuses a lock whose owner record is unreadable (fail-closed)", async () => {
    const dir = await tempDir("syndroo-daemon-");
    await fs.writeFile(path.join(dir, "daemon.lock"), "not json\n", "utf8");
    await expect(
      runDaemon({ draftsDir: dir, publish: neverPublish }),
    ).rejects.toMatchObject({ code: "daemon_lock_unreadable" });
    // The unreadable lock is left in place, never deleted.
    expect(await fs.readFile(path.join(dir, "daemon.lock"), "utf8")).toBe("not json\n");
  });

  it("status reports a never-run folder as not running without throwing", async () => {
    const dir = await tempDir("syndroo-daemon-");
    const status = await readDaemonStatus(dir);
    expect(status).toEqual({ running: false, pendingCount: 0, missedCount: 0 });
  });
});

describe("launchd plist", () => {
  it("renders absolute paths, RunAtLoad, KeepAlive and the log paths", () => {
    const plist = renderDaemonPlist({
      nodePath: "/opt/homebrew/bin/node",
      binPath: "/Users/op/.npm/lib/node_modules/@syndroo/cli/dist/bin.js",
      draftsDir: "/Users/op/drafts",
    });
    expect(plist).toContain("<string>com.syndroo.daemon</string>");
    expect(plist).toContain("<string>/opt/homebrew/bin/node</string>");
    expect(plist).toContain(
      "<string>/Users/op/.npm/lib/node_modules/@syndroo/cli/dist/bin.js</string>",
    );
    expect(plist).toContain("<string>daemon</string>");
    expect(plist).toContain("<string>run</string>");
    expect(plist).toContain("<string>--drafts</string>");
    expect(plist).toContain("<string>/Users/op/drafts</string>");
    expect(plist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(plist).toContain("<key>KeepAlive</key>\n  <true/>");
    expect(plist).toContain("<key>StandardOutPath</key>");
    expect(plist).toContain("<string>/Users/op/drafts/daemon.log</string>");
    expect(plist).toContain("<key>WorkingDirectory</key>");
    // No relative program path anywhere in the arguments.
    expect(plist).not.toContain("<string>node</string>");
  });

  it("install writes the plist under a temporary HOME and does not call launchctl off macOS", async () => {
    const home = await tempDir("syndroo-home-");
    const dir = await tempDir("syndroo-daemon-");
    const binDir = await tempDir("syndroo-bin-");
    const nodePath = path.join(binDir, "node");
    const binPath = path.join(binDir, "bin.js");
    await fs.writeFile(nodePath, "#!/bin/sh\n", "utf8");
    await fs.writeFile(binPath, "// cli\n", "utf8");
    let launchctlCalls = 0;

    const result = await installDaemon({
      homeDir: home,
      draftsDir: dir,
      nodePath,
      binPath,
      platform: "linux",
      nodeVersion: "v24.19.0",
      launchctl: async () => {
        launchctlCalls += 1;
      },
    });

    expect(result.plistPath).toBe(daemonPlistPath(home));
    expect(result.launchctl).toEqual({ args: ["load", result.plistPath], ran: false });
    expect(launchctlCalls).toBe(0);
    const plist = await fs.readFile(result.plistPath, "utf8");
    expect(plist).toContain(nodePath);
    expect(plist).toContain(binPath);

    const removed = await uninstallDaemon({
      homeDir: home,
      platform: "linux",
      launchctl: async () => {
        launchctlCalls += 1;
      },
    });
    expect(removed).toEqual({
      plistPath: result.plistPath,
      removed: true,
      launchctl: { args: ["unload", result.plistPath], ran: false },
    });
    expect(launchctlCalls).toBe(0);
    await expect(fs.stat(result.plistPath)).rejects.toMatchObject({ code: "ENOENT" });

    const again = await uninstallDaemon({ homeDir: home, platform: "linux" });
    expect(again.removed).toBe(false);
  });

  it("install on macOS runs launchctl load through the supplied runner", async () => {
    const home = await tempDir("syndroo-home-");
    const dir = await tempDir("syndroo-daemon-");
    const binDir = await tempDir("syndroo-bin-");
    const nodePath = path.join(binDir, "node");
    const binPath = path.join(binDir, "bin.js");
    await fs.writeFile(nodePath, "x", "utf8");
    await fs.writeFile(binPath, "x", "utf8");
    const calls: string[][] = [];

    const result = await installDaemon({
      homeDir: home,
      draftsDir: dir,
      nodePath,
      binPath,
      platform: "darwin",
      nodeVersion: "v24.20.0",
      launchctl: async (args) => {
        calls.push([...args]);
      },
    });

    expect(result.launchctl.ran).toBe(true);
    expect(calls).toEqual([["load", result.plistPath]]);
  });

  it("install refuses a relative path and an old Node", async () => {
    const home = await tempDir("syndroo-home-");
    const dir = await tempDir("syndroo-daemon-");
    await expect(
      installDaemon({
        homeDir: home,
        draftsDir: dir,
        nodePath: "node",
        binPath: "/abs/bin.js",
        platform: "linux",
      }),
    ).rejects.toMatchObject({ code: "daemon_install_invalid" });

    const binDir = await tempDir("syndroo-bin-");
    const nodePath = path.join(binDir, "node");
    const binPath = path.join(binDir, "bin.js");
    await fs.writeFile(nodePath, "x", "utf8");
    await fs.writeFile(binPath, "x", "utf8");
    await expect(
      installDaemon({
        homeDir: home,
        draftsDir: dir,
        nodePath,
        binPath,
        platform: "linux",
        nodeVersion: "v22.0.0",
      }),
    ).rejects.toMatchObject({ code: "daemon_install_invalid" });
  });
});

describe("daemon timing constants", () => {
  it("pins the cadence and the grace window as named constants", () => {
    expect(DAEMON_SCAN_INTERVAL_MS).toBe(60_000);
    expect(DAEMON_MISSED_GRACE_MS).toBe(120_000);
  });
});
