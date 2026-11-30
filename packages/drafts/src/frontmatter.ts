import { DraftError } from "./errors.js";

/**
 * A deliberately small YAML-frontmatter subset: exactly the shapes the Draft
 * format uses, nothing more.
 *
 * The repository carries no YAML dependency, and the Draft format does not
 * need one. This module parses and renders:
 *
 * - ordered mappings (`key: value`, nesting by indentation);
 * - block sequences of scalars and of mappings (`- item`, `- key: value`);
 * - flow sequences of scalars (`[a, b]`);
 * - scalars: plain, single-quoted and double-quoted strings, integers and
 *   decimals, `true` / `false`, `null` / `~`.
 *
 * It does not support anchors, tags, multiline strings, or flow mappings
 * other than the empty `{}`. A construct outside the subset is a
 * `DraftError`, never a guess. Rendering is canonical: a file the layer
 * writes is byte-stable under parse -> render from then on, and unknown keys
 * survive a round trip in their original position, so fields the layer does
 * not interpret are never dropped from a user's file.
 */

export type FmScalar = string | number | boolean | null;
export type FmValue = FmScalar | readonly FmValue[] | FmMap;
export type FmEntry = { readonly key: string; readonly value: FmValue };

/**
 * An ordered frontmatter mapping.
 *
 * A class (not a bare entry array) so a mapping is never confused with a
 * sequence of mappings: `targets` is a sequence whose items are `FmMap`s,
 * while the frontmatter block itself is one `FmMap`.
 */
export class FmMap {
  readonly entries: readonly FmEntry[];

  constructor(entries: readonly FmEntry[]) {
    this.entries = entries;
  }
}

/** True when a value is a mapping rather than a sequence or scalar. */
export function isFmMap(value: FmValue): value is FmMap {
  return value instanceof FmMap;
}

/** The value stored under `key`, or `undefined` when the key is absent. */
export function fmGet(map: FmMap, key: string): FmValue | undefined {
  for (const entry of map.entries) {
    if (entry.key === key) {
      return entry.value;
    }
  }
  return undefined;
}

/** A copy of `map` with `key` set to `value`, keeping the key's position. */
export function fmSet(map: FmMap, key: string, value: FmValue): FmMap {
  const next: FmEntry[] = [];
  let written = false;
  for (const entry of map.entries) {
    if (entry.key === key) {
      if (!written) {
        next.push({ key, value });
        written = true;
      }
    } else {
      next.push(entry);
    }
  }
  if (!written) {
    next.push({ key, value });
  }
  return new FmMap(next);
}

/** A copy of `map` without `key`. */
export function fmDelete(map: FmMap, key: string): FmMap {
  return new FmMap(map.entries.filter((entry) => entry.key !== key));
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

type Line = { readonly indent: number; readonly text: string; readonly number: number };

const KEY_VALUE = /^([^:]+):(?: (.*))?$/;
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

function toLines(block: string): Line[] {
  const lines: Line[] = [];
  const raw = block.split("\n");
  for (let index = 0; index < raw.length; index += 1) {
    const original = raw[index] as string;
    const text = original.replace(/\r$/, "");
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const indent = text.length - text.trimStart().length;
    if (text.slice(0, indent).includes("\t")) {
      throw new DraftError(
        "frontmatter_tab_indent",
        `frontmatter line ${index + 1} is indented with a tab; use spaces`,
      );
    }
    lines.push({ indent, text: text.slice(indent), number: index + 1 });
  }
  return lines;
}

/** Interpret one scalar token: quoted stays a string, plain is typed. */
function parseScalar(token: string, line: number): FmScalar {
  const value = token.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // fall through to the error below
    }
    throw new DraftError(
      "frontmatter_bad_scalar",
      `frontmatter line ${line} has a malformed double-quoted string`,
    );
  }
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) {
      throw new DraftError(
        "frontmatter_bad_scalar",
        `frontmatter line ${line} has a malformed single-quoted string`,
      );
    }
    return value.slice(1, -1).replace(/''/g, "'");
  }
  // In a plain scalar, ` #` opens a comment, exactly as YAML reads it.
  const comment = value.indexOf(" #");
  const plain = (comment === -1 ? value : value.slice(0, comment)).trimEnd();
  if (plain === "" || plain === "~" || plain === "null") {
    return null;
  }
  if (plain === "true") {
    return true;
  }
  if (plain === "false") {
    return false;
  }
  if (NUMBER.test(plain)) {
    return Number(plain);
  }
  return plain;
}

