import assert from "node:assert/strict";
import { test } from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function isToolError(result: unknown): boolean {
  return typeof result === "object" && result !== null && "isError" in result && Boolean((result as { isError?: boolean }).isError);
}

async function withOfflineFetch<T>(fn: () => Promise<T>): Promise<T> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("offline", { status: 503 })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

function makeHarness(overrides?: {
  settings?: Record<string, unknown>;
  prByEnv?: Map<string, Record<string, unknown>>;
  contextTokensByThread?: Map<string, number>;
  diffFilesByEnv?: Map<string, { path: string; changeKind: "modified"; additions: number; deletions: number }[]>;
  execOptionsByThread?: Map<string, { model: string; reasoningLevel: string; serviceTier: string; permissionMode?: string } | null>;
  failThreadExecLookup?: Set<string>;
  onCompact?: (threadId: string) => Promise<void> | void;
}) {
  let threadSeq = 1;
  let envSeq = 1;
  const threads = new Map<string, ReturnType<typeof makeThreadResponse>>();
  const prByEnv = overrides?.prByEnv ?? new Map<string, Record<string, unknown>>();
  const contextTokensByThread = overrides?.contextTokensByThread ?? new Map<string, number>();
  const diffFilesByEnv = overrides?.diffFilesByEnv ?? new Map<string, { path: string; changeKind: "modified"; additions: number; deletions: number }[]>();
  const execOptionsByThread =
    overrides?.execOptionsByThread ??
    new Map<string, { model: string; reasoningLevel: string; serviceTier: string; permissionMode?: string } | null>();
  const failThreadExecLookup = overrides?.failThreadExecLookup ?? new Set<string>();
  const envs = new Map<string, Record<string, unknown>>();
  const threadChangeListeners = new Set<(event: { entity: "thread"; id?: string; changes: string[] }) => void>();

  const { bb, harness } = createFakePluginHost({
    pluginId: "ariadne",
    agentSkillIds: ["ariadne-orchestrate"],
    settings: {
      reconcileSeconds: 60,
      autoReactCi: true,
      ignoredCiChecks: "",
      autoReactConflicts: true,
      autoReactReviews: false,
      notifyPrComments: false,
      ignoredCommentAuthors: "",
      ignoreSlashCommandComments: true,
      ignorePrAuthorComments: false,
      githubTokenCommand: "echo fake-token",
      maxReactionRetries: 2,
      verifyByDefault: true,
      maxVerifyRetries: 1,
      workerRotateTokens: 160_000,
      managerCompactTokens: 140_000,
      stuckMinutes: 30,
      dormantMinutes: 60,
      ...(overrides?.settings ?? {}),
    },
    sdk: {
      subscribe: ((args: { event: string; callback: (event: { entity: "thread"; id?: string; changes: string[] }) => void }) => {
        if (args.event === "thread:changed") {
          threadChangeListeners.add(args.callback);
          return () => threadChangeListeners.delete(args.callback);
        }
        return () => {};
      }) as never,
      projects: {
        get: async ({ projectId }: { projectId: string }) => ({
          id: projectId,
          name: "personal-test",
          kind: "personal",
          gitRemoteUrl: null,
          sources: [],
        }),
        list: async () => [{ id: "proj_p", name: "personal-test", kind: "personal", sources: [] }],
      },
      providers: {
        list: async () => [
          {
            id: "claude-code",
            displayName: "Claude Code",
            available: true,
            capabilities: {},
            maintenance: { health: false, installation: false, usage: false },
            pluginId: "provider-claude-code",
            logoUrl: null,
          },
        ],
        models: async (args) => ({
          providerId: args?.providerId ?? "claude-code",
          models: [
            {
              id: "claude-opus-5-5",
              model: "claude-opus-5-5",
              displayName: "Opus 5.5",
              description: "Most capable",
              isDefault: false,
              supportedReasoningEfforts: [
                { reasoningEffort: "medium", description: "Medium" },
                { reasoningEffort: "high", description: "High" },
              ],
            },
            {
              id: "claude-sonnet-5-5",
              model: "claude-sonnet-5-5",
              displayName: "Sonnet 5.5",
              description: "Fast & capable",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
            },
          ],
          selectedOnlyModels: [],
        }),
      },
      threads: {
        spawn: async (args) => {
          const id = `thr_${threadSeq++}`;
          const envArg = args.environment as { type?: string; environmentId?: string } | undefined;
          const environmentId = envArg?.type === "reuse" && envArg.environmentId ? envArg.environmentId : `env_${envSeq++}`;
          if (!envs.has(environmentId)) {
            envs.set(environmentId, {
              id: environmentId,
              managed: true,
              isWorktree: true,
              projectId: args.projectId,
              path: null,
              branchName: `bb/${id}`,
              defaultBranch: "main",
              lifecycle: { phase: "active", retireAt: null },
            });
          }
          const t = makeThreadResponse({
            id,
            projectId: String(args.projectId ?? "proj_p"),
            ...(typeof args.providerId === "string" ? { providerId: args.providerId } : {}),
            environmentId,
            title: String(args.title ?? id),
            parentThreadId: typeof args.parentThreadId === "string" ? args.parentThreadId : null,
            originPluginId: "ariadne",
            status: "idle",
            visibility: args.visibility ?? "visible",
          });
          threads.set(id, t);
          if (args.model !== undefined || args.reasoningLevel !== undefined || args.serviceTier !== undefined) {
            execOptionsByThread.set(id, {
              model: typeof args.model === "string" ? args.model : "claude-sonnet-5-5",
              reasoningLevel: typeof args.reasoningLevel === "string" ? args.reasoningLevel : "medium",
              serviceTier: typeof args.serviceTier === "string" ? args.serviceTier : "default",
              permissionMode: "full",
            });
          }
          return t;
        },
        list: async (args?: { parentThreadId?: string; archived?: boolean }) => {
          return [...threads.values()].filter((t) => {
            if (args?.parentThreadId !== undefined && t.parentThreadId !== args.parentThreadId) return false;
            if (args?.archived === false && t.archivedAt !== null) return false;
            return t.deletedAt === null;
          });
        },
        get: async ({ threadId }: { threadId: string }) => {
          if (failThreadExecLookup.has(threadId)) throw new Error(`transient thread lookup error for ${threadId}`);
          const t = threads.get(threadId);
          if (!t) throw new Error(`404 thread ${threadId} not found`);
          return t;
        },
        update: async (args: { threadId: string; title?: string | null; parentThreadId?: string | null; model?: string | null; reasoningLevel?: string | null }) => {
          const t = threads.get(args.threadId);
          if (!t) throw new Error(`404 thread ${args.threadId} not found`);
          const next = {
            ...t,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.parentThreadId !== undefined ? { parentThreadId: args.parentThreadId } : {}),
          };
          threads.set(args.threadId, next);
          if (args.model !== undefined || args.reasoningLevel !== undefined) {
            const cur = execOptionsByThread.get(args.threadId) ?? {
              model: "claude-sonnet-5-5",
              reasoningLevel: "medium",
              serviceTier: "default",
              permissionMode: "full",
            };
            execOptionsByThread.set(args.threadId, {
              ...cur,
              ...(typeof args.model === "string" ? { model: args.model } : {}),
              ...(typeof args.reasoningLevel === "string" ? { reasoningLevel: args.reasoningLevel } : {}),
            });
          }
          return { ok: true };
        },
        pin: async ({ threadId }: { threadId: string }) => {
          const t = threads.get(threadId);
          if (t) threads.set(threadId, { ...t, pinnedAt: Date.now() });
          return { ok: true };
        },
        unpin: async ({ threadId }: { threadId: string }) => {
          const t = threads.get(threadId);
          if (t) threads.set(threadId, { ...t, pinnedAt: null });
          return { ok: true };
        },
        defaultExecutionOptions: async ({ threadId }: { threadId: string }) => {
          if (failThreadExecLookup.has(threadId)) throw new Error(`transient exec options error for ${threadId}`);
          if (execOptionsByThread.has(threadId)) {
            const entry = execOptionsByThread.get(threadId) ?? null;
            return entry === null ? null : { permissionMode: "full", ...entry };
          }
          return {
            providerId: threads.get(threadId)?.providerId ?? "claude-code",
            model: "claude-sonnet-5-5",
            reasoningLevel: "medium",
            permissionMode: "full",
            serviceTier: "default",
          };
        },
        updatePluginMetadata: async () => ({}),
        clearContext: async () => ({ ok: true }),
        interactions: {
          list: async () => [],
        },
        send: async () => ({ delivery: "sent" }),
        archive: async ({ threadId }: { threadId: string }) => {
          const t = threads.get(threadId);
          if (t) threads.set(threadId, { ...t, archivedAt: Date.now() });
          return { ok: true };
        },
        delete: async ({ threadId }: { threadId: string }) => {
          const t = threads.get(threadId);
          if (!t) throw new Error(`404 thread ${threadId} not found`);
          threads.set(threadId, { ...t, deletedAt: Date.now() });
          return { ok: true };
        },
        stop: async () => ({ ok: true }),
        compact: async ({ threadId }: { threadId: string }) => {
          await overrides?.onCompact?.(threadId);
          return { ok: true };
        },
        output: async () => ({ output: "worker output summary" }),
        context: async ({ threadId }: { threadId: string }) => {
          const used = contextTokensByThread.get(threadId);
          return {
            usage: used === undefined ? null : { estimated: false, modelContextWindow: 1_000_000, usedTokens: used },
          };
        },
      },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          return (
            envs.get(environmentId) ?? {
              id: environmentId,
              managed: true,
              isWorktree: true,
              projectId: "proj_p",
              path: null,
              branchName: "main",
              defaultBranch: "main",
              lifecycle: { phase: "active", retireAt: null },
            }
          );
        },
        pullRequest: async ({ environmentId }: { environmentId: string }) => {
          const pr = prByEnv.get(environmentId);
          return pr ? { outcome: "available", pullRequest: pr } : { outcome: "absent" };
        },
        diffFiles: async ({ environmentId }: { environmentId: string }) => {
          const files = diffFilesByEnv.get(environmentId) ?? [];
          return {
            outcome: "available",
            files: files.map((f) => ({
              ...f,
              binary: false,
              loadMode: "auto",
              origin: "tracked",
              previousPath: null,
            })),
            initialPatches: [],
            mergeBaseRef: "main",
            shortstat: files.length > 0 ? `${files.length} files changed` : "",
            truncated: false,
          };
        },
        status: async () => ({ outcome: "unavailable", message: "none" }),
      },
    },
  });

  const emitThreadChanged = async (id: string, changes: string[]) => {
    for (const listener of threadChangeListeners) {
      listener({ entity: "thread", id, changes });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  return { bb, harness, threads, envs, prByEnv, contextTokensByThread, diffFilesByEnv, emitThreadChanged };
}

test("queued dependencies dispatch automatically when upstream completes and preserve sidebar nesting", async () => {
  const { bb, harness } = makeHarness();
  await plugin(bb);

  const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
    name: "stack",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  const res1 = await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Part 1", prompt: "Build part 1", verifyMode: "off" },
    { threadId: ariadneThreadId },
  );
  const task1Id = /task (t_[a-z0-9]+)/.exec(String(res1))![1]!;

  // Part 2 depends on Part 1 -> queued until Part 1 finishes.
  const res2 = await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Part 2", prompt: "Build part 2", dependsOn: [task1Id], verifyMode: "off" },
    { threadId: ariadneThreadId },
  );
  assert.match(String(res2), /Queued task/);

  // Independent tasks dispatch immediately without an Ariadne worker cap.
  for (const title of ["Extra 1", "Extra 2", "Extra 3"]) {
    const res = await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title, prompt: `Build ${title}`, verifyMode: "off" },
      { threadId: ariadneThreadId },
    );
    assert.match(String(res), /Spawned worker/);
  }

  let board = (await harness.behavior.callRpc("board", { workstream: "stack" })) as { tasks: { id: string; title: string; status: string; workerThreadId: string | null }[] };
  const t1 = board.tasks.find((t) => t.id === task1Id)!;
  const t2 = board.tasks.find((t) => t.title === "Part 2")!;
  assert.equal(t1.status, "running");
  assert.equal(t2.status, "queued");
  assert.equal(t2.workerThreadId, null);
  assert.equal(board.tasks.filter((t) => t.status === "running").length, 4);

  // Verify nested parentThreadId on Part 1 worker.
  const spawns = harness.inspection.sdk.callsTo("threads.spawn");
  const worker1Spawn = spawns[1]![0] as { parentThreadId?: string };
  assert.equal(worker1Spawn.parentThreadId, ariadneThreadId);

  // Part 1 reports done -> reconciler automatically dispatches Part 2 nested under Ariadne.
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Part 1 finished" },
    { threadId: t1.workerThreadId! },
  );
  await harness.behavior.runCli(["reconcile"]);

  board = (await harness.behavior.callRpc("board", { workstream: "stack" })) as { tasks: { id: string; title: string; status: string; workerThreadId: string | null }[] };
  const t2After = board.tasks.find((t) => t.id === t2.id)!;
  assert.equal(t2After.status, "running");
  assert.ok(t2After.workerThreadId !== null);
  const worker2Spawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)![0] as { parentThreadId?: string };
  assert.equal(worker2Spawn.parentThreadId, ariadneThreadId);

  await harness.lifecycle.dispose();
});

test("clean-context hidden verifier loops failure back to worker and passes to in-review without parentThreadId", async () => {
  const { bb, harness, diffFilesByEnv } = makeHarness();
  await plugin(bb);

  const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
    name: "qa",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Feature X", prompt: "Implement X" },
    { threadId: ariadneThreadId },
  );
  const board0 = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  };
  const task = board0.tasks[0]!;
  diffFilesByEnv.set(task.environmentId, [{ path: "src/x.ts", changeKind: "modified", additions: 10, deletions: 2 }]);

  // Worker opens PR and reports done -> triggers hidden clean-context verifier reusing environmentId.
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "pr-opened", note: "Opened draft PR", prUrl: "https://github.com/o/r/pull/10" },
    { threadId: task.workerThreadId },
  );
  const doneReply = await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Implemented X and tests pass" },
    { threadId: task.workerThreadId },
  );
  assert.match(String(doneReply), /clean-context verification/);

  const verifierSpawn = harness.inspection.sdk.callsTo("threads.spawn")[2]![0] as {
    visibility?: string;
    parentThreadId?: string;
    environment?: { type: string; environmentId: string };
  };
  assert.equal(verifierSpawn.visibility, "hidden");
  assert.equal(verifierSpawn.parentThreadId, undefined, "verifier stays detached from parentThreadId");
  assert.deepEqual(verifierSpawn.environment, { type: "reuse", environmentId: task.environmentId });

  const boardVerifying = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { id: string; status: string; runs: { role: string; threadId: string; status: string }[] }[];
  };
  assert.equal(boardVerifying.tasks[0]!.status, "verifying");
  const verifier1 = boardVerifying.tasks[0]!.runs.find((r) => r.role === "verifier")!;

  // Verifier configure() receives only ariadne_verify_verdict.
  const cfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: verifier1.threadId },
      pluginMetadata: { role: "verifier", taskId: task.id, workstream: "qa" },
    }),
  );
  assert.deepEqual(
    cfg.tools.map((t) => t.name),
    ["ariadne_verify_verdict"],
  );

  // Reconciling immediately after spawn must NOT prematurely fail a freshly spawned verifier.
  await harness.behavior.runCli(["reconcile"]);
  const boardStillVerifying = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { id: string; status: string; runs: { role: string; threadId: string; status: string }[] }[];
  };
  assert.equal(boardStillVerifying.tasks[0]!.status, "verifying");

  // Verifier rejects -> findings route back to worker; tool call must NOT call threads.stop mid-turn.
  const stopsBeforeVerdict = harness.inspection.sdk.callsTo("threads.stop").length;
  await harness.behavior.callAgentTool(
    "ariadne_verify_verdict",
    { verdict: "fail", summary: "Missing null check", issues: ["src/x.ts:12 panics on null"] },
    { threadId: verifier1.threadId },
  );
  assert.equal(harness.inspection.sdk.callsTo("threads.stop").length, stopsBeforeVerdict, "must not abort verifier mid-tool-call");
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: verifier1.threadId, originPluginId: "ariadne", visibility: "hidden" }),
    lastAssistantText: null,
  });
  assert.ok(
    harness.inspection.sdk.callsTo("threads.archive").some((c) => (c[0] as { threadId: string }).threadId === verifier1.threadId),
    "settled verifier archives cleanly on thread.idle",
  );
  let boardAfterFail = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { status: string; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(boardAfterFail.tasks[0]!.status, "running");
  assert.equal(boardAfterFail.tasks[0]!.runs.find((r) => r.threadId === verifier1.threadId)?.status, "rejected");

  // Worker fixes and reports done again -> second verifier passes -> task moves to in-review.
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Fixed null check" },
    { threadId: task.workerThreadId },
  );
  const boardVerifying2 = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { runs: { role: string; threadId: string; status: string }[] }[];
  };
  const verifier2 = boardVerifying2.tasks[0]!.runs.find((r) => r.role === "verifier" && r.status === "running")!;
  await harness.behavior.callAgentTool(
    "ariadne_verify_verdict",
    { verdict: "pass", summary: "Diff and tests verified", checksRun: "npm test" },
    { threadId: verifier2.threadId },
  );
  const boardPassed = (await harness.behavior.callRpc("board", { workstream: "qa" })) as {
    tasks: { status: string; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(boardPassed.tasks[0]!.status, "in-review");
  assert.equal(boardPassed.tasks[0]!.runs.find((r) => r.threadId === verifier2.threadId)?.status, "passed");

  await harness.lifecycle.dispose();
});

