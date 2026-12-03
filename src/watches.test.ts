import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task, Watch } from "./contract.ts";
import { EMPTY_EXECUTION } from "./execution.ts";
import {
  envPrNeedsReactionMetadata,
  evaluateWatch,
  externalPrToSummary,
  mergeEnrichedEnvPr,
  parsePrTarget,
  parseTimerTarget,
  reuseEnrichedPrMetadata,
  shouldNotifyStalledWatch,
  type WatchEvalContext,
} from "./watches.ts";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t_1",
    workstream: "ws",
    title: "task",
    links: [],
    workerThreadId: "thr_w1",
    environmentId: "env_1",
    branch: "b",
    status: "waiting",
    prUrl: null,
    pr: null,
    summary: null,
    harvested: false,
    prompt: null,
    baseBranch: null,
    projectId: null,
    execution: { ...EMPTY_EXECUTION },
    dependsOn: [],
    dependsMode: "done",
    verifyMode: "auto",
    handoff: null,
    reactionCounts: {},
    contextTokens: null,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeWatch(overrides: Partial<Watch>): Watch {
  return {
    id: "w_1",
    workstream: "ws",
    taskId: "t_1",
    owner: "worker",
    kind: "timer",
    target: "10m",
    resumePrompt: "continue",
    status: "active",
    lastCheckedAt: null,
    lastState: null,
    expiresAt: 10_000_000,
    createdAt: 1000,
    triggeredAt: null,
    ...overrides,
  };
}

function baseCtx(overrides: Partial<WatchEvalContext> = {}): WatchEvalContext {
  return {
    now: 2000,
    getTask: () => undefined,
    getTaskPr: async () => null,
    fetchExternalPr: async () => ({
      number: 42,
      url: "https://github.com/acme/infra/pull/42",
      state: "open",
      checksState: "pending",
      failedCount: 0,
      pendingCount: 2,
      passedCount: 1,
    }),
    runCommand: async () => ({ ok: false, output: "still waiting" }),
    ...overrides,
  };
}

test("parsePrTarget handles GitHub URLs and owner/repo#number", () => {
  assert.deepEqual(parsePrTarget("https://github.com/acme/infra-config/pull/42"), {
    owner: "acme",
    repo: "infra-config",
    number: 42,
  });
  assert.deepEqual(parsePrTarget("acme/app#123"), {
    owner: "acme",
    repo: "app",
    number: 123,
  });
  assert.equal(parsePrTarget("not-a-pr"), null);
});

test("parseTimerTarget supports relative durations, epochs and ISO timestamps", () => {
  assert.equal(parseTimerTarget("30m", 1000), 1000 + 30 * 60_000);
  assert.equal(parseTimerTarget("2h", 0), 7_200_000);
  assert.equal(parseTimerTarget("1795000000000", 0), 1795000000000);
  assert.equal(parseTimerTarget("2026-11-24T12:00:00Z", 0), Date.parse("2026-11-24T12:00:00Z"));
  assert.equal(parseTimerTarget("5000", 0), null);
  assert.equal(parseTimerTarget("bogus", 0), null);
});

