import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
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
  assert.equal(result.lineCount, 200);
  assert.include(result.text, "topic-0.md");
  assert.include(result.text, "topic-199.md");
  assert.notInclude(result.text, "topic-200.md");
  assert.include(result.text, "exceeded the 200-line / 25 KB index cap");
});

it("parses YAML frontmatter including multiline folded scalars and validates selected paths strictly", () => {
  const parsed = MasterMemoryService.parseMemoryFrontmatter(
    [
      "---",
      "name: real-db-tests",
      "description: >",
      "  Prefer real sqlite over mocks",
      "  for integration tests",
      "type: feedback",
      "modified: 2026-11-20T00:00:00Z",
      "---",
      "Rule body here.",
    ].join("\n"),
    {
      relativePath: "memory/real-db-tests.md",
      fullPath: "/tmp/master/memory/real-db-tests.md",
      mtimeMs: 0,
    },
  );
  assert.equal(parsed.name, "real-db-tests");
  assert.equal(parsed.type, "feedback");
  assert.equal(parsed.description, "Prefer real sqlite over mocks for integration tests");
  assert.equal(parsed.modifiedAtMs, Date.parse("2026-11-20T00:00:00Z"));

  const allowed = new Set(["memory/a.md", "memory/b.md"]);
  assert.deepStrictEqual(
    MasterMemoryService.validateSelectedMemoryPaths(
      ["memory/a.md", "memory/hallucinated.md", "memory/a.md", "memory/b.md"],
      allowed,
    ),
    ["memory/a.md", "memory/b.md"],
  );
});

it("enforces AutoDream 3 gates (volume, 24h interval, lock)", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00.000Z");
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: null,
        eventsSinceDream: 4,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: null,
        eventsSinceDream: 5,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-12-02T01:00:00.000Z",
        eventsSinceDream: 10,
        completedThreadIds: [],
        lock: null,
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isFalse(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 10,
        completedThreadIds: [],
        lock: { pid: 123, startedAt: "2026-12-02T11:50:00.000Z", claimedThreadIds: [] },
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
  assert.isTrue(
    MasterMemoryService.shouldTriggerAutoDream(
      {
        lastDreamAt: "2026-11-30T00:00:00.000Z",
        eventsSinceDream: 5,
        completedThreadIds: [],
        lock: { pid: 123, startedAt: "2026-12-02T09:00:00.000Z", claimedThreadIds: [] },
        lastDreamDiff: null,
      },
      nowMs,
    ),
  );
});

it.effect(
  "serializes concurrent AutoDream signals, makes lock acquisition mutually exclusive, and preserves in-flight completions",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const memory = yield* MasterMemoryService.MasterMemoryService;

      // 5 distinct threads finishing concurrently must not lose increments.
      const taskIds = [
        "thread-task-1",
        "thread-task-2",
        "thread-task-3",
        "thread-task-4",
        "thread-task-5",
      ];
      yield* Effect.all(
        [
          ...taskIds.map((id) => memory.recordDreamSignal(root, id)),
          memory.recordDreamSignal(root, "thread-task-1"),
        ],
        { concurrency: "unbounded" },
      );

      const afterSignals = yield* memory.readDreamState(root);
      assert.equal(afterSignals.eventsSinceDream, 5);
      assert.equal(afterSignals.completedThreadIds.length, 5);

      // Two concurrent lock acquisitions must be mutually exclusive: exactly one true, one false.
      const [firstLock, secondLock] = yield* Effect.all(
        [memory.tryAcquireDreamLock(root), memory.tryAcquireDreamLock(root)],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual([firstLock, secondLock].toSorted(), [false, true]);

      // A 6th task finishing while /dream is in progress must survive completeDreamPass.
      yield* memory.recordDreamSignal(root, "thread-task-6");
      yield* memory.completeDreamPass(root);

      const afterDream = yield* memory.readDreamState(root);
      assert.equal(afterDream.eventsSinceDream, 1);
      assert.deepStrictEqual(afterDream.completedThreadIds, ["thread-task-6"]);
      assert.isNull(afterDream.lock);
    }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);