/** Split a flow sequence body on top-level commas (quotes are respected). */
function splitFlow(inner: string, line: number): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index] as string;
    if (quote !== undefined) {
      current += character;
      if (character === "\\" && quote === '"' && index + 1 < inner.length) {
        current += inner[index + 1] as string;
        index += 1;
      } else if (character === quote) {
        if (quote === "'" && inner[index + 1] === "'") {
          current += "'";
          index += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
    } else if (character === ",") {
      parts.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  if (quote !== undefined) {
    throw new DraftError(
      "frontmatter_bad_flow",
      `frontmatter line ${line} has an unterminated quote in a flow sequence`,
    );
  }
  parts.push(current);
  return parts;
}

/** Parse an inline value: a flow sequence, an empty flow map, or a scalar. */
function parseInline(token: string, line: number): FmValue {
  const value = token.trim();
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) {
      throw new DraftError(
        "frontmatter_bad_flow",
        `frontmatter line ${line} has an unterminated flow sequence`,
      );
    }
    const inner = value.slice(1, -1).trim();
    if (inner === "") {
      return [];
    }
    return splitFlow(inner, line).map((part) => parseScalar(part, line));
  }
  if (value === "{}") {
    return new FmMap([]);
  }
  if (value.startsWith("{")) {
    throw new DraftError(
      "frontmatter_unsupported",
      `frontmatter line ${line} uses a flow mapping; write it as an indented block instead`,
    );
  }
  return parseScalar(value, line);
}

type Cursor = { index: number };

function parseBlock(lines: readonly Line[], cursor: Cursor, indent: number): FmValue {
  const first = lines[cursor.index] as Line;
  if (first.text === "-" || first.text.startsWith("- ")) {
    return parseList(lines, cursor, indent);
  }
  return parseMap(lines, cursor, indent);
}

function parseMap(lines: readonly Line[], cursor: Cursor, indent: number): FmMap {
  const entries: FmEntry[] = [];
  const seen = new Set<string>();
  while (cursor.index < lines.length) {
    const line = lines[cursor.index] as Line;
    if (line.indent !== indent || line.text === "-" || line.text.startsWith("- ")) {
      break;
    }
    const match = KEY_VALUE.exec(line.text);
    if (match === null) {
      throw new DraftError(
        "frontmatter_bad_line",
        `frontmatter line ${line.number} is not a "key: value" line`,
      );
    }
    const key = (match[1] as string).trim();
    if (seen.has(key)) {
      throw new DraftError(
        "frontmatter_duplicate_key",
        `frontmatter line ${line.number} repeats the key "${key}"`,
      );
    }
    seen.add(key);
    cursor.index += 1;
    const inline = match[2];
    if (inline !== undefined && inline.trim() !== "") {
      entries.push({ key, value: parseInline(inline, line.number) });
      continue;
    }
    const next = lines[cursor.index];
    if (next !== undefined && next.indent > indent) {
      entries.push({ key, value: parseBlock(lines, cursor, next.indent) });
    } else {
      entries.push({ key, value: null });
    }
  }
  return new FmMap(entries);
}

function parseList(lines: readonly Line[], cursor: Cursor, indent: number): readonly FmValue[] {
  const items: FmValue[] = [];
  while (cursor.index < lines.length) {
    const line = lines[cursor.index] as Line;
    if (line.indent !== indent || !(line.text === "-" || line.text.startsWith("- "))) {
      break;
    }
    const rest = line.text === "-" ? "" : line.text.slice(2);
    if (rest.trim() === "") {
      cursor.index += 1;
      const next = lines[cursor.index];
      if (next !== undefined && next.indent > indent) {
        items.push(parseBlock(lines, cursor, next.indent));
      } else {
        items.push(null);
      }
      continue;
    }
    if (KEY_VALUE.test(rest)) {
      // A mapping whose first entry shares the dash line: rewrite the line as
      // a virtual map line at indent + 2 and let parseMap consume it plus the
      // following lines at that indent.
      const virtual: Line = { indent: indent + 2, text: rest, number: line.number };
      const rewritten = [virtual, ...lines.slice(cursor.index + 1)];
      const subCursor: Cursor = { index: 0 };
      const map = parseMap(rewritten, subCursor, indent + 2);
      cursor.index += subCursor.index;
      items.push(map);
      continue;
    }
    items.push(parseInline(rest, line.number));
    cursor.index += 1;
  }
  return items;
}