test("evaluateWatch handles timer, task-done, external pr-merged, self pr-checks, command and expiry", async () => {
  const task = makeTask();
  const baseNow = 1_795_000_000_000;

  // Timer pending then due.
  const tw = makeWatch({ kind: "timer", target: String(baseNow + 5000), expiresAt: baseNow + 60_000 });
  assert.equal((await evaluateWatch(tw, task, baseCtx({ now: baseNow + 2000 }))).status, "pending");
  assert.equal((await evaluateWatch(tw, task, baseCtx({ now: baseNow + 5000 }))).status, "triggered");

  // Expiry takes precedence.
  assert.equal((await evaluateWatch(makeWatch({ expiresAt: 1500 }), task, baseCtx({ now: 2000 }))).status, "expired");

  // task-done
  const dw = makeWatch({ kind: "task-done", target: "t_up" });
  assert.equal((await evaluateWatch(dw, task, baseCtx({ getTask: () => makeTask({ id: "t_up", status: "running" }) }))).status, "pending");
  assert.equal((await evaluateWatch(dw, task, baseCtx({ getTask: () => makeTask({ id: "t_up", status: "done" }) }))).status, "triggered");

  // External PR merge
  const pw = makeWatch({ kind: "pr-merged", target: "acme/infra#42" });
  assert.equal((await evaluateWatch(pw, task, baseCtx())).status, "pending");
  const merged = await evaluateWatch(
    pw,
    task,
    baseCtx({
      fetchExternalPr: async () => ({
        number: 42,
        url: "https://github.com/acme/infra/pull/42",
        state: "merged",
        checksState: "passing",
        failedCount: 0,
        pendingCount: 0,
        passedCount: 5,
      }),
    }),
  );
  assert.equal(merged.status, "triggered");

  // Self PR checks
  const cw = makeWatch({ kind: "pr-checks", target: "self" });
  const failing = await evaluateWatch(
    cw,
    task,
    baseCtx({
      getTaskPr: async () => ({
        number: 7,
        title: "t",
        url: "https://github.com/o/r/pull/7",
        state: "open",
        attention: "checks_failed",
        checks: { state: "failing", passed: 1, failed: 2, pending: 0 },
      }),
    }),
  );
  assert.equal(failing.status, "triggered");

  // Command watch
  const cmdw = makeWatch({ kind: "command", target: "check-deploy" });
  assert.equal((await evaluateWatch(cmdw, task, baseCtx())).status, "pending");
  assert.equal((await evaluateWatch(cmdw, task, baseCtx({ runCommand: async () => ({ ok: true, output: "live" }) }))).status, "triggered");
});

test("evaluateWatch includes pending and failing check names and truncates long lists", async () => {
  const task = makeTask();
  const pw = makeWatch({ kind: "pr-checks", target: "acme/docs#42" });

  const pending = await evaluateWatch(
    pw,
    task,
    baseCtx({
      fetchExternalPr: async () => ({
        number: 42,
        url: "https://github.com/acme/docs/pull/42",
        state: "open",
        checksState: "pending",
        failedCount: 0,
        pendingCount: 4,
        passedCount: 5,
        pendingNames: ["merge-gate", "ci-status", "preview", "lint"],
      }),
    }),
  );
  assert.equal(pending.status, "pending");
  assert.equal(pending.state, "checks pending (4 pending: merge-gate, ci-status, preview +1 more)");

  const failing = await evaluateWatch(
    makeWatch({ kind: "pr-checks", target: "self" }),
    task,
    baseCtx({
      getTaskPr: async () => ({
        number: 42,
        title: "Docs",
        url: "https://github.com/acme/docs/pull/42",
        state: "open",
        attention: "checks_failed",
        checks: { state: "failing", passed: 5, failed: 1, pending: 0, failedNames: ["vale"] },
      }),
    }),
  );
  assert.equal(failing.status, "triggered");
  assert.match(failing.detail, /1 failed: vale;/);
});

