import { describe, expect, it } from "vitest";

import {
  DraftError,
  FmMap,
  fmDelete,
  fmGet,
  fmSet,
  isFmMap,
  parseFrontmatter,
  renderFrontmatter,
  type FmValue,
} from "../src/index.js";

function get(map: FmMap, key: string): FmValue | undefined {
  return fmGet(map, key);
}

describe("frontmatter parsing", () => {
  it("parses typed scalars and keeps quoted values as strings", () => {
    const map = parseFrontmatter(
      [
        "id: 2026-11-29-hello",
        'title: "Hello: A Draft"',
        "count: 42",
        "ratio: 1.5",
        "flag: true",
        "other: false",
        "nothing: null",
        "empty:",
        "numeric_string: '123'",
      ].join("\n"),
    );
    expect(get(map, "id")).toBe("2026-11-29-hello");
    expect(get(map, "title")).toBe("Hello: A Draft");
    expect(get(map, "count")).toBe(42);
    expect(get(map, "ratio")).toBe(1.5);
    expect(get(map, "flag")).toBe(true);
    expect(get(map, "other")).toBe(false);
    expect(get(map, "nothing")).toBeNull();
    expect(get(map, "empty")).toBeNull();
    expect(get(map, "numeric_string")).toBe("123");
  });

  it("parses block and flow sequences of scalars", () => {
    const map = parseFrontmatter(["tags:", "  - ai", "  - agents", "inline: [one, 'two words', 3]"].join("\n"));
    expect(get(map, "tags")).toEqual(["ai", "agents"]);
    expect(get(map, "inline")).toEqual(["one", "two words", 3]);
  });

  it("parses a sequence of mappings with a nested block sequence", () => {
    const map = parseFrontmatter(
      [
        "targets:",
        "  - provider: bluesky",
        "  - provider: devto",
        "    title: Hello Drafts",
        "    tags:",
        "      - ai",
        "      - agents",
      ].join("\n"),
    );
    const targets = get(map, "targets");
    expect(Array.isArray(targets)).toBe(true);
    const items = targets as readonly FmValue[];
    expect(items).toHaveLength(2);
    expect(isFmMap(items[0] as FmValue)).toBe(true);
    expect(fmGet(items[0] as FmMap, "provider")).toBe("bluesky");
    expect(fmGet(items[1] as FmMap, "title")).toBe("Hello Drafts");
    expect(fmGet(items[1] as FmMap, "tags")).toEqual(["ai", "agents"]);
  });

  it("parses a nested mapping value", () => {
    const map = parseFrontmatter(
      ["distribution:", "  main_feed: true", "  label: none"].join("\n"),
    );
    const distribution = get(map, "distribution");
    expect(isFmMap(distribution as FmValue)).toBe(true);
    expect(fmGet(distribution as FmMap, "main_feed")).toBe(true);
    expect(fmGet(distribution as FmMap, "label")).toBe("none");
  });

  it("strips a trailing comment from a plain scalar", () => {
    const map = parseFrontmatter("status: draft # a note");
    expect(get(map, "status")).toBe("draft");
  });

  it("refuses constructs outside the subset instead of guessing", () => {
    expect(() => parseFrontmatter("a: 1\na: 2")).toThrowError(DraftError);
    expect(() => parseFrontmatter("a: {b: 1}")).toThrowError(DraftError);
    expect(() => parseFrontmatter('a: "unterminated')).toThrowError(DraftError);
    expect(() => parseFrontmatter("\ta: 1")).toThrowError(DraftError);
    expect(() => parseFrontmatter("- just\n- a\n- list")).toThrowError(DraftError);
  });
});

describe("frontmatter rendering", () => {
  const canonical = [
    "id: 2026-11-29-hello",
    "targets:",
    "  - provider: bluesky",
    "  - provider: devto",
    "    title: Hello Drafts",
    "    tags:",
    "      - ai",
    "      - agents",
    "status: draft",
  ].join("\n");

  it("round-trips the canonical form byte for byte", () => {
    expect(renderFrontmatter(parseFrontmatter(canonical))).toBe(canonical);
  });

  it("normalizes flow sequences and single quotes into the canonical form", () => {
    const messy = ["tags: [ai, agents]", "title: 'Hello Drafts'"].join("\n");
    const once = renderFrontmatter(parseFrontmatter(messy));
    expect(once).toBe(["tags:", "  - ai", "  - agents", "title: Hello Drafts"].join("\n"));
    expect(renderFrontmatter(parseFrontmatter(once))).toBe(once);
  });

  it("quotes strings that would not survive as plain scalars", () => {
    const map = new FmMap([
      { key: "a", value: "yes" },
      { key: "b", value: "123" },
      { key: "c", value: "has: colon" },
      { key: "d", value: "" },
    ]);
    const rendered = renderFrontmatter(map);
    expect(rendered).toBe(['a: "yes"', 'b: "123"', 'c: "has: colon"', 'd: ""'].join("\n"));
    const reparsed = parseFrontmatter(rendered);
    expect(fmGet(reparsed, "a")).toBe("yes");
    expect(fmGet(reparsed, "b")).toBe("123");
    expect(fmGet(reparsed, "c")).toBe("has: colon");
    expect(fmGet(reparsed, "d")).toBe("");
  });

  it("keeps unknown keys in position across set and delete", () => {
    const map = parseFrontmatter(["id: x", "custom_note: keep me", "status: draft"].join("\n"));
    const updated = fmSet(map, "status", "scheduled");
    expect(renderFrontmatter(updated)).toBe(
      ["id: x", "custom_note: keep me", "status: scheduled"].join("\n"),
    );
    const cleared = fmDelete(updated, "custom_note");
    expect(renderFrontmatter(cleared)).toBe(["id: x", "status: scheduled"].join("\n"));
  });
});
