// Host git and GitHub API operations. Assumes the BB server and project
// checkout share a machine, so git/check commands run via node:child_process.
//
// Why HTTPS: BB refreshes a worktree base with `git fetch origin`, which often
// goes over SSH. On remote hosts SSH only works while a laptop forwards its
// agent. A token over HTTPS works unattended and also powers zero-token
// external PR watches without LLM bash loops.
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ExternalPrState, GitHubPrRef } from "./watches.ts";

const run = promisify(execFile);
const VALID_ORG_RE = /^[A-Za-z0-9._-]+$/;

async function git(repoPath: string, args: string[], env?: NodeJS.ProcessEnv, timeoutMs = 120_000) {
  const { stdout } = await run("git", ["-C", repoPath, ...args], {
    env: { ...process.env, ...env },
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout.trim();
}

async function gitOk(repoPath: string, args: string[]): Promise<boolean> {
  try {
    await git(repoPath, args);
    return true;
  } catch {
    return false;
  }
}

/** "git@github.com:acme/app.git" -> { owner: "acme", repo: "app" } */
export function parseGitHubRemote(url: string | null): { owner: string; repo: string } | null {
  if (url === null) return null;
  const match = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match === null ? null : { owner: match[1]!, repo: match[2]! };
}

/**
 * A GitHub token for `org`: runs the optional `tokenCommand` setting first,
 * then falls back to stored `gh` credentials. GH_TOKEN/GITHUB_TOKEN are
 * dropped so injected tokens cannot pick the wrong account.
 */
export async function githubToken(org: string, tokenCommand = ""): Promise<string> {
  if (!VALID_ORG_RE.test(org)) {
    throw new Error(`invalid GitHub org name: ${org}`);
  }
  const errors: string[] = [];
  const trimmedCmd = tokenCommand.trim();
  if (trimmedCmd !== "") {
    try {
      const command = trimmedCmd.replaceAll("{org}", org);
      const { stdout } = await run("/bin/sh", ["-c", command], {
        timeout: 30_000,
        env: { ...process.env, ARIADNE_GITHUB_ORG: org },
      });
      if (stdout.trim() !== "") return stdout.trim();
    } catch (error) {
      errors.push(String(error).split("\n")[0]!);
    }
  }
  try {
    const { GH_TOKEN: _gh, GITHUB_TOKEN: _github, ...env } = process.env;
    const { stdout } = await run("gh", ["auth", "token"], { timeout: 30_000, env });
    if (stdout.trim() !== "") return stdout.trim();
  } catch (error) {
    errors.push(String(error).split("\n")[0]!);
  }
  throw new Error(`no GitHub token for ${org}: ${errors.join("; ")}`);
}

export interface BaseRefresh {
  sha: string;
  fresh: boolean;
  warning: string | null;
}

/**
 * Fetches `branch` from GitHub over HTTPS into refs/remotes/origin/<branch>
 * and returns its commit. Falls back to the existing local ref, marked stale,
 * when the fetch fails. The token only lives in the child's environment.
 */
export async function refreshBase(
  repoPath: string,
  remoteUrl: string | null,
  branch: string,
  tokenCommand = "",
): Promise<BaseRefresh> {
  const localRef = `refs/remotes/origin/${branch}`;
  const remote = parseGitHubRemote(remoteUrl);
  let warning: string | null = null;
  if (remote === null) {
    warning = `cannot parse GitHub remote ${remoteUrl ?? "(none)"}`;
  } else {
    const dir = await mkdtemp(join(tmpdir(), "ariadne-askpass-"));
    const askpass = join(dir, "askpass.sh");
    try {
      const token = await githubToken(remote.owner, tokenCommand);
      await writeFile(
        askpass,
        '#!/bin/sh\ncase "$1" in *sername*) echo x-access-token ;; *) printf \'%s\\n\' "$ARIADNE_GH_TOKEN" ;; esac\n',
      );
      await chmod(askpass, 0o700);
      await git(
        repoPath,
        [
          "-c",
          "credential.helper=",
          "fetch",
          "--quiet",
          "--no-tags",
          // The https:: helper syntax bypasses the user's https -> SSH insteadOf rules.
          `https::https://github.com/${remote.owner}/${remote.repo}.git`,
          `+refs/heads/${branch}:${localRef}`,
        ],
        {
          ARIADNE_GH_TOKEN: token,
          GIT_ASKPASS: askpass,
          GIT_ASKPASS_REQUIRE: "force",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ALLOW_PROTOCOL: "https",
        },
      );
    } catch (error) {
      warning = `fetch failed, using local ${localRef}: ${String(error).replace(/gh[pousr]_[A-Za-z0-9_]+/g, "***").slice(0, 300)}`;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const sha = await git(repoPath, ["rev-parse", "--verify", localRef]);
  return { sha, fresh: warning === null, warning };
}

export interface GitHubPrPayload {
  number: number;
  title?: string;
  html_url: string;
  state: string;
  merged?: boolean;
  draft?: boolean;
  updated_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  head?: { sha?: string };
}

export interface GitHubCheckRunPayload {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
}

export interface GitHubCommitStatusPayload {
  context?: string;
  state?: string;
}

export interface GitHubReviewPayload {
  state?: string;
  user?: { login?: string } | null;
}

export function summarizeGitHubPr(
  prJson: GitHubPrPayload,
  checkRuns: GitHubCheckRunPayload[] | null,
  commitStatuses: GitHubCommitStatusPayload[] | null,
  reviews: GitHubReviewPayload[] | null,
): ExternalPrState {
  const state: ExternalPrState["state"] = prJson.merged ? "merged" : prJson.state === "closed" ? "closed" : "open";
  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  const pendingNames = new Set<string>();
  const failedNames = new Set<string>();

  if (checkRuns !== null) {
    // GitHub returns all runs for the commit including superseded re-runs; keep latest id per check name.
    const latestByName = new Map<string, GitHubCheckRunPayload>();
    let unnamedSeq = 0;
    for (const r of checkRuns) {
      const key = typeof r.name === "string" && r.name !== "" ? r.name : `__unnamed_${unnamedSeq++}`;
      const prev = latestByName.get(key);
      if (prev === undefined || (r.id ?? 0) >= (prev.id ?? 0)) {
        latestByName.set(key, r);
      }
    }
    for (const r of latestByName.values()) {
      if (r.status !== "completed") {
        pendingCount++;
        if (r.name) pendingNames.add(r.name);
      } else if (r.conclusion === "success" || r.conclusion === "neutral" || r.conclusion === "skipped") {
        passedCount++;
      } else {
        failedCount++;
        if (r.name) failedNames.add(r.name);
      }
    }
  }

  if (commitStatuses !== null) {
    for (const s of commitStatuses) {
      if (s.state === "success") {
        passedCount++;
      } else if (s.state === "pending") {
        pendingCount++;
        if (s.context) pendingNames.add(s.context);
      } else if (s.state === "failure" || s.state === "error") {
        failedCount++;
        if (s.context) failedNames.add(s.context);
      }
    }
  }

  const checksFetched = checkRuns !== null || commitStatuses !== null;
  const totalChecks = passedCount + failedCount + pendingCount;
  let checksState: ExternalPrState["checksState"] = "unknown";
  if (checksFetched) {
    if (totalChecks === 0) checksState = "no_checks";
    else if (failedCount > 0) checksState = "failing";
    else if (pendingCount > 0) checksState = "pending";
    else checksState = "passing";
  }

  let reviewState: string | null = null;
  if (reviews !== null) {
    const latestByUser = new Map<string, string>();
    for (const rev of reviews) {
      const login = rev.user?.login;
      const st = rev.state?.toUpperCase();
      if (!login || !st) continue;
      if (st === "APPROVED" || st === "CHANGES_REQUESTED" || st === "DISMISSED") {
        latestByUser.set(login, st);
      }
    }
    const decisive = [...latestByUser.values()];
    if (decisive.includes("CHANGES_REQUESTED")) reviewState = "changes_requested";
    else if (decisive.includes("APPROVED")) reviewState = "approved";
    else reviewState = "none";
  }

  let mergeableState: string | null = null;
  if (prJson.mergeable === false || prJson.mergeable_state === "dirty") {
    mergeableState = "conflicts";
  } else if (prJson.mergeable === true) {
    mergeableState = "mergeable";
  }

  return {
    number: prJson.number,
    title: prJson.title,
    url: prJson.html_url,
    state,
    draft: Boolean(prJson.draft),
    checksState,
    failedCount,
    pendingCount,
    passedCount,
    pendingNames: [...pendingNames],
    failedNames: [...failedNames],
    updatedAt: prJson.updated_at ?? null,
    reviewState,
    mergeableState,
  };
}

/**
 * Fetches an external PR's merge, checks (check-runs + commit statuses), and review state
 * via GitHub REST API using the same org-scoped token path as refreshBase.
 */
export async function fetchGitHubPr(
  ref: GitHubPrRef,
  tokenCommand = "",
  fetchImpl: typeof fetch = fetch,
): Promise<ExternalPrState> {
  const token = await githubToken(ref.owner, tokenCommand);
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "bb-plugin-ariadne",
  };
  const prRes = await fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!prRes.ok) {
    throw new Error(`GitHub PR ${ref.owner}/${ref.repo}#${ref.number} returned HTTP ${prRes.status}`);
  }
  const prJson = (await prRes.json()) as GitHubPrPayload;
  const isOpen = !prJson.merged && prJson.state !== "closed";
  const sha = prJson.head?.sha;

  let checkRuns: GitHubCheckRunPayload[] | null = null;
  let commitStatuses: GitHubCommitStatusPayload[] | null = null;
  let reviews: GitHubReviewPayload[] | null = null;

  if (isOpen && typeof sha === "string" && sha !== "") {
    const [checksRes, statusRes, reviewsRes] = await Promise.all([
      fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/commits/${sha}/check-runs?per_page=100`, {
        headers,
        signal: AbortSignal.timeout(20_000),
      }).catch(() => null),
      fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/commits/${sha}/status`, {
        headers,
        signal: AbortSignal.timeout(20_000),
      }).catch(() => null),
      fetchImpl(`https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/reviews?per_page=100`, {
        headers,
        signal: AbortSignal.timeout(20_000),
      }).catch(() => null),
    ]);
    if (checksRes?.ok) {
      const checksJson = (await checksRes.json()) as { check_runs?: GitHubCheckRunPayload[] };
      checkRuns = checksJson.check_runs ?? [];
    }
    if (statusRes?.ok) {
      const statusJson = (await statusRes.json()) as { statuses?: GitHubCommitStatusPayload[] };
      commitStatuses = statusJson.statuses ?? [];
    }
    if (reviewsRes?.ok) {
      const reviewsJson = (await reviewsRes.json()) as GitHubReviewPayload[];
      reviews = Array.isArray(reviewsJson) ? reviewsJson : [];
    }
  }

  return summarizeGitHubPr(prJson, checkRuns, commitStatuses, reviews);
}

/** Runs a bounded shell condition check for a `command` watch (exit 0 = ready). */
export async function runCheckCommand(
  cwd: string,
  command: string,
  timeoutMs = 30_000,
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await run("/bin/sh", ["-c", command], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
    });
    return { ok: true, output: (stdout || stderr).trim().slice(0, 1000) };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    const text = (err.stdout || err.stderr || err.message || "failed").trim().slice(0, 400);
    return { ok: false, output: text };
  }
}