test("durable timer watch parks worker in waiting and wakes it on reconcile; rotation preserves worktree", async () => {
  const { bb, harness, contextTokensByThread, threads } = makeHarness();
  await plugin(bb);

  const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
    name: "ops",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Wait & rotate", prompt: "Deploy and check", verifyMode: "off" },
    { threadId: ariadneThreadId },
  );
  const board0 = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  };
  const task = board0.tasks[0]!;
  const origWorker = task.workerThreadId;

  // Worker registers an already-due timer watch -> moves to waiting.
  await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: String(Date.now() - 1000), resumePrompt: "Verify rollout metrics" },
    { threadId: origWorker },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { status: string; workerThreadId: string; watches: { id: string; status: string }[]; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(board.tasks[0]!.status, "waiting");
  assert.equal(board.tasks[0]!.watches[0]!.status, "active");

  // Simulate high worker context (180k >= 160k) -> triggering watch rotates to a fresh nested run on the same worktree!
  contextTokensByThread.set(origWorker, 180_000);
  await harness.behavior.runCli(["reconcile"]);

  board = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { status: string; workerThreadId: string; watches: { id: string; status: string }[]; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(board.tasks[0]!.status, "running");
  assert.equal(board.tasks[0]!.watches[0]!.status, "triggered");
  assert.notEqual(board.tasks[0]!.workerThreadId, origWorker, "rotated to fresh worker thread");
  assert.equal(board.tasks[0]!.runs.find((r) => r.threadId === origWorker)?.status, "superseded");

  // Emitting thread.archived for the superseded worker MUST NOT drop the task!
  await harness.behavior.emitThreadEvent("thread.archived", {
    thread: threads.get(origWorker)!,
  });
  board = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { status: string; workerThreadId: string; watches: { id: string; status: string }[]; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(board.tasks[0]!.status, "running");

  // Cancelling the last active watch on a waiting task moves it out of waiting into blocked.
  const activeWorker = board.tasks[0]!.workerThreadId;
  await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: "2h", resumePrompt: "Check later" },
    { threadId: activeWorker },
  );
  board = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { status: string; workerThreadId: string; watches: { id: string; status: string }[]; runs: { threadId: string; status: string }[] }[];
  };
  const pendingWatch = board.tasks[0]!.watches.find((w) => w.status === "active")!;
  assert.equal(board.tasks[0]!.status, "waiting");
  await harness.behavior.callRpc("watch_cancel", { watchId: pendingWatch.id });
  board = (await harness.behavior.callRpc("board", { workstream: "ops" })) as {
    tasks: { status: string; workerThreadId: string; watches: { id: string; status: string }[]; runs: { threadId: string; status: string }[] }[];
  };
  assert.equal(board.tasks[0]!.status, "blocked");

  await harness.lifecycle.dispose();
});

test("CI failure auto-fixes up to maxReactionRetries then escalates, and heavy idle manager auto-compacts", async () => {
  await withOfflineFetch(async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const contextTokensByThread = new Map<string, number>();
  const { bb, harness } = makeHarness({
    settings: { maxReactionRetries: 1, managerCompactTokens: 140_000 },
    prByEnv,
    contextTokensByThread,
  });
  await plugin(bb);

  const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
    name: "ci",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Fix bug", prompt: "Fix it", verifyMode: "off" },
    { threadId: ariadneThreadId },
  );
  const board0 = (await harness.behavior.callRpc("board", { workstream: "ci" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  };
  const task = board0.tasks[0]!;

  // First failing CI observation -> auto-steers worker (attempt 1/1).
  prByEnv.set(task.environmentId, {
    number: 99,
    title: "Fix bug",
    url: "https://github.com/o/r/pull/99",
    state: "open",
    attention: "checks_failed",
    checks: { state: "failing", passedCount: 1, failedCount: 1, pendingCount: 0, totalCount: 2 },
    updatedAt: "2026-11-24T10:00:00Z",
    review: { state: "none", reviewRequestCount: 0 },
    mergeability: { state: "mergeable", mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE" },
    autoMerge: false,
    baseRefName: "main",
    headRefName: "fix",
    inMergeQueue: false,
  });
  contextTokensByThread.set(ariadneThreadId, 150_000);

  await harness.behavior.runCli(["reconcile"]);
  const sendsAfterFirst = harness.inspection.sdk.callsTo("threads.send");
  assert.ok(
    sendsAfterFirst.some((c) => (c[0] as { threadId: string }).threadId === task.workerThreadId),
    "worker should be auto-steered on first CI failure",
  );
  assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 1, "heavy idle manager auto-compacted");

  // Second distinct failing CI run (budget 1/1 exhausted) -> escalates to Ariadne instead of steering worker again.
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    updatedAt: "2026-11-24T10:15:00Z",
  });
  const sendsBeforeSecond = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  const newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBeforeSecond);
  assert.ok(
    newSends.some((c) => (c[0] as { threadId: string }).threadId === ariadneThreadId),
    "Ariadne should receive escalation once retry cap is reached",
  );
  assert.ok(
    !newSends.some((c) => (c[0] as { threadId: string }).threadId === task.workerThreadId),
    "worker must not be steered past maxReactionRetries",
  );

  await harness.lifecycle.dispose();
  });
});

test("Ariadne controls its own session, model, compaction, defaults and live settings via ariadne_session", async () => {
  const { bb, harness, threads } = makeHarness();
  await plugin(bb);

  const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
    name: "self-ctrl",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  const modelsOut = String(
    await harness.behavior.callAgentTool("ariadne_session", { action: "models" }, { threadId: ariadneThreadId }),
  );
  assert.match(modelsOut, /claude-opus-5-5/);

  await harness.behavior.callAgentTool(
    "ariadne_session",
    { action: "update", model: "claude-opus-5-5", reasoningLevel: "high", title: "Renamed stream", pinned: false },
    { threadId: ariadneThreadId },
  );
  const updateCall = harness.inspection.sdk.callsTo("threads.update").at(-1)?.[0] as {
    threadId: string;
    model?: string;
    reasoningLevel?: string;
    title?: string;
  };
  assert.equal(updateCall.threadId, ariadneThreadId);
  assert.equal(updateCall.model, "claude-opus-5-5");
  assert.equal(updateCall.reasoningLevel, "high");
  assert.equal(updateCall.title, "🧶 Renamed stream");
  assert.equal(harness.inspection.sdk.callsTo("threads.unpin").length, 1);

  // Self-compact defers until thread.idle so Ariadne never interrupts its own turn.
  const compactsBefore = harness.inspection.sdk.callsTo("threads.compact").length;
  await harness.behavior.callAgentTool("ariadne_session", { action: "compact" }, { threadId: ariadneThreadId });
  assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, compactsBefore);
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: threads.get(ariadneThreadId)!,
    lastAssistantText: "Compacting now.",
  });
  assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, compactsBefore + 1);

  // Update workstream worker defaults, links, and live orchestrator config.
  await harness.behavior.callAgentTool(
    "ariadne_session",
    {
      action: "set-defaults",
      workerModel: "claude-opus-5-5",
      workerReasoningLevel: "high",
      addLinks: ["https://jira.example/CHAT-1"],
    },
    { threadId: ariadneThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_session",
    { action: "set-config", configPatch: { reconcileSeconds: 45, verifyByDefault: false } },
    { threadId: ariadneThreadId },
  );
  const statusOut = String(
    await harness.behavior.callAgentTool("ariadne_session", { action: "status" }, { threadId: ariadneThreadId }),
  );
  assert.match(statusOut, /reconcileSeconds=45/);
  assert.match(statusOut, /verifyByDefault=false/);
  assert.match(statusOut, /https:\/\/jira\.example\/CHAT-1/);

  await harness.lifecycle.dispose();
});

test("normal thread adopts into Ariadne via skill+CLI, reloads on idle, and threads move into and out of Ariadne", async () => {
  const { bb, harness, threads } = makeHarness();
  await plugin(bb);

  // Normal standalone thread gets the ariadne-orchestrate skill; side-chat forks do not.
  const normalThread = makeThreadResponse({
    id: "thr_norm",
    projectId: "proj_p",
    environmentId: "env_norm",
    title: "Investigate auth bug",
    parentThreadId: null,
    originPluginId: null,
    status: "active",
    visibility: "visible",
  });
  const existingChild = makeThreadResponse({
    id: "thr_child0",
    projectId: "proj_p",
    environmentId: "env_child0",
    title: "Existing helper thread",
    parentThreadId: "thr_norm",
    originPluginId: null,
    status: "idle",
    visibility: "visible",
  });
  const sideThread = makeThreadResponse({
    id: "thr_side",
    projectId: "proj_p",
    environmentId: "env_side",
    title: "Standalone investigation",
    parentThreadId: null,
    originPluginId: null,
    status: "idle",
    visibility: "visible",
  });
  threads.set(normalThread.id, normalThread);
  threads.set(existingChild.id, existingChild);
  threads.set(sideThread.id, sideThread);

  const normalCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: normalThread.id } }),
  );
  assert.deepEqual(normalCfg.skills, ["ariadne-orchestrate"]);
  assert.deepEqual(normalCfg.tools, []);

  const forkCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({
      thread: { id: "thr_fork" },
      origin: { kind: "fork", pluginId: "side-chat" },
    }),
  );
  assert.deepEqual(forkCfg.skills, []);

  // Adopt normalThread via CLI with --continue (simulating agent following ariadne-orchestrate skill).
  const adoptRes = await harness.behavior.runCli(
    ["adopt", "auth-bug", "--continue", "Split this into PRs"],
    { threadId: normalThread.id, projectId: "proj_p" },
  );
  assert.equal(adoptRes.exitCode, 0);
  assert.match(adoptRes.stdout ?? "", /Adopted thr_norm as Ariadne workstream "auth-bug"/);
  assert.match(adoptRes.stdout ?? "", /Adopted 1 existing child thread/);
  assert.equal(threads.get(normalThread.id)?.title, "🧶 Investigate auth bug");

  // Once normalThread ends its turn, thread.idle reloads its runtime (stop) and sends the --continue wake!
  const stopsBefore = harness.inspection.sdk.callsTo("threads.stop").length;
  const sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get(normalThread.id)!, status: "idle" },
    lastAssistantText: "Switching to Ariadne now.",
  });
  assert.ok(
    harness.inspection.sdk
      .callsTo("threads.stop")
      .slice(stopsBefore)
      .some((c) => (c[0] as { threadId: string }).threadId === normalThread.id),
    "idle handler releases runtime so new tools take effect",
  );
  assert.ok(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .some((c) => (c[0] as { threadId: string }).threadId === normalThread.id),
    "idle handler delivers --continue wake after reload",
  );

  // Adopted Ariadne thread now receives full Ariadne tools from configure().
  const adoptedCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: normalThread.id } }),
  );
  assert.ok(adoptedCfg.tools.some((t) => t.name === "ariadne_session"));
  assert.ok(adoptedCfg.tools.some((t) => t.name === "ariadne_adopt_worker"));

  // Dragging a standalone thread UNDER Ariadne in BB sidebar (parentThreadId = normalThread.id) auto-adopts it!
  threads.set(sideThread.id, { ...threads.get(sideThread.id)!, parentThreadId: normalThread.id });
  await harness.behavior.runCli(["reconcile"]);
  let board = (await harness.behavior.callRpc("board", { workstream: "auth-bug" })) as {
    tasks: { id: string; workerThreadId: string | null; status: string; title: string }[];
  };
  const adoptedSide = board.tasks.find((t) => t.workerThreadId === sideThread.id);
  assert.ok(adoptedSide !== undefined, "reparented standalone thread auto-adopted as Ariadne subthread");
  assert.equal(threads.get(sideThread.id)?.title, "🧵 Standalone investigation");

  const sideWorkerCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: sideThread.id } }),
  );
  assert.ok(sideWorkerCfg.tools.some((t) => t.name === "ariadne_report"));

  // Dragging that worker OUT of Ariadne (parentThreadId = null) auto-detaches it back to a normal standalone thread!
  threads.set(sideThread.id, { ...threads.get(sideThread.id)!, parentThreadId: null });
  await harness.behavior.runCli(["reconcile"]);
  board = (await harness.behavior.callRpc("board", { workstream: "auth-bug" })) as {
    tasks: { id: string; workerThreadId: string | null; status: string; title: string }[];
  };
  assert.equal(board.tasks.find((t) => t.id === adoptedSide.id)?.workerThreadId, null);
  assert.equal(threads.get(sideThread.id)?.title, "Standalone investigation");
  assert.equal(threads.get(sideThread.id)?.archivedAt, null, "detaching must NOT archive the standalone thread");

  const detachedCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: sideThread.id } }),
  );
  assert.deepEqual(detachedCfg.tools, []);
  assert.deepEqual(detachedCfg.skills, ["ariadne-orchestrate"]);

  // Ariadne can also switch a worker's model live and detach itself back to a normal thread!
  const childTask = board.tasks.find((t) => t.workerThreadId === existingChild.id)!;
  await harness.behavior.callAgentTool(
    "ariadne_steer",
    { taskId: childTask.id, model: "claude-opus-5-5", reasoningLevel: "high" },
    { threadId: normalThread.id },
  );
  assert.ok(
    harness.inspection.sdk
      .callsTo("threads.update")
      .some((c) => {
        const arg = c[0] as { threadId: string; model?: string };
        return arg.threadId === existingChild.id && arg.model === "claude-opus-5-5";
      }),
    "ariadne_steer updates worker model live",
  );

  await harness.behavior.callAgentTool("ariadne_session", { action: "detach" }, { threadId: normalThread.id });
  const afterDetachCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: normalThread.id } }),
  );
  assert.deepEqual(afterDetachCfg.tools, []);
  assert.deepEqual(afterDetachCfg.skills, ["ariadne-orchestrate"]);

  await harness.lifecycle.dispose();
});