test("externalPrToSummary derives attention states consistently", () => {
  const draftSummary = externalPrToSummary({
    number: 1,
    url: "https://github.com/o/r/pull/1",
    state: "open",
    draft: true,
    checksState: "passing",
    passedCount: 3,
    failedCount: 0,
    pendingCount: 0,
    headSha: "deadbeef",
    headBranch: "feat/child",
    baseBranch: "feat/parent",
  });
  assert.equal(draftSummary.attention, "draft");
  assert.equal(draftSummary.headSha, "deadbeef");
  assert.equal(draftSummary.headBranch, "feat/child");
  assert.equal(draftSummary.baseBranch, "feat/parent");
  assert.equal(
    externalPrToSummary({
      number: 2,
      url: "https://github.com/o/r/pull/2",
      state: "open",
      draft: false,
      checksState: "passing",
      passedCount: 3,
      failedCount: 0,
      pendingCount: 0,
      reviewState: "approved",
    }).attention,
    "ready_to_merge",
  );
  assert.equal(
    externalPrToSummary({
      number: 3,
      url: "https://github.com/o/r/pull/3",
      state: "open",
      draft: true,
      checksState: "failing",
      passedCount: 1,
      failedCount: 1,
      pendingCount: 0,
      mergeableState: "conflicts",
    }).attention,
    "conflicts",
  );
  assert.equal(
    externalPrToSummary({
      number: 4,
      url: "https://github.com/o/r/pull/4",
      state: "merged",
      checksState: "unknown",
      passedCount: 0,
      failedCount: 0,
      pendingCount: 0,
    }).attention,
    "merged",
  );
  assert.equal(
    externalPrToSummary({
      number: 5,
      url: "https://github.com/o/r/pull/5",
      state: "open",
      draft: false,
      checksState: "passing",
      passedCount: 0,
      failedCount: 0,
      pendingCount: 0,
      reviewState: "approved",
    }).attention,
    "open",
  );
  assert.equal(
    externalPrToSummary({
      number: 6,
      url: "https://github.com/o/r/pull/6",
      state: "open",
      draft: false,
      checksState: "passing",
      passedCount: 2,
      failedCount: 1,
      pendingCount: 0,
      reviewState: "approved",
    }).attention,
    "checks_failed",
  );
});

test("evaluateWatch pr-checks guards empty and contradictory rollups and checks failures first", async () => {
  const task = makeTask();
  const pw = makeWatch({ kind: "pr-checks", target: "acme/app#77" });

  const emptyPassing = await evaluateWatch(
    pw,
    task,
    baseCtx({
      fetchExternalPr: async () => ({
        number: 77,
        url: "https://github.com/acme/app/pull/77",
        state: "open",
        checksState: "passing",
        failedCount: 0,
        pendingCount: 0,
        passedCount: 0,
      }),
    }),
  );
  assert.equal(emptyPassing.status, "pending");
  assert.equal(emptyPassing.state, "checks no_checks (0 pending)");

  const contradictoryPending = await evaluateWatch(
    pw,
    task,
    baseCtx({
      fetchExternalPr: async () => ({
        number: 77,
        url: "https://github.com/acme/app/pull/77",
        state: "open",
        checksState: "passing",
        failedCount: 0,
        pendingCount: 1,
        passedCount: 1,
        pendingNames: ["ci/status"],
      }),
    }),
  );
  assert.equal(contradictoryPending.status, "pending");
  assert.equal(contradictoryPending.state, "checks pending (1 pending: ci/status)");

  const failureFirst = await evaluateWatch(
    pw,
    task,
    baseCtx({
      fetchExternalPr: async () => ({
        number: 77,
        url: "https://github.com/acme/app/pull/77",
        state: "open",
        checksState: "passing",
        failedCount: 1,
        pendingCount: 0,
        passedCount: 2,
        failedNames: ["ci/build"],
      }),
    }),
  );
  assert.equal(failureFirst.status, "triggered");
  assert.equal(failureFirst.state, "failing");
  assert.match(failureFirst.detail, /1 failed: ci\/build;/);
});

test("shouldNotifyStalledWatch only flags long-pending active pr-checks and command watches", () => {
  const created = 1_000_000;
  const at29m = created + 29 * 60_000;
  const at30m = created + 30 * 60_000;

  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "pr-checks", createdAt: created }, at29m, 30), false);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "pr-checks", createdAt: created }, at30m, 30), true);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "command", createdAt: created }, at30m, 30), true);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "pr-merged", createdAt: created }, at30m, 30), false);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "timer", createdAt: created }, at30m, 30), false);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "task-done", createdAt: created }, at30m, 30), false);
  assert.equal(shouldNotifyStalledWatch({ status: "triggered", kind: "pr-checks", createdAt: created }, at30m, 30), false);
  assert.equal(shouldNotifyStalledWatch({ status: "active", kind: "pr-checks", createdAt: created }, at30m, 0), false);
});

