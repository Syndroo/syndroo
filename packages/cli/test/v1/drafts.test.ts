import { promises as fs } from "node:fs";
import path from "node:path";

import type { CallContext } from "@syndroo/core";
import type { ProviderTransport } from "@syndroo/provider-sdk";
import { afterEach, describe, expect, it } from "vitest";

import {
  compileDraft,
  draftStatus,
  markChanged,
  parseDraftFile,
  readDraftFile,
  renderDraftFile,
  scheduleDraft,
  verifyDraftDigest,
  writeDraftFile,
} from "@syndroo/drafts";

import { FAKE_SECRET_CANARY } from "../../../../tests/fixtures/providers/fake.js";
import { createLocalRuntime, loadConfig, resolveConfigPath } from "../../src/index.js";
import { LOCAL_PRINCIPAL_ID } from "../../src/runtime/local/composition.js";
import { sandbox, type Sandbox } from "./support/harness.js";
import { fakeRegistry } from "./support/registry.js";

/**
 * The W0-2 dry-run chain, end to end.
 *
 * A Draft file is written into a folder, scheduled (its content digest is
 * captured into the frontmatter), compiled to a PostDocument and frozen
 * through the real `createLocalRuntime` Core against the deterministic fake
 * provider. Prepare is as far as the chain goes: nothing executes, the
 * counting transport proves no request was made, and a one-character edit
 * afterwards flips the digest verdict to `changed`.
 */

const boxes: Sandbox[] = [];

afterEach(async () => {
  await Promise.all(boxes.splice(0).map((created) => created.cleanup()));
});

const DRAFT_TEXT = `---
id: dry-run-hello
targets:
  - provider: fake
status: draft
---

Hello from the dry run.
`;

describe("draft layer dry run through a local runtime", () => {
  it("schedule -> compile -> prepare, then a one-character edit reads as changed", async () => {
    const space = await sandbox("syndroo-cli-drafts-");
    boxes.push(space);

    let sent = 0;
    const transport: ProviderTransport = {
      async request() {
        sent += 1;
        return { type: "response", status: 200, headers: {}, body: "{}" };
      },
    };

    const selection = resolveConfigPath(space.env, undefined);
    const config = await loadConfig(selection, space.env);
    const runtime = createLocalRuntime(config, { providers: fakeRegistry(), transport });

    const ctx: CallContext = {
      principalId: LOCAL_PRINCIPAL_ID,
      signal: new AbortController().signal,
      idempotencyKey: "drafts-dry-run",
    };

    // Connect the fake provider through Core, the way a host shell would.
    const started = await runtime.core.connect({ type: "start", provider: "fake" }, ctx);
    expect(started.status).toBe("action_required");
    if (started.status !== "action_required") {
      throw new Error("unreachable");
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

    // Write the Draft, schedule it, and confirm the digest landed in the file.
    const draftsDirectory = path.join(space.root, "drafts");
    await fs.mkdir(draftsDirectory, { recursive: true });
    const file = path.join(draftsDirectory, "hello.md");
    await fs.writeFile(file, DRAFT_TEXT, "utf8");

    const scheduled = scheduleDraft(await readDraftFile(file), "2026-11-30T09:00:00+09:00");
    await writeDraftFile(file, scheduled);

    const scheduledText = await fs.readFile(file, "utf8");
    expect(scheduledText).toContain("status: scheduled");
    expect(scheduledText).toContain("scheduled_at: 2026-11-30T09:00:00+09:00");
    expect(scheduledText).toMatch(/content_digest: [0-9a-f]{64}/);

    const reread = await readDraftFile(file);
    expect(verifyDraftDigest(reread)).toBe("match");

    // Compile and freeze a prepare. This is the end of the chain: no execute.
    const document = compileDraft(reread);
    expect(document).toEqual({
      content: { text: "Hello from the dry run." },
      targets: [{ provider: "fake" }],
    });

    const prepared = await runtime.core.publish(
      { type: "prepare", content: document.content, targets: document.targets },
      ctx,
    );
    expect(prepared.status).toBe("confirmation_required");
    if (prepared.status !== "confirmation_required") {
      throw new Error("unreachable");
    }
    expect(prepared.operationId).toBeTypeOf("string");
    expect(prepared.preview).toHaveLength(1);
    expect(prepared.preview[0]?.preview.fields).toContainEqual({
      name: "text",
      value: "Hello from the dry run.",
    });
    expect(sent).toBe(0);

    // One character edited after scheduling: the digest verdict flips and
    // the status machine records the Draft as changed.
    const editedText = (await fs.readFile(file, "utf8")).replace("Hello", "Jello");
    await fs.writeFile(file, editedText, "utf8");
    const edited = await readDraftFile(file);
    expect(verifyDraftDigest(edited)).toBe("changed");

    await writeDraftFile(file, markChanged(edited));
    const changed = parseDraftFile(await fs.readFile(file, "utf8"));
    expect(draftStatus(changed)).toBe("changed");
    expect(renderDraftFile(changed)).toContain("Jello from the dry run.");
  });
});
