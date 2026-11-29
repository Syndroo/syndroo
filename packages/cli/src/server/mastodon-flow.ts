import {
  defaultSleep,
  type ConnectRequest,
  type ConnectResult,
  type RequestOptions,
  type SleepLike,
} from "@syndroo/sdk";

import {
  BOOTSTRAP_TIMEOUT_LIMITS,
  PUBLISH_WAIT_LIMITS,
  ThreadsCiError,
  assertRequestId,
  boundedInteger,
  parseCanonicalHttpsOrigin,
} from "./threads-flow.js";

export const MASTODON_CALLBACK_PATH = "/oauth/callback/mastodon";

/**
 * The scopes the documented local connect example uses: reading the account
 * for identity verification and writing statuses for publication.
 */
export const DEFAULT_MASTODON_SCOPES = Object.freeze([
  "read:accounts",
  "write:statuses",
]);

const SCOPE_PATTERN = /^[A-Za-z0-9:_-]+$/;

/**
 * The subset of `Syndroo` this flow uses. Tests can provide a fake SDK while
 * production wrappers pass the real client.
 */
export type MastodonCiSdk = {
  connect(request: ConnectRequest, options?: RequestOptions): Promise<ConnectResult>;
};

export type MastodonBootstrapOptions = {
  readonly client: MastodonCiSdk;
  readonly syndrooUrl: string;
  readonly instance: string;
  readonly scopes?: readonly string[];
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly requestId?: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly sleep?: SleepLike;
  readonly now?: () => number;
  readonly onAuthorization?: (instructions: {
    readonly url: string;
    readonly expiresAt: string;
    readonly callbackUrl: string;
  }) => void;
};

export type MastodonBootstrapResult = {
  readonly status: "connected";
  readonly provider: "mastodon";
  readonly connectionId: string;
  readonly accountName?: string;
  readonly callbackUrl: string;
  readonly instance: string;
};

export function mastodonCallbackUrl(origin: string): string {
  return `${parseCanonicalHttpsOrigin(origin)}${MASTODON_CALLBACK_PATH}`;
}

/**
 * Normalize a user-supplied instance to its HTTPS origin, mirroring the
 * Mastodon provider's own rule: HTTPS only, no embedded credentials.
 */