test("envPrNeedsReactionMetadata, reuseEnrichedPrMetadata, and mergeEnrichedEnvPr preserve atomic GitHub metadata cleanly", () => {
  const baseEnvPr = {
    number: 88,
    title: "Add feature",
    url: "https://github.com/acme/app/pull/88",
    state: "open",
    attention: "checks_failed",
    checks: { state: "failing", passed: 2, failed: 1, pending: 0 },
    headBranch: "feat/x",
    baseBranch: "main",
    updatedAt: "2026-12-01T10:00:00Z",
    reviewState: "none",
    mergeableState: "mergeable",
  };

  assert.equal(envPrNeedsReactionMetadata(baseEnvPr), true);
  assert.equal(
    envPrNeedsReactionMetadata({
      ...baseEnvPr,
      attention: "open",
      checks: { state: "passing", passed: 3, failed: 0, pending: 0 },
    }),
    false,
  );
  assert.equal(envPrNeedsReactionMetadata({ ...baseEnvPr, state: "merged" }), false);

  const enriched = mergeEnrichedEnvPr(baseEnvPr, {
    number: 88,
    url: baseEnvPr.url,
    state: "open",
    draft: false,
    checksState: "failing",
    passedCount: 2,
    failedCount: 1,
    pendingCount: 0,
    failedNames: ["unit-tests"],
    headSha: "sha-1",
    headBranch: "feat/x",
    baseBranch: "main",
    updatedAt: "2026-12-01T10:01:00Z",
    reviewState: "none",
    latestChangesRequestedId: null,
    mergeableState: null,
  });
  assert.equal(enriched.headSha, "sha-1");
  assert.deepEqual(enriched.checks.failedNames, ["unit-tests"]);
  assert.equal(enriched.mergeableState, "mergeable", "preserves envPr mergeability when REST returns null");
  assert.equal(enriched.updatedAt, "2026-12-01T10:01:00Z");

  // Reuses cached metadata while envPr is unchanged or behind cached updatedAt.
  const reused = reuseEnrichedPrMetadata(baseEnvPr, enriched);
  assert.equal(reused?.headSha, "sha-1");
  assert.deepEqual(reused?.checks.failedNames, ["unit-tests"]);

  // Cache misses when updatedAt advances or checks/baseBranch/reviewState change.
  assert.equal(
    reuseEnrichedPrMetadata({ ...baseEnvPr, updatedAt: "2026-12-01T10:02:00Z" }, enriched),
    null,
  );
  assert.equal(
    reuseEnrichedPrMetadata({ ...baseEnvPr, baseBranch: "feat/parent" }, enriched),
    null,
  );
  assert.equal(
    reuseEnrichedPrMetadata({ ...baseEnvPr, reviewState: "changes_requested" }, enriched),
    null,
  );

  // If GitHub REST is already ahead (new commit pending, 0 failures), stale envPr checks_failed is cleared atomically.
  const aheadPending = mergeEnrichedEnvPr(baseEnvPr, {
    number: 88,
    url: baseEnvPr.url,
    state: "open",
    draft: false,
    checksState: "pending",
    passedCount: 0,
    failedCount: 0,
    pendingCount: 2,
    pendingNames: ["unit-tests", "lint"],
    headSha: "sha-2",
    headBranch: "feat/x",
    baseBranch: "main",
    updatedAt: "2026-12-01T10:05:00Z",
    reviewState: "none",
    mergeableState: "mergeable",
  });
  assert.equal(aheadPending.headSha, "sha-2");
  assert.equal(aheadPending.checks.state, "pending");
  assert.equal(aheadPending.checks.failed, 0);
  assert.equal(aheadPending.attention, "open");
});