/** Parse a frontmatter block (the text between the `---` fences). */
export function parseFrontmatter(block: string): FmMap {
  const lines = toLines(block);
  if (lines.length === 0) {
    return new FmMap([]);
  }
  const cursor: Cursor = { index: 0 };
  const value = parseBlock(lines, cursor, (lines[0] as Line).indent);
  if (cursor.index !== lines.length) {
    const line = lines[cursor.index] as Line;
    throw new DraftError(
      "frontmatter_bad_indent",
      `frontmatter line ${line.number} does not align with its block`,
    );
  }
  if (!isFmMap(value)) {
    throw new DraftError(
      "frontmatter_not_a_map",
      "the frontmatter block must be a mapping of keys to values",
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const PLAIN_FORBIDDEN_START = /^[-?:,[\]{}#&*!|>'"%@`]/;
const PLAIN_WORDS = /^(null|~|true|false|yes|no|on|off)$/i;

/** True when a string renders safely as a plain (unquoted) scalar. */
function plainSafe(value: string): boolean {
  if (value === "" || value !== value.trim()) {
    return false;
  }
  if (value.includes("\n") || value.includes(" #") || value.includes(": ")) {
    return false;
  }
  if (value.endsWith(":")) {
    return false;
  }
  if (PLAIN_FORBIDDEN_START.test(value) || PLAIN_WORDS.test(value) || NUMBER.test(value)) {
    return false;
  }
  if (/[[\]{},]/.test(value)) {
    return false;
  }
  for (const character of value) {
    const point = character.codePointAt(0) ?? 0;
    if (point < 0x20 || point === 0x7f) {
      return false;
    }
  }
  return true;
}

function renderScalar(value: FmScalar): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    return String(value);
  }
  return plainSafe(value) ? value : JSON.stringify(value);
}

function renderEntries(entries: readonly FmEntry[], indent: number, out: string[]): void {
  const pad = " ".repeat(indent);
  for (const entry of entries) {
    renderEntry(pad, indent, entry, out);
  }
}

function renderEntry(pad: string, indent: number, entry: FmEntry, out: string[]): void {
  const value = entry.value;
  if (value === null) {
    out.push(`${pad}${entry.key}:`);
    return;
  }
  if (typeof value !== "object") {
    out.push(`${pad}${entry.key}: ${renderScalar(value)}`);
    return;
  }
  if (isFmMap(value)) {
    if (value.entries.length === 0) {
      out.push(`${pad}${entry.key}: {}`);
      return;
    }
    out.push(`${pad}${entry.key}:`);
    renderEntries(value.entries, indent + 2, out);
    return;
  }
  if (value.length === 0) {
    out.push(`${pad}${entry.key}: []`);
    return;
  }
  out.push(`${pad}${entry.key}:`);
  for (const item of value) {
    renderListItem(indent + 2, item, out);
  }
}

function renderListItem(indent: number, item: FmValue, out: string[]): void {
  const pad = " ".repeat(indent);
  if (item === null || typeof item !== "object") {
    out.push(`${pad}- ${renderScalar(item)}`);
    return;
  }
  if (isFmMap(item)) {
    if (item.entries.length === 0) {
      out.push(`${pad}- {}`);
      return;
    }
    const lines: string[] = [];
    renderEntries(item.entries, indent + 2, lines);
    const first = lines[0] as string;
    lines[0] = `${pad}- ${first.slice(indent + 2)}`;
    out.push(...lines);
    return;
  }
  if (item.length === 0) {
    out.push(`${pad}- []`);
    return;
  }
  out.push(`${pad}-`);
  for (const child of item) {
    renderListItem(indent + 2, child, out);
  }
}

/** Render a parsed frontmatter map in the canonical form. */
export function renderFrontmatter(map: FmMap): string {
  const out: string[] = [];
  renderEntries(map.entries, 0, out);
  return out.join("\n");
}
