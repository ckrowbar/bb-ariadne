// Durable zero-token watch parsing and evaluation.
// Watches run in the deterministic control plane instead of LLM bash polling loops.
import type { PrSummary, Task, Watch } from "./contract.ts";

export interface GitHubPrRef {
  owner: string;
  repo: string;
  number: number;
}

export interface ExternalPrState {
  number: number;
  title?: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  checksState: "passing" | "failing" | "pending" | "no_checks" | "unknown";
  failedCount: number;
  pendingCount: number;
  passedCount: number;
  pendingNames?: string[];
  failedNames?: string[];
  headSha?: string | null;
  headBranch?: string | null;
  baseBranch?: string | null;
  updatedAt?: string | null;
  author?: string | null;
  reviewState?: string | null;
  latestChangesRequestedId?: string | null;
  mergeableState?: string | null;
}

export function externalPrToSummary(pr: ExternalPrState): PrSummary {
  let attention: string;
  if (pr.state !== "open") {
    attention = pr.state;
  } else if (pr.mergeableState === "conflicts") {
    attention = "conflicts";
  } else if (pr.checksState === "failing" || pr.failedCount > 0) {
    attention = "checks_failed";
  } else if (pr.reviewState === "changes_requested") {
    attention = "changes_requested";
  } else if (pr.draft) {
    attention = "draft";
  } else if (
    pr.reviewState === "approved" &&
    pr.checksState === "passing" &&
    pr.passedCount > 0 &&
    pr.pendingCount === 0
  ) {
    attention = "ready_to_merge";
  } else {
    attention = "open";
  }

  return {
    number: pr.number,
    title: pr.title && pr.title.trim() !== "" ? pr.title : `PR #${pr.number}`,
    url: pr.url,
    state: pr.state,
    attention,
    checks: {
      state: pr.checksState,
      passed: pr.passedCount,
      failed: pr.failedCount,
      pending: pr.pendingCount,
      ...(pr.pendingNames && pr.pendingNames.length > 0 ? { pendingNames: pr.pendingNames } : {}),
      ...(pr.failedNames && pr.failedNames.length > 0 ? { failedNames: pr.failedNames } : {}),
    },
    headSha: pr.headSha ?? null,
    headBranch: pr.headBranch ?? null,
    baseBranch: pr.baseBranch ?? null,
    updatedAt: pr.updatedAt ?? null,
    author: pr.author ?? null,
    reviewState: pr.reviewState ?? null,
    latestChangesRequestedId: pr.latestChangesRequestedId ?? null,
    mergeableState: pr.mergeableState ?? null,
  };
}

export function envPrNeedsReactionMetadata(pr: PrSummary): boolean {
  if (pr.state === "merged" || pr.state === "closed") return false;
  return (
    pr.checks.state === "failing" ||
    pr.checks.failed > 0 ||
    pr.attention === "checks_failed" ||
    pr.attention === "conflicts" ||
    pr.mergeableState === "conflicts" ||
    pr.attention === "changes_requested" ||
    pr.reviewState === "changes_requested"
  );
}

export function reuseEnrichedPrMetadata(envPr: PrSummary, cached: PrSummary | null): PrSummary | null {
  if (cached === null || cached.url !== envPr.url || !cached.headSha) return null;
  if (!envPr.updatedAt || !cached.updatedAt || envPr.updatedAt > cached.updatedAt) return null;
  if (
    envPr.checks.state !== cached.checks.state ||
    envPr.checks.failed !== cached.checks.failed ||
    envPr.checks.passed !== cached.checks.passed ||
    envPr.checks.pending !== cached.checks.pending
  ) {
    return null;
  }
  if ((envPr.mergeableState ?? null) !== (cached.mergeableState ?? null)) return null;
  if ((envPr.reviewState ?? null) !== (cached.reviewState ?? null)) return null;
  if ((envPr.baseBranch ?? null) !== (cached.baseBranch ?? null)) return null;
  return {
    ...envPr,
    headSha: cached.headSha,
    headBranch: envPr.headBranch ?? cached.headBranch ?? null,
    baseBranch: envPr.baseBranch ?? cached.baseBranch ?? null,
    updatedAt: cached.updatedAt,
    author: cached.author ?? envPr.author ?? null,
    latestChangesRequestedId: cached.latestChangesRequestedId ?? null,
    checks: {
      ...envPr.checks,
      ...(cached.checks.pendingNames && cached.checks.pendingNames.length > 0
        ? { pendingNames: cached.checks.pendingNames }
        : {}),
      ...(cached.checks.failedNames && cached.checks.failedNames.length > 0
        ? { failedNames: cached.checks.failedNames }
        : {}),
    },
  };
}

