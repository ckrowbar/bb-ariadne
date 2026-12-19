import assert from "node:assert/strict";
import { test } from "node:test";
import type { PrSummary } from "./contract.ts";
import {
  decidePrReaction,
  decideVerifierCrash,
  evaluateStackReactionGuards,
  findResourceLockConflict,
  isTransientProviderError,
  MANAGER_COMPACT_COOLDOWN_MS,
  orderTasksUpstreamFirst,
  shouldCompactManager,
  shouldRotateWorker,
  shouldRunVerifier,
  type TaskRuntimeFact,
} from "./reactions.ts";

const defaultPolicy = {
  autoReactCi: true,
  autoReactConflicts: true,
  autoReactReviews: false,
  maxReactionRetries: 2,
};

function makePr(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    number: 42,
    title: "Test PR",
    url: "https://github.com/o/r/pull/42",
    state: "open",
    attention: "none",
    checks: { state: "passing", passed: 3, failed: 0, pending: 0 },
    updatedAt: "2026-11-24T12:00:00Z",
    reviewState: "none",
    mergeableState: "mergeable",
    ...overrides,
  };
}

test("decidePrReaction auto-fixes CI up to retry cap, then escalates", () => {
  const failingPr = makePr({
    attention: "checks_failed",
    checks: { state: "failing", passed: 2, failed: 1, pending: 0 },
  });

  // Busy worker is left alone.
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, failingPr, true, defaultPolicy).kind, "none");

  const r1 = decidePrReaction({ status: "in-review", reactionCounts: {} }, failingPr, false, defaultPolicy);
  assert.equal(r1.kind, "auto-fix-ci");
  if (r1.kind === "auto-fix-ci") assert.equal(r1.attempt, 1);

  const r2 = decidePrReaction({ status: "in-review", reactionCounts: { ci_failed: 1 } }, failingPr, false, defaultPolicy);
  assert.equal(r2.kind, "auto-fix-ci");
  if (r2.kind === "auto-fix-ci") assert.equal(r2.attempt, 2);

  const r3 = decidePrReaction({ status: "in-review", reactionCounts: { ci_failed: 2 } }, failingPr, false, defaultPolicy);
  assert.equal(r3.kind, "escalate");
});

test("decidePrReaction handles conflicts, changes_requested policy, ready_to_merge and merged", () => {
  const conflictsPr = makePr({ attention: "conflicts", mergeableState: "conflicts" });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, conflictsPr, false, defaultPolicy).kind, "auto-rebase");

  const reviewPr = makePr({ attention: "changes_requested", reviewState: "changes_requested" });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, reviewPr, false, defaultPolicy).kind, "escalate");
  assert.equal(
    decidePrReaction({ status: "in-review", reactionCounts: {} }, reviewPr, false, { ...defaultPolicy, autoReactReviews: true }).kind,
    "auto-review-feedback",
  );

  const readyPr = makePr({ attention: "ready_to_merge" });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, readyPr, false, defaultPolicy).kind, "escalate");

  const mergedPr = makePr({ state: "merged", attention: "merged" });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, mergedPr, false, defaultPolicy).kind, "mark-done");
  assert.equal(decidePrReaction({ status: "done", reactionCounts: {} }, mergedPr, false, defaultPolicy).kind, "none");

  // Draft PR stays quiet while checks are pending or absent, and escalates once checks pass.
  const draftPending = makePr({
    attention: "draft",
    checks: { state: "pending", passed: 1, failed: 0, pending: 2 },
  });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, draftPending, false, defaultPolicy).kind, "none");

  const draftNoChecks = makePr({
    attention: "draft",
    checks: { state: "passing", passed: 0, failed: 0, pending: 0 },
  });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, draftNoChecks, false, defaultPolicy).kind, "none");

  const draftStillPending = makePr({
    attention: "draft",
    checks: { state: "passing", passed: 2, failed: 0, pending: 1 },
  });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, draftStillPending, false, defaultPolicy).kind, "none");

  const failedCountOnly = makePr({
    attention: "open",
    checks: { state: "pending", passed: 2, failed: 1, pending: 1 },
  });
  assert.equal(decidePrReaction({ status: "in-review", reactionCounts: {} }, failedCountOnly, false, defaultPolicy).kind, "auto-fix-ci");

  const draftGreen = makePr({
    attention: "draft",
    checks: { state: "passing", passed: 4, failed: 0, pending: 0 },
  });
  const greenDecision = decidePrReaction({ status: "in-review", reactionCounts: {} }, draftGreen, false, defaultPolicy);
  assert.equal(greenDecision.kind, "escalate");
  if (greenDecision.kind === "escalate") {
    assert.equal(greenDecision.signature, "draft_green:42");
  }
});