test("renaming Ariadne and worker threads preserves yarn/thread marks and syncs workstream and task titles", async () => {
  const { bb, harness, threads, emitThreadChanged } = makeHarness();
  await plugin(bb);
  const service = harness.behavior.runService("reconciler");
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Brand new normal thread with null title and fallback "become an ariadne thread".
  const freshThread = makeThreadResponse({
    id: "thr_fresh",
    projectId: "proj_p",
    environmentId: "env_fresh",
    title: null,
    titleFallback: "become an ariadne thread",
    parentThreadId: null,
    originPluginId: null,
    status: "idle",
    visibility: "visible",
  });
  threads.set(freshThread.id, freshThread);

  // Adopting with an explicit name uses that name rather than titleFallback ("become an ariadne thread").
  const adoptRes = await harness.behavior.runCli(["adopt", "personal-workstream"], {
    threadId: freshThread.id,
    projectId: "proj_p",
  });
  assert.equal(adoptRes.exitCode, 0);
  assert.equal(threads.get(freshThread.id)?.title, "🧶 personal-workstream");

  // Updating via ariadne_session updates BOTH the thread title and the workstream display title in overview.
  await harness.behavior.callAgentTool(
    "ariadne_session",
    { action: "update", title: "slack-storage-cross-dc" },
    { threadId: freshThread.id },
  );
  assert.equal(threads.get(freshThread.id)?.title, "🧶 slack-storage-cross-dc");
  let overview = (await harness.behavior.callRpc("overview", null)) as {
    workstreams: { name: string; title: string }[];
  };
  assert.equal(overview.workstreams.find((w) => w.name === "personal-workstream")?.title, "slack-storage-cross-dc");

  // Renaming the Ariadne thread in BB without typing 🧶 preserves 🧶 and updates the Ariadne tab title.
  threads.set(freshThread.id, { ...threads.get(freshThread.id)!, title: "Cross-DC storage rollout" });
  await emitThreadChanged(freshThread.id, ["title-changed"]);
  assert.equal(threads.get(freshThread.id)?.title, "🧶 Cross-DC storage rollout");
  overview = (await harness.behavior.callRpc("overview", null)) as {
    workstreams: { name: string; title: string }[];
  };
  assert.equal(overview.workstreams.find((w) => w.name === "personal-workstream")?.title, "Cross-DC storage rollout");

  // Spawning a worker and renaming it in BB without typing 🧵 preserves 🧵 and updates the task title on the board.
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Initial worker task", prompt: "Do work" },
    { threadId: freshThread.id },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "personal-workstream" })) as {
    tasks: { id: string; title: string; workerThreadId: string | null }[];
  };
  const workerId = board.tasks[0]!.workerThreadId!;
  assert.equal(threads.get(workerId)?.title, "🧵 Initial worker task");

  threads.set(workerId, { ...threads.get(workerId)!, title: "Fix webhook retry" });
  await emitThreadChanged(workerId, ["title-changed"]);
  assert.equal(threads.get(workerId)?.title, "🧵 Fix webhook retry");
  board = (await harness.behavior.callRpc("board", { workstream: "personal-workstream" })) as {
    tasks: { id: string; title: string; workerThreadId: string | null }[];
  };
  assert.equal(board.tasks[0]!.title, "Fix webhook retry");

  // Reconciler also self-heals any pre-existing title drift without waiting for a realtime event.
  threads.set(freshThread.id, { ...threads.get(freshThread.id)!, title: "Renamed while offline" });
  threads.set(workerId, { ...threads.get(workerId)!, title: "Worker renamed while offline" });
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(threads.get(freshThread.id)?.title, "🧶 Renamed while offline");
  assert.equal(threads.get(workerId)?.title, "🧵 Worker renamed while offline");
  overview = (await harness.behavior.callRpc("overview", null)) as {
    workstreams: { name: string; title: string }[];
  };
  assert.equal(overview.workstreams.find((w) => w.name === "personal-workstream")?.title, "Renamed while offline");
  board = (await harness.behavior.callRpc("board", { workstream: "personal-workstream" })) as {
    tasks: { id: string; title: string; workerThreadId: string | null }[];
  };
  assert.equal(board.tasks[0]!.title, "Worker renamed while offline");

  // Detaching strips 🧶 and a subsequent title-changed event does NOT put 🧶 back.
  await harness.behavior.callAgentTool("ariadne_session", { action: "detach" }, { threadId: freshThread.id });
  assert.equal(threads.get(freshThread.id)?.title, "Renamed while offline");
  await emitThreadChanged(freshThread.id, ["title-changed"]);
  assert.equal(threads.get(freshThread.id)?.title, "Renamed while offline");

  service.controller.abort();
  await service.done;
  await harness.lifecycle.dispose();
});

test("manager-owned watches survive done tasks, wake Ariadne, and workstream-level watches appear on the board", async () => {
  const { bb, harness, threads } = makeHarness();
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "watch-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Fix PR", prompt: "Fix it", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "watch-ws" })) as {
    tasks: { id: string; status: string; workerThreadId: string }[];
    watches: { id: string; owner: string; taskId: string | null }[];
  };
  const taskId = board.tasks[0]!.id;
  const workerId = board.tasks[0]!.workerThreadId;

  // Worker reports done -> task becomes "done".
  await harness.behavior.callAgentTool("ariadne_report", { status: "done", note: "Pushed fix" }, { threadId: workerId });

  // Ariadne registers a watch on an already-done task
  // AND a workstream-level watch with no taskId.
  const pastTarget = String(Date.now() - 1000);
  const resTaskWatch = await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: pastTarget, taskId, resumePrompt: "Mark #42 ready for review" },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(resTaskWatch), false);
  assert.match(JSON.stringify(resTaskWatch), /wakes ariadne/);

  const resWsWatch = await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: "2h", resumePrompt: "Follow up on reviews" },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(resWsWatch), false);

  // Worker-targeted watch on a done task is explicitly rejected instead of silently cancelled later.
  const resBadWorkerWatch = await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: "1h", taskId, wake: "worker", resumePrompt: "nope" },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(resBadWorkerWatch), true);

  // Workstream-level watch appears in both board RPC and ariadne_board output.
  board = (await harness.behavior.callRpc("board", { workstream: "watch-ws" })) as {
    tasks: { id: string; status: string; workerThreadId: string }[];
    watches: { id: string; owner: string; taskId: string | null }[];
  };
  assert.equal(board.watches.length, 1);
  assert.equal(board.watches[0]!.owner, "ariadne");
  assert.equal(board.watches[0]!.taskId, null);

  // Reconcile triggers the due watch on the done task and wakes ARIADNE (not the old worker!).
  const sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  const newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
  assert.ok(
    newSends.some((c) => {
      const arg = c[0] as { threadId: string; input: { text: string }[] };
      return arg.threadId === ws.ariadneThreadId && arg.input[0]?.text.includes("Mark #42 ready for review");
    }),
    "due manager watch on done task must fire and wake Ariadne",
  );
  assert.ok(
    !newSends.some((c) => (c[0] as { threadId: string }).threadId === workerId),
    "manager-owned watch must NOT wake the old worker thread",
  );

  // Keep lint happy on threads reference
  assert.ok(threads.has(ws.ariadneThreadId));
  await harness.lifecycle.dispose();
});

test("settled handoff fires only when Ariadne went silent, draft PR green notifies once, and transient manager failures retry cleanly", async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const { bb, harness, threads } = makeHarness({ prByEnv });
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "handoff-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Build feature", prompt: "Implement", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  const board = (await harness.behavior.callRpc("board", { workstream: "handoff-ws" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  };
  const task = board.tasks[0]!;

  // Worker opens a draft PR with pending checks -> quiet.
  prByEnv.set(task.environmentId, {
    number: 42,
    title: "Add feature",
    url: "https://github.com/acme/app/pull/42",
    state: "open",
    attention: "draft",
    checks: { state: "pending", passedCount: 1, failedCount: 0, pendingCount: 2 },
    updatedAt: "2026-11-26T05:00:00Z",
    review: { state: "none" },
    mergeability: { state: "mergeable" },
  });
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Opened draft PR", prUrl: "https://github.com/acme/app/pull/42" },
    { threadId: task.workerThreadId },
  );

  // Simulate Ariadne finishing its turn silently (no visible text) after task moved to in-review.
  await harness.behavior.emitThreadEvent("thread.idle", {
    thread: { ...threads.get(ws.ariadneThreadId)!, status: "idle" },
    lastAssistantText: "",
  });

  // First reconcile observes 0 active tasks/watches and enters the 5s settling grace window.
  const realNow = Date.now;
  let clockOffset = 0;
  Date.now = () => realNow() + clockOffset;
  try {
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0, "waits out 5s settling grace");

    // Advance clock past SETTLED_GRACE_MS (5s) and reconcile -> settled handoff fires once!
    clockOffset += 10_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    let newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    assert.ok(
      newSends.some((c) => {
        const arg = c[0] as { threadId: string; input: { text: string }[] };
        return arg.threadId === ws.ariadneThreadId && arg.input[0]?.text.includes("Workstream settled");
      }),
      "settled handoff wakes Ariadne when it ended silently",
    );

    // Second reconcile stays quiet (deduped).
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    assert.equal(newSends.length, 0, "settled handoff must not repeat");

    // Verify anti-spam: when another wave finishes AND Ariadne posts a visible reply, no settled wake fires.
    await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title: "Second task", prompt: "Do second thing", verifyMode: "off" },
      { threadId: ws.ariadneThreadId },
    );
    const board2 = (await harness.behavior.callRpc("board", { workstream: "handoff-ws" })) as {
      tasks: { id: string; title: string; workerThreadId: string }[];
    };
    const secondTask = board2.tasks.find((t) => t.title === "Second task")!;
    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "done", note: "Second task complete" },
      { threadId: secondTask.workerThreadId },
    );
    // Mark harvested so harvest digest does not fire, and simulate visible reply from Ariadne after settling starts.
    await harness.behavior.callAgentTool(
      "ariadne_task_update",
      { taskId: secondTask.id, harvested: true },
      { threadId: ws.ariadneThreadId },
    );
    await harness.behavior.runCli(["reconcile"]);
    clockOffset += 1_000;
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: { ...threads.get(ws.ariadneThreadId)!, status: "idle" },
      lastAssistantText: "Second task is done; here is the wrap-up.",
    });
    clockOffset += 10_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(
      harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length,
      0,
      "no settled wake when Ariadne already sent a visible reply",
    );

    // Draft PR checks flip green -> notifies Ariadne once!
    prByEnv.set(task.environmentId, {
      number: 42,
      title: "Add feature",
      url: "https://github.com/acme/app/pull/42",
      state: "open",
      attention: "draft",
      checks: { state: "passing", passedCount: 5, failedCount: 0, pendingCount: 0 },
      updatedAt: "2026-11-26T05:05:00Z",
      review: { state: "none" },
      mergeability: { state: "mergeable" },
    });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    assert.ok(
      newSends.some((c) => {
        const arg = c[0] as { threadId: string; input: { text: string }[] };
        return arg.threadId === ws.ariadneThreadId && arg.input[0]?.text.includes("Draft PR #42 checks are passing");
      }),
      "draft PR green notifies Ariadne once",
    );

    // Next tick while still green -> quiet.
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // Manager hits a transient 503 failure -> schedules retry after 30s, wakes Ariadne, then clears on idle.
    threads.set(ws.ariadneThreadId, { ...threads.get(ws.ariadneThreadId)!, status: "error" });
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: threads.get(ws.ariadneThreadId)!,
      error: "API Error: 503 AI Gateway requires a foreground login. This is temporary.",
    });

    // Before 30s backoff elapses: no retry yet.
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // After 31s backoff: retry fires once!
    clockOffset += 31_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    assert.ok(
      newSends.some((c) => {
        const arg = c[0] as { threadId: string; input: { text: string }[] };
        return arg.threadId === ws.ariadneThreadId && arg.input[0]?.text.includes("Automatic recovery after a transient turn failure");
      }),
      "transient manager failure triggers automatic recovery retry",
    );

    // Non-transient failure does NOT schedule retry.
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: { ...threads.get(ws.ariadneThreadId)!, status: "idle" },
      lastAssistantText: "Recovered and ready.",
    });
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: threads.get(ws.ariadneThreadId)!,
      error: "Invalid parameter: unknown model",
    });
    clockOffset += 120_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
  } finally {
    Date.now = realNow;
  }

  await harness.lifecycle.dispose();
});

test("ariadne_delete_thread deletes completed/unneeded threads in this workstream safely and keeps board history", async () => {
  const { bb, harness, threads } = makeHarness();
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "cleanup-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  // Unrelated thread outside this workstream.
  const outsider = makeThreadResponse({
    id: "thr_outsider",
    projectId: "proj_p",
    environmentId: "env_out",
    title: "Personal chat",
    parentThreadId: null,
    originPluginId: null,
    status: "idle",
  });
  threads.set(outsider.id, outsider);

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "One-off review", prompt: "Review PRs", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "cleanup-ws" })) as {
    tasks: { id: string; status: string; workerThreadId: string | null }[];
  };
  const taskId = board.tasks[0]!.id;
  const workerId = board.tasks[0]!.workerThreadId!;

  // Refuses deleting the manager thread itself.
  const delSelf = await harness.behavior.callAgentTool(
    "ariadne_delete_thread",
    { threadId: ws.ariadneThreadId },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(delSelf), true);

  // Refuses deleting unrelated threads outside this workstream.
  const delOutsider = await harness.behavior.callAgentTool(
    "ariadne_delete_thread",
    { threadId: outsider.id },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(delOutsider), true);
  assert.equal(threads.get(outsider.id)?.deletedAt, null);

  // Refuses deleting a still-running worker task unless force=true.
  const delRunning = await harness.behavior.callAgentTool(
    "ariadne_delete_thread",
    { taskId },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(delRunning), true);
  assert.equal(threads.get(workerId)?.deletedAt, null);

  // Once worker finishes (done), Ariadne can delete its thread while keeping the completed task on the board.
  await harness.behavior.callAgentTool("ariadne_report", { status: "done", note: "Review complete" }, { threadId: workerId });
  const delDone = await harness.behavior.callAgentTool(
    "ariadne_delete_thread",
    { taskId, reason: "Review harvested" },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(delDone), false);
  assert.notEqual(threads.get(workerId)?.deletedAt, null, "completed worker thread was deleted");

  board = (await harness.behavior.callRpc("board", { workstream: "cleanup-ws" })) as {
    tasks: { id: string; status: string; workerThreadId: string | null }[];
  };
  assert.equal(board.tasks[0]!.status, "done", "task stays done on the board instead of dropped");
  assert.equal(board.tasks[0]!.workerThreadId, null);

  await harness.lifecycle.dispose();
});