it.effect(
  "runs side-query recall through the real TextGeneration structured decoder and distinguishes empty vs unavailable",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "MEMORY.md"),
        "- [feedback-tests.md](memory/feedback-tests.md) - Use real DB in integration tests\n",
      );
      yield* fs.writeFileString(
        path.join(root, "memory", "feedback-tests.md"),
        [
          "---",
          "name: feedback-tests",
          "description: >",
          "  Always run integration tests",
          "  against real SQLite",
          "type: feedback",
          "modified: 2026-11-20T00:00:00Z",
          "---",
          "Never mock SQLite in integration tests.",
          "Why: Mocks hid a real migration regression.",
          "How to apply: Use temp SQLite files in server tests.",
        ].join("\n"),
      );

      let selectorCalls = 0;
      let nextRawReply = '{"paths": ["memory/feedback-tests.md"]}';
      // Exercise the real TextGenerationOperations.fromRunner + decodeJsonReply contract.
      const realTextGen = TextGenerationOperations.fromRunner("TestRunner", (request) => {
        selectorCalls += 1;
        return TextGenerationOperations.decodeJsonReply(request, "TestRunner", nextRawReply);
      });
      const textGenLayer = Layer.succeed(TextGeneration.TextGeneration, realTextGen);

      const serviceLayer = MasterMemoryService.layer.pipe(
        Layer.provide(textGenLayer),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const memory = yield* MasterMemoryService.MasterMemoryService;
        const ctx = yield* memory.readMemoryContext(root);
        assert.include(ctx.memoryIndex, "feedback-tests.md");
        assert.equal(ctx.headers.length, 1);
        assert.equal(
          ctx.headers[0]?.description,
          "Always run integration tests against real SQLite",
        );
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
          headers: ctx.headers,
        });
        assert.equal(firstRecall.status, "recalled");
        if (firstRecall.status === "recalled") {
          assert.include(firstRecall.text, "<recalled_memories>");
          assert.include(firstRecall.text, "Never mock SQLite in integration tests.");
          assert.include(firstRecall.text, "verify named files, symbols, or state before acting");
        }
        assert.equal(selectorCalls, 1);

        // Already surfaced in this thread: should not call selector again when no unseen files exist.
        const secondRecall = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Another test question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(secondRecall.status, "empty");
        assert.equal(selectorCalls, 1);

        // Clearing surfaced (e.g. after /compact) allows recall again; test valid empty JSON reply.
        yield* memory.clearSurfaced(threadId);
        nextRawReply = '{"paths": []}';
        const emptyReply = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Unrelated question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(emptyReply.status, "empty");
        assert.equal(selectorCalls, 2);

        // Invalid structured output must report "unavailable" so caller can fall back to manifest.
        nextRawReply = "not valid json at all";
        const unavailableReply = yield* memory.recallForTurn({
          threadId,
          masterRoot: root,
          query: "Another question",
          modelSelection,
          headers: ctx.headers,
        });
        assert.equal(unavailableReply.status, "unavailable");
        assert.equal(selectorCalls, 3);
      }).pipe(Effect.provide(serviceLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("builds compact diffs across added, modified, and deleted dream files", () => {
  const before = new Map<string, string>([
    ["MEMORY.md", "# Memory\n- old entry\n"],
    ["memory/stale.md", "obsolete\n"],
  ]);
  const after = new Map<string, string>([
    ["MEMORY.md", "# Memory\n- new entry\n"],
    ["memory/fresh.md", "---\nname: fresh\n---\nkeep this\n"],
  ]);

  const diff = MasterMemoryService.buildDreamFileDiff(before, after);
  assert.isNotNull(diff);
  assert.include(diff!, "--- MEMORY.md");
  assert.include(diff!, "- - old entry".replace("- - ", "-- "));
  assert.include(diff!, "+- new entry");
  assert.include(diff!, "+++ memory/fresh.md");
  assert.include(diff!, "--- memory/stale.md\n+++ /dev/null (deleted)");
  assert.isNull(MasterMemoryService.buildDreamFileDiff(after, after));
});

it.effect("persists previous-dream diff across back-to-back dream passes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-02T12:00:00Z"));
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(root, "memory"), { recursive: true });
    yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- old\n");

    const memory = yield* MasterMemoryService.MasterMemoryService;

    // First dream pass sees no prior diff.
    const firstPass = yield* memory.beginDreamPass(root);
    assert.isNull(firstPass.lastDreamDiff);

    // Simulate edits made during the first dream pass.
    yield* fs.writeFileString(path.join(root, "MEMORY.md"), "# Memory\n- updated\n");
    yield* fs.writeFileString(path.join(root, "memory", "prefs.md"), "# Prefs\nconcise\n");
    yield* memory.completeDreamPass(root);

    // Queued second dream pass immediately sees the diff produced by the first pass.
    const secondPass = yield* memory.beginDreamPass(root);
    assert.isNotNull(secondPass.lastDreamDiff);
    assert.include(secondPass.lastDreamDiff!, "MEMORY.md");
    assert.include(secondPass.lastDreamDiff!, "+- updated");
    assert.include(secondPass.lastDreamDiff!, "memory/prefs.md");
  }).pipe(Effect.provide(Layer.provideMerge(MasterMemoryService.layer, NodeServices.layer))),
);