test("decidePrReaction skips negative reactions for parked/deferred/locked tasks while preserving merge and green signals", () => {
  const failingPr = makePr({
    attention: "checks_failed",
    checks: { state: "failing", passed: 1, failed: 2, pending: 0, failedNames: ["unit", "lint"] },
    headSha: "sha-1",
  });
  const conflictsPr = makePr({ attention: "conflicts", mergeableState: "conflicts", headSha: "sha-1" });
  const reviewPr = makePr({ attention: "changes_requested", reviewState: "changes_requested", headSha: "sha-1" });
  const contradictoryReady = makePr({
    attention: "ready_to_merge",
    checks: { state: "failing", passed: 1, failed: 1, pending: 0 },
  });
  const draftGreen = makePr({
    attention: "draft",
    checks: { state: "passing", passed: 3, failed: 0, pending: 0 },
  });
  const readyPr = makePr({ attention: "ready_to_merge" });
  const mergedPr = makePr({ state: "merged", attention: "merged" });

  for (const status of ["waiting", "blocked", "queued"] as const) {
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, failingPr, false, defaultPolicy).kind, "none");
    assert.equal(decidePrReaction({ status, reactionCounts: { ci_failed: 2 } }, failingPr, false, defaultPolicy).kind, "none");
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, conflictsPr, false, defaultPolicy).kind, "none");
    assert.equal(
      decidePrReaction({ status, reactionCounts: {} }, reviewPr, false, { ...defaultPolicy, autoReactReviews: true }).kind,
      "none",
    );
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, contradictoryReady, false, defaultPolicy).kind, "none");
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, draftGreen, false, defaultPolicy).kind, "escalate");
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, readyPr, false, defaultPolicy).kind, "escalate");
    assert.equal(decidePrReaction({ status, reactionCounts: {} }, mergedPr, false, defaultPolicy).kind, "mark-done");
  }

  // deferStackTransient defers CI and conflicts (including escalations) while keeping review feedback, green, and merge.
  assert.equal(
    decidePrReaction({ status: "in-review", reactionCounts: {} }, failingPr, false, defaultPolicy, { deferStackTransient: true }).kind,
    "none",
  );
  assert.equal(
    decidePrReaction({ status: "in-review", reactionCounts: {} }, conflictsPr, false, { ...defaultPolicy, autoReactConflicts: false }, { deferStackTransient: true }).kind,
    "none",
  );
  assert.equal(
    decidePrReaction({ status: "in-review", reactionCounts: {} }, reviewPr, false, defaultPolicy, { deferStackTransient: true }).kind,
    "escalate",
  );
  assert.equal(
    decidePrReaction({ status: "in-review", reactionCounts: {} }, mergedPr, false, defaultPolicy, { deferStackTransient: true }).kind,
    "mark-done",
  );

  // resourceLocked also suppresses auto-review-feedback so two workers never mutate the same branch/worktree.
  assert.equal(
    decidePrReaction(
      { status: "in-review", reactionCounts: {} },
      reviewPr,
      false,
      { ...defaultPolicy, autoReactReviews: true },
      { resourceLocked: true },
    ).kind,
    "none",
  );
});

