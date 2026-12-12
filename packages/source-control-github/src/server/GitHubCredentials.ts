import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import {
  requireSettingsSecretLiteral,
  type ServerSettings,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess } from "./gitHubCliProcess.ts";

/**
 * Every gh run on the server shares this. A burst of them (a status poll across many checkouts)
 * otherwise starts enough at once to trip GitHub's secondary rate limit.
 */
export const GH_PROCESS_CONCURRENCY = { key: "gh", limit: 4 } as const;

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);

const CredentialCacheKey = Schema.fromJsonString(
  Schema.Struct({
    host: Schema.String,
    account: Schema.NullOr(Schema.String),
    cwd: Schema.NullOr(Schema.String),
  }),
);
const encodeCacheKey = Schema.encodeSync(CredentialCacheKey);
const decodeCacheKey = Schema.decodeUnknownSync(CredentialCacheKey);

export const GitHubCredentialSource = Schema.Literals(["settings", "app", "env", "gh"]);
export type GitHubCredentialSource = typeof GitHubCredentialSource.Type;

/** The checkout whose CLI wrapper/environment determines the unpinned account. */
export interface GitHubCredentialContext {
  readonly cwd: string;
}

export interface GitHubCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GitHubCredentialSource;
  /** The gh login the token belongs to, when gh named it. */
  readonly account?: string;
  readonly fingerprint: string;
}

const SETTINGS = "Settings → Source control & issues";

/**
 * Follows the access hint in errors an agent reads. Without it an agent that gets the work done
 * through gh in a shell says nothing, and the repository stays unreachable from T3 Code.
 */
export const ACCESS_HINT_STAKES =
  "Until then T3 Code's own features stay broken for this repository, even if gh in a shell works, so the user needs to know.";

/** A GitHub login, with the underscore enterprise-managed ones carry. Tokens are longer. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;

/**
 * Which credential a refused request carried and how to change it, for errors an agent or user
 * reads. Built from the source and login only, never from the token.
 */
export function credentialAccessHint(input: {
  readonly host: string;
  readonly source?: GitHubCredentialSource | undefined;
  readonly account?: string | undefined;
}): string {
  const { host, source, account } = input;
  const as = account === undefined ? "" : ` (account ${account})`;
  switch (source) {
    case "gh":
      return `T3 Code used ${account === undefined ? "the active gh account" : `the gh account ${account}`} for ${host}. If another account can see it, pick that account in ${SETTINGS}.`;
    case "settings":
      return `T3 Code used the token saved in Settings for ${host}${as}. If another account can see it, replace the token in ${SETTINGS}.`;
    case "env":
      return `T3 Code used the server's environment token for ${host}${as}, which outranks the account picked in ${SETTINGS}. If another account can see it, change or unset that token.`;
    case "app":
      return `T3 Code used its ${GitHubClient.APP_SIGN_IN.appName} sign-in for ${host}${as}, which reaches only repositories where the app is installed. Change how T3 Code signs in under ${SETTINGS}.`;
    case undefined:
      return `If another GitHub account can see it, pick that account in ${SETTINGS}.`;
  }
}

export class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return `No GitHub credential for ${this.host}: set GH_TOKEN, or install the GitHub CLI and run \`gh auth login\`.`;
  }
}

export class GitHubNotSignedInError extends Schema.TaggedError<GitHubNotSignedInError>()(
  "GitHubNotSignedInError",
  { host: Schema.String, account: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.account === undefined
      ? `No GitHub credential for ${this.host}: run \`gh auth login --hostname ${this.host}\`.`
      : `No GitHub credential for ${this.account} on ${this.host}: run \`gh auth login --hostname ${this.host}\` for that account or pick another in Settings → Source control & issues.`;
  }
}

export class GitHubHostDisabledError extends Schema.TaggedError<GitHubHostDisabledError>()(
  "GitHubHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `GitHub host ${this.host} is turned off in Settings → Source control & issues.`;
  }
}

export class GitHubCliFailedError extends Schema.TaggedError<GitHubCliFailedError>()(
  "GitHubCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI could not hand over a credential for ${this.host}. Check \`gh auth status\` on the server.`;
  }
}

export class GitHubCliTimeoutError extends Schema.TaggedError<GitHubCliTimeoutError>()(
  "GitHubCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI did not hand over a credential for ${this.host} within ${this.timeoutMs / 1000} seconds. The server may be overloaded; try again.`;
  }
}