test("personal-workspace tasks fall back to task.prUrl via GitHub API and stalled pr-checks watches alert Ariadne once", async () => {
  const { bb, harness } = makeHarness({
    settings: {
      githubTokenCommand: "echo fake-token",
      stuckMinutes: 20,
      verifyByDefault: false,
    },
  });
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "personal-docs",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Update public docs", prompt: "Update docs PR", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Update API spec", prompt: "Update spec PR", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );

  let board = (await harness.behavior.callRpc("board", { workstream: "personal-docs" })) as {
    tasks: {
      id: string;
      title: string;
      status: string;
      workerThreadId: string;
      pr: { number: number; attention: string; checks: { state: string; pending: number } } | null;
      watches: { id: string; status: string; lastState: string | null }[];
    }[];
  };
  const docsTask = board.tasks.find((t) => t.title === "Update public docs")!;
  const specTask = board.tasks.find((t) => t.title === "Update API spec")!;

  // Neither environment has a git PR in prByEnv (personal workspace), only task.prUrl reported by workers.
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "pr-opened", prUrl: "https://github.com/acme/docs/pull/101", note: "Opened docs draft PR" },
    { threadId: docsTask.workerThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "pr-opened", prUrl: "https://github.com/acme/api-spec/pull/202", note: "Opened spec draft PR" },
    { threadId: specTask.workerThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Spec PR ready for review" },
    { threadId: specTask.workerThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: specTask.id, status: "in-review", harvested: true },
    { threadId: ws.ariadneThreadId },
  );

  // Docs worker registers a pr-checks watch; manager registers a pr-merged watch on spec PR.
  await harness.behavior.callAgentTool(
    "ariadne_watch",
    {
      kind: "pr-checks",
      target: "https://github.com/acme/docs/pull/101",
      resumePrompt: "Check lint and report done",
      expiresInHours: 4,
    },
    { threadId: docsTask.workerThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_watch",
    {
      taskId: specTask.id,
      kind: "pr-merged",
      target: "https://github.com/acme/api-spec/pull/202",
      resumePrompt: "Confirm merge",
      expiresInHours: 4,
    },
    { threadId: ws.ariadneThreadId },
  );

  let docsFetchCount = 0;
  let specMerged = false;
  let failSpecFetch = false;
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let clockOffset = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/acme/docs/pulls/101")) {
      docsFetchCount++;
      if (url.endsWith("/reviews?per_page=100")) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(
        JSON.stringify({
          number: 101,
          title: "Update docs",
          html_url: "https://github.com/acme/docs/pull/101",
          state: "open",
          merged: false,
          draft: true,
          updated_at: "2026-11-30T21:21:00Z",
          mergeable: true,
          head: { sha: "sha-docs" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/acme/docs/commits/sha-docs/check-runs")) {
      return new Response(
        JSON.stringify({
          check_runs: [
            { id: 1, name: "lint-docs", status: "completed", conclusion: "success" },
            { id: 2, name: "ci/merge-gate", status: "in_progress", conclusion: null },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/acme/docs/commits/sha-docs/status")) {
      return new Response(
        JSON.stringify({
          statuses: [
            { context: "ci/build_preview", state: "success" },
            { context: "ci/status", state: "pending" },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/acme/api-spec/")) {
      if (failSpecFetch) return new Response("service unavailable", { status: 503 });
      if (url.endsWith("/pulls/202")) {
        return new Response(
          JSON.stringify({
            number: 202,
            title: "API spec update",
            html_url: "https://github.com/acme/api-spec/pull/202",
            state: specMerged ? "closed" : "open",
            merged: specMerged,
            draft: true,
            updated_at: "2026-11-30T21:44:00Z",
            mergeable: true,
            head: { sha: "sha-spec" },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/sha-spec/check-runs")) {
        return new Response(
          JSON.stringify({
            check_runs: [
              // Older failure superseded by passing re-run.
              { id: 10, name: "pipeline-validate", status: "completed", conclusion: "failure" },
              { id: 20, name: "pipeline-validate", status: "completed", conclusion: "success" },
              { id: 21, name: "pre-commit", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/commits/sha-spec/status")) {
        return new Response(JSON.stringify({ statuses: [{ context: "ci/status", state: "success" }] }), { status: 200 });
      }
      if (url.includes("/pulls/202/reviews")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
    }
    return new Response("unexpected url: " + url, { status: 404 });
  }) as typeof fetch;

  Date.now = () => realNow() + clockOffset;
  try {
    // First reconcile (t=0): spec PR draft checks go green via GitHub fallback, docs PR fetched once (cached across watch + task refresh), no stale alert yet.
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    let newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    assert.ok(
      newSends.some((c) => {
        const arg = c[0] as { threadId: string; input: { text: string }[] };
        return arg.threadId === ws.ariadneThreadId && arg.input[0]?.text.includes("Draft PR #202 checks are passing");
      }),
      "personal-workspace draft PR should notify Ariadne when checks pass via GitHub fallback",
    );
    assert.ok(
      !newSends.some((c) => {
        const arg = c[0] as { threadId: string; input: { text: string }[] };
        return arg.input[0]?.text.includes("has been pending for");
      }),
      "watch must not alert as stalled before stuckMinutes",
    );
    // Per-tick cache shares the PR fetch between watch evaluation and task refresh (2 hits = pulls + reviews, not 4).
    assert.equal(docsFetchCount, 2, "external PR lookup is cached within a reconcile tick");

    board = (await harness.behavior.callRpc("board", { workstream: "personal-docs" })) as typeof board;
    const docsAfter0 = board.tasks.find((t) => t.id === docsTask.id)!;
    const specAfter0 = board.tasks.find((t) => t.id === specTask.id)!;
    assert.equal(specAfter0.pr?.number, 202);
    assert.equal(specAfter0.pr?.checks.state, "passing");
    assert.equal(docsAfter0.pr?.number, 101);
    assert.equal(docsAfter0.watches[0]?.lastState, "checks pending (2 pending: ci/merge-gate, ci/status)");

    // Transient GitHub outage does not clobber stored task.pr.
    failSpecFetch = true;
    await harness.behavior.runCli(["reconcile"]);
    board = (await harness.behavior.callRpc("board", { workstream: "personal-docs" })) as typeof board;
    assert.equal(board.tasks.find((t) => t.id === specTask.id)!.pr?.number, 202);
    failSpecFetch = false;

    // Advance past stuckMinutes (20m) -> stalled pr-checks watch notifies Ariadne once with pending check names, while pr-merged stays quiet.
    clockOffset += 21 * 60_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    newSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    const managerMsgs = newSends
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId)
      .map((c) => (c[0] as { input: { text: string }[] }).input[0]?.text ?? "");
    assert.ok(
      managerMsgs.some((m) => m.includes("has been pending for 21 min") && m.includes("ci/merge-gate, ci/status")),
      "stalled pr-checks watch surfaces elapsed time and pending check names",
    );
    assert.ok(
      !managerMsgs.some((m) => m.includes("pr-merged")),
      "pr-merged watch must not fire stalled alerts",
    );

    // Next reconcile while still pending stays quiet (stalled alert fires once per watch).
    clockOffset += 60_000;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // Spec PR merges -> personal-workspace task transitions to done via GitHub fallback.
    specMerged = true;
    await harness.behavior.runCli(["reconcile"]);
    board = (await harness.behavior.callRpc("board", { workstream: "personal-docs" })) as typeof board;
    assert.equal(board.tasks.find((t) => t.id === specTask.id)!.status, "done");
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }

  await harness.lifecycle.dispose();
});

test("reconciler wakes Ariadne on new non-bot PR comments (including PR author), gates by updatedAt/ETag, and stops after merge", async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const { bb, harness } = makeHarness({
    prByEnv,
    settings: {
      githubTokenCommand: "echo fake-token",
      notifyPrComments: true,
      ignoredCommentAuthors: "release-helper",
      verifyByDefault: false,
    },
  });
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "comments-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Add rate limiter", prompt: "Implement rate limiter", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "comments-ws" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string; status: string }[];
  };
  const task = board.tasks[0]!;

  prByEnv.set(task.environmentId, {
    number: 77,
    title: "Add rate limiter",
    url: "https://github.com/acme/app/pull/77",
    state: "open",
    attention: "none",
    checks: { state: "passing", passedCount: 3, failedCount: 0, pendingCount: 0 },
    updatedAt: "2026-12-01T10:00:00Z",
    review: { state: "none" },
    mergeability: { state: "mergeable" },
  });
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "PR opened", prUrl: "https://github.com/acme/app/pull/77" },
    { threadId: task.workerThreadId },
  );

  let issueComments: Record<string, unknown>[] = [
    { id: 1, user: { login: "alice", type: "User" }, body: "Historical comment", html_url: "https://github.com/acme/app/pull/77#issuecomment-1", created_at: "2026-12-01T09:00:00Z" },
  ];
  let reviewComments: Record<string, unknown>[] = [];
  let reviews: Record<string, unknown>[] = [];
  let commentFetchCalls = 0;
  let sawConditional304 = false;
  let issueEtag = '"ic-v1"';
  let reviewCommentEtag = '"rc-v1"';
  let reviewEtag = '"rev-v1"';

  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  let clockOffset = 0;

  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const inm = headers["If-None-Match"];
    if (url.includes("/acme/app/issues/77/comments")) {
      commentFetchCalls++;
      if (inm === issueEtag) {
        sawConditional304 = true;
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(issueComments), { status: 200, headers: { etag: issueEtag } });
    }
    if (url.includes("/acme/app/pulls/77/comments")) {
      commentFetchCalls++;
      if (inm === reviewCommentEtag) {
        sawConditional304 = true;
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(reviewComments), { status: 200, headers: { etag: reviewCommentEtag } });
    }
    if (url.includes("/acme/app/pulls/77/reviews")) {
      commentFetchCalls++;
      if (inm === reviewEtag) {
        sawConditional304 = true;
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(reviews), { status: 200, headers: { etag: reviewEtag } });
    }
    return new Response("unexpected: " + url, { status: 404 });
  }) as typeof fetch;

  Date.now = () => realNow() + clockOffset;
  try {
    // 1. First reconcile seeds comment cursor silently (historical comment #1 must not wake Ariadne).
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 3);
    assert.ok(
      !harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .some((c) => (c[0] as { input: { text: string }[] }).input[0]?.text.includes("New PR comment")),
      "initial seed must not wake Ariadne for historical comments",
    );

    // 2. Quiet reconcile with same pr.updatedAt makes zero comment API calls.
    commentFetchCalls = 0;
    clockOffset += 60_000;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 0, "unchanged pr.updatedAt skips comment fetches");

    // 3. Bot + ignored author + edited historical comment bump pr.updatedAt -> cursor advances, Ariadne stays quiet.
    issueComments = [
      { id: 1, user: { login: "alice", type: "User" }, body: "Historical comment (edited)", html_url: "https://github.com/acme/app/pull/77#issuecomment-1", created_at: "2026-12-01T09:00:00Z" },
      { id: 2, user: { login: "ci-checks[bot]", type: "Bot" }, body: "Build table", html_url: "https://github.com/acme/app/pull/77#issuecomment-2", created_at: "2026-12-01T10:02:00Z" },
      { id: 3, user: { login: "release-helper", type: "User" }, body: "Release note check", html_url: "https://github.com/acme/app/pull/77#issuecomment-3", created_at: "2026-12-01T10:03:00Z" },
    ];
    issueEtag = '"ic-v2"';
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: "2026-12-01T10:03:00Z" });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    clockOffset += 60_000;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 3);
    assert.ok(
      !harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .some((c) => (c[0] as { input: { text: string }[] }).input[0]?.text.includes("New PR comment")),
      "bot and ignored-author comments must not wake Ariadne",
    );

    // 4. Reviewer inline comment + PR author comment + review summary -> wakes Ariadne once with all three.
    issueComments = [
      ...issueComments,
      { id: 4, user: { login: "pr-author", type: "User" }, body: "Please add a unit test for burst traffic", html_url: "https://github.com/acme/app/pull/77#issuecomment-4", created_at: "2026-12-01T10:05:00Z" },
    ];
    reviewComments = [
      { id: 10, user: { login: "bob", type: "User" }, body: "Avoid unbounded map growth", path: "src/limiter.ts", line: 27, html_url: "https://github.com/acme/app/pull/77#discussion_r10", created_at: "2026-12-01T10:04:00Z" },
    ];
    reviews = [
      { id: 20, state: "COMMENTED", body: "One small question inline", user: { login: "bob", type: "User" }, html_url: "https://github.com/acme/app/pull/77#pullrequestreview-20", submitted_at: "2026-12-01T10:04:30Z" },
    ];
    issueEtag = '"ic-v3"';
    reviewCommentEtag = '"rc-v2"';
    reviewEtag = '"rev-v2"';
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: "2026-12-01T10:05:00Z" });

    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    clockOffset += 60_000;
    await harness.behavior.runCli(["reconcile"]);
    const wakeTexts = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId)
      .map((c) => (c[0] as { input: { text: string }[] }).input[0]?.text ?? "");
    assert.equal(wakeTexts.length, 1, "all new comments batch into a single Ariadne wake-up");
    assert.match(wakeTexts[0]!, /\[review comment\] @bob on src\/limiter\.ts:27/);
    assert.match(wakeTexts[0]!, /\[review \(COMMENTED\)\] @bob/);
    assert.match(wakeTexts[0]!, /\[PR comment\] @pr-author/);
    assert.match(wakeTexts[0]!, /Please add a unit test for burst traffic/);

    // 5. Fallback poll after 10 minutes with unchanged updatedAt uses If-None-Match -> 304, no wake-up.
    commentFetchCalls = 0;
    sawConditional304 = false;
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    clockOffset += 11 * 60_000;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 3);
    assert.equal(sawConditional304, true, "fallback poll sends If-None-Match and handles 304");
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // 6. ariadne_session can tune notifyPrComments and ignoredCommentAuthors live; disabling skips fetches on open PRs.
    await harness.behavior.callAgentTool(
      "ariadne_session",
      { action: "set-config", configPatch: { notifyPrComments: false, ignoredCommentAuthors: "release-helper,qa-bot" } },
      { threadId: ws.ariadneThreadId },
    );
    const statusOut = String(
      await harness.behavior.callAgentTool("ariadne_session", { action: "status" }, { threadId: ws.ariadneThreadId }),
    );
    assert.match(statusOut, /notifyPrComments=false/);
    commentFetchCalls = 0;
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: "2026-12-01T10:20:00Z" });
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 0);

    // 7. Re-enabling and merging PR -> task moves to done and comment polling stops cleanly.
    await harness.behavior.callAgentTool(
      "ariadne_session",
      { action: "set-config", configPatch: { notifyPrComments: true } },
      { threadId: ws.ariadneThreadId },
    );
    commentFetchCalls = 0;
    prByEnv.set(task.environmentId, {
      ...prByEnv.get(task.environmentId)!,
      state: "merged",
      attention: "merged",
      updatedAt: "2026-12-01T10:25:00Z",
    });
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(commentFetchCalls, 0, "merged PR must not poll comments");
    board = (await harness.behavior.callRpc("board", { workstream: "comments-ws" })) as typeof board;
    assert.equal(board.tasks[0]!.status, "done");
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }

  await harness.lifecycle.dispose();
});

test("waiting/blocked tasks skip CI reactions, CI escalations dedupe across updatedAt/unknown/conflicts, and verifier pass preserves waiting", async () => {
  await withOfflineFetch(async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const { bb, harness, threads } = makeHarness({
    prByEnv,
    settings: {
      maxReactionRetries: 1,
      autoReactCi: true,
      autoReactConflicts: false,
      verifyByDefault: true,
      notifyPrComments: false,
    },
  });
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "parked-ci",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Migration-dependent PR", prompt: "Implement feature", verifyMode: "always" },
    { threadId: ws.ariadneThreadId },
  );
  let board = (await harness.behavior.callRpc("board", { workstream: "parked-ci" })) as {
    tasks: { id: string; status: string; workerThreadId: string; environmentId: string; reactionCounts: Record<string, number> }[];
  };
  const task = board.tasks[0]!;

  prByEnv.set(task.environmentId, {
    number: 301,
    title: "Migration-dependent PR",
    url: "https://github.com/acme/app/pull/301",
    state: "draft",
    attention: "checks_failed",
    checks: { state: "failing", passedCount: 1, failedCount: 1, pendingCount: 0, totalCount: 2 },
    updatedAt: "2026-12-01T10:00:00Z",
    review: { state: "none", reviewRequestCount: 0 },
    mergeability: { state: "mergeable", mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE" },
    autoMerge: false,
    baseRefName: "main",
    headRefName: "feat/migration-dep",
    inMergeQueue: false,
  });
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Draft PR open", prUrl: "https://github.com/acme/app/pull/301" },
    { threadId: task.workerThreadId },
  );

  // Park in `waiting` while verifier runs; verifier pass must preserve `waiting`.
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: task.id, status: "waiting" },
    { threadId: ws.ariadneThreadId },
  );
  const verifierThread = [...threads.values()].find((t) => t.visibility === "hidden");
  assert.ok(verifierThread, "hidden verifier should be running");
  await harness.behavior.callAgentTool(
    "ariadne_verify_verdict",
    { verdict: "pass", summary: "Diff looks clean" },
    { threadId: verifierThread.id },
  );
  board = (await harness.behavior.callRpc("board", { workstream: "parked-ci" })) as typeof board;
  assert.equal(board.tasks[0]!.status, "waiting");

  // Reconciling while parked in `waiting` or `blocked` must neither burn retries nor escalate CI failures.
  for (const parkedStatus of ["waiting", "blocked"] as const) {
    await harness.behavior.callAgentTool(
      "ariadne_task_update",
      { taskId: task.id, status: parkedStatus },
      { threadId: ws.ariadneThreadId },
    );
    const sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
    board = (await harness.behavior.callRpc("board", { workstream: "parked-ci" })) as typeof board;
    assert.equal(board.tasks[0]!.reactionCounts.ci_failed ?? 0, 0);
  }

  // Move to `in-review`: auto-fix attempt 1/1 steers worker, then escalates once.
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: task.id, status: "in-review" },
    { threadId: ws.ariadneThreadId },
  );
  let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.ok(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .some((c) => (c[0] as { threadId: string }).threadId === task.workerThreadId),
  );

  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId).length,
    1,
    "exhausted budget escalates once",
  );

  // Repeated updatedAt bumps (e.g. sticky bot comment edits) must stay quiet.
  for (const ts of ["2026-12-01T10:05:00Z", "2026-12-01T10:10:00Z"]) {
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: ts });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
  }

  // Transient `unknown` check blip (e.g. partial API outage) must NOT clear CI failure dedupe.
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "draft",
    checks: { state: "unknown", passedCount: 1, failedCount: 0, pendingCount: 0, totalCount: 1 },
    updatedAt: "2026-12-01T10:12:00Z",
  });
  await harness.behavior.runCli(["reconcile"]);
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "checks_failed",
    checks: { state: "failing", passedCount: 1, failedCount: 1, pendingCount: 0, totalCount: 2 },
    updatedAt: "2026-12-01T10:14:00Z",
  });
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(
    harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length,
    0,
    "unknown check flicker must not cause duplicate CI escalation",
  );

  // Genuine pending transition (0 failed) clears CI dedupe so a subsequent failure alerts once.
  // Also test cross-category dedupe: conflicts alert fires once and is NOT re-emitted after CI fails and goes pending again.
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "conflicts",
    mergeability: { state: "conflicts", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
    checks: { state: "pending", passedCount: 1, failedCount: 0, pendingCount: 1, totalCount: 2 },
    updatedAt: "2026-12-01T10:20:00Z",
  });
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId).length,
    1,
    "conflicts escalates once while checks are pending",
  );
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "checks_failed",
    checks: { state: "failing", passedCount: 1, failedCount: 1, pendingCount: 0, totalCount: 2 },
    updatedAt: "2026-12-01T10:25:00Z",
  });
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId).length,
    1,
    "new failure after pending transition escalates once",
  );
  // Checks return to pending while conflicts remain unresolved -> conflicts must NOT re-escalate.
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "conflicts",
    checks: { state: "pending", passedCount: 1, failedCount: 0, pendingCount: 1, totalCount: 2 },
    updatedAt: "2026-12-01T10:27:00Z",
  });
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(
    harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length,
    0,
    "interleaved ci_failed must not clobber conflicts dedupe key",
  );

  // Restore clean mergeability, park in `waiting`, and turn checks green -> draft_green still surfaces once.
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: task.id, status: "waiting" },
    { threadId: ws.ariadneThreadId },
  );
  prByEnv.set(task.environmentId, {
    ...prByEnv.get(task.environmentId)!,
    attention: "draft",
    mergeability: { state: "mergeable", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" },
    checks: { state: "passing", passedCount: 2, failedCount: 0, pendingCount: 0, totalCount: 2 },
    updatedAt: "2026-12-01T10:30:00Z",
  });
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  assert.ok(
    harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .some((c) => (c[0] as { input: { text: string }[] }).input[0]?.text.includes("Draft PR #301 checks are passing")),
  );

  await harness.lifecycle.dispose();
  });
});

