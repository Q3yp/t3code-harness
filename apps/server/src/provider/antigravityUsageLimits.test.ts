import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeAntigravityUsageProbe,
  parseAntigravityCliUsageOutput,
} from "./antigravityUsageLimits.ts";

const SAMPLE_OUTPUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.94,
              reset_time: "2026-12-08T05:59:06Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.95,
              reset_time: "2026-12-02T01:59:06Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

const encoder = new TextEncoder();

function makeMockSpawner(
  handler: (command: ChildProcess.StandardCommand) => {
    readonly exitCode: number;
    readonly stdout?: string;
    readonly stderr?: string;
  },
) {
  return ChildProcessSpawner.make((command) => {
    const standard = command as ChildProcess.StandardCommand;
    const response = handler(standard);
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(12345),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(response.exitCode)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: response.stdout ? Stream.make(encoder.encode(response.stdout)) : Stream.empty,
      stderr: response.stderr ? Stream.make(encoder.encode(response.stderr)) : Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
    return Effect.succeed(handle);
  });
}

describe("parseAntigravityCliUsageOutput", () => {
  it("maps Gemini and shared 3p buckets and strips epoch-zero sentinel resets", () => {
    const parsed = parseAntigravityCliUsageOutput(SAMPLE_OUTPUT, "2026-12-02T01:25:00.000Z");
    expect(parsed._tag).toBe("Ok");
    if (parsed._tag !== "Ok") return;

    expect(parsed.limits.windows).toEqual([
      {
        id: "3p-5h",
        kind: "session",
        label: "Claude & GPT (shared) · 5-hour",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini · 5-hour",
        usedPercent: expect.closeTo(5, 6),
        resetsAt: "2026-12-02T01:59:06.000Z",
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT (shared) · Weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini · Weekly",
        usedPercent: expect.closeTo(6, 6),
        resetsAt: "2026-12-08T05:59:06.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("triggers BilledPromptGuard when num_turns > 0 or conversation_id is non-empty", () => {
    expect(
      parseAntigravityCliUsageOutput(
        JSON.stringify({ conversation_id: "abc", status: "SUCCESS", num_turns: 1 }),
        "2026-12-02T01:25:00.000Z",
      ),
    ).toEqual({ _tag: "BilledPromptGuard" });
  });
});

describe("makeAntigravityUsageProbe", () => {
  it.effect("returns unsupported without spawning for API key auth", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const probe = yield* makeAntigravityUsageProbe({
        profileDirectory: "/unused",
        authMethod: "gemini-api-key",
        environment: {},
        platform: "linux",
        resolveExecutable: Effect.succeedSome({ executablePath: "/bin/agy", version: "1.5.20" }),
      }).pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              makeMockSpawner(() => {
                spawns += 1;
                return { exitCode: 0, stdout: SAMPLE_OUTPUT };
              }),
            ),
          ),
        ),
      );
      const limits = yield* probe.probe;
      expect(limits.unavailable?.reason).toBe("unsupported");
      expect(spawns).toBe(0);
    }),
  );

  it.effect("stages isolated profile token into a temp HOME and caches for 60s", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-profile-" });
        const acpDir = path.join(profileDir, "antigravity-acp");
        yield* fs.makeDirectory(acpDir, { recursive: true });
        yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "token-data");

        let spawns = 0;
        let sawStagedHome: unknown;
        let sawForceFileStorage: unknown;
        const spawner = makeMockSpawner((command) => {
          spawns += 1;
          sawStagedHome = command.options.env?.USERPROFILE;
          sawForceFileStorage = command.options.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
          return { exitCode: 0, stdout: SAMPLE_OUTPUT };
        });

        const probe = yield* makeAntigravityUsageProbe({
          profileDirectory: profileDir,
          authMethod: "oauth-personal",
          environment: { GEMINI_API_KEY: "should-strip" },
          platform: "win32",
          resolveExecutable: Effect.succeedSome({
            executablePath: "C:\\agy.exe",
            version: "1.5.20",
          }),
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

        const first = yield* probe.probe;
        const second = yield* probe.probe;
        expect(first.windows).toHaveLength(4);
        expect(second).toEqual(first);
        expect(spawns).toBe(1);
        expect(sawStagedHome).toBeDefined();
        expect(sawForceFileStorage).toBe("1");

        yield* probe.clear;
        yield* probe.probe;
        expect(spawns).toBe(2);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("latches authRequired on stderr prompt until clear", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const probe = yield* makeAntigravityUsageProbe({
        profileDirectory: "/nonexistent-profile",
        authMethod: "oauth-personal",
        environment: {},
        platform: "linux",
        resolveExecutable: Effect.succeedSome({ executablePath: "/bin/agy", version: "1.5.20" }),
      }).pipe(
        Effect.provide(
          Layer.merge(
            NodeServices.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              makeMockSpawner(() => {
                spawns += 1;
                return {
                  exitCode: 1,
                  stderr: "Authentication required. Please visit the URL to log in:",
                };
              }),
            ),
          ),
        ),
      );
      const first = yield* probe.probe;
      const second = yield* probe.probe;
      expect(first.unavailable?.reason).toBe("probeFailed");
      expect(second.unavailable?.reason).toBe("probeFailed");
      expect(spawns).toBe(1);
    }),
  );
});
