// Pure deterministic reaction and context-hygiene policy.
// Given durable task/PR/context facts, decides whether the control plane should
// auto-steer a bounded retry, rotate/compact context, mark done, or escalate.
import type { PrSummary, Task } from "./contract.ts";

export interface ReactionPolicy {
  autoReactCi: boolean;
  autoReactConflicts: boolean;
  autoReactReviews: boolean;
  maxReactionRetries: number;
}

export type PrReactionDecision =
  | { kind: "none" }
  | { kind: "mark-done" }
  | { kind: "auto-fix-ci"; reactionKey: "ci_failed"; attempt: number; maxAttempts: number; signature: string }
  | { kind: "auto-rebase"; reactionKey: "conflicts"; attempt: number; maxAttempts: number; signature: string }
  | { kind: "auto-review-feedback"; reactionKey: "changes_requested"; attempt: number; maxAttempts: number; signature: string }
  | { kind: "escalate"; reason: string; signature: string };

export interface PrReactionContext {
  /**
   * True when an upstream task in this task's dependency or PR base-branch stack
   * (or an active sibling worker referencing this task's stack/branch/worktree)
   * is in flight. Defers transient CI failure and merge-conflict reactions.
   */
  deferStackTransient?: boolean;
  /**
   * True when another active worker currently holds a lock on this task's own
   * branch or worktree. Blocks all auto-steers so two workers never mutate concurrently.
   */
  resourceLocked?: boolean;
}

/**
 * Evaluates a task's freshly fetched PR facts and returns the deterministic
 * control-plane action. Never triggers while the task's worker is already
 * active or verifying; retry budgets are bounded by `policy.maxReactionRetries`.
 */
export function decidePrReaction(
  task: Pick<Task, "status" | "reactionCounts">,
  pr: PrSummary,
  workerBusy: boolean,
  policy: ReactionPolicy,
  context?: PrReactionContext,
): PrReactionDecision {
  if (pr.state === "merged") {
    return task.status === "done" ? { kind: "none" } : { kind: "mark-done" };
  }
  if (pr.state === "closed" || task.status === "dropped" || task.status === "done") {
    return { kind: "none" };
  }
  if (workerBusy || task.status === "verifying") {
    return { kind: "none" };
  }

  // Parked tasks (waiting/blocked/queued) skip negative reactions and failure
  // escalations, while still surfacing merged/green recovery signals.
  const parked = task.status === "waiting" || task.status === "blocked" || task.status === "queued";
  const deferStack = Boolean(context?.deferStackTransient);
  const resourceLocked = Boolean(context?.resourceLocked);
  const headPart = pr.headSha ?? "";

  if (
    !parked &&
    !deferStack &&
    !resourceLocked &&
    (pr.checks.state === "failing" || pr.checks.failed > 0 || pr.attention === "checks_failed")
  ) {
    const failedList = [...(pr.checks.failedNames ?? [])]
      .map((n) => n.trim())
      .filter(Boolean)
      .sort()
      .join(",");
    const failureKey = failedList !== "" ? failedList : String(pr.checks.failed);
    const signature = `ci_failed:${pr.number}:${headPart}:${failureKey}`;
    const used = task.reactionCounts.ci_failed ?? 0;
    if (policy.autoReactCi && used < policy.maxReactionRetries) {
      return {
        kind: "auto-fix-ci",
        reactionKey: "ci_failed",
        attempt: used + 1,
        maxAttempts: policy.maxReactionRetries,
        signature,
      };
    }
    const why = policy.autoReactCi
      ? `PR #${pr.number} CI is still failing (${pr.checks.failed} failed) after ${used}/${policy.maxReactionRetries} auto-fix attempts.`
      : `PR #${pr.number} CI failed (${pr.checks.failed} failed).`;
    return { kind: "escalate", reason: why, signature };
  }

  if (!parked && !deferStack && !resourceLocked && (pr.attention === "conflicts" || pr.mergeableState === "conflicts")) {
    const basePart = pr.baseBranch?.trim() ?? "";
    const signature =
      basePart !== "" ? `conflicts:${pr.number}:${headPart}:${basePart}` : `conflicts:${pr.number}:${headPart}`;
    const used = task.reactionCounts.conflicts ?? 0;
    if (policy.autoReactConflicts && used < policy.maxReactionRetries) {
      return {
        kind: "auto-rebase",
        reactionKey: "conflicts",
        attempt: used + 1,
        maxAttempts: policy.maxReactionRetries,
        signature,
      };
    }
    const why = policy.autoReactConflicts
      ? `PR #${pr.number} still has merge conflicts after ${used}/${policy.maxReactionRetries} auto-rebase attempts.`
      : `PR #${pr.number} has merge conflicts.`;
    return { kind: "escalate", reason: why, signature };
  }

  if (!parked && !resourceLocked && (pr.attention === "changes_requested" || pr.reviewState === "changes_requested")) {
    const reviewPart = pr.latestChangesRequestedId?.trim() ?? "";
    const signature = `changes_requested:${pr.number}:${reviewPart}`;
    const used = task.reactionCounts.changes_requested ?? 0;
    if (policy.autoReactReviews && used < policy.maxReactionRetries) {
      return {
        kind: "auto-review-feedback",
        reactionKey: "changes_requested",
        attempt: used + 1,
        maxAttempts: policy.maxReactionRetries,
        signature,
      };
    }
    return {
      kind: "escalate",
      reason: `PR #${pr.number} has changes requested (${pr.url}).`,
      signature,
    };
  }

  if (
    pr.attention === "ready_to_merge" &&
    pr.checks.state !== "failing" &&
    pr.checks.failed === 0 &&
    pr.checks.pending === 0 &&
    pr.mergeableState !== "conflicts"
  ) {
    return {
      kind: "escalate",
      reason: `PR #${pr.number} is approved and checks are passing (${pr.url}). Ready for your review/merge.`,
      signature: `ready_to_merge:${pr.number}`,
    };
  }

  if (
    pr.attention === "draft" &&
    pr.checks.state === "passing" &&
    pr.checks.passed > 0 &&
    pr.checks.failed === 0 &&
    pr.checks.pending === 0 &&
    pr.mergeableState !== "conflicts"
  ) {
    return {
      kind: "escalate",
      reason: `Draft PR #${pr.number} checks are passing (${pr.checks.passed} passed, ${pr.url}). Check with the user whether to mark it ready for review.`,
      signature: `draft_green:${pr.number}`,
    };
  }

  return { kind: "none" };
}

