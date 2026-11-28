export type * from './domain/records.js';
export * from './protocol/input.js';
export { createCore, previewDocument } from './runtime.js';
/**
 * The collect domain (read-side counterpart of publish) is exported from the
 * root as pure functions and types only: it allocates no state, opens no
 * connection and adds no use case to `createCore()`. The local CLI's `fetch`
 * command family orchestrates it; the server and Worker surfaces do not.
 */
export * from './collect/index.js';
