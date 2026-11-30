/**
 * Shared stage list and helpers for the architecture-v1 build and check graphs.
 *
 * `scripts/build-v1.ts` and `scripts/check-v1.ts` both import this module so the
 * two graphs can never disagree about build order or about which packages count
 * as architecture v1. Before this file existed the list was duplicated, which
 * made "build what we check" a convention rather than a fact.
 *
 * The order encodes real dependencies. A consumer that imports an official
 * provider (`@syndroo/sdk`, `@syndroo/cli`) cannot be built before that provider
 * package exists, so the five official providers come after Core and before
 * `sdk`/`cli`; `server` follows `cli` because the self-hosted composition reuses
 * the CLI's provider runtime, and `cloudflare` is last because it composes every
 * official provider and the Node server. `provider-sdk` is first because Core
 * and every provider implementation depends on its contract.
 *
 * `scripts/v1-stages.spec.ts` reads the workspace manifests and fails when this
 * list puts a package before anything it depends on, so the order stays a fact
 * rather than a convention.
 *
 * These scripts run through Node's type stripping, so the import specifier keeps
 * the `.ts` extension. `tsconfig.v1-tools.json` type-checks the same files with
 * `allowImportingTsExtensions`, and `tsconfig.scripts.json` enables
 * `rewriteRelativeImportExtensions` so an emitting build rewrites it.
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type V1Stage = {
  /** Directory under `packages/`. */
  dir: string;
  /** Workspace package name, exactly as declared in its manifest. */
  name: string;
  /** True for the private package that public artifacts bundle. */
  corePackage?: boolean;
  /** True when the published artifact must bundle private Core. */
  bundlesCore?: boolean;
  /**
   * True for a read-side Source package (the `@syndroo/provider-sdk/source`
   * contract), not a publish Provider. The build/check graphs build it like
   * any other stage, but it is never an official provider: the provider
   * catalog generator excludes it, and no publish registry may load it.
   */
  sourcePackage?: boolean;
  /**
   * True for a host-side package that dev-depends on private Core for its
   * protocol types only. Its built artifact contains no Core code (every
   * Core import is type-only and erased), so the bundle stage treatment the
   * check graph applies to Core dev-dependents does not apply: there is
   * nothing to inline.
   */
  coreTypesOnly?: boolean;
};

/** Root `engines.node` value required of every architecture-v1 package. */
export const MIN_NODE_ENGINE = ">=24.19.0";

/**
 * Build order for the architecture-v1 packages.
 *
 * `provider-sdk -> core -> five providers -> provider-x (source) ->
 * drafts (host-side) -> sdk/cli/server -> cloudflare`. Never reorder a
 * consumer before the official providers it imports. `provider-x` sits with
 * the provider packages because the CLI composes it, but it is a read-side
 * Source package (`sourcePackage`), not a sixth publish provider. `drafts`
 * is the host-side Draft layer: it follows the providers because its tests
 * pin the Bluesky limits against that package, and it precedes `cli`,
 * whose tests exercise it.
 */
export const STAGES: readonly V1Stage[] = [
  { dir: "provider-sdk", name: "@syndroo/provider-sdk" },
  { dir: "core", name: "@syndroo/core", corePackage: true },
  { dir: "provider-bluesky", name: "@syndroo/provider-bluesky" },
  { dir: "provider-threads", name: "@syndroo/provider-threads" },
  { dir: "provider-linkedin", name: "@syndroo/provider-linkedin" },
  { dir: "provider-mastodon", name: "@syndroo/provider-mastodon" },
  { dir: "provider-devto", name: "@syndroo/provider-devto" },
  { dir: "provider-x", name: "@syndroo/provider-x", sourcePackage: true },
  { dir: "drafts", name: "@syndroo/drafts", coreTypesOnly: true },
  { dir: "sdk", name: "@syndroo/sdk" },
  { dir: "cli", name: "@syndroo/cli", bundlesCore: true },
  { dir: "server", name: "@syndroo/server", bundlesCore: true },
  { dir: "cloudflare", name: "@syndroo/cloudflare", bundlesCore: true },
];

/**
 * The repository root: the nearest ancestor directory that owns both `packages/`
 * and a `package.json`.
 *
 * Resolved by walking up rather than a fixed `../../` climb so this module works
 * both from source (`node scripts/...ts`, the normal case) and from the compiled
 * `.build/scripts/...` tree that `tsconfig.scripts.json` emits - the fixed climb
 * would land on `.build` there. The starting point is the source-correct
 * `scripts/` root, so running from source finds the same directory as before.
 */
function repositoryRoot(start: string): string {
  let directory = start;
  for (;;) {
    if (existsSync(join(directory, "packages")) && existsSync(join(directory, "package.json"))) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return start;
    }
    directory = parent;
  }
}

/** Repository root, resolved from this file so both scripts agree. */
export const ROOT = repositoryRoot(resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."));

/** Recursively list `.ts` files under a directory, or `[]` if it is absent. */
export function listTypeScriptFiles(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const child = join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...listTypeScriptFiles(child));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      found.push(child);
    }
  }
  return found;
}

/** True when a stage already has sources to build or type-check. */
export function hasSources(stage: V1Stage): boolean {
  return listTypeScriptFiles(join(ROOT, "packages", stage.dir, "src")).length > 0;
}

/** `provider-sdk -> core -> ...`, for one-line run headers. */
export function buildOrderLabel(): string {
  return STAGES.map((stage) => stage.name.replace("@syndroo/", "")).join(" -> ");
}

/** One aligned status line: `3/11  @syndroo/core  ok  npm run build ...`. */
export function formatStageLine(
  index: number,
  stage: V1Stage,
  verdict: string,
  detail: string,
): string {
  const position = `${index + 1}/${STAGES.length}`.padStart(5);
  const name = stage.name.padEnd(30);
  return `${position}  ${name}  ${verdict.padEnd(8)}  ${detail}`;
}