export interface TaskRuntimeFact {
  task: Pick<
    Task,
    | "id"
    | "workstream"
    | "title"
    | "status"
    | "workerThreadId"
    | "environmentId"
    | "branch"
    | "baseBranch"
    | "projectId"
    | "prUrl"
    | "pr"
    | "dependsOn"
    | "links"
    | "prompt"
    | "createdAt"
  >;
  /** Resolved project ID (task override or workstream default) for cross-workstream branch locking. */
  projectId?: string | null;
  /** True when the task's worker thread is currently active or starting. */
  workerBusy: boolean;
  /** Resolved non-destroyed worktree directory path, if known. */
  worktreePath: string | null;
  /** Repo default branch (e.g. "main"), if known. */
  defaultBranch?: string | null;
}

export interface ResourceLockConflict {
  blocker: TaskRuntimeFact["task"];
  reason: string;
}

export interface StackReactionGuardResult {
  deferStackTransient: boolean;
  resourceLocked: boolean;
  reason: string | null;
}

const DEFAULT_BRANCH_NAMES = new Set(["main", "master", "head"]);

export function normalizeFeatureBranch(
  branch: string | null | undefined,
  defaultBranch?: string | null,
): string | null {
  if (!branch) return null;
  const cleaned = branch.trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  if (cleaned === "") return null;
  const lower = cleaned.toLowerCase();
  if (DEFAULT_BRANCH_NAMES.has(lower)) return null;
  const normalizedDefault = defaultBranch?.trim().replace(/^refs\/heads\//, "").replace(/^origin\//, "").toLowerCase();
  if (normalizedDefault && lower === normalizedDefault) return null;
  return cleaned;
}

function normalizeWorktreePath(path: string | null | undefined): string | null {
  if (!path) return null;
  const trimmed = path.trim().replace(/\/+$/, "");
  return trimmed === "" ? null : trimmed;
}

export function taskHeadBranches(
  task: Pick<Task, "branch" | "pr">,
  defaultBranch?: string | null,
): string[] {
  const out: string[] = [];
  for (const raw of [task.pr?.headBranch, task.branch]) {
    const normalized = normalizeFeatureBranch(raw, defaultBranch);
    if (normalized !== null && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}

export function taskBaseBranch(
  task: Pick<Task, "baseBranch" | "pr">,
  defaultBranch?: string | null,
): string | null {
  // Prefer live PR baseBranch when known (even if retargeted to main) so stale spawn-time baseBranch never lingers.
  const raw = task.pr?.baseBranch && task.pr.baseBranch.trim() !== "" ? task.pr.baseBranch : task.baseBranch;
  return normalizeFeatureBranch(raw, defaultBranch);
}

function isActivelyExecuting(fact: TaskRuntimeFact): boolean {
  if (fact.task.status === "done" || fact.task.status === "dropped") return false;
  return fact.workerBusy || fact.task.status === "running" || fact.task.status === "verifying";
}

function isUpstreamInFlight(fact: TaskRuntimeFact): boolean {
  if (fact.task.status === "done" || fact.task.status === "dropped") return false;
  return (
    fact.workerBusy ||
    fact.task.status === "running" ||
    fact.task.status === "verifying" ||
    fact.task.status === "queued"
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function promptReferencesBranch(prompt: string | null | undefined, branch: string): boolean {
  if (!prompt || branch.length < 4) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9._/-]|refs/heads/|origin/)${escapeRegExp(branch)}(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_/-])`);
  return re.test(prompt);
}

function promptReferencesPath(prompt: string | null | undefined, worktreePath: string): boolean {
  if (!prompt || worktreePath.length < 6 || !worktreePath.includes("/")) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9._/-])${escapeRegExp(worktreePath)}(?=$|[^A-Za-z0-9._/-])`);
  return re.test(prompt);
}

function promptReferencesToken(prompt: string | null | undefined, token: string): boolean {
  if (!prompt || token === "") return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9._:/-])${escapeRegExp(token)}(?![A-Za-z0-9_:/-]|\\.[A-Za-z0-9_:/-])`);
  return re.test(prompt);
}

function resolvedProjectId(fact: TaskRuntimeFact): string | null {
  return fact.projectId ?? fact.task.projectId ?? null;
}

/**
 * Lightweight concurrent mutation lock check: returns the active task blocking
 * `target` if another running/verifying/busy worker shares the same environment,
 * worktree path, or non-default branch (within the same project/workstream).
 */
export function findResourceLockConflict(
  target: TaskRuntimeFact,
  candidates: TaskRuntimeFact[],
): ResourceLockConflict | null {
  const targetEnvId = target.task.environmentId;
  const targetPath = normalizeWorktreePath(target.worktreePath);
  const targetHeads = taskHeadBranches(target.task, target.defaultBranch);
  const targetProject = resolvedProjectId(target);

  for (const other of candidates) {
    if (other.task.id === target.task.id) continue;
    if (!isActivelyExecuting(other)) continue;

    if (targetEnvId !== null && other.task.environmentId === targetEnvId) {
      return {
        blocker: other.task,
        reason: `environment ${targetEnvId} is in use by ${other.task.id} (${other.task.title})`,
      };
    }

    const otherPath = normalizeWorktreePath(other.worktreePath);
    if (targetPath !== null && otherPath !== null && targetPath === otherPath) {
      return {
        blocker: other.task,
        reason: `worktree ${targetPath} is in use by ${other.task.id} (${other.task.title})`,
      };
    }

    if (targetHeads.length > 0) {
      const otherProject = resolvedProjectId(other);
      const sameScope =
        other.task.workstream === target.task.workstream ||
        (targetProject !== null && otherProject !== null && targetProject === otherProject);
      if (sameScope) {
        const otherHeads = taskHeadBranches(other.task, other.defaultBranch ?? target.defaultBranch);
        const shared = targetHeads.find((b) => otherHeads.includes(b));
        if (shared !== undefined) {
          return {
            blocker: other.task,
            reason: `branch "${shared}" is in use by ${other.task.id} (${other.task.title})`,
          };
        }
      }
    }
  }

  return null;
}

function buildDirectUpstreamMap(facts: TaskRuntimeFact[]): Map<string, TaskRuntimeFact[]> {
  const active = facts.filter((f) => f.task.status !== "dropped");
  const byId = new Map(active.map((f) => [f.task.id, f]));
  const byHeadBranch = new Map<string, TaskRuntimeFact[]>();
  for (const fact of active) {
    for (const branch of taskHeadBranches(fact.task, fact.defaultBranch)) {
      const list = byHeadBranch.get(branch);
      if (list) list.push(fact);
      else byHeadBranch.set(branch, [fact]);
    }
  }

  const upstream = new Map<string, TaskRuntimeFact[]>();
  for (const fact of active) {
    const parents: TaskRuntimeFact[] = [];
    const seen = new Set<string>([fact.task.id]);
    for (const depId of fact.task.dependsOn) {
      const dep = byId.get(depId);
      if (dep !== undefined && dep.task.workstream === fact.task.workstream && !seen.has(dep.task.id)) {
        seen.add(dep.task.id);
        parents.push(dep);
      }
    }
    const base = taskBaseBranch(fact.task, fact.defaultBranch);
    if (base !== null) {
      for (const owner of byHeadBranch.get(base) ?? []) {
        if (owner.task.workstream === fact.task.workstream && !seen.has(owner.task.id)) {
          seen.add(owner.task.id);
          parents.push(owner);
        }
      }
    }
    upstream.set(fact.task.id, parents);
  }
  return upstream;
}

function collectTransitiveUpstream(
  startId: string,
  directUpstream: Map<string, TaskRuntimeFact[]>,
): TaskRuntimeFact[] {
  const result: TaskRuntimeFact[] = [];
  const visited = new Set<string>([startId]);
  const queue = [...(directUpstream.get(startId) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur.task.id)) continue;
    visited.add(cur.task.id);
    result.push(cur);
    for (const next of directUpstream.get(cur.task.id) ?? []) {
      if (!visited.has(next.task.id)) queue.push(next);
    }
  }
  return result;
}

/**
 * Orders tasks so upstream tasks (`dependsOn` and PR base-branch parents) are
 * evaluated before downstream children, preventing simultaneous parent+child
 * auto-reactions on the same reconcile tick. Cycle-safe.
 */
export function orderTasksUpstreamFirst<T extends TaskRuntimeFact>(facts: T[]): T[] {
  const directUpstream = buildDirectUpstreamMap(facts);
  const byId = new Map(facts.map((f) => [f.task.id, f]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: T[] = [];

  function visit(fact: T) {
    if (visited.has(fact.task.id) || visiting.has(fact.task.id)) return;
    visiting.add(fact.task.id);
    for (const parent of directUpstream.get(fact.task.id) ?? []) {
      const parentInInput = byId.get(parent.task.id);
      if (parentInInput !== undefined) visit(parentInInput);
    }
    visiting.delete(fact.task.id);
    visited.add(fact.task.id);
    ordered.push(fact);
  }

  for (const fact of facts) visit(fact);
  return ordered;
}

/**
 * Computes whether PR reactions on `target` should be deferred or locked because:
 * 1. Another active worker holds a hard resource lock on `target`'s environment, worktree, or branch.
 * 2. Any upstream task in `target`'s transitive `dependsOn` or PR base-branch stack is running/verifying/queued/busy.
 * 3. Another active non-downstream worker in the same workstream references `target`'s
 *    branch, worktree, PR, task ID, or any upstream branch in its stack (e.g. a dedicated stack-sync worker).
 */
export function evaluateStackReactionGuards(
  target: TaskRuntimeFact,
  workstreamFacts: TaskRuntimeFact[],
  allFacts?: TaskRuntimeFact[],
): StackReactionGuardResult {
  const lock = findResourceLockConflict(target, allFacts ?? workstreamFacts);
  if (lock !== null) {
    return { deferStackTransient: true, resourceLocked: true, reason: lock.reason };
  }

  const directUpstream = buildDirectUpstreamMap(workstreamFacts);
  const ancestors = collectTransitiveUpstream(target.task.id, directUpstream);

  for (const ancestor of ancestors) {
    if (isUpstreamInFlight(ancestor)) {
      const stateLabel =
        ancestor.workerBusy && ancestor.task.status !== "running" ? `${ancestor.task.status}/busy` : ancestor.task.status;
      return {
        deferStackTransient: true,
        resourceLocked: false,
        reason: `upstream task ${ancestor.task.id} (${ancestor.task.title}) is ${stateLabel}`,
      };
    }
  }

  const targetHeads = taskHeadBranches(target.task, target.defaultBranch);
  const targetPath = normalizeWorktreePath(target.worktreePath);
  const targetPrUrl = target.task.pr?.url ?? target.task.prUrl;

  const upstreamBranches = new Set<string>();
  const targetBase = taskBaseBranch(target.task, target.defaultBranch);
  if (targetBase !== null) upstreamBranches.add(targetBase);
  for (const ancestor of ancestors) {
    for (const b of taskHeadBranches(ancestor.task, ancestor.defaultBranch)) upstreamBranches.add(b);
    const ancBase = taskBaseBranch(ancestor.task, ancestor.defaultBranch);
    if (ancBase !== null) upstreamBranches.add(ancBase);
  }

  const upstreamTaskIds = new Set(ancestors.map((a) => a.task.id));
  const upstreamById = new Map(ancestors.map((a) => [a.task.id, a]));

  for (const other of workstreamFacts) {
    if (other.task.id === target.task.id) continue;
    if (!isActivelyExecuting(other)) continue;

    // Exclude references from a child task mentioning its own upstream parent/base branch.
    const otherUpstreamIds = new Set(collectTransitiveUpstream(other.task.id, directUpstream).map((a) => a.task.id));
    const otherBase = taskBaseBranch(other.task, other.defaultBranch);
    const targetIsUpstreamOfOther = otherUpstreamIds.has(target.task.id);

    if (targetPath !== null && promptReferencesPath(other.task.prompt, targetPath)) {
      return {
        deferStackTransient: true,
        resourceLocked: true,
        reason: `active worker ${other.task.id} (${other.task.title}) references worktree ${targetPath}`,
      };
    }

    if (!targetIsUpstreamOfOther) {
      for (const b of targetHeads) {
        if (b !== otherBase && promptReferencesBranch(other.task.prompt, b)) {
          return {
            deferStackTransient: true,
            resourceLocked: true,
            reason: `active worker ${other.task.id} (${other.task.title}) references branch "${b}"`,
          };
        }
      }
      if (
        targetPrUrl !== null &&
        (other.task.links.includes(targetPrUrl) || promptReferencesToken(other.task.prompt, targetPrUrl))
      ) {
        return {
          deferStackTransient: true,
          resourceLocked: true,
          reason: `active worker ${other.task.id} (${other.task.title}) references PR ${targetPrUrl}`,
        };
      }
      if (promptReferencesToken(other.task.prompt, target.task.id)) {
        return {
          deferStackTransient: true,
          resourceLocked: true,
          reason: `active worker ${other.task.id} (${other.task.title}) references task ${target.task.id}`,
        };
      }
    }

    // Check if an active worker references any upstream branch/worktree/PR in target's stack.
    for (const branch of upstreamBranches) {
      if (branch === otherBase) continue;
      const otherOwnsBranch = taskHeadBranches(other.task, other.defaultBranch).includes(branch);
      if (otherOwnsBranch) {
        return {
          deferStackTransient: true,
          resourceLocked: false,
          reason: `active worker ${other.task.id} (${other.task.title}) is on upstream branch "${branch}"`,
        };
      }
      const owningAncestor = [...upstreamById.values()].find((a) =>
        taskHeadBranches(a.task, a.defaultBranch).includes(branch),
      );
      if (owningAncestor !== undefined && otherUpstreamIds.has(owningAncestor.task.id)) continue;
      if (promptReferencesBranch(other.task.prompt, branch)) {
        return {
          deferStackTransient: true,
          resourceLocked: false,
          reason: `active worker ${other.task.id} (${other.task.title}) references upstream branch "${branch}"`,
        };
      }
    }

    for (const ancId of upstreamTaskIds) {
      if (otherUpstreamIds.has(ancId)) continue;
      const anc = upstreamById.get(ancId)!;
      const ancPath = normalizeWorktreePath(anc.worktreePath);
      if (ancPath !== null && promptReferencesPath(other.task.prompt, ancPath)) {
        return {
          deferStackTransient: true,
          resourceLocked: false,
          reason: `active worker ${other.task.id} (${other.task.title}) references upstream worktree ${ancPath}`,
        };
      }
      const ancPrUrl = anc.task.pr?.url ?? anc.task.prUrl;
      if (
        ancPrUrl !== null &&
        (other.task.links.includes(ancPrUrl) || promptReferencesToken(other.task.prompt, ancPrUrl))
      ) {
        return {
          deferStackTransient: true,
          resourceLocked: false,
          reason: `active worker ${other.task.id} (${other.task.title}) references upstream PR ${ancPrUrl}`,
        };
      }
    }
  }

  return { deferStackTransient: false, resourceLocked: false, reason: null };
}

const TRANSIENT_ERROR_RE =
  /\b(429|500|502|503|504|529)\b|temporar|overloaded|rate.?limit|timeout|timed out|\b(econnreset|econnrefused|etimedout|eai_again|epipe)\b|socket hang up|fetch failed|other side closed|premature close|\bresource_exhausted\b|(?:^|:\s*)terminated(?:\r?\n|$)|network|try again|unavailable|gateway/i;

/** Whether a failed provider turn looks transient enough for a bounded automatic retry. */
export function isTransientProviderError(error: string | null | undefined): boolean {
  if (!error) return false;
  return TRANSIENT_ERROR_RE.test(error);
}

export const MAX_VERIFIER_TRANSIENT_RETRIES = 2;

export type VerifierCrashDecision =
  | { kind: "retry"; attempt: number; maxAttempts: number; delayMs: number }
  | { kind: "escalate"; transient: boolean; attemptsUsed: number; maxAttempts: number };

/** Decides whether a crashed hidden verifier thread should retry after backoff or escalate to Ariadne. */
export function decideVerifierCrash(
  error: string | null | undefined,
  priorTransientAttempts: number,
  maxTransientRetries = MAX_VERIFIER_TRANSIENT_RETRIES,
): VerifierCrashDecision {
  const transient = isTransientProviderError(error);
  const maxAttempts = Math.max(0, Math.round(maxTransientRetries));
  if (transient && priorTransientAttempts < maxAttempts) {
    const attempt = priorTransientAttempts + 1;
    const delayMs = attempt === 1 ? 15_000 : 45_000;
    return { kind: "retry", attempt, maxAttempts, delayMs };
  }
  return { kind: "escalate", transient, attemptsUsed: priorTransientAttempts, maxAttempts };
}

/** Whether a worker thread should rotate to a fresh run on the same worktree before taking a new phase. */
export function shouldRotateWorker(contextTokens: number | null, thresholdTokens: number): boolean {
  return thresholdTokens > 0 && contextTokens !== null && contextTokens >= thresholdTokens;
}

export const MANAGER_COMPACT_COOLDOWN_MS = 10 * 60_000;

/** Whether an idle Ariadne manager thread should auto-compact to prevent context rot. */
export function shouldCompactManager(
  contextTokens: number | null,
  thresholdTokens: number,
  opts?: { lastCompactedAt?: number | null; now?: number; cooldownMs?: number },
): boolean {
  if (thresholdTokens <= 0 || contextTokens === null || contextTokens < thresholdTokens) return false;
  const last = opts?.lastCompactedAt ?? null;
  if (last !== null) {
    const now = opts?.now ?? Date.now();
    const cooldownMs = opts?.cooldownMs ?? MANAGER_COMPACT_COOLDOWN_MS;
    if (now - last < cooldownMs) return false;
  }
  return true;
}

/** Decides whether a task reporting `done` should run the hidden clean-context verifier. */
export function shouldRunVerifier(input: {
  verifyMode: Task["verifyMode"];
  verifyByDefault: boolean;
  hasEnvironment: boolean;
  hasPrOrDiff: boolean;
}): boolean {
  if (!input.hasEnvironment) return false;
  if (input.verifyMode === "off") return false;
  if (input.verifyMode === "always") return true;
  return input.verifyByDefault && input.hasPrOrDiff;
}
