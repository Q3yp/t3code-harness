import type {
  AntigravityAuthMethod,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import type * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MIN_AGY_USAGE_VERSION = "1.1.11";
const CACHE_TTL_MS = 60_000;
const PROBE_TIMEOUT_MS = 25_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const AUTH_REQUIRED_MARKER = "Authentication required";

const STRIPPED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "SSH_CONNECTION",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
]);

const AgyUsageBucketSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const AgyUsageGroupSchema = Schema.Struct({
  name: Schema.optional(Schema.String),
  buckets: Schema.optional(Schema.Array(AgyUsageBucketSchema)),
});

const AgyUsageResponseSchema = Schema.Struct({
  conversation_id: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  num_turns: Schema.optional(Schema.Number),
  command: Schema.optional(
    Schema.Struct({
      name: Schema.optional(Schema.String),
      data: Schema.optional(
        Schema.Struct({
          groups: Schema.optional(Schema.Array(AgyUsageGroupSchema)),
        }),
      ),
    }),
  ),
});

const decodeAgyUsageJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(AgyUsageResponseSchema),
);

function extractSemver(version: string | null | undefined): string | null {
  const match = version?.match(/\bv?(\d+\.\d+\.\d+)\b/);
  return match?.[1] ?? null;
}

function windowKind(bucket: typeof AgyUsageBucketSchema.Type): ServerProviderUsageWindow["kind"] {
  if (bucket.window === "5h" || bucket.id.endsWith("-5h")) return "session";
  if (bucket.window === "weekly" || bucket.id.endsWith("-weekly")) return "weekly";
  return "other";
}

function poolLabel(bucketId: string, groupName: string | undefined): string {
  if (bucketId.startsWith("3p-")) return "Claude & GPT (shared)";
  const trimmed = groupName?.trim();
  if (bucketId.startsWith("gemini-")) {
    const suffix = bucketId.replace(/^gemini-/, "").replace(/-(?:5h|weekly|quota)$/, "");
    if (!suffix || suffix === "5h" || suffix === "weekly") return "Gemini";
    return `Gemini ${suffix.charAt(0).toUpperCase()}${suffix.slice(1)}`;
  }
  return trimmed && trimmed.length > 0 ? trimmed : bucketId;
}

function windowLabel(
  bucket: typeof AgyUsageBucketSchema.Type,
  groupName: string | undefined,
  kind: ServerProviderUsageWindow["kind"],
): string {
  const prefix = poolLabel(bucket.id, groupName);
  const suffix =
    kind === "session"
      ? "5-hour"
      : kind === "weekly"
        ? "Weekly"
        : bucket.name?.trim() || bucket.window?.trim() || "";
  return suffix ? `${prefix} · ${suffix}` : prefix;
}

function parseResetTime(
  resetTime: string | undefined,
  remainingFraction: number,
): string | undefined {
  if (!resetTime || remainingFraction >= 1) return undefined;
  const parsed = Date.parse(resetTime);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(parsed));
}

export type ParsedAntigravityUsageResult =
  | { readonly _tag: "Ok"; readonly limits: ServerProviderUsageLimits }
  | { readonly _tag: "BilledPromptGuard" }
  | { readonly _tag: "Invalid" };

export function parseAntigravityCliUsageOutput(
  stdout: string,
  checkedAt: string,
): ParsedAntigravityUsageResult {
  const trimmed = stdout.trim();
  if (!trimmed) return { _tag: "Invalid" };
  const decoded = decodeAgyUsageJson(trimmed);
  if (decoded._tag === "None") return { _tag: "Invalid" };
  const payload = decoded.value;

  if ((payload.num_turns ?? 0) > 0 || (payload.conversation_id?.trim().length ?? 0) > 0) {
    return { _tag: "BilledPromptGuard" };
  }
  if (payload.status && payload.status !== "SUCCESS") return { _tag: "Invalid" };
  if (payload.command?.name !== "usage") return { _tag: "Invalid" };
  const groups = payload.command.data?.groups;
  if (!groups) return { _tag: "Invalid" };

  const windows: ServerProviderUsageWindow[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      const id = bucket.id.trim();
      const remaining = bucket.remaining_fraction;
      if (!id || seen.has(id) || remaining === undefined || !Number.isFinite(remaining)) continue;
      seen.add(id);
      const kind = windowKind(bucket);
      const resetsAt = parseResetTime(bucket.reset_time, remaining);
      const windowDurationMins = kind === "session" ? 300 : kind === "weekly" ? 10_080 : undefined;
      windows.push({
        id,
        kind,
        label: windowLabel(bucket, group.name, kind),
        usedPercent: clampPercent((1 - remaining) * 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      });
    }
  }

  return {
    _tag: "Ok",
    limits: makeUsageLimits({ checkedAt, windows }),
  };
}

function buildProbeEnv(baseEnv: NodeJS.ProcessEnv, isolatedHome: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  if (isolatedHome !== null) {
    env.HOME = isolatedHome;
    env.USERPROFILE = isolatedHome;
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    env.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  }
  return env;
}