export class GitHubAccountResolutionError extends Schema.TaggedError<GitHubAccountResolutionError>()(
  "GitHubAccountResolutionError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not verify the GitHub account for this repository on ${this.host}. Check GitHub CLI authentication from the repository directory, or choose an account in Settings → Source control & issues.`;
  }
}

/** There is no token for the host. */
export type GitHubCredentialUnavailableError =
  | GitHubCliMissingError
  | GitHubNotSignedInError
  | GitHubHostDisabledError
  | GitHubCliFailedError
  | GitHubAccountResolutionError
  | GitHubCliTimeoutError
  | SettingsSecretUnresolvedError;

export class GitHubCredentials extends Context.Service<
  GitHubCredentials,
  {
    readonly get: (
      host: string,
      context?: GitHubCredentialContext,
    ) => Effect.Effect<GitHubCredential, GitHubCredentialUnavailableError>;
    /** A token or account selected in Settings, which outranks the app sign-in. */
    readonly saved: (
      host: string,
      context?: GitHubCredentialContext,
    ) => Effect.Effect<Option.Option<GitHubCredential>, GitHubCredentialUnavailableError>;
    readonly fingerprint: (host: string, token: string) => Effect.Effect<string>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubCredentials") {}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** API URLs are built from the host text, so anything but a bare hostname could redirect a token. */
export function isGitHubHost(host: string): boolean {
  return HOSTNAME.test(host);
}

function isGitHubDotCom(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

/** Restrict GH_ENTERPRISE_TOKEN to GH_HOST to prevent remote URLs from leaking it. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!isGitHubHost(host)) return null;
  const names = isGitHubDotCom(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : env.GH_HOST?.trim().toLowerCase() === host
      ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
      : [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const crypto = yield* Digest.Digest;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const fingerprintOf = (host: string, token: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((digest) => `${host}:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  // Environment credentials are resolved above the CLI with host guards. Do not let gh's
  // broader enterprise-token fallback send an ambient token to a remote-selected host.
  const cliEnvironment = {
    GH_DEBUG: "",
    GH_PROMPT_DISABLED: "1",
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_ENTERPRISE_TOKEN: "",
    GITHUB_ENTERPRISE_TOKEN: "",
  };

  const fromGh = (host: string, account: string | undefined, cwd = workingDirectory) =>
    process
      .run({
        operation: "GitHubCredentials.get",
        command: "gh",
        args: [
          "auth",
          "token",
          "--hostname",
          host,
          ...(account === undefined ? [] : ["--user", account]),
        ],
        cwd,
        // Never let gh print the token into a debug log.
        env: cliEnvironment,
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VcsProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : // gh exits non-zero with "no oauth token" when it has no login for the host.
              error._tag === "VcsProcessExitError"
              ? new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) })
              : error._tag === "VcsProcessTimeoutError"
                ? new GitHubCliTimeoutError({ host, timeoutMs: error.timeoutMs, cause: error })
                : new GitHubCliFailedError({ host, cause: error }),
        ),
        Effect.map((output) => output.stdout.trim()),
        Effect.filterOrFail(
          (token) => token !== "",
          () => new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) }),
        ),
      );

  /** The login gh uses for `host` when none is asked for, read from its config without a request. */
  const activeAccount = (host: string) =>
    process
      .run({
        operation: "GitHubCredentials.activeAccount",
        command: "gh",
        args: ["config", "get", "user", "--host", host],
        cwd: workingDirectory,
        env: { GH_DEBUG: "", GH_PROMPT_DISABLED: "1" },
        timeoutMs: 3_000,
        concurrency: GH_PROCESS_CONCURRENCY,
      })
      .pipe(
        Effect.map((output) => output.stdout.trim()),
        // Only an error names it, so a gh that cannot say leaves the credential usable.
        Effect.orElseSucceed(() => ""),
      );

  const unnamed = (host: string) =>
    fromGh(host, undefined).pipe(
      Effect.map((token) => ({ token, account: undefined as string | undefined })),
    );

  /**
   * The active login, then that login's token by name, so the name in an error is the token's
   * own. Nothing that is the token or does not read as a login is kept as a name.
   */
  const fromActive = (host: string) =>
    activeAccount(host).pipe(
      Effect.flatMap((login) =>
        LOGIN.test(login)
          ? fromGh(host, login).pipe(
              Effect.map((token) => ({ token, account: login === token ? undefined : login })),
              Effect.catchTags({ GitHubNotSignedInError: () => unnamed(host) }),
            )
          : unnamed(host),
      ),
    );

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  const hostChoice = (host: string) =>
    sourceControlHost.settings.get.pipe(
      Effect.map((settings) => readSettings(settings).hosts[host]),
      Effect.mapError((cause) => new GitHubAccountResolutionError({ host, cause })),
    );

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: readSettings(settings).tokens[host],
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  // CLI wrappers may route non-auth commands by working directory while forwarding auth
  // commands unchanged. Resolve identity first, then request that exact stored login.
  const repositoryAccount = Effect.fn("GitHubCredentials.repositoryAccount")(function* (
    host: string,
    cwd: string,
  ) {
    const result = yield* process
      .run({
        operation: "GitHubCredentials.repositoryAccount",
        command: "gh",
        args: ["api", "--hostname", host, "user", "--jq", ".login"],
        cwd,
        env: cliEnvironment,
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
      })
      .pipe(
        Effect.mapError((cause) =>
          cause._tag === "VcsProcessSpawnError" &&
          cause.cause instanceof PlatformError.PlatformError &&
          cause.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : new GitHubAccountResolutionError({ host, cause }),
        ),
      );
    const account = result.stdout.trim();
    if (
      result.exitCode !== 0 ||
      result.stdoutTruncated ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/u.test(account)
    ) {
      return yield* new GitHubAccountResolutionError({
        host,
        cause: new Error("Invalid GitHub login response."),
      });
    }
    return account;
  });

  /** Account and checkout scope are part of the cache key; concurrent projects never share selection. */
  const cacheKey = (host: string, account: string | undefined, cwd: string | undefined) =>
    encodeCacheKey({ host, account: account ?? null, cwd: cwd ?? null });

  const lookup = Effect.fn("GitHubCredentials.lookup")(function* (key: string) {
    const { host, account, cwd: directory } = decodeCacheKey(key);
    const cwd = directory ?? workingDirectory;
    // An environment token wins over a pinned account, exactly as it does in gh.
    const fromEnv = environmentToken(host, environment);
    // A selected login never falls back to another account.
    const choice =
      account ??
      (fromEnv === null && directory !== null ? yield* repositoryAccount(host, cwd) : undefined);
    const held =
      fromEnv !== null
        ? { token: fromEnv, account: undefined }
        : choice === undefined
          ? yield* fromActive(host)
          : { token: yield* fromGh(host, choice, cwd), account: choice as string | undefined };
    const token = held.token;
    return {
      host,
      token: Redacted.make(token),
      source: fromEnv !== null ? "env" : "gh",
      ...(held.account === undefined ? {} : { account: held.account }),
      fingerprint: yield* fingerprintOf(host, token),
    } satisfies GitHubCredential;
  });

  const cache = yield* Cache.makeWith(lookup, {
    // A server can hold many worktrees on one host, each with its own CLI account selection.
    capacity: 128,
    // A timeout is remembered like a missing login: a gh that hangs once (e.g. on a stuck
    // keyring) hangs for the next reader too, and each retry holds a gh slot for the full timeout.
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? TOKEN_TTL
        : Exit.findErrorOption(exit).pipe(
              Option.exists(
                (error) =>
                  error._tag === "GitHubCliFailedError" ||
                  error._tag === "GitHubAccountResolutionError",
              ),
            )
          ? Duration.zero
          : MISSING_TTL,
  });

  const saved = Effect.fn("GitHubCredentials.saved")(function* (
    rawHost: string,
    context?: GitHubCredentialContext,
  ) {
    const host = normalizeHost(rawHost);
    if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
    const choice = yield* hostChoice(host);
    if (choice?.enabled === false) {
      return yield* new GitHubHostDisabledError({ host });
    }
    const token = yield* savedToken(host);
    if (token === null) {
      return choice?.account === undefined
        ? Option.none<GitHubCredential>()
        : Option.some(yield* Cache.get(cache, cacheKey(host, choice.account, context?.cwd)));
    }
    return Option.some<GitHubCredential>({
      host,
      token: Redacted.make(token),
      source: "settings",
      fingerprint: yield* fingerprintOf(host, token),
    });
  });

  return GitHubCredentials.of({
    get: Effect.fn("GitHubCredentials.get")(function* (rawHost, context) {
      const host = normalizeHost(rawHost);
      const selected = yield* saved(host, context);
      if (Option.isSome(selected)) return selected.value;
      return yield* Cache.get(cache, cacheKey(host, undefined, context?.cwd));
    }),
    saved,
    fingerprint: fingerprintOf,
    // A refused credential can be held by several checkouts on the same host.
    invalidate: Effect.fn("GitHubCredentials.invalidate")(() => Cache.invalidateAll(cache)),
  });
});

export const layer = Layer.effect(GitHubCredentials, make);