test("decidePrReaction dedupes CI, conflict, and review signatures by headSha and failed checks rather than pr.updatedAt", () => {
  const baseFailing = makePr({
    attention: "checks_failed",
    checks: { state: "failing", passed: 1, failed: 2, pending: 0, failedNames: ["test-b", "test-a"] },
    headSha: "sha-a",
    updatedAt: "2026-12-01T10:00:00Z",
  });
  const editedCommentSameFailure = makePr({
    ...baseFailing,
    checks: { state: "failing", passed: 1, failed: 2, pending: 0, failedNames: ["test-a", "test-b"] },
    updatedAt: "2026-12-01T10:05:00Z",
  });
  const newCommitSameFailure = makePr({
    ...baseFailing,
    headSha: "sha-b",
    updatedAt: "2026-12-01T10:06:00Z",
  });

  const d1 = decidePrReaction({ status: "in-review", reactionCounts: { ci_failed: 2 } }, baseFailing, false, defaultPolicy);
  const d2 = decidePrReaction({ status: "in-review", reactionCounts: { ci_failed: 2 } }, editedCommentSameFailure, false, defaultPolicy);
  const d3 = decidePrReaction({ status: "in-review", reactionCounts: { ci_failed: 2 } }, newCommitSameFailure, false, defaultPolicy);
  assert.equal(d1.kind, "escalate");
  assert.equal(d2.kind, "escalate");
  assert.equal(d3.kind, "escalate");
  if (d1.kind === "escalate" && d2.kind === "escalate" && d3.kind === "escalate") {
    assert.equal(d1.signature, "ci_failed:42:sha-a:test-a,test-b");
    assert.equal(d2.signature, d1.signature);
    assert.notEqual(d3.signature, d1.signature);
  }

  const c1 = decidePrReaction(
    { status: "in-review", reactionCounts: { conflicts: 2 } },
    makePr({
      attention: "conflicts",
      mergeableState: "conflicts",
      headSha: "sha-a",
      baseBranch: "main",
      updatedAt: "2026-12-01T10:00:00Z",
    }),
    false,
    defaultPolicy,
  );
  const c2 = decidePrReaction(
    { status: "in-review", reactionCounts: { conflicts: 2 } },
    makePr({
      attention: "conflicts",
      mergeableState: "conflicts",
      headSha: "sha-a",
      baseBranch: "main",
      updatedAt: "2026-12-01T10:10:00Z",
    }),
    false,
    defaultPolicy,
  );
  const cRetarget = decidePrReaction(
    { status: "in-review", reactionCounts: { conflicts: 2 } },
    makePr({
      attention: "conflicts",
      mergeableState: "conflicts",
      headSha: "sha-a",
      baseBranch: "feat/parent",
      updatedAt: "2026-12-01T10:12:00Z",
    }),
    false,
    defaultPolicy,
  );
  const cNewCommit = decidePrReaction(
    { status: "in-review", reactionCounts: { conflicts: 2 } },
    makePr({
      attention: "conflicts",
      mergeableState: "conflicts",
      headSha: "sha-b",
      baseBranch: "main",
      updatedAt: "2026-12-01T10:15:00Z",
    }),
    false,
    defaultPolicy,
  );
  assert.equal(c1.kind, "escalate");
  assert.equal(c2.kind, "escalate");
  assert.equal(cRetarget.kind, "escalate");
  assert.equal(cNewCommit.kind, "escalate");
  if (
    c1.kind === "escalate" &&
    c2.kind === "escalate" &&
    cRetarget.kind === "escalate" &&
    cNewCommit.kind === "escalate"
  ) {
    assert.equal(c1.signature, "conflicts:42:sha-a:main");
    assert.equal(c2.signature, c1.signature);
    assert.notEqual(cRetarget.signature, c1.signature);
    assert.notEqual(cNewCommit.signature, c1.signature);
  }

  // changes_requested keys on monotonic latest review ID, not updatedAt or headSha
  // (pushing a fix commit before the reviewer re-reviews must NOT re-trigger on the old review).
  const r1 = decidePrReaction(
    { status: "in-review", reactionCounts: {} },
    makePr({
      attention: "changes_requested",
      reviewState: "changes_requested",
      headSha: "sha-a",
      latestChangesRequestedId: "101",
      updatedAt: "2026-12-01T10:00:00Z",
    }),
    false,
    defaultPolicy,
  );
  const rAfterPush = decidePrReaction(
    { status: "in-review", reactionCounts: {} },
    makePr({
      attention: "changes_requested",
      reviewState: "changes_requested",
      headSha: "sha-b",
      latestChangesRequestedId: "101",
      updatedAt: "2026-12-01T10:05:00Z",
    }),
    false,
    defaultPolicy,
  );
  const rNewReview = decidePrReaction(
    { status: "in-review", reactionCounts: {} },
    makePr({
      attention: "changes_requested",
      reviewState: "changes_requested",
      headSha: "sha-b",
      latestChangesRequestedId: "108",
      updatedAt: "2026-12-01T10:10:00Z",
    }),
    false,
    defaultPolicy,
  );
  assert.equal(r1.kind, "escalate");
  assert.equal(rAfterPush.kind, "escalate");
  assert.equal(rNewReview.kind, "escalate");
  if (r1.kind === "escalate" && rAfterPush.kind === "escalate" && rNewReview.kind === "escalate") {
    assert.equal(r1.signature, "changes_requested:42:101");
    assert.equal(rAfterPush.signature, r1.signature);
    assert.equal(rNewReview.signature, "changes_requested:42:108");
  }
});