export function mergeEnrichedEnvPr(envPr: PrSummary, ext: ExternalPrState): PrSummary {
  const isDraft = ext.draft !== undefined ? ext.draft : envPr.state === "draft" || envPr.attention === "draft";
  const state = ext.state !== "open" ? ext.state : isDraft ? "draft" : "open";
  const mergeableState = ext.mergeableState ?? envPr.mergeableState ?? null;
  const reviewState = ext.reviewState ?? envPr.reviewState ?? null;
  const checks =
    ext.checksState !== "unknown"
      ? {
          state: ext.checksState,
          passed: ext.passedCount,
          failed: ext.failedCount,
          pending: ext.pendingCount,
          ...(ext.pendingNames && ext.pendingNames.length > 0 ? { pendingNames: ext.pendingNames } : {}),
          ...(ext.failedNames && ext.failedNames.length > 0 ? { failedNames: ext.failedNames } : {}),
        }
      : {
          ...envPr.checks,
          ...(ext.pendingNames && ext.pendingNames.length > 0 ? { pendingNames: ext.pendingNames } : {}),
          ...(ext.failedNames && ext.failedNames.length > 0 ? { failedNames: ext.failedNames } : {}),
        };

  let attention: string;
  if (state === "merged" || state === "closed") {
    attention = state;
  } else if (mergeableState === "conflicts") {
    attention = "conflicts";
  } else if (checks.state === "failing" || checks.failed > 0) {
    attention = "checks_failed";
  } else if (reviewState === "changes_requested") {
    attention = "changes_requested";
  } else if (isDraft) {
    attention = "draft";
  } else if (
    reviewState === "approved" &&
    checks.state === "passing" &&
    checks.passed > 0 &&
    checks.pending === 0
  ) {
    attention = "ready_to_merge";
  } else if (
    envPr.attention === "checks_failed" ||
    envPr.attention === "conflicts" ||
    envPr.attention === "changes_requested"
  ) {
    attention = "open";
  } else {
    attention = envPr.attention;
  }

  const updatedAt =
    ext.updatedAt && envPr.updatedAt
      ? ext.updatedAt > envPr.updatedAt
        ? ext.updatedAt
        : envPr.updatedAt
      : (ext.updatedAt ?? envPr.updatedAt ?? null);

  return {
    ...envPr,
    title: ext.title && ext.title.trim() !== "" ? ext.title : envPr.title,
    state,
    attention,
    checks,
    headSha: ext.headSha ?? envPr.headSha ?? null,
    headBranch: ext.headBranch ?? envPr.headBranch ?? null,
    baseBranch: ext.baseBranch ?? envPr.baseBranch ?? null,
    updatedAt,
    author: ext.author ?? envPr.author ?? null,
    reviewState,
    latestChangesRequestedId: ext.latestChangesRequestedId ?? null,
    mergeableState,
  };
}

/** Whether a long-pending active check/command watch should alert Ariadne once. */
export function shouldNotifyStalledWatch(
  watch: Pick<Watch, "status" | "kind" | "createdAt">,
  now: number,
  staleMinutes: number,
): boolean {
  if (staleMinutes <= 0 || watch.status !== "active") return false;
  if (watch.kind !== "pr-checks" && watch.kind !== "command") return false;
  return now - watch.createdAt >= staleMinutes * 60_000;
}