/** The checkout's origin URL. BB records a project's remote once, so it goes stale after a repo rename. */
export async function originUrl(repoPath: string): Promise<string | null> {
  try {
    return await git(repoPath, ["remote", "get-url", "origin"]);
  } catch {
    return null;
  }
}

export async function defaultBranch(repoPath: string): Promise<string> {
  try {
    const ref = await git(repoPath, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    return ref.replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

/**
 * True when every commit on `branch` already exists upstream: in its tracking
 * branch, in origin/<branch>, or in the base ref. Such a branch can be
 * deleted without losing work.
 */
export async function branchIsSafeToDelete(repoPath: string, branch: string, baseRef: string): Promise<boolean> {
  const candidates = [`${branch}@{upstream}`, `refs/remotes/origin/${branch}`, baseRef];
  for (const candidate of candidates) {
    if (!(await gitOk(repoPath, ["rev-parse", "--verify", "--quiet", candidate]))) continue;
    if (await gitOk(repoPath, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, candidate])) return true;
  }
  return false;
}

export async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  return gitOk(repoPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
}

export async function deleteBranch(repoPath: string, branch: string): Promise<void> {
  await git(repoPath, ["branch", "-D", branch]);
}

/** Uncommitted changes in a worktree, or null when it is clean. */
export async function worktreeDirt(worktreePath: string): Promise<string | null> {
  const status = await git(worktreePath, ["status", "--porcelain"], undefined, 300_000);
  return status === "" ? null : status.split("\n").slice(0, 5).join("\n");
}

export async function currentBranch(worktreePath: string): Promise<string | null> {
  try {
    const name = await git(worktreePath, ["branch", "--show-current"]);
    return name === "" ? null : name;
  } catch {
    return null;
  }
}
