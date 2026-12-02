import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as MasterMemoryService from "./MasterMemoryService.ts";

it("truncates MEMORY.md at 200 lines and excludes frontmatter/comments from the count", () => {
  const header = "---\nname: index\n---\n<!-- comment line 1\ncomment line 2 -->\n";
  const lines = Array.from({ length: 210 }, (_, i) => `- [topic-${i}.md](memory/topic-${i}.md)`);
  const result = MasterMemoryService.truncateMemoryIndex(`${header}${lines.join("\n")}`);
  assert.isTrue(result.truncated);
  assert.equal(result.totalLines, 210);
  assert.include(result.content, "topic-0.md");
  assert.include(result.content, "topic-199.md");
  assert.notInclude(result.content, "topic-200.md");
  assert.include(result.content, "exceeded the 200-line / 25 KB startup cap");
});

it("parses YAML frontmatter headers and validates selected paths strictly", () => {
  const parsed = MasterMemoryService.parseMemoryFrontmatter(
    [
      "---",
      "name: real-db-tests",
      "description: Prefer real sqlite over mocks for integration tests",
      "type: feedback",
      "modified: 2026-11-20T00:00:00Z",
      "---",
      "Rule body here.",
    ].join("\n"),
    "fallback",
  );
  assert.equal(parsed.name, "real-db-tests");
  assert.equal(parsed.type, "feedback");
  assert.equal(parsed.description, "Prefer real sqlite over mocks for integration tests");
  assert.equal(parsed.modifiedIso, "2026-11-20T00:00:00Z");

  const allowed = new Set(["memory/a.md", "memory/b.md"]);
  assert.deepStrictEqual(
    MasterMemoryService.parseSelectedMemoryPaths(
      '["memory/a.md", "memory/hallucinated.md", "memory/a.md", "memory/b.md"]',
      allowed,
    ),
    ["memory/a.md", "memory/b.md"],
  );
});

it("enforces AutoDream 3 gates (volume, 24h interval, lock)", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      { lastDreamAt: null, eventsSinceDream: 4, lock: null },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      { lastDreamAt: null, eventsSinceDream: 5, lock: null },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      { lastDreamAt: "2026-12-02T01:00:00.000Z", eventsSinceDream: 10, lock: null },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 10,
        lock: { pid: 123, startedAt: "2026-12-02T11:50:00.000Z" },
      },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 5,
        lock: { pid: 123, startedAt: "2026-12-02T09:00:00.000Z" },
      },
      nowMs,
    ),
  );
});

it.effect(
  "scans memory headers, recalls selected files via side-query, and skips alreadySurfaced",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "MEMORY.md"),
        "- [feedback-tests.md](memory/feedback-tests.md) — Use real DB in integration tests\n",
      );
      yield* fs.writeFileString(
        path.join(root, "memory", "feedback-tests.md"),
        [
          "---",
          "name: feedback-tests",
          "description: Always run integration tests against real SQLite",
          "type: feedback",
          "modified: 2026-11-20T00:00:00Z",
          "---",
          "Never mock SQLite in integration tests.",
          "Why: Mocks hid a real migration regression.",
          "How to apply: Use temp SQLite files in server tests.",
        ].join("\n"),
      );

      let selectorCalls = 0;
      const textGenLayer = Layer.mock(TextGeneration.TextGeneration)({
        generateTranscriptionPostProcessing: () => {
          selectorCalls += 1;
          return Effect.succeed({ transcription: '["memory/feedback-tests.md"]' });
        },
      });

      const serviceLayer = MasterMemoryService.layer.pipe(
        Layer.provide(textGenLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const memory = yield* MasterMemoryService.MasterMemoryService;
        const ctx = yield* memory.readMemoryContext(root);
        assert.include(ctx.memoryIndex, "feedback-tests.md");
        assert.equal(ctx.headers.length, 1);
        assert.include(ctx.memoryManifest, "memory/feedback-tests.md [feedback");

        const threadId = ThreadId.make("thread-master-1");
        const modelSelection = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4-mini",
        };
        const firstRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Write integration tests for the new migration",
          modelSelection,
        });
        assert.include(firstRecall, "<recalled_memories>");
        assert.include(firstRecall, "Never mock SQLite in integration tests.");
        assert.include(firstRecall, "verify named files, symbols, or state before acting");
        assert.equal(selectorCalls, 1);

        // Already surfaced in this thread: should not call selector again when no unseen files exist.
        const secondRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Another test question",
          modelSelection,
        });
        assert.equal(secondRecall, "");
        assert.equal(selectorCalls, 1);

        // Clearing surfaced (e.g. after /compact) allows recall again.
        yield* memory.clearSurfaced(threadId);
        const thirdRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Run tests again",
          modelSelection,
        });
        assert.include(thirdRecall, "Never mock SQLite");
        assert.equal(selectorCalls, 2);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);