function makeFact(
  id: string,
  overrides: Partial<TaskRuntimeFact["task"]> & {
    workerBusy?: boolean;
    worktreePath?: string | null;
    projectId?: string | null;
    defaultBranch?: string | null;
  } = {},
): TaskRuntimeFact {
  const { workerBusy = false, worktreePath = null, projectId = "proj_1", defaultBranch = "main", ...taskOverrides } = overrides;
  return {
    task: {
      id,
      workstream: "stack-ws",
      title: `Task ${id}`,
      status: "in-review",
      workerThreadId: `thr_${id}`,
      environmentId: `env_${id}`,
      branch: `feat/${id}`,
      baseBranch: "main",
      projectId,
      prUrl: null,
      pr: null,
      dependsOn: [],
      links: [],
      prompt: null,
      createdAt: 1,
      ...taskOverrides,
    },
    projectId,
    workerBusy,
    worktreePath,
    defaultBranch,
  };
}

test("evaluateStackReactionGuards defers via transitive dependsOn, PR baseBranch stack, and active stack-sync references without false positives", () => {
  // 3-level stack linked only by PR baseBranch (no dependsOn).
  const p1 = makeFact("t_1", {
    status: "running",
    branch: "feat/part-1",
    pr: makePr({ number: 1, url: "https://github.com/acme/app/pull/1", headBranch: "feat/part-1", baseBranch: "main" }),
  });
  const p2 = makeFact("t_2", {
    status: "in-review",
    branch: "feat/part-2",
    baseBranch: "feat/part-1",
    pr: makePr({ number: 2, url: "https://github.com/acme/app/pull/2", headBranch: "feat/part-2", baseBranch: "feat/part-1" }),
  });
  const p3 = makeFact("t_3", {
    status: "in-review",
    branch: "feat/part-3",
    baseBranch: "feat/part-2",
    pr: makePr({ number: 3, url: "https://github.com/acme/app/pull/3", headBranch: "feat/part-3", baseBranch: "feat/part-2" }),
  });
  const unrelated = makeFact("t_u", {
    status: "in-review",
    branch: "feat/unrelated",
    pr: makePr({ number: 4, url: "https://github.com/acme/app/pull/4", headBranch: "feat/unrelated", baseBranch: "main" }),
  });
  const all = [p3, p2, p1, unrelated];

  assert.equal(evaluateStackReactionGuards(p2, all).deferStackTransient, true);
  assert.equal(evaluateStackReactionGuards(p3, all).deferStackTransient, true);
  assert.equal(evaluateStackReactionGuards(unrelated, all).deferStackTransient, false);

  // Topological ordering puts p1 -> p2 -> p3 even when given reverse order.
  assert.deepEqual(
    orderTasksUpstreamFirst([p3, p2, p1]).map((f) => f.task.id),
    ["t_1", "t_2", "t_3"],
  );

  // Queued upstream in dependsOn also defers downstream; waiting upstream does not.
  const depQueued = makeFact("t_q", { status: "queued", branch: null, environmentId: null });
  const depWaiting = makeFact("t_w", { status: "waiting", branch: "feat/wait" });
  const childOfQueued = makeFact("t_cq", { dependsOn: ["t_q"] });
  const childOfWaiting = makeFact("t_cw", { dependsOn: ["t_w"] });
  assert.equal(evaluateStackReactionGuards(childOfQueued, [depQueued, childOfQueued]).deferStackTransient, true);
  assert.equal(evaluateStackReactionGuards(childOfWaiting, [depWaiting, childOfWaiting]).deferStackTransient, false);

  // Child task mentioning its own parent's branch/PR/id in prompt must NOT block its parent.
  const idleParent = makeFact("t_parent", {
    status: "in-review",
    branch: "feat/parent",
    prUrl: "https://github.com/acme/app/pull/10",
    pr: makePr({ number: 10, url: "https://github.com/acme/app/pull/10", headBranch: "feat/parent", baseBranch: "main" }),
  });
  const runningChild = makeFact("t_child", {
    status: "running",
    branch: "feat/child",
    baseBranch: "feat/parent",
    dependsOn: ["t_parent"],
    prompt: "Build child PR on top of feat/parent (t_parent, https://github.com/acme/app/pull/10).",
    pr: makePr({ number: 11, url: "https://github.com/acme/app/pull/11", headBranch: "feat/child", baseBranch: "feat/parent" }),
  });
  const siblingChild = makeFact("t_sibling", {
    status: "in-review",
    branch: "feat/sibling",
    baseBranch: "feat/parent",
    dependsOn: ["t_parent"],
    pr: makePr({ number: 12, url: "https://github.com/acme/app/pull/12", headBranch: "feat/sibling", baseBranch: "feat/parent" }),
  });
  assert.equal(evaluateStackReactionGuards(idleParent, [idleParent, runningChild, siblingChild]).deferStackTransient, false);
  assert.equal(evaluateStackReactionGuards(siblingChild, [idleParent, runningChild, siblingChild]).deferStackTransient, false);

  // Dedicated stack-sync worker (no PR, no dependsOn) referencing child branch or upstream branch locks/defers children.
  const stackSync = makeFact("t_sync", {
    status: "running",
    branch: "sync/temp",
    baseBranch: "main",
    prompt: "Sync stack sequentially: merge feat/part-1 into feat/part-2 and push.",
  });
  const p1Idle = { ...p1, task: { ...p1.task, status: "in-review" as const } };
  const syncFacts = [p1Idle, p2, p3, stackSync];
  const g2 = evaluateStackReactionGuards(p2, syncFacts);
  assert.equal(g2.deferStackTransient, true);
  assert.equal(g2.resourceLocked, true);
  const g3 = evaluateStackReactionGuards(p3, syncFacts);
  assert.equal(g3.deferStackTransient, true);

  // Retargeted PR baseBranch="main" supersedes stale spawn-time baseBranch="feat/part-1".
  const retargeted = makeFact("t_ret", {
    status: "in-review",
    branch: "feat/retargeted",
    baseBranch: "feat/part-1",
    pr: makePr({ number: 99, headBranch: "feat/retargeted", baseBranch: "main" }),
  });
  assert.equal(evaluateStackReactionGuards(retargeted, [p1, retargeted]).deferStackTransient, false);
});