const collectBoundedStream = Effect.fn("AntigravityUsageProbe.collectBoundedStream")(function* (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxBytes: number,
) {
  const chunks: Uint8Array[] = [];
  let total = 0;
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      if (total >= maxBytes) return;
      const slice =
        total + chunk.byteLength > maxBytes ? chunk.subarray(0, maxBytes - total) : chunk;
      chunks.push(slice);
      total += slice.byteLength;
    }),
  ).pipe(Effect.ignore);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
});

export interface AntigravityUsageExecutable {
  readonly executablePath: string;
  readonly version: string | null;
}

export interface AntigravityUsageProbeOptions {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly resolveExecutable: Effect.Effect<Option.Option<AntigravityUsageExecutable>>;
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (
  options: AntigravityUsageProbeOptions,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  let cached: { readonly limits: ServerProviderUsageLimits; readonly expiresAtMs: number } | null =
    null;
  let authRequired = false;
  const disabledBinaries = new Set<string>();

  const clear = Effect.sync(() => {
    cached = null;
    authRequired = false;
  });

  const probe = Effect.fn("AntigravityUsageProbe.probe")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));

    if (options.authMethod !== "oauth-personal" && options.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    if (cached !== null && nowMs < cached.expiresAtMs) {
      return cached.limits;
    }
    if (authRequired) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Sign in to Antigravity to view usage limits.",
      });
    }

    const resolved = yield* options.resolveExecutable;
    if (resolved._tag === "None") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    }
    const executable = resolved.value;
    if (disabledBinaries.has(executable.executablePath)) {
      return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
    }
    const semver = extractSemver(executable.version);
    if (semver !== null && compareSemverVersions(semver, MIN_AGY_USAGE_VERSION) < 0) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: `Antigravity CLI ${MIN_AGY_USAGE_VERSION} or newer is required to read usage limits.`,
      });
    }

    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const tokenSource = path.join(
          options.profileDirectory,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        const hasIsolatedToken = yield* fileSystem
          .exists(tokenSource)
          .pipe(Effect.orElseSucceed(() => false));

        let isolatedHome: string | null = null;
        if (hasIsolatedToken) {
          // `agy -p` ignores GEMINI_HOME and reads $HOME/.gemini/antigravity-cli, so stage this profile's token in a private temp HOME.
          const tmpHome = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-agy-usage-",
          });
          const cliDir = path.join(tmpHome, ".gemini", "antigravity-cli");
          yield* fileSystem.makeDirectory(cliDir, { recursive: true });
          yield* fileSystem.copyFile(tokenSource, path.join(cliDir, "antigravity-oauth-token"));
          isolatedHome = tmpHome;
        }

        const nullDevice = options.platform === "win32" ? "NUL" : "/dev/null";
        const child = yield* spawner.spawn(
          ChildProcess.make(
            executable.executablePath,
            [
              "-p",
              "/usage",
              "--output-format",
              "json",
              "--print-timeout",
              "20s",
              "--log-file",
              nullDevice,
            ],
            {
              env: buildProbeEnv(options.environment, isolatedHome),
              extendEnv: false,
              shell: false,
              stdin: "ignore",
            },
          ),
        );

        const authPrompted = yield* Deferred.make<void>();
        let sawAuthRequired = false;
        const stderrFiber = yield* child.stderr.pipe(
          Stream.decodeText(),
          Stream.runForEach((chunk) =>
            chunk.includes(AUTH_REQUIRED_MARKER)
              ? Effect.sync(() => {
                  sawAuthRequired = true;
                }).pipe(Effect.andThen(Deferred.succeed(authPrompted, undefined)), Effect.asVoid)
              : Effect.void,
          ),
          Effect.ignore,
          Effect.forkScoped,
        );

        const stdoutFiber = yield* collectBoundedStream(child.stdout, MAX_OUTPUT_BYTES).pipe(
          Effect.forkScoped,
        );

        const outcome = yield* Effect.raceFirst(
          child.exitCode.pipe(Effect.map((code) => ({ _tag: "Exited" as const, code }))),
          Deferred.await(authPrompted).pipe(Effect.as({ _tag: "AuthRequired" as const })),
        );

        if (outcome._tag === "AuthRequired") {
          authRequired = true;
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Sign in to Antigravity to view usage limits.",
          });
        }

        yield* Fiber.await(stderrFiber);
        if (sawAuthRequired) {
          authRequired = true;
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Sign in to Antigravity to view usage limits.",
          });
        }

        const stdout = yield* Fiber.await(stdoutFiber).pipe(
          Effect.map((exit) => (exit._tag === "Success" ? exit.value : "")),
        );
        if (outcome.code !== 0) {
          return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
        }

        const parsed = parseAntigravityCliUsageOutput(stdout, checkedAt);
        if (parsed._tag === "BilledPromptGuard") {
          disabledBinaries.add(executable.executablePath);
          return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
        }
        if (parsed._tag === "Invalid") {
          return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
        }

        cached = { limits: parsed.limits, expiresAtMs: nowMs + CACHE_TTL_MS };
        return parsed.limits;
      }),
    ).pipe(
      Effect.timeoutOption(PROBE_TIMEOUT_MS),
      Effect.map((option) =>
        option._tag === "Some"
          ? option.value
          : makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" }),
      ),
      Effect.orElseSucceed(() => makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })),
    );

    return result;
  });

  return {
    probe: probe(),
    clear,
  };
});