export function parseMastodonInstance(raw: string): string {
  if (typeof raw !== "string" || raw.trim() !== raw || raw.length === 0) {
    throw new ThreadsCiError(
      "INVALID_CONFIGURATION",
      "The Mastodon instance must be an HTTPS instance URL.",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ThreadsCiError(
      "INVALID_CONFIGURATION",
      "The Mastodon instance must be an HTTPS instance URL.",
    );
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new ThreadsCiError(
      "INVALID_CONFIGURATION",
      "The Mastodon instance must be an HTTPS instance URL.",
    );
  }
  return url.origin;
}

function assertScopes(scopes: readonly string[]): readonly string[] {
  if (
    scopes.length === 0 ||
    scopes.some(
      (scope) => typeof scope !== "string" || !SCOPE_PATTERN.test(scope),
    )
  ) {
    throw new ThreadsCiError(
      "INVALID_ARGUMENT",
      "Mastodon scopes must be non-empty scope names such as read:accounts or write:statuses.",
    );
  }
  return scopes;
}

/**
 * Start and finish one remote Mastodon OAuth connect.
 *
 * Unlike Threads there is no credential step: the app credentials travel only
 * in the start options (or the provider registers an app with the instance
 * dynamically when no pair is supplied), and the start step returns the
 * authorization URL directly. The callback loop sends `callback_complete`
 * against the latest live step and never treats a repeated action as a
 * completed connection.
 */
export async function runMastodonBootstrap(
  options: MastodonBootstrapOptions,
): Promise<MastodonBootstrapResult> {
  const origin = parseCanonicalHttpsOrigin(options.syndrooUrl);
  const callbackUrl = mastodonCallbackUrl(origin);
  const instance = parseMastodonInstance(options.instance);
  const scopes = assertScopes(options.scopes ?? DEFAULT_MASTODON_SCOPES);
  if (
    (options.clientId === undefined) !== (options.clientSecret === undefined)
  ) {
    throw new ThreadsCiError(
      "INVALID_CONFIGURATION",
      "A Mastodon client id and client secret must be supplied together, or neither for dynamic registration.",
    );
  }
  if (
    options.clientId !== undefined &&
    (options.clientId.length === 0 || options.clientSecret!.length === 0)
  ) {
    throw new ThreadsCiError(
      "INVALID_CONFIGURATION",
      "The Mastodon client id and client secret must not be empty.",
    );
  }
  const timeoutMs = boundedInteger(
    options.timeoutMs ?? BOOTSTRAP_TIMEOUT_LIMITS.defaultMs,
    BOOTSTRAP_TIMEOUT_LIMITS.minMs,
    BOOTSTRAP_TIMEOUT_LIMITS.maxMs,
    "The callback timeout",
  );
  const intervalMs = boundedInteger(
    options.intervalMs ?? PUBLISH_WAIT_LIMITS.defaultIntervalMs,
    PUBLISH_WAIT_LIMITS.minIntervalMs,
    PUBLISH_WAIT_LIMITS.maxIntervalMs,
    "The callback interval",
  );
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const pollDeadline = startedAt + timeoutMs;

  const startOptions: RequestOptions = {
    transportRetries: 2,
    ...(options.requestId === undefined
      ? {}
      : { idempotencyKey: assertRequestId(options.requestId) }),
  };
  let current = await options.client.connect(
    {
      type: "start",
      provider: "mastodon",
      options: {
        instance,
        redirectUri: callbackUrl,
        scopes: [...scopes],
        ...(options.clientId === undefined
          ? {}
          : {
              clientId: options.clientId,
              clientSecret: options.clientSecret,
            }),
      },
    },
    startOptions,
  );

  let shownAuthorizationStep = -1;
  for (;;) {
    if (current.status === "done") {
      return bootstrapDone(current, callbackUrl, instance);
    }
    if (current.action.type === "credential_input") {
      throw new ThreadsCiError(
        "INVALID_RESPONSE",
        "Mastodon requested a credential step; this flow carries credentials only as start options.",
        1,
      );
    }

    const expiry = Date.parse(current.expiresAt);
    if (!Number.isFinite(expiry)) {
      throw new ThreadsCiError(
        "INVALID_RESPONSE",
        "The Mastodon authorization expiry is invalid.",
        1,
      );
    }
    const currentTime = now();
    if (currentTime >= expiry) {
      throw new ThreadsCiError(
        "AUTHORIZATION_EXPIRED",
        "The Mastodon authorization expired; start the bootstrap again.",
        1,
      );
    }
    if (currentTime >= pollDeadline) {
      throw new ThreadsCiError(
        "CALLBACK_TIMEOUT",
        "Mastodon callback polling timed out; start the bootstrap again after checking the callback.",
        1,
      );
    }

    if (
      current.action.type === "open_url" &&
      current.stepRevision !== shownAuthorizationStep
    ) {
      shownAuthorizationStep = current.stepRevision;
      options.onAuthorization?.({
        url: current.action.url,
        expiresAt: current.expiresAt,
        callbackUrl,
      });
    }

    current = await options.client.connect({
      type: "resume",
      connectSessionId: current.connectSessionId,
      stepRevision: current.stepRevision,
      input: { type: "callback_complete" },
    });

    if (current.status === "done") {
      return bootstrapDone(current, callbackUrl, instance);
    }
    if (current.action.type === "credential_input") {
      throw new ThreadsCiError(
        "INVALID_RESPONSE",
        "Mastodon requested a credential step; this flow carries credentials only as start options.",
        1,
      );
    }

    const remaining = Math.min(pollDeadline, expiry) - now();
    if (remaining <= 0) {
      const nextTime = now();
      if (nextTime >= expiry) {
        throw new ThreadsCiError(
          "AUTHORIZATION_EXPIRED",
          "The Mastodon authorization expired; start the bootstrap again.",
          1,
        );
      }
      throw new ThreadsCiError(
        "CALLBACK_TIMEOUT",
        "Mastodon callback polling timed out; start the bootstrap again after checking the callback.",
        1,
      );
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

function bootstrapDone(
  result: Extract<ConnectResult, { status: "done" }>,
  callbackUrl: string,
  instance: string,
): MastodonBootstrapResult {
  const accountName = result.connection.presentation?.accountName;
  return {
    status: "connected",
    provider: "mastodon",
    connectionId: result.connection.connectionId,
    ...(accountName === undefined ? {} : { accountName }),
    callbackUrl,
    instance,
  };
}