test("CI failure alerts with autoReactCi=false deduplicate per (headSha, failure fingerprint) and re-arm on new headSha", async () => {
  const realFetch = globalThis.fetch;
  let currentSha = "sha-commit-1";
  let currentUpdatedAt = "2026-12-01T11:00:00Z";
  let currentFailedCheck = "unit-tests";

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/410")) {
      return new Response(
        JSON.stringify({
          number: 410,
          title: "Intermediate merge commit PR",
          html_url: "https://github.com/acme/app/pull/410",
          state: "open",
          merged: false,
          draft: false,
          updated_at: currentUpdatedAt,
          mergeable: true,
          head: { sha: currentSha, ref: "feat/merge-step" },
          base: { ref: "main" },
        }),
        { status: 200 },
      );
    }
    if (url.includes(`/commits/${currentSha}/check-runs`)) {
      return new Response(
        JSON.stringify({
          check_runs: [{ id: 1, name: currentFailedCheck, status: "completed", conclusion: "failure" }],
        }),
        { status: 200 },
      );
    }
    if (url.includes(`/commits/${currentSha}/status`)) {
      return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
    }
    if (url.includes("/pulls/410/reviews")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const { bb, harness } = makeHarness({
    settings: {
      autoReactCi: false,
      notifyPrComments: false,
      verifyByDefault: false,
      githubTokenCommand: "echo fake-token",
    },
  });
  await plugin(bb);

  try {
    const ws = (await harness.behavior.callRpc("workstream_create", {
      name: "ci-dedupe-sha",
      projectId: "proj_p",
      links: [],
    })) as { ariadneThreadId: string };

    await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title: "Manual CI PR", prompt: "Open PR", verifyMode: "off" },
      { threadId: ws.ariadneThreadId },
    );
    const board = (await harness.behavior.callRpc("board", { workstream: "ci-dedupe-sha" })) as {
      tasks: { id: string; workerThreadId: string }[];
    };
    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "pr-opened", note: "Opened PR #410", prUrl: "https://github.com/acme/app/pull/410" },
      { threadId: board.tasks[0]!.workerThreadId },
    );

    // First reconcile emits exactly one CI failure escalation for sha-commit-1.
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    let alerts = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId);
    assert.equal(alerts.length, 1);
    assert.match((alerts[0]![0] as { input: { text: string }[] }).input[0]!.text, /PR #410 CI failed/);

    // Subsequent reconcile ticks on the same headSha (even with updatedAt changing) stay silent.
    for (const ts of ["2026-12-01T11:01:00Z", "2026-12-01T11:02:00Z", "2026-12-01T11:03:00Z"]) {
      currentUpdatedAt = ts;
      sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
    }

    // New commit (headSha advances) with failing CI emits one fresh alert even without an observed pending tick.
    currentSha = "sha-commit-2";
    currentUpdatedAt = "2026-12-01T11:05:00Z";
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    alerts = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId);
    assert.equal(alerts.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }

  await harness.lifecycle.dispose();
});

test("stacked PR reactions defer during upstream/stack-sync updates and branch/worktree locks block concurrent steering and watches", async () => {
  await withOfflineFetch(async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const { bb, harness, threads, envs } = makeHarness({
    prByEnv,
    settings: {
      autoReactCi: true,
      autoReactConflicts: true,
      notifyPrComments: false,
      verifyByDefault: false,
      maxReactionRetries: 2,
    },
  });
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "stack-guard",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  // Create a 3-PR stack: parent (feat/p1 -> main) -> child (feat/p2 -> feat/p1) -> grandchild (feat/p3 -> feat/p2).
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "PR 1 parent", prompt: "Implement part 1", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "PR 2 child", prompt: "Implement part 2", baseBranch: "feat/p1", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "PR 3 grandchild", prompt: "Implement part 3", baseBranch: "feat/p2", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );

  let board = (await harness.behavior.callRpc("board", { workstream: "stack-guard" })) as {
    tasks: {
      id: string;
      title: string;
      status: string;
      workerThreadId: string;
      environmentId: string;
      reactionCounts: Record<string, number>;
    }[];
  };
  const parent = board.tasks.find((t) => t.title === "PR 1 parent")!;
  const child = board.tasks.find((t) => t.title === "PR 2 child")!;
  const grandchild = board.tasks.find((t) => t.title === "PR 3 grandchild")!;

  envs.set(parent.environmentId, { ...envs.get(parent.environmentId)!, branchName: "feat/p1" });
  envs.set(child.environmentId, { ...envs.get(child.environmentId)!, branchName: "feat/p2" });
  envs.set(grandchild.environmentId, { ...envs.get(grandchild.environmentId)!, branchName: "feat/p3" });

  const makeEnvPr = (number: number, headRefName: string, baseRefName: string, conflicted: boolean, ciFailing = false) => ({
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    state: "open",
    attention: ciFailing ? "checks_failed" : conflicted ? "conflicts" : "open",
    checks: {
      state: ciFailing ? "failing" : "passing",
      passedCount: 2,
      failedCount: ciFailing ? 1 : 0,
      pendingCount: 0,
      totalCount: ciFailing ? 3 : 2,
    },
    updatedAt: "2026-12-01T12:00:00Z",
    review: { state: "none", reviewRequestCount: 0 },
    mergeability: {
      state: conflicted ? "conflicts" : "mergeable",
      mergeable: conflicted ? "CONFLICTING" : "MERGEABLE",
      mergeStateStatus: conflicted ? "DIRTY" : "CLEAN",
    },
    autoMerge: false,
    baseRefName,
    headRefName,
    inMergeQueue: false,
  });

  // Move all 3 tasks to in-review with conflicts on parent + child + CI failure on grandchild simultaneously.
  prByEnv.set(parent.environmentId, makeEnvPr(501, "feat/p1", "main", true));
  prByEnv.set(child.environmentId, makeEnvPr(502, "feat/p2", "feat/p1", true));
  prByEnv.set(grandchild.environmentId, makeEnvPr(503, "feat/p3", "feat/p2", false, true));

  for (const [t, url] of [
    [parent, "https://github.com/acme/app/pull/501"],
    [child, "https://github.com/acme/app/pull/502"],
    [grandchild, "https://github.com/acme/app/pull/503"],
  ] as const) {
    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "pr-opened", note: "PR open", prUrl: url },
      { threadId: t.workerThreadId },
    );
  }

  // Same-tick topological order: parent auto-rebases FIRST; child & grandchild defer cleanly in the same tick.
  let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  const steeredIds = harness.inspection.sdk
    .callsTo("threads.send")
    .slice(sendsBefore)
    .map((c) => (c[0] as { threadId: string }).threadId);
  assert.deepEqual(steeredIds, [parent.workerThreadId], "only parent should auto-rebase; children defer in-tick");

  board = (await harness.behavior.callRpc("board", { workstream: "stack-guard" })) as typeof board;
  assert.equal(board.tasks.find((t) => t.id === child.id)!.reactionCounts.conflicts ?? 0, 0);
  assert.equal(board.tasks.find((t) => t.id === grandchild.id)!.reactionCounts.ci_failed ?? 0, 0);

  // Parent finishes and becomes clean, while a dedicated stack-sync worker starts updating feat/p2 -> feat/p3.
  prByEnv.set(parent.environmentId, makeEnvPr(501, "feat/p1", "main", false));
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Rebased parent", prUrl: "https://github.com/acme/app/pull/501" },
    { threadId: parent.workerThreadId },
  );

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    {
      title: "Stack sync worker",
      prompt: "Sequentially rebase feat/p2 and feat/p3 onto feat/p1.",
      verifyMode: "off",
    },
    { threadId: ws.ariadneThreadId },
  );
  board = (await harness.behavior.callRpc("board", { workstream: "stack-guard" })) as typeof board;
  const stackSync = board.tasks.find((t) => t.title === "Stack sync worker")!;
  // Simulate stack-sync worker actively running and checked out on feat/p2.
  threads.set(stackSync.workerThreadId, {
    ...threads.get(stackSync.workerThreadId)!,
    status: "active",
    updatedAt: Date.now(),
  });
  envs.set(stackSync.environmentId, { ...envs.get(stackSync.environmentId)!, branchName: "feat/p2" });

  // Register a due timer watch on child while stack-sync holds feat/p2: watch must stay deferred!
  await harness.behavior.callAgentTool(
    "ariadne_watch",
    { kind: "timer", target: String(Date.now() - 1000), resumePrompt: "Resume child work" },
    { threadId: child.workerThreadId },
  );
  // Restore child to in-review to test both autoReactConflicts AND watch/steer lock behavior.
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: child.id, status: "in-review" },
    { threadId: ws.ariadneThreadId },
  );

  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  const unexpectedSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
  assert.equal(
    unexpectedSends.length,
    0,
    `active stack-sync worker must defer child/grandchild auto-reactions and conflicting worker watch, got: ${JSON.stringify(unexpectedSends)}`,
  );

  // Explicit ariadne_steer on child while stack-sync holds branch feat/p2 is rejected unless force=true.
  const blockedSteer = await harness.behavior.callAgentTool(
    "ariadne_steer",
    { taskId: child.id, message: "Try rebasing now" },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(blockedSteer), true, "concurrent steer on locked branch must be rejected");

  const forcedSteer = await harness.behavior.callAgentTool(
    "ariadne_steer",
    { taskId: child.id, message: "Override lock", force: true },
    { threadId: ws.ariadneThreadId },
  );
  assert.equal(isToolError(forcedSteer), false, "force=true allows explicit manager override");
  // Move child back to in-review so we verify deferred watch release after stack-sync finishes.
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: child.id, status: "in-review" },
    { threadId: ws.ariadneThreadId },
  );

  // Once stack-sync worker completes, next reconcile releases the lock and fires deferred child wake.
  threads.set(stackSync.workerThreadId, {
    ...threads.get(stackSync.workerThreadId)!,
    status: "idle",
    updatedAt: Date.now(),
  });
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Stack sync finished" },
    { threadId: stackSync.workerThreadId },
  );
  sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);
  const postSyncSteered = harness.inspection.sdk
    .callsTo("threads.send")
    .slice(sendsBefore)
    .map((c) => (c[0] as { threadId: string }).threadId);
  assert.ok(postSyncSteered.includes(child.workerThreadId), "child wakes once stack-sync worker finishes");

  await harness.lifecycle.dispose();
  });
});

