/**
 * The one failure type the Draft layer raises.
 *
 * Every refusal is a stable `code` plus a human message, mirroring the shape
 * the rest of the repository uses for preflight rejections: callers (a daemon,
 * a TUI, a desktop shell) branch on `code`, never on message text.
 */
export class DraftError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DraftError";
    this.code = code;
  }
}