test("findResourceLockConflict catches shared environment, worktree path, and non-default branch within same project", () => {
  const target = makeFact("t_target", {
    status: "in-review",
    environmentId: "env_shared",
    worktreePath: "/tmp/wt/feature-a",
    branch: "feat/a",
    projectId: "proj_1",
  });

  const sameEnv = makeFact("t_env", { status: "running", environmentId: "env_shared", branch: "feat/other" });
  assert.match(findResourceLockConflict(target, [sameEnv])?.reason ?? "", /environment env_shared/);

  const samePath = makeFact("t_path", {
    status: "running",
    environmentId: "env_other",
    worktreePath: "/tmp/wt/feature-a/",
    branch: "feat/other",
  });
  assert.match(findResourceLockConflict(target, [samePath])?.reason ?? "", /worktree \/tmp\/wt\/feature-a/);

  const sameBranchSameProject = makeFact("t_br", {
    status: "running",
    environmentId: "env_other",
    worktreePath: "/tmp/wt/other",
    branch: "feat/a",
    workstream: "other-ws",
    projectId: "proj_1",
  });
  assert.match(findResourceLockConflict(target, [sameBranchSameProject])?.reason ?? "", /branch "feat\/a"/);

  const sameBranchDiffProject = makeFact("t_br_other_proj", {
    status: "running",
    environmentId: "env_other",
    worktreePath: "/tmp/wt/other",
    branch: "feat/a",
    workstream: "other-ws",
    projectId: "proj_2",
  });
  assert.equal(findResourceLockConflict(target, [sameBranchDiffProject]), null);

  // Idle/in-review tasks and default branch never lock.
  const idleSameBranch = makeFact("t_idle", { status: "in-review", environmentId: "env_other", branch: "feat/a" });
  assert.equal(findResourceLockConflict(target, [idleSameBranch]), null);
  const mainTarget = makeFact("t_m1", { status: "in-review", environmentId: "env_1", branch: "main" });
  const mainRunning = makeFact("t_m2", { status: "running", environmentId: "env_2", branch: "main" });
  assert.equal(findResourceLockConflict(mainTarget, [mainRunning]), null);
});