test("environment PRs enrich headSha/failedNames/review ID on actionable states, reuse cache on steady ticks, and dedupe CI/conflicts/reviews", async () => {
  const realFetch = globalThis.fetch;
  const prByEnv = new Map<string, Record<string, unknown>>();
  let prApiCalls = 0;
  let currentSha = "sha-1";
  let currentUpdatedAt = "2026-12-01T12:00:00Z";
  let currentFailedCheck = "unit-tests";
  let currentChecksFailing = true;
  let currentConflicted = false;
  let currentReviews: Array<{ id: number; state: string; submitted_at: string; user: { login: string } }> = [];

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/610")) {
      prApiCalls++;
      return new Response(
        JSON.stringify({
          number: 610,
          title: "Env PR enrichment test",
          html_url: "https://github.com/acme/app/pull/610",
          state: "open",
          merged: false,
          draft: false,
          updated_at: currentUpdatedAt,
          mergeable: !currentConflicted,
          mergeable_state: currentConflicted ? "dirty" : "clean",
          head: { sha: currentSha, ref: "feat/enrich" },
          base: { ref: "main" },
        }),
        { status: 200 },
      );
    }
    if (url.includes(`/commits/${currentSha}/check-runs`)) {
      return new Response(
        JSON.stringify({
          check_runs: [
            {
              id: 1,
              name: currentFailedCheck,
              status: "completed",
              conclusion: currentChecksFailing ? "failure" : "success",
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes(`/commits/${currentSha}/status`)) {
      return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
    }
    if (url.includes("/pulls/610/reviews")) {
      return new Response(JSON.stringify(currentReviews), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const { bb, harness, threads } = makeHarness({
    prByEnv,
    settings: {
      autoReactCi: true,
      autoReactConflicts: false,
      autoReactReviews: false,
      maxReactionRetries: 2,
      notifyPrComments: false,
      verifyByDefault: false,
      githubTokenCommand: "echo fake-token",
    },
  });
  await plugin(bb);

  try {
    const ws = (await harness.behavior.callRpc("workstream_create", {
      name: "env-enrich",
      projectId: "proj_p",
      links: [],
    })) as { ariadneThreadId: string };

    await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title: "Worktree PR", prompt: "Ship feature", verifyMode: "off" },
      { threadId: ws.ariadneThreadId },
    );
    let board = (await harness.behavior.callRpc("board", { workstream: "env-enrich" })) as {
      tasks: { id: string; workerThreadId: string; environmentId: string; reactionCounts: Record<string, number> }[];
    };
    const task = board.tasks[0]!;
    threads.set(task.workerThreadId, { ...threads.get(task.workerThreadId)!, updatedAt: Date.now() });

    const setEnvPr = () => {
      const reviewState = currentReviews.some((r) => r.state === "CHANGES_REQUESTED") ? "changes_requested" : "none";
      const attention = currentConflicted
        ? "conflicts"
        : currentChecksFailing
          ? "checks_failed"
          : reviewState === "changes_requested"
            ? "changes_requested"
            : "open";
      prByEnv.set(task.environmentId, {
        number: 610,
        title: "Env PR enrichment test",
        url: "https://github.com/acme/app/pull/610",
        state: "open",
        attention,
        checks: {
          state: currentChecksFailing ? "failing" : "passing",
          passedCount: currentChecksFailing ? 0 : 1,
          failedCount: currentChecksFailing ? 1 : 0,
          pendingCount: 0,
          totalCount: 1,
        },
        updatedAt: currentUpdatedAt,
        review: { state: reviewState, reviewRequestCount: 0 },
        mergeability: {
          state: currentConflicted ? "conflicts" : "mergeable",
          mergeable: currentConflicted ? "CONFLICTING" : "MERGEABLE",
          mergeStateStatus: currentConflicted ? "DIRTY" : "CLEAN",
        },
        autoMerge: false,
        baseRefName: "main",
        headRefName: "feat/enrich",
        inMergeQueue: false,
      });
    };

    setEnvPr();
    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "pr-opened", note: "Opened PR #610", prUrl: "https://github.com/acme/app/pull/610" },
      { threadId: task.workerThreadId },
    );

    // 1. First failing CI tick enriches via GitHub API once and auto-steers worker (attempt 1/2).
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(prApiCalls, 1);
    assert.equal(
      harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .filter((c) => (c[0] as { threadId: string }).threadId === task.workerThreadId).length,
      1,
    );

    // 2. Steady-state tick with unchanged envPr makes ZERO GitHub API calls and does not burn attempt 2/2.
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(prApiCalls, 1, "steady-state failing PR must reuse cached enriched metadata");
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // 3. Bot edits its status comment (updatedAt bumps, same sha-1, same unit-tests failure) -> stays silent, budget still 1/2.
    currentUpdatedAt = "2026-12-01T12:05:00Z";
    setEnvPr();
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(prApiCalls, 2);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
    board = (await harness.behavior.callRpc("board", { workstream: "env-enrich" })) as typeof board;
    assert.equal(board.tasks[0]!.reactionCounts.ci_failed, 1, "bot comment edit must not burn retry budget");

    // 4. Worker pushes sha-2 and CI fails again without an observed pending tick -> re-arms and fires attempt 2/2.
    currentSha = "sha-2";
    currentUpdatedAt = "2026-12-01T12:08:00Z";
    setEnvPr();
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(prApiCalls, 3);
    assert.equal(
      harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .filter((c) => (c[0] as { threadId: string }).threadId === task.workerThreadId).length,
      1,
      "new headSha must re-arm CI reaction even when envPr omits headSha",
    );

    // 5. Checks pass, reviewer requests changes (#101) -> escalates once.
    currentChecksFailing = false;
    currentReviews = [
      { id: 101, state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T12:12:00Z", user: { login: "alice" } },
    ];
    currentUpdatedAt = "2026-12-01T12:12:00Z";
    setEnvPr();
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(
      harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId).length,
      1,
      "changes_requested #101 escalates once",
    );

    // 6. Worker pushes sha-3 to address review #101 (reviewer hasn't re-reviewed) -> must NOT re-escalate #101.
    currentSha = "sha-3";
    currentUpdatedAt = "2026-12-01T12:15:00Z";
    setEnvPr();
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(
      harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length,
      0,
      "pushing a fix commit must not re-fire escalation for the same CHANGES_REQUESTED review ID",
    );

    // 7. Reviewer submits a new CHANGES_REQUESTED review (#108) -> re-arms and escalates once.
    currentReviews = [
      ...currentReviews,
      { id: 108, state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T12:20:00Z", user: { login: "alice" } },
    ];
    currentUpdatedAt = "2026-12-01T12:20:00Z";
    setEnvPr();
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(
      harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .filter((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId).length,
      1,
      "new CHANGES_REQUESTED review ID #108 must re-arm escalation",
    );
  } finally {
    globalThis.fetch = realFetch;
  }

  await harness.lifecycle.dispose();
});

test("per-workstream PR comment toggles independently control user and bot wake-ups across RPC, session tool, CLI, and mute/unmute", async () => {
  const prByEnv = new Map<string, Record<string, unknown>>();
  const { bb, harness } = makeHarness({
    prByEnv,
    settings: {
      githubTokenCommand: "echo fake-token",
      notifyPrComments: true,
      ignoredCommentAuthors: "noisy-ci[bot]",
      verifyByDefault: false,
    },
  });
  await plugin(bb);

  const wsBots = (await harness.behavior.callRpc("workstream_create", {
    name: "ws-bots",
    projectId: "proj_p",
    links: [],
    prComments: { users: false, bots: true },
  })) as { ariadneThreadId: string };
  const wsUsers = (await harness.behavior.callRpc("workstream_create", {
    name: "ws-users",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  const overview = (await harness.behavior.callRpc("overview", null)) as {
    notifyPrCommentsGlobal: boolean;
    workstreams: { name: string; prComments: { users: boolean; bots: boolean } }[];
  };
  assert.equal(overview.notifyPrCommentsGlobal, true);
  assert.deepEqual(overview.workstreams.find((w) => w.name === "ws-bots")?.prComments, { users: false, bots: true });
  assert.deepEqual(overview.workstreams.find((w) => w.name === "ws-users")?.prComments, { users: true, bots: false });

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Bot PR task", prompt: "Do task", verifyMode: "off" },
    { threadId: wsBots.ariadneThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "User PR task", prompt: "Do task", verifyMode: "off" },
    { threadId: wsUsers.ariadneThreadId },
  );

  const botTask = ((await harness.behavior.callRpc("board", { workstream: "ws-bots" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  }).tasks[0]!;
  const userTask = ((await harness.behavior.callRpc("board", { workstream: "ws-users" })) as {
    tasks: { id: string; workerThreadId: string; environmentId: string }[];
  }).tasks[0]!;

  prByEnv.set(botTask.environmentId, {
    number: 11,
    title: "Bot PR",
    url: "https://github.com/acme/app/pull/11",
    state: "open",
    attention: "none",
    checks: { state: "passing", passedCount: 1, failedCount: 0, pendingCount: 0 },
    updatedAt: "2026-12-01T10:00:00Z",
    review: { state: "none" },
    mergeability: { state: "mergeable" },
  });
  prByEnv.set(userTask.environmentId, {
    number: 22,
    title: "User PR",
    url: "https://github.com/acme/app/pull/22",
    state: "open",
    attention: "none",
    checks: { state: "passing", passedCount: 1, failedCount: 0, pendingCount: 0 },
    updatedAt: "2026-12-01T10:00:00Z",
    review: { state: "none" },
    mergeability: { state: "mergeable" },
  });

  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "PR 11 open", prUrl: "https://github.com/acme/app/pull/11" },
    { threadId: botTask.workerThreadId },
  );
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "PR 22 open", prUrl: "https://github.com/acme/app/pull/22" },
    { threadId: userTask.workerThreadId },
  );

  const commentsByPr = new Map<number, Record<string, unknown>[]>([
    [11, []],
    [22, []],
  ]);
  const fetchCountByPr = new Map<number, number>([
    [11, 0],
    [22, 0],
  ]);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    const match = /\/acme\/app\/(?:issues|pulls)\/(\d+)\//.exec(url);
    const prNum = match ? Number(match[1]) : 0;
    if (prNum === 11 || prNum === 22) {
      fetchCountByPr.set(prNum, (fetchCountByPr.get(prNum) ?? 0) + 1);
      if (url.includes("/issues/")) {
        return new Response(JSON.stringify(commentsByPr.get(prNum) ?? []), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("unexpected: " + url, { status: 404 });
  }) as typeof fetch;

  try {
    // 1. Initial seed is silent for both workstreams.
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(
      harness.inspection.sdk
        .callsTo("threads.send")
        .slice(sendsBefore)
        .filter((c) => (c[0] as { input: { text: string }[] }).input[0]?.text.includes("New PR comment")).length,
      0,
    );

    // 2. Both PRs get a human comment, a helpful bot comment, and an ignored bot comment.
    const batch = [
      { id: 1, user: { login: "alice", type: "User" }, body: "Human review note", html_url: "u1", created_at: "2026-12-01T10:01:00Z" },
      { id: 2, user: { login: "review-agent[bot]", type: "Bot" }, body: "P1 finding from bot", html_url: "u2", created_at: "2026-12-01T10:02:00Z" },
      { id: 3, user: { login: "noisy-ci[bot]", type: "Bot" }, body: "Ignored CI table", html_url: "u3", created_at: "2026-12-01T10:03:00Z" },
    ];
    commentsByPr.set(11, batch);
    commentsByPr.set(22, batch);
    prByEnv.set(botTask.environmentId, { ...prByEnv.get(botTask.environmentId)!, updatedAt: "2026-12-01T10:03:00Z" });
    prByEnv.set(userTask.environmentId, { ...prByEnv.get(userTask.environmentId)!, updatedAt: "2026-12-01T10:03:00Z" });

    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    const sends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    const botMsg = sends
      .filter((c) => (c[0] as { threadId: string }).threadId === wsBots.ariadneThreadId)
      .map((c) => (c[0] as { input: { text: string }[] }).input[0]?.text ?? "")
      .join("\n");
    const userMsg = sends
      .filter((c) => (c[0] as { threadId: string }).threadId === wsUsers.ariadneThreadId)
      .map((c) => (c[0] as { input: { text: string }[] }).input[0]?.text ?? "")
      .join("\n");

    assert.match(botMsg, /P1 finding from bot/);
    assert.doesNotMatch(botMsg, /Human review note/);
    assert.doesNotMatch(botMsg, /Ignored CI table/);

    assert.match(userMsg, /Human review note/);
    assert.doesNotMatch(userMsg, /P1 finding from bot/);
    assert.doesNotMatch(userMsg, /Ignored CI table/);

    // 3. Mute ws-users completely via RPC -> zero comment fetches on PR 22 while muted.
    const muted = (await harness.behavior.callRpc("workstream_pr_comments_set", {
      name: "ws-users",
      users: false,
      bots: false,
    })) as { users: boolean; bots: boolean };
    assert.deepEqual(muted, { users: false, bots: false });

    fetchCountByPr.set(22, 0);
    commentsByPr.set(22, [
      ...batch,
      { id: 4, user: { login: "alice", type: "User" }, body: "Posted while muted", html_url: "u4", created_at: "2026-12-01T10:05:00Z" },
    ]);
    prByEnv.set(userTask.environmentId, { ...prByEnv.get(userTask.environmentId)!, updatedAt: "2026-12-01T10:05:00Z" });
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(fetchCountByPr.get(22), 0, "fully muted workstream must not poll GitHub comments");

    // 4. Re-enable both via ariadne_session -> silently re-seeds (does NOT replay #4), then wakes on #5 + #6.
    await harness.behavior.callAgentTool(
      "ariadne_session",
      { action: "update", prCommentsUsers: true, prCommentsBots: true },
      { threadId: wsUsers.ariadneThreadId },
    );
    const statusText = String(
      await harness.behavior.callAgentTool("ariadne_session", { action: "status" }, { threadId: wsUsers.ariadneThreadId }),
    );
    assert.match(statusText, /PR comment wake-ups \(this thread\): users=true, bots=true/);

    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    const afterUnmute = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === wsUsers.ariadneThreadId);
    assert.equal(afterUnmute.length, 0, "re-enabling from fully muted must re-seed silently without replaying old comments");

    commentsByPr.set(22, [
      ...commentsByPr.get(22)!,
      { id: 5, user: { login: "bob", type: "User" }, body: "Fresh user comment", html_url: "u5", created_at: "2026-12-01T10:07:00Z" },
      { id: 6, user: { login: "review-agent[bot]", type: "Bot" }, body: "Fresh bot comment", html_url: "u6", created_at: "2026-12-01T10:08:00Z" },
    ]);
    prByEnv.set(userTask.environmentId, { ...prByEnv.get(userTask.environmentId)!, updatedAt: "2026-12-01T10:08:00Z" });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    const freshMsg = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((c) => (c[0] as { threadId: string }).threadId === wsUsers.ariadneThreadId)
      .map((c) => (c[0] as { input: { text: string }[] }).input[0]?.text ?? "")
      .join("\n");
    assert.match(freshMsg, /Fresh user comment/);
    assert.match(freshMsg, /Fresh bot comment/);

    // 5. CLI subcommand toggles and reports per-workstream state.
    const cliRes = await harness.behavior.runCli(["pr-comments", "ws-users", "--bots", "off"]);
    assert.equal(cliRes.exitCode, 0);
    assert.match(cliRes.stdout, /ws-users: users=on bots=off/);
  } finally {
    globalThis.fetch = realFetch;
  }

  await harness.lifecycle.dispose();
});

test("ignoredCiChecks filters approval gates and draft-only rules in autoReactCi and pr-checks watches", async () => {
  const realFetch = globalThis.fetch;
  let isDraft = true;
  let failedCheckName = "merge-gate";
  let prFetches = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/301")) {
      prFetches++;
      return new Response(
        JSON.stringify({
          number: 301,
          title: "Docs guide",
          html_url: "https://github.com/acme/docs/pull/301",
          state: "open",
          draft: isDraft,
          merged: false,
          mergeable: true,
          updated_at: isDraft ? "2026-12-01T10:00:00Z" : "2026-12-01T10:05:00Z",
          user: { login: "alice", type: "User" },
          head: { sha: "deadbeef301" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/deadbeef301/check-runs")) {
      return new Response(
        JSON.stringify({
          check_runs: [
            { id: 1, name: "lint", status: "completed", conclusion: "success" },
            { id: 2, name: failedCheckName, status: "completed", conclusion: "failure" },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/deadbeef301/status")) {
      return new Response(
        JSON.stringify({ statuses: [{ id: 10, context: "docs-approval", state: "pending" }] }),
        { status: 200 },
      );
    }
    if (url.includes("/pulls/301/reviews")) {
      return new Response("[]", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const { bb, harness, prByEnv } = makeHarness({
      settings: {
        githubTokenCommand: "echo fake-token",
        autoReactCi: true,
        ignoredCiChecks: "docs-approval, draft:merge-gate",
      },
    });
    await plugin(bb);

    const ws = (await harness.behavior.callRpc("workstream_create", {
      name: "ci-filter-ws",
      projectId: "proj_p",
      links: [],
    })) as { ariadneThreadId: string };

    await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title: "Update guide", prompt: "Edit guide", verifyMode: "off" },
      { threadId: ws.ariadneThreadId },
    );
    let board = (await harness.behavior.callRpc("board", { workstream: "ci-filter-ws" })) as {
      tasks: { id: string; workerThreadId: string; environmentId: string; status: string; pr: { checks: { state: string } } | null }[];
    };
    const task = board.tasks[0]!;

    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "pr-opened", prUrl: "https://github.com/acme/docs/pull/301", note: "Opened draft PR" },
      { threadId: task.workerThreadId },
    );

    // Environment PR rollup only sees aggregate failure (1 failed, 1 pending), with no check names.
    prByEnv.set(task.environmentId, {
      number: 301,
      title: "Docs guide",
      url: "https://github.com/acme/docs/pull/301",
      state: "open",
      attention: "checks_failed",
      checks: { state: "failing", passedCount: 1, failedCount: 1, pendingCount: 1 },
      updatedAt: "2026-12-01T10:00:00Z",
    });

    await harness.behavior.callAgentTool(
      "ariadne_watch",
      { kind: "pr-checks", target: "self", taskId: task.id, resumePrompt: "Check green status" },
      { threadId: ws.ariadneThreadId },
    );

    const sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);

    assert.equal(prFetches, 1, "re-evaluates via GitHub API once per tick (shared cache between watch and task refresh)");
    const sends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore);
    // Worker must NOT be auto-steered for CI failure.
    assert.equal(
      sends.filter((s) => (s[0] as { threadId: string }).threadId === task.workerThreadId).length,
      0,
      "ignored checks must not trigger autoReactCi",
    );
    // Watch triggers as passing and manager gets draft_green notice instead of CI failure.
    const mgrTexts = sends
      .filter((s) => (s[0] as { threadId: string }).threadId === ws.ariadneThreadId)
      .map((s) => (s[0] as { input: { text: string }[] }).input[0]!.text);
    assert.ok(mgrTexts.some((t) => t.includes("PR checks passed (1 passed)")), mgrTexts.join("\n"));
    assert.ok(mgrTexts.some((t) => t.includes("Draft PR #301 checks are passing")), mgrTexts.join("\n"));

    board = (await harness.behavior.callRpc("board", { workstream: "ci-filter-ws" })) as typeof board;
    assert.equal(board.tasks[0]!.pr?.checks.state, "passing");

    // Once the PR leaves draft, draft:merge-gate is enforced again -> autoReactCi steers worker.
    isDraft = false;
    failedCheckName = "merge-gate";
    const sendsBeforeReady = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    const workerSteers = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBeforeReady)
      .filter((s) => (s[0] as { threadId: string }).threadId === task.workerThreadId);
    assert.equal(workerSteers.length, 1, "non-draft PR enforces draft:-scoped rule as a real CI failure");

    // Live status and set-config expose ignoredCiChecks cleanly.
    const statusOut = String(
      await harness.behavior.callAgentTool("ariadne_session", { action: "status" }, { threadId: ws.ariadneThreadId }),
    );
    assert.match(statusOut, /ignoredCiChecks=docs-approval, draft:merge-gate/);
    await harness.lifecycle.dispose();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("notifyPrComments filters slash-command comments by default and optionally filters PR author comments", async () => {
  const realFetch = globalThis.fetch;
  let stage: "seed" | "slash-only" | "author-and-human" = "seed";
  let prMetaCalls = 0;

  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/402")) {
      prMetaCalls++;
      return new Response(
        JSON.stringify({
          number: 402,
          html_url: "https://github.com/acme/app/pull/402",
          state: "open",
          user: { login: "pr-owner", type: "User" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/issues/402/comments")) {
      const items =
        stage === "seed"
          ? [{ id: 1, user: { login: "alice", type: "User" }, body: "Initial", created_at: "2026-12-01T09:00:00Z" }]
          : stage === "slash-only"
            ? [
                { id: 1, user: { login: "alice", type: "User" }, body: "Initial", created_at: "2026-12-01T09:00:00Z" },
                { id: 2, user: { login: "pr-owner", type: "User" }, body: "/merge -c", created_at: "2026-12-01T10:01:00Z" },
                { id: 3, user: { login: "bob", type: "User" }, body: "/review", created_at: "2026-12-01T10:02:00Z" },
              ]
            : [
                { id: 3, user: { login: "bob", type: "User" }, body: "/review", created_at: "2026-12-01T10:02:00Z" },
                { id: 4, user: { login: "pr-owner", type: "User" }, body: "Self note for later", created_at: "2026-12-01T10:05:00Z" },
                { id: 5, user: { login: "reviewer", type: "User" }, body: "Please rename this helper", created_at: "2026-12-01T10:06:00Z" },
              ];
      return new Response(JSON.stringify(items), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  }) as typeof fetch;

  try {
    const { bb, harness, prByEnv } = makeHarness({
      settings: {
        notifyPrComments: true,
        githubTokenCommand: "echo fake-token",
      },
    });
    await plugin(bb);

    const ws = (await harness.behavior.callRpc("workstream_create", {
      name: "comment-filter-ws",
      projectId: "proj_p",
      links: [],
    })) as { ariadneThreadId: string };

    await harness.behavior.callAgentTool(
      "ariadne_spawn_worker",
      { title: "Add helper", prompt: "Build helper", verifyMode: "off" },
      { threadId: ws.ariadneThreadId },
    );
    const board = (await harness.behavior.callRpc("board", { workstream: "comment-filter-ws" })) as {
      tasks: { id: string; workerThreadId: string; environmentId: string }[];
    };
    const task = board.tasks[0]!;
    await harness.behavior.callAgentTool(
      "ariadne_report",
      { status: "pr-opened", prUrl: "https://github.com/acme/app/pull/402", note: "Opened PR" },
      { threadId: task.workerThreadId },
    );
    prByEnv.set(task.environmentId, {
      number: 402,
      title: "Add helper",
      url: "https://github.com/acme/app/pull/402",
      state: "open",
      attention: "open",
      checks: { state: "passing", passedCount: 1, failedCount: 0, pendingCount: 0 },
      updatedAt: "2026-12-01T09:00:00Z",
    });

    // Seed silently.
    let sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);
    assert.equal(prMetaCalls, 0, "default ignorePrAuthorComments=false skips /pulls/:n lookup");

    // Slash commands (/merge -c, /review) do not wake Ariadne by default.
    stage = "slash-only";
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: "2026-12-01T10:02:00Z" });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);
    assert.equal(harness.inspection.sdk.callsTo("threads.send").slice(sendsBefore).length, 0);

    // Enable ignorePrAuthorComments live via ariadne_session -> filters pr-owner but wakes on reviewer.
    await harness.behavior.callAgentTool(
      "ariadne_session",
      { action: "set-config", configPatch: { ignorePrAuthorComments: true } },
      { threadId: ws.ariadneThreadId },
    );
    stage = "author-and-human";
    prByEnv.set(task.environmentId, { ...prByEnv.get(task.environmentId)!, updatedAt: "2026-12-01T10:06:00Z" });
    sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
    await harness.behavior.runCli(["reconcile"]);

    assert.equal(prMetaCalls, 1, "resolves prAuthor once via /pulls/:n when enabled");
    const wakeTexts = harness.inspection.sdk
      .callsTo("threads.send")
      .slice(sendsBefore)
      .filter((s) => (s[0] as { threadId: string }).threadId === ws.ariadneThreadId)
      .map((s) => (s[0] as { input: { text: string }[] }).input[0]!.text);
    assert.equal(wakeTexts.length, 1);
    assert.match(wakeTexts[0]!, /@reviewer/);
    assert.match(wakeTexts[0]!, /Please rename this helper/);
    assert.ok(!wakeTexts[0]!.includes("pr-owner"), wakeTexts[0]);

    await harness.lifecycle.dispose();
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("command watch on a task with a non-local env path warns on registration and runs cleanly via local fallback", async () => {
  const { bb, harness, envs } = makeHarness();
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "remote-cmd-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Remote worker task", prompt: "Run remotely", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  const board = (await harness.behavior.callRpc("board", { workstream: "remote-cmd-ws" })) as {
    tasks: { id: string; environmentId: string }[];
  };
  const task = board.tasks[0]!;

  // Simulate a remote BB machine worktree path that does not exist on the local server host.
  envs.set(task.environmentId, {
    ...envs.get(task.environmentId)!,
    path: "/nonexistent-remote-host/worktrees/remote-task-123",
  });

  const regMsg = String(
    await harness.behavior.callAgentTool(
      "ariadne_watch",
      {
        kind: "command",
        target: "printf 'ready-from-fallback'",
        taskId: task.id,
        resumePrompt: "Continue after command succeeds",
      },
      { threadId: ws.ariadneThreadId },
    ),
  );
  assert.match(regMsg, /Watch w_[a-z0-9]+ registered/);
  assert.match(regMsg, /not local here/i);

  const sendsBefore = harness.inspection.sdk.callsTo("threads.send").length;
  await harness.behavior.runCli(["reconcile"]);

  const afterBoard = (await harness.behavior.callRpc("board", { workstream: "remote-cmd-ws" })) as {
    tasks: { watches: { kind: string; status: string; lastState: string | null }[] }[];
  };
  assert.equal(afterBoard.tasks[0]!.watches[0]!.status, "triggered");
  assert.equal(afterBoard.tasks[0]!.watches[0]!.lastState, "ok");

  const mgrTexts = harness.inspection.sdk
    .callsTo("threads.send")
    .slice(sendsBefore)
    .filter((s) => (s[0] as { threadId: string }).threadId === ws.ariadneThreadId)
    .map((s) => (s[0] as { input: { text: string }[] }).input[0]!.text);
  assert.ok(mgrTexts.some((t) => t.includes("ready-from-fallback")), mgrTexts.join("\n"));

  await harness.lifecycle.dispose();
});

test("ariadne_task_update refreshes stale PR state when marking a task done and board omits checks for merged PRs", async () => {
  const { bb, harness, prByEnv } = makeHarness();
  await plugin(bb);

  const ws = (await harness.behavior.callRpc("workstream_create", {
    name: "done-pr-refresh-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Ship feature", prompt: "Implement feature", verifyMode: "off" },
    { threadId: ws.ariadneThreadId },
  );
  const board0 = (await harness.behavior.callRpc("board", { workstream: "done-pr-refresh-ws" })) as {
    tasks: { id: string; environmentId: string }[];
  };
  const task = board0.tasks[0]!;

  // First reconcile caches an open/pending PR snapshot on the task.
  prByEnv.set(task.environmentId, {
    number: 512,
    title: "Ship feature",
    url: "https://github.com/acme/app/pull/512",
    state: "open",
    attention: "open",
    checks: { state: "pending", passedCount: 1, failedCount: 0, pendingCount: 1 },
  });
  await harness.behavior.runCli(["reconcile"]);

  // PR merges before the next reconciler tick, and Ariadne immediately marks the task done.
  prByEnv.set(task.environmentId, {
    number: 512,
    title: "Ship feature",
    url: "https://github.com/acme/app/pull/512",
    state: "merged",
    attention: "merged",
    checks: { state: "pending", passedCount: 1, failedCount: 0, pendingCount: 1 },
  });
  await harness.behavior.callAgentTool(
    "ariadne_task_update",
    { taskId: task.id, status: "done", summary: "Merged" },
    { threadId: ws.ariadneThreadId },
  );

  const boardOut = String(
    await harness.behavior.callAgentTool("ariadne_board", {}, { threadId: ws.ariadneThreadId }),
  );
  assert.match(boardOut, /\[done\]/);
  assert.match(boardOut, /PR #512 merged https:\/\/github\.com\/acme\/app\/pull\/512/);
  assert.ok(!boardOut.includes("checks pending"), boardOut);

  await harness.lifecycle.dispose();
});

test("verifier thread crashes retry on transient errors and escalate without blaming worker code", async () => {
  await withOfflineFetch(async () => {
    const realNow = Date.now;
    let clockOffset = 0;
    Date.now = () => realNow() + clockOffset;

    try {
      const { bb, harness, threads } = makeHarness({ settings: { maxVerifyRetries: 1 } });
      await plugin(bb);

      const ws = (await harness.behavior.callRpc("workstream_create", {
        name: "verify-crash-ws",
        projectId: "proj_p",
        links: [],
      })) as { ariadneThreadId: string };

      await harness.behavior.callAgentTool(
        "ariadne_spawn_worker",
        { title: "PR task", prompt: "Implement feature", verifyMode: "always" },
        { threadId: ws.ariadneThreadId },
      );
      await harness.behavior.callAgentTool(
        "ariadne_spawn_worker",
        { title: "Local task", prompt: "Refactor locally", verifyMode: "always" },
        { threadId: ws.ariadneThreadId },
      );

      let board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as {
        tasks: {
          id: string;
          title: string;
          status: string;
          workerThreadId: string;
          reactionCounts: Record<string, number>;
          runs: { role: string; threadId: string; status: string }[];
        }[];
      };
      const prTask = board.tasks.find((t) => t.title === "PR task")!;
      const localTask = board.tasks.find((t) => t.title === "Local task")!;

      // 1. Worker reports done with PR -> verifier 1 spawns, then crashes transiently with undici `fetch failed`.
      await harness.behavior.callAgentTool(
        "ariadne_report",
        { status: "done", note: "Opened PR #77", prUrl: "https://github.com/acme/app/pull/77" },
        { threadId: prTask.workerThreadId },
      );
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const v1 = board.tasks.find((t) => t.id === prTask.id)!.runs.find((r) => r.role === "verifier" && r.status === "running")!;

      const sendsBeforeCrash = harness.inspection.sdk.callsTo("threads.send").length;
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: { ...threads.get(v1.threadId)!, status: "error" },
        error: "TypeError: fetch failed",
      });

      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const afterV1Crash = board.tasks.find((t) => t.id === prTask.id)!;
      assert.equal(afterV1Crash.status, "verifying", "task remains verifying while transient retry is pending");
      assert.equal(afterV1Crash.runs.find((r) => r.threadId === v1.threadId)?.status, "failed");
      assert.equal(afterV1Crash.reactionCounts.verify_failed ?? 0, 0, "transient verifier crash must not burn maxVerifyRetries");
      assert.equal(
        harness.inspection.sdk.callsTo("threads.send").slice(sendsBeforeCrash).length,
        0,
        "transient verifier crash must not steer coding worker or spam Ariadne",
      );

      // Before 15s backoff elapses: no retry spawned yet.
      await harness.behavior.runCli(["reconcile"]);
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      assert.equal(board.tasks.find((t) => t.id === prTask.id)!.runs.filter((r) => r.role === "verifier").length, 1);

      // After 16s backoff: fresh verifier 2 spawns and passes -> moves task to in-review.
      clockOffset += 16_000;
      await harness.behavior.runCli(["reconcile"]);
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const v2 = board.tasks.find((t) => t.id === prTask.id)!.runs.find((r) => r.role === "verifier" && r.status === "running")!;
      assert.notEqual(v2.threadId, v1.threadId);

      await harness.behavior.callAgentTool(
        "ariadne_verify_verdict",
        { verdict: "pass", summary: "All checks green" },
        { threadId: v2.threadId },
      );
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      assert.equal(board.tasks.find((t) => t.id === prTask.id)!.status, "in-review");

      // 2. Exhaust all transient retries on manual re-verify -> escalates to Ariadne, returns PR task to in-review, never steers worker.
      await harness.behavior.callAgentTool(
        "ariadne_verify",
        { taskId: prTask.id, focus: "double-check edge cases" },
        { threadId: ws.ariadneThreadId },
      );
      const transientErrors = ["RESOURCE_EXHAUSTED: quota exceeded", "TypeError: terminated", "connect ETIMEDOUT 10.0.0.1:443"];
      const sendsBeforeExhaust = harness.inspection.sdk.callsTo("threads.send").length;
      for (let i = 0; i < transientErrors.length; i++) {
        board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
        const activeV = board.tasks.find((t) => t.id === prTask.id)!.runs.find((r) => r.role === "verifier" && r.status === "running")!;
        await harness.behavior.emitThreadEvent("thread.failed", {
          thread: { ...threads.get(activeV.threadId)!, status: "error" },
          error: transientErrors[i]!,
        });
        if (i < transientErrors.length - 1) {
          clockOffset += i === 0 ? 16_000 : 46_000;
          await harness.behavior.runCli(["reconcile"]);
        }
      }
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const afterExhaust = board.tasks.find((t) => t.id === prTask.id)!;
      assert.equal(afterExhaust.status, "in-review", "open PR task moves back to in-review when verifier crashes exhaust retries");
      assert.equal(afterExhaust.reactionCounts.verify_failed ?? 0, 0, "exhausted verifier crash must not burn verify_failed");
      const exhaustSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBeforeExhaust);
      assert.equal(
        exhaustSends.filter((c) => (c[0] as { threadId: string }).threadId === prTask.workerThreadId).length,
        0,
        "coding worker must never be steered with a fake rejection on verifier crash",
      );
      assert.ok(
        exhaustSends.some((c) => {
          const arg = c[0] as { threadId: string; input: { text: string }[] };
          return arg.threadId === ws.ariadneThreadId && arg.input[0]!.text.includes("Worker code was not rejected");
        }),
        "Ariadne receives clean verifier crash escalation",
      );

      // 3. Non-transient crash on a task without an open PR -> escalates immediately without retry and marks task blocked.
      await harness.behavior.callAgentTool(
        "ariadne_report",
        { status: "done", note: "Finished local refactor" },
        { threadId: localTask.workerThreadId },
      );
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const localV = board.tasks.find((t) => t.id === localTask.id)!.runs.find((r) => r.role === "verifier" && r.status === "running")!;
      const sendsBeforeNonTransient = harness.inspection.sdk.callsTo("threads.send").length;
      await harness.behavior.emitThreadEvent("thread.failed", {
        thread: { ...threads.get(localV.threadId)!, status: "error" },
        error: "Invalid parameter: unknown model",
      });
      board = (await harness.behavior.callRpc("board", { workstream: "verify-crash-ws" })) as typeof board;
      const afterLocalCrash = board.tasks.find((t) => t.id === localTask.id)!;
      assert.equal(afterLocalCrash.status, "blocked");
      assert.equal(afterLocalCrash.reactionCounts.verify_failed ?? 0, 0);
      const nonTransientSends = harness.inspection.sdk.callsTo("threads.send").slice(sendsBeforeNonTransient);
      assert.equal(
        nonTransientSends.filter((c) => (c[0] as { threadId: string }).threadId === localTask.workerThreadId).length,
        0,
      );
      assert.ok(
        nonTransientSends.some((c) => (c[0] as { threadId: string }).threadId === ws.ariadneThreadId),
      );

      await harness.lifecycle.dispose();
    } finally {
      Date.now = realNow;
    }
  });
});

test("heavy manager auto-compaction retries after compact failure, respects cooldown, and re-compacts after regrowing into the same 20k bucket", async () => {
  await withOfflineFetch(async () => {
    const realNow = Date.now;
    let clockOffset = 0;
    Date.now = () => realNow() + clockOffset;

    try {
      const contextTokensByThread = new Map<string, number>();
      let failNextCompact = true;
      const { bb, harness } = makeHarness({
        settings: { managerCompactTokens: 140_000 },
        contextTokensByThread,
        onCompact: () => {
          if (failNextCompact) {
            failNextCompact = false;
            throw new Error("503 temporary compact failure");
          }
        },
      });
      await plugin(bb);

      const { ariadneThreadId } = (await harness.behavior.callRpc("workstream_create", {
        name: "compact-ws",
        projectId: "proj_p",
        links: [],
      })) as { ariadneThreadId: string };

      // 1. First compact attempt throws transiently -> must NOT suppress retry on the next tick.
      contextTokensByThread.set(ariadneThreadId, 145_000);
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 1);

      // 2. Next tick succeeds in the exact same 145k bucket.
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 2);

      // 3. Immediate follow-up while still at 145k stays quiet during the 10-minute cooldown.
      clockOffset += 60_000;
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 2);

      // 4. Context drops below threshold (35k) and regrows to 148k (same 20k bucket "7"!) -> compacts immediately.
      contextTokensByThread.set(ariadneThreadId, 35_000);
      await harness.behavior.runCli(["reconcile"]);
      contextTokensByThread.set(ariadneThreadId, 148_000);
      clockOffset += 60_000;
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 3);

      // 5. If context remains above threshold after compact, it compacts again once cooldown expires.
      clockOffset += 10 * 60_000 + 1_000;
      await harness.behavior.runCli(["reconcile"]);
      assert.equal(harness.inspection.sdk.callsTo("threads.compact").length, 4);

      await harness.lifecycle.dispose();
    } finally {
      Date.now = realNow;
    }
  });
});

test("detached Ariadne manager thread can be adopted as a worker and follows worker lifecycle cleanly", async () => {
  const { bb, harness, threads } = makeHarness();
  await plugin(bb);

  const oldWs = (await harness.behavior.callRpc("workstream_create", {
    name: "old-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };
  const oldWs2 = (await harness.behavior.callRpc("workstream_create", {
    name: "old-ws-2",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };
  const keepWs = (await harness.behavior.callRpc("workstream_create", {
    name: "keep-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };
  const newWs = (await harness.behavior.callRpc("workstream_create", {
    name: "new-ws",
    projectId: "proj_p",
    links: [],
  })) as { ariadneThreadId: string };

  // Active Ariadne manager thread cannot be adopted as a worker.
  const activeAdoptFail = await harness.behavior.runCli(["adopt-worker", "new-ws", oldWs.ariadneThreadId]);
  assert.notEqual(activeAdoptFail.exitCode, 0);
  assert.match(activeAdoptFail.stderr ?? "", /already an Ariadne manager thread/);

  // Detach old-ws and adopt its thread as a worker under new-ws.
  const detachRes = await harness.behavior.runCli(["detach", "old-ws"]);
  assert.equal(detachRes.exitCode, 0);

  const adoptWorkerRes = await harness.behavior.runCli(["adopt-worker", "new-ws", oldWs.ariadneThreadId]);
  assert.equal(adoptWorkerRes.exitCode, 0);
  assert.equal(threads.get(oldWs.ariadneThreadId)?.parentThreadId, newWs.ariadneThreadId);
  assert.equal(threads.get(oldWs.ariadneThreadId)?.title, "🧵 old-ws");

  const workerCfg = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ thread: { id: oldWs.ariadneThreadId } }),
  );
  assert.ok(workerCfg.tools.some((t) => t.name === "ariadne_report"));
  assert.ok(!workerCfg.tools.some((t) => t.name === "ariadne_spawn_worker"));

  const ctx = (await harness.behavior.callRpc("thread_context", { threadId: oldWs.ariadneThreadId })) as {
    role: string;
    workstream: string | null;
    taskId: string | null;
  };
  assert.equal(ctx.role, "worker");
  assert.equal(ctx.workstream, "new-ws");
  assert.ok(ctx.taskId !== null);

  // Promoting an active worker back to Ariadne must fail instead of resurrecting old-ws.
  const promoteWorkerFail = await harness.behavior.runCli(["adopt", "--thread", oldWs.ariadneThreadId]);
  assert.notEqual(promoteWorkerFail.exitCode, 0);
  assert.match(promoteWorkerFail.stderr ?? "", /active Ariadne worker/);

  // Renaming the adopted thread syncs the task title in new-ws and preserves the worker mark.
  threads.set(oldWs.ariadneThreadId, { ...threads.get(oldWs.ariadneThreadId)!, title: "Renamed dev setup" });
  await harness.behavior.runCli(["reconcile"]);
  assert.equal(threads.get(oldWs.ariadneThreadId)?.title, "🧵 Renamed dev setup");
  let board = (await harness.behavior.callRpc("board", { workstream: "new-ws" })) as {
    tasks: { id: string; workerThreadId: string | null; status: string; title: string }[];
  };
  assert.equal(board.tasks.find((t) => t.id === ctx.taskId)?.title, "Renamed dev setup");

  // Deleting the old detached workstream keeps the reassigned worker thread alive.
  const delRes = (await harness.behavior.callRpc("workstream_delete", { name: "old-ws" })) as { detail: string };
  assert.match(delRes.detail, /kept \(active worker in new-ws\)/);
  assert.equal(threads.get(oldWs.ariadneThreadId)?.deletedAt, null);
  assert.equal(threads.get(oldWs.ariadneThreadId)?.archivedAt, null);

  // Sidebar reparenting auto-adopts and auto-detaches a detached Ariadne thread, and archive drops its worker task.
  await harness.behavior.runCli(["detach", "old-ws-2"]);
  threads.set(oldWs2.ariadneThreadId, { ...threads.get(oldWs2.ariadneThreadId)!, parentThreadId: newWs.ariadneThreadId });
  await harness.behavior.runCli(["reconcile"]);
  board = (await harness.behavior.callRpc("board", { workstream: "new-ws" })) as {
    tasks: { id: string; workerThreadId: string | null; status: string; title: string }[];
  };
  const adopted2 = board.tasks.find((t) => t.workerThreadId === oldWs2.ariadneThreadId);
  assert.ok(adopted2 !== undefined, "detached Ariadne thread reparented under new-ws auto-adopts");

  // Archiving that worker drops its task in new-ws; unarchiving must NOT resurrect detached old-ws-2.
  const retired2 = { ...threads.get(oldWs2.ariadneThreadId)!, archivedAt: Date.now() };
  threads.set(oldWs2.ariadneThreadId, retired2);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: retired2 });
  board = (await harness.behavior.callRpc("board", { workstream: "new-ws" })) as {
    tasks: { id: string; workerThreadId: string | null; status: string; title: string }[];
  };
  assert.equal(board.tasks.find((t) => t.id === adopted2.id)?.status, "dropped");

  const unarchived2 = { ...retired2, archivedAt: null };
  threads.set(oldWs2.ariadneThreadId, unarchived2);
  await harness.behavior.emitThreadEvent("thread.unarchived", { thread: unarchived2 });
  const unarchived2Ctx = (await harness.behavior.callRpc("thread_context", { threadId: oldWs2.ariadneThreadId })) as {
    role: string;
    workstream: string | null;
  };
  assert.equal(unarchived2Ctx.role, "worker", "unarchiving a formerly-Ariadne worker must not resurrect its old workstream");
  assert.equal(unarchived2Ctx.workstream, "new-ws");

  // Detaching it back to a standalone thread, then archiving and unarchiving it, also must not resurrect old-ws-2.
  const detachWorker2 = await harness.behavior.runCli(["detach-worker", adopted2.id]);
  assert.equal(detachWorker2.exitCode, 0);
  const retiredStandalone2 = { ...threads.get(oldWs2.ariadneThreadId)!, archivedAt: Date.now() };
  threads.set(oldWs2.ariadneThreadId, retiredStandalone2);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: retiredStandalone2 });
  const unarchivedStandalone2 = { ...retiredStandalone2, archivedAt: null };
  threads.set(oldWs2.ariadneThreadId, unarchivedStandalone2);
  await harness.behavior.emitThreadEvent("thread.unarchived", { thread: unarchivedStandalone2 });
  const standalone2Ctx = (await harness.behavior.callRpc("thread_context", { threadId: oldWs2.ariadneThreadId })) as {
    role: string;
  };
  assert.equal(standalone2Ctx.role, "none", "unarchiving a detached standalone thread must not resurrect its old workstream");

  // Archiving and unarchiving a non-detached Ariadne thread still round-trips cleanly.
  const retiredKeep = { ...threads.get(keepWs.ariadneThreadId)!, archivedAt: Date.now() };
  threads.set(keepWs.ariadneThreadId, retiredKeep);
  await harness.behavior.emitThreadEvent("thread.archived", { thread: retiredKeep });
  assert.equal(
    ((await harness.behavior.callRpc("thread_context", { threadId: keepWs.ariadneThreadId })) as { role: string }).role,
    "none",
  );
  const unarchivedKeep = { ...retiredKeep, archivedAt: null };
  threads.set(keepWs.ariadneThreadId, unarchivedKeep);
  await harness.behavior.emitThreadEvent("thread.unarchived", { thread: unarchivedKeep });
  assert.equal(
    ((await harness.behavior.callRpc("thread_context", { threadId: keepWs.ariadneThreadId })) as { role: string }).role,
    "ariadne",
  );

  await harness.lifecycle.dispose();
});

test("sub-threads inherit Ariadne live execution by default across spawn, rotation, and verification unless overridden", async () => {
  const execOptionsByThread = new Map<
    string,
    { model: string; reasoningLevel: string; serviceTier: string; permissionMode?: string } | null
  >();
  const failThreadExecLookup = new Set<string>();
  const { bb, harness, threads } = makeHarness({ execOptionsByThread, failThreadExecLookup });
  await plugin(bb);

  // Adopt a non-default provider/model thread as Ariadne.
  const managerThread = makeThreadResponse({
    id: "thr_codex_mgr",
    projectId: "proj_p",
    providerId: "codex",
    environmentId: "env_mgr",
    title: "Codex workstream",
    parentThreadId: null,
    originPluginId: null,
    status: "idle",
    visibility: "visible",
  });
  threads.set(managerThread.id, managerThread);
  execOptionsByThread.set(managerThread.id, {
    model: "gpt-6.2-sol",
    reasoningLevel: "high",
    serviceTier: "fast",
  });

  const adoptRes = await harness.behavior.runCli(["adopt", "codex-stream", "--thread", managerThread.id]);
  assert.equal(adoptRes.exitCode, 0);

  // Status shows the effective inherited worker execution.
  const statusOut = String(
    await harness.behavior.callAgentTool("ariadne_session", { action: "status" }, { threadId: managerThread.id }),
  );
  assert.match(statusOut, /Effective worker execution: codex \/ gpt-6\.2-sol · high · fast/);

  // 1. Default spawn inherits provider, model, reasoning, and service tier from Ariadne.
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Inherited task", prompt: "Implement feature A", verifyMode: "always" },
    { threadId: managerThread.id },
  );
  type SpawnCallArg = {
    title?: string;
    providerId?: string;
    model?: string;
    reasoningLevel?: string;
    serviceTier?: string;
    visibility?: string;
  };
  const firstSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(firstSpawn.providerId, "codex");
  assert.equal(firstSpawn.model, "gpt-6.2-sol");
  assert.equal(firstSpawn.reasoningLevel, "high");
  assert.equal(firstSpawn.serviceTier, "fast");

  const boardAfterFirst = (await harness.behavior.callRpc("board", { workstream: "codex-stream" })) as {
    tasks: { id: string; workerThreadId: string | null }[];
  };
  const task1 = boardAfterFirst.tasks[0]!;
  assert.ok(task1.workerThreadId !== null);

  // 2. Hidden verifier also inherits Ariadne's execution.
  await harness.behavior.callAgentTool(
    "ariadne_report",
    { status: "done", note: "Implemented feature A" },
    { threadId: task1.workerThreadId },
  );
  const verifierSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(verifierSpawn.visibility, "hidden");
  assert.equal(verifierSpawn.providerId, "codex");
  assert.equal(verifierSpawn.model, "gpt-6.2-sol");
  assert.equal(verifierSpawn.reasoningLevel, "high");
  assert.equal(verifierSpawn.serviceTier, "fast");

  // 3. Rotating a worker also inherits Ariadne's execution.
  await harness.behavior.callAgentTool(
    "ariadne_steer",
    { taskId: task1.id, rotate: true, message: "Fresh context follow-up" },
    { threadId: managerThread.id },
  );
  const rotatedSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(rotatedSpawn.providerId, "codex");
  assert.equal(rotatedSpawn.model, "gpt-6.2-sol");
  assert.equal(rotatedSpawn.reasoningLevel, "high");
  assert.equal(rotatedSpawn.serviceTier, "fast");

  // 4. Switching Ariadne's live model/reasoning in BB UI immediately applies to new spawns.
  execOptionsByThread.set(managerThread.id, {
    model: "gpt-6.2-mini",
    reasoningLevel: "medium",
    serviceTier: "default",
  });
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Live switched task", prompt: "Implement feature B", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const switchedSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(switchedSpawn.providerId, "codex");
  assert.equal(switchedSpawn.model, "gpt-6.2-mini");
  assert.equal(switchedSpawn.reasoningLevel, "medium");
  assert.equal(switchedSpawn.serviceTier, "default");

  // 5. Parent Ariadne can override just reasoningLevel while keeping provider/model/tier.
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Low reasoning task", prompt: "Quick docs tweak", reasoningLevel: "low", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const lowReasoningSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(lowReasoningSpawn.providerId, "codex");
  assert.equal(lowReasoningSpawn.model, "gpt-6.2-mini");
  assert.equal(lowReasoningSpawn.reasoningLevel, "low");
  assert.equal(lowReasoningSpawn.serviceTier, "default");

  // 6. Parent Ariadne can override to a completely different provider + model without leaking tier.
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    {
      title: "Cross-provider task",
      prompt: "Run on Claude",
      providerId: "claude-code",
      model: "claude-opus-5-5",
      reasoningLevel: "high",
      verifyMode: "off",
    },
    { threadId: managerThread.id },
  );
  const crossProviderSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(crossProviderSpawn.providerId, "claude-code");
  assert.equal(crossProviderSpawn.model, "claude-opus-5-5");
  assert.equal(crossProviderSpawn.reasoningLevel, "high");
  assert.equal(crossProviderSpawn.serviceTier, undefined);

  // 7. Explicit plugin Settings > Workers and workstream worker defaults override inheritance,
  //    and clearing them restores inheritance from Ariadne.
  await harness.behavior.callRpc("agent_defaults_set", {
    ariadne: { providerId: null, model: null, reasoningLevel: null, serviceTier: null },
    worker: { providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium", serviceTier: null },
  });
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Plugin default task", prompt: "Uses plugin default", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const pluginDefaultSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(pluginDefaultSpawn.providerId, "claude-code");
  assert.equal(pluginDefaultSpawn.model, "claude-sonnet-5-5");
  assert.equal(pluginDefaultSpawn.reasoningLevel, "medium");

  await harness.behavior.callAgentTool(
    "ariadne_session",
    { action: "set-defaults", workerProviderId: "claude-code", workerModel: "claude-opus-5-5", workerReasoningLevel: "high" },
    { threadId: managerThread.id },
  );
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Workstream override task", prompt: "Uses workstream override", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const wsOverrideSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(wsOverrideSpawn.providerId, "claude-code");
  assert.equal(wsOverrideSpawn.model, "claude-opus-5-5");
  assert.equal(wsOverrideSpawn.reasoningLevel, "high");

  // Reset both overrides -> back to inheriting Ariadne's live execution.
  await harness.behavior.callAgentTool(
    "ariadne_session",
    { action: "set-defaults", resetWorkerDefaults: true },
    { threadId: managerThread.id },
  );
  await harness.behavior.callRpc("agent_defaults_set", {
    ariadne: { providerId: null, model: null, reasoningLevel: null, serviceTier: null },
    worker: { providerId: null, model: null, reasoningLevel: null, serviceTier: null },
  });
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Restored inheritance task", prompt: "Back to Ariadne live exec", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const restoredSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(restoredSpawn.providerId, "codex");
  assert.equal(restoredSpawn.model, "gpt-6.2-mini");
  assert.equal(restoredSpawn.reasoningLevel, "medium");
  assert.equal(restoredSpawn.serviceTier, "default");

  // 8. If live thread lookup fails transiently, fall back to stored Ariadne execution.
  failThreadExecLookup.add(managerThread.id);
  await harness.behavior.callAgentTool(
    "ariadne_spawn_worker",
    { title: "Fallback task", prompt: "Survives SDK error", verifyMode: "off" },
    { threadId: managerThread.id },
  );
  const fallbackSpawn = harness.inspection.sdk.callsTo("threads.spawn").at(-1)?.[0] as SpawnCallArg;
  assert.equal(fallbackSpawn.providerId, "codex");
  assert.equal(fallbackSpawn.model, "gpt-6.2-sol");
  assert.equal(fallbackSpawn.reasoningLevel, "high");
  assert.equal(fallbackSpawn.serviceTier, "fast");
  failThreadExecLookup.delete(managerThread.id);

  await harness.lifecycle.dispose();
});

test("plugin imports only public SDK surfaces", async () => {
  const scan = await experimental_scanPublicSdkOnly(PACKAGE_ROOT, {
    allow: [
      /^@\//,
      /^@radix-ui\//,
      /^class-variance-authority$/,
      /^clsx$/,
      /^sonner$/,
      /^tailwind-merge$/,
      /^vaul$/,
      /^react/,
      /^better-sqlite3$/,
    ],
  });
  assert.deepEqual(scan.violations, []);
  assert.deepEqual(scan.privateDependencies, []);
});
