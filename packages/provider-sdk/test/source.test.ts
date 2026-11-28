/**
 * Guards for the `./source` subpath.
 *
 * The source contract is types only: importing it must produce no runtime
 * values, and the production root export must not grow a source surface,
 * mirroring the rule `contract.test.ts` enforces for `./testing`.
 */

import { describe, expect, it } from "vitest";

import * as root from "../src/index.js";
import * as source from "../src/source.js";
import type { SourceFetchInput, SourceManifest, SourcePlugin } from "../src/source.js";

describe("source subpath", () => {
  it("is inert on import: the module carries no runtime values", () => {
    expect(Object.keys(source)).toEqual([]);
  });

  it("is not re-exported from the production root", () => {
    expect(Object.keys(root).some((key) => key.toLowerCase().includes("source"))).toBe(false);
  });

  it("admits a minimal types-only plugin shape", () => {
    const manifest: SourceManifest = {
      id: "fixture-source",
      name: "Fixture Source",
      version: "0.0.0",
      apiVersion: 1,
      egress: { fixedOrigins: [] },
      schemas: { connectOptions: { type: "object" } },
    };
    const plugin: SourcePlugin = {
      manifest,
      connect: {
        verify: async () => ({
          account: { provider: "fixture-source", accountId: "1", origin: "https://example.test" },
          evidence: [],
        }),
      },
      fetch: async () => ({ posts: [] }),
    };
    expect(plugin.manifest.egress.fixedOrigins).toEqual([]);
  });

  it("carries an optional sourceConfig through fetch, and admits its absence", async () => {
    const account = { provider: "fixture-source", accountId: "1", origin: "https://example.test" };
    const seen: (SourceFetchInput["sourceConfig"] | undefined)[] = [];
    const plugin: SourcePlugin = {
      manifest: {
        id: "fixture-source",
        name: "Fixture Source",
        version: "0.0.0",
        apiVersion: 1,
        egress: { fixedOrigins: [] },
        schemas: { connectOptions: { type: "object" } },
      },
      connect: {
        verify: async () => ({ account, evidence: [] }),
      },
      fetch: async (input) => {
        seen.push(input.sourceConfig);
        return { posts: [] };
      },
    };
    const context = { now: "2026-11-28T00:00:00.000Z", signal: new AbortController().signal };
    const base = { since: "2026-11-01T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z", account };
    await plugin.fetch({ ...base, sourceConfig: { archive: { account: "…", tweetsParts: ["…"] } } }, context);
    await plugin.fetch(base, context);
    expect(seen).toEqual([{ archive: { account: "…", tweetsParts: ["…"] } }, undefined]);
  });
});
