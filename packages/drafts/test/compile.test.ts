import { describe, expect, it } from "vitest";

import { DraftError, compileDraft, parseDraftFile } from "../src/index.js";

const MULTI = `---
id: multi
targets:
  - provider: bluesky
  - provider: mastodon
    visibility: public
  - provider: threads
  - provider: linkedin
    visibility: PUBLIC
  - provider: devto
    title: Hello Drafts
    tags:
      - ai
      - agents
status: draft
---

Shared body text.
`;

describe("compileDraft", () => {
  it("maps each official provider by its own freeze contract", () => {
    const document = compileDraft(parseDraftFile(MULTI));
    expect(document).toEqual({
      content: { text: "Shared body text." },
      targets: [
        { provider: "bluesky" },
        { provider: "mastodon", options: { visibility: "public" } },
        { provider: "threads", options: { text: "Shared body text." } },
        {
          provider: "linkedin",
          options: { commentary: "Shared body text.", visibility: "PUBLIC" },
        },
        {
          provider: "devto",
          options: {
            title: "Hello Drafts",
            tags: ["ai", "agents"],
            body_markdown: "Shared body text.",
          },
        },
      ],
    });
  });

  it("applies a per-target text override per provider convention", () => {
    const draft = parseDraftFile(`---
id: overrides
targets:
  - provider: bluesky
    text: Bluesky only text
  - provider: threads
    text: Threads only text
  - provider: mastodon
    visibility: unlisted
    text: Mastodon only text
status: draft
---

Shared body.
`);
    const document = compileDraft(draft);
    expect(document.content).toEqual({ text: "Shared body." });
    expect(document.targets[0]).toEqual({
      provider: "bluesky",
      content: { text: "Bluesky only text" },
    });
    expect(document.targets[1]).toEqual({
      provider: "threads",
      options: { text: "Threads only text" },
    });
    expect(document.targets[2]).toEqual({
      provider: "mastodon",
      content: { text: "Mastodon only text" },
      options: { visibility: "unlisted" },
    });
  });

  it("lets a DEV.to body_markdown override win over the shared body", () => {
    const draft = parseDraftFile(`---
id: article
targets:
  - provider: devto
    title: T
    body_markdown: Article body wins
status: draft
---

Shared body.
`);
    expect(compileDraft(draft).targets[0]?.options).toEqual({
      title: "T",
      body_markdown: "Article body wins",
    });
  });

  it("passes a named connection and unknown options through", () => {
    const draft = parseDraftFile(`---
id: passthrough
targets:
  - provider: mastodon
    connection: conn_42
    visibility: private
    language: en
status: draft
---

Body.
`);
    expect(compileDraft(draft).targets[0]).toEqual({
      provider: "mastodon",
      connection: "conn_42",
      options: { visibility: "private", language: "en" },
    });
  });

  it("compiles an unknown provider with the generic mapping", () => {
    const draft = parseDraftFile(`---
id: future
targets:
  - provider: fake
    flavor: vanilla
status: draft
---

Body.
`);
    expect(compileDraft(draft)).toEqual({
      content: { text: "Body." },
      targets: [{ provider: "fake", options: { flavor: "vanilla" } }],
    });
  });

  it("converts a nested mapping option into a JSON object", () => {
    const draft = parseDraftFile(`---
id: nested
targets:
  - provider: linkedin
    visibility: PUBLIC
    distribution:
      main_feed: true
status: draft
---

Body.
`);
    expect(compileDraft(draft).targets[0]?.options).toEqual({
      commentary: "Body.",
      visibility: "PUBLIC",
      distribution: { main_feed: true },
    });
  });

  it("refuses a draft with no targets", () => {
    expect(() => compileDraft(parseDraftFile("---\nid: x\n---\n\nBody.\n"))).toThrowError(
      DraftError,
    );
  });
});