test("isTransientProviderError distinguishes temporary gateway/network errors from permanent ones", () => {
  assert.equal(isTransientProviderError("API Error: 503 AI Gateway requires a foreground login. This is temporary."), true);
  assert.equal(isTransientProviderError("429 Too Many Requests"), true);
  assert.equal(isTransientProviderError("ECONNRESET socket hang up"), true);
  assert.equal(isTransientProviderError("TypeError: fetch failed"), true);
  assert.equal(isTransientProviderError("connect ETIMEDOUT 10.0.0.1:443"), true);
  assert.equal(isTransientProviderError("getaddrinfo EAI_AGAIN api.example.com"), true);
  assert.equal(isTransientProviderError("write EPIPE"), true);
  assert.equal(isTransientProviderError("RESOURCE_EXHAUSTED: quota exceeded"), true);
  assert.equal(isTransientProviderError("UND_ERR_SOCKET: other side closed"), true);
  assert.equal(isTransientProviderError("Premature close"), true);
  assert.equal(isTransientProviderError("TypeError: terminated"), true);
  assert.equal(isTransientProviderError("TypeError: terminated\n    at Fetch.onAborted (node:internal/deps/undici/undici:1:1)"), true);
  assert.equal(isTransientProviderError("terminated"), true);

  assert.equal(isTransientProviderError("Invalid parameter: unknown model foo"), false);
  assert.equal(isTransientProviderError("HTTP 401 Unauthorized: invalid API key"), false);
  assert.equal(isTransientProviderError("HTTP 403 Forbidden"), false);
  assert.equal(isTransientProviderError("HTTP 400 Bad Request: context length exceeded"), false);
  assert.equal(isTransientProviderError("Session terminated by user"), false);
  assert.equal(isTransientProviderError("Account terminated"), false);
  assert.equal(isTransientProviderError("Pipeline failed: exit code 1"), false);
  assert.equal(isTransientProviderError(""), false);
  assert.equal(isTransientProviderError(undefined), false);
});

test("decideVerifierCrash retries transient crashes with backoff and escalates non-transient or exhausted crashes", () => {
  assert.deepEqual(decideVerifierCrash("TypeError: fetch failed", 0), {
    kind: "retry",
    attempt: 1,
    maxAttempts: 2,
    delayMs: 15_000,
  });
  assert.deepEqual(decideVerifierCrash("RESOURCE_EXHAUSTED", 1), {
    kind: "retry",
    attempt: 2,
    maxAttempts: 2,
    delayMs: 45_000,
  });
  assert.deepEqual(decideVerifierCrash("connect ETIMEDOUT", 2), {
    kind: "escalate",
    transient: true,
    attemptsUsed: 2,
    maxAttempts: 2,
  });
  assert.deepEqual(decideVerifierCrash("Invalid parameter: unknown model", 0), {
    kind: "escalate",
    transient: false,
    attemptsUsed: 0,
    maxAttempts: 2,
  });
});

test("context rotation, manager compaction and verifier gating rules", () => {
  assert.equal(shouldRotateWorker(null, 160_000), false);
  assert.equal(shouldRotateWorker(159_999, 160_000), false);
  assert.equal(shouldRotateWorker(160_000, 160_000), true);
  assert.equal(shouldRotateWorker(500_000, 0), false);

  assert.equal(shouldCompactManager(139_999, 140_000), false);
  assert.equal(shouldCompactManager(140_000, 140_000), true);
  assert.equal(shouldCompactManager(145_000, 140_000, { lastCompactedAt: null, now: 1_000_000 }), true);
  assert.equal(
    shouldCompactManager(145_000, 140_000, { lastCompactedAt: 1_000_000, now: 1_000_000 + MANAGER_COMPACT_COOLDOWN_MS - 1 }),
    false,
  );
  assert.equal(
    shouldCompactManager(145_000, 140_000, { lastCompactedAt: 1_000_000, now: 1_000_000 + MANAGER_COMPACT_COOLDOWN_MS }),
    true,
  );

  assert.equal(shouldRunVerifier({ verifyMode: "off", verifyByDefault: true, hasEnvironment: true, hasPrOrDiff: true }), false);
  assert.equal(shouldRunVerifier({ verifyMode: "always", verifyByDefault: false, hasEnvironment: true, hasPrOrDiff: false }), true);
  assert.equal(shouldRunVerifier({ verifyMode: "always", verifyByDefault: true, hasEnvironment: false, hasPrOrDiff: true }), false);
  assert.equal(shouldRunVerifier({ verifyMode: "auto", verifyByDefault: true, hasEnvironment: true, hasPrOrDiff: true }), true);
  assert.equal(shouldRunVerifier({ verifyMode: "auto", verifyByDefault: true, hasEnvironment: true, hasPrOrDiff: false }), false);
});