function formatCheckNames(names: string[] | undefined, max = 3): string {
  if (!names || names.length === 0) return "";
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} +${names.length - max} more`;
}

export interface WatchEvalContext {
  now: number;
  getTask(taskId: string): Task | undefined;
  getTaskPr(task: Task): Promise<PrSummary | null>;
  fetchExternalPr(ref: GitHubPrRef): Promise<ExternalPrState>;
  runCommand(task: Task | null, command: string): Promise<{ ok: boolean; output: string }>;
}

export type WatchEvalOutcome =
  | { status: "pending"; state: string }
  | { status: "triggered"; state: string; detail: string }
  | { status: "expired"; state: string; detail: string };

/**
 * Parses a GitHub PR target such as:
 * - "https://github.com/acme/app/pull/42"
 * - "acme/infra-config#42"
 */
export function parsePrTarget(target: string): GitHubPrRef | null {
  const trimmed = target.trim();
  const urlMatch = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(trimmed);
  if (urlMatch !== null) {
    return { owner: urlMatch[1]!, repo: urlMatch[2]!, number: Number(urlMatch[3]!) };
  }
  const shortMatch = /^([^/\s#]+)\/([^/\s#]+)#(\d+)$/.exec(trimmed);
  if (shortMatch !== null) {
    return { owner: shortMatch[1]!, repo: shortMatch[2]!, number: Number(shortMatch[3]!) };
  }
  return null;
}

/**
 * Parses a timer target into an epoch millisecond timestamp.
 * Accepts an epoch ms integer (10-15 digits), ISO-8601 date string, or relative duration like "15m", "2h", "30s".
 */
export function parseTimerTarget(target: string, now = Date.now()): number | null {
  const trimmed = target.trim();
  if (/^\d+$/.test(trimmed)) {
    if (trimmed.length < 10 || trimmed.length > 15) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  const rel = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(trimmed);
  if (rel !== null) {
    const amount = Number(rel[1]!);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return Math.round(now + amount * mult);
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export async function evaluateWatch(watch: Watch, task: Task | null, ctx: WatchEvalContext): Promise<WatchEvalOutcome> {
  if (watch.expiresAt !== null && ctx.now >= watch.expiresAt) {
    return {
      status: "expired",
      state: "expired",
      detail: `Watch ${watch.id} (${watch.kind} ${watch.target}) expired without triggering.`,
    };
  }

  switch (watch.kind) {
    case "timer": {
      const targetMs = parseTimerTarget(watch.target, watch.createdAt);
      if (targetMs === null) {
        return { status: "expired", state: "invalid-timer", detail: `Invalid timer target ${JSON.stringify(watch.target)}.` };
      }
      if (ctx.now >= targetMs) {
        return {
          status: "triggered",
          state: "due",
          detail: `Timer reached ${new Date(targetMs).toISOString()}.`,
        };
      }
      const remainingMin = Math.max(1, Math.round((targetMs - ctx.now) / 60_000));
      return { status: "pending", state: `${remainingMin}m left` };
    }

    case "task-done": {
      const target = ctx.getTask(watch.target);
      if (target === undefined) {
        return {
          status: "triggered",
          state: "missing",
          detail: `Watched task ${watch.target} no longer exists.`,
        };
      }
      if (target.status === "done") {
        return {
          status: "triggered",
          state: "done",
          detail: `Task ${target.id} (${target.title}) is done.${target.prUrl ? ` PR: ${target.prUrl}` : ""}${target.summary ? ` Summary: ${target.summary}` : ""}`,
        };
      }
      if (target.status === "dropped") {
        return {
          status: "triggered",
          state: "dropped",
          detail: `Watched task ${target.id} (${target.title}) was dropped.`,
        };
      }
      return { status: "pending", state: target.status };
    }

    case "pr-merged":
    case "pr-checks": {
      let state: "open" | "closed" | "merged";
      let checksState: string;
      let failedCount = 0;
      let pendingCount = 0;
      let passedCount = 0;
      let pendingNames: string[] | undefined;
      let failedNames: string[] | undefined;
      let url = watch.target;

      if (watch.target === "self") {
        if (task === null) {
          return { status: "expired", state: "no-task", detail: "Watch target 'self' requires an associated task." };
        }
        const pr = await ctx.getTaskPr(task);
        if (pr === null) return { status: "pending", state: "no-pr" };
        state = pr.state === "merged" ? "merged" : pr.state === "closed" ? "closed" : "open";
        checksState = pr.checks.state;
        failedCount = pr.checks.failed;
        pendingCount = pr.checks.pending;
        passedCount = pr.checks.passed;
        pendingNames = pr.checks.pendingNames;
        failedNames = pr.checks.failedNames;
        url = pr.url;
      } else {
        const ref = parsePrTarget(watch.target);
        if (ref === null) {
          return { status: "expired", state: "invalid-pr", detail: `Invalid PR reference ${JSON.stringify(watch.target)}.` };
        }
        const pr = await ctx.fetchExternalPr(ref);
        state = pr.state;
        checksState = pr.checksState;
        failedCount = pr.failedCount;
        pendingCount = pr.pendingCount;
        passedCount = pr.passedCount;
        pendingNames = pr.pendingNames;
        failedNames = pr.failedNames;
        url = pr.url;
      }

      if (watch.kind === "pr-merged") {
        if (state === "merged") {
          return { status: "triggered", state: "merged", detail: `PR merged: ${url}` };
        }
        if (state === "closed") {
          return { status: "triggered", state: "closed", detail: `PR closed without merging: ${url}` };
        }
        return { status: "pending", state: `open (checks ${checksState})` };
      }

      // pr-checks
      if (state === "merged" || state === "closed") {
        return { status: "triggered", state, detail: `PR is already ${state}: ${url}` };
      }
      if (checksState === "failing" || failedCount > 0) {
        const failedList = formatCheckNames(failedNames);
        const failedPart = failedList !== "" ? `${failedCount} failed: ${failedList}; ` : `${failedCount} failed, `;
        return {
          status: "triggered",
          state: "failing",
          detail: `PR checks failed (${failedPart}${passedCount} passed, ${pendingCount} pending): ${url}`,
        };
      }
      if (checksState === "passing" && passedCount > 0 && pendingCount === 0) {
        return {
          status: "triggered",
          state: "passing",
          detail: `PR checks passed (${passedCount} passed): ${url}`,
        };
      }
      const displayState = checksState === "passing" ? (pendingCount > 0 ? "pending" : "no_checks") : checksState;
      const pendingList = formatCheckNames(pendingNames);
      const pendingPart = pendingList !== "" ? `${pendingCount} pending: ${pendingList}` : `${pendingCount} pending`;
      return { status: "pending", state: `checks ${displayState} (${pendingPart})` };
    }

    case "command": {
      const result = await ctx.runCommand(task, watch.target);
      if (result.ok) {
        const snippet = result.output.trim().slice(0, 600);
        return {
          status: "triggered",
          state: "ok",
          detail: snippet === "" ? `Check command succeeded: ${watch.target}` : `Check command succeeded:\n${snippet}`,
        };
      }
      return { status: "pending", state: result.output.trim().slice(0, 120) || "not ready" };
    }
  }
}
