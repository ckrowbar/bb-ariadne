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

const GITHUB_API_ORIGIN = "https://api.github.com";
const MAX_CHECK_PAGES = 10;

export interface GitHubCheckRun {
  id?: number;
  name?: string | null;
  status?: string | null;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface GitHubCommitStatus {
  id?: number;
  context?: string | null;
  state?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface GitHubChecksSummary {
  checksState: ExternalPrState["checksState"];
  passedCount: number;
  failedCount: number;
  pendingCount: number;
}

export interface FetchGitHubPrOptions {
  token?: string;
  fetchImpl?: typeof fetch;
}

function parseTimestamp(value?: string | null): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isNewerCommitStatus(candidate: GitHubCommitStatus, current: GitHubCommitStatus): boolean {
  const candTs = parseTimestamp(candidate.updated_at) ?? parseTimestamp(candidate.created_at);
  const currTs = parseTimestamp(current.updated_at) ?? parseTimestamp(current.created_at);
  if (candTs !== null && currTs !== null && candTs !== currTs) {
    return candTs > currTs;
  }
  if (typeof candidate.id === "number" && typeof current.id === "number" && candidate.id !== current.id) {
    return candidate.id > current.id;
  }
  return true;
}

function latestCommitStatuses(statuses: readonly GitHubCommitStatus[]): GitHubCommitStatus[] {
  const byContext = new Map<string, GitHubCommitStatus>();
  const unnamed: GitHubCommitStatus[] = [];
  for (const status of statuses) {
    const context = typeof status.context === "string" ? status.context.trim() : "";
    if (context === "") {
      unnamed.push(status);
      continue;
    }
    const existing = byContext.get(context);
    if (existing === undefined || isNewerCommitStatus(status, existing)) {
      byContext.set(context, status);
    }
  }
  return [...byContext.values(), ...unnamed];
}

/**
 * Computes a combined PR check rollup across GitHub CheckRuns and GitHub Commit
 * StatusContexts. When `complete` is false (e.g. one endpoint errored or
 * paginated results were truncated), failing/pending observations are still
 * surfaced, but incomplete data never resolves to "passing" or "no_checks".
 */
export function summarizeGitHubChecks(
  checkRuns: readonly GitHubCheckRun[],
  commitStatuses: readonly GitHubCommitStatus[],
  options?: { complete?: boolean },
): GitHubChecksSummary {
  const complete = options?.complete ?? true;
  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;

  for (const run of checkRuns) {
    const status = (run.status ?? "").toLowerCase();
    const conclusion = (run.conclusion ?? "").toLowerCase();
    if (status !== "completed") {
      pendingCount++;
    } else if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
      passedCount++;
    } else {
      failedCount++;
    }
  }

  for (const commitStatus of latestCommitStatuses(commitStatuses)) {
    const state = (commitStatus.state ?? "").toLowerCase();
    if (state === "success") {
      passedCount++;
    } else if (state === "failure" || state === "error") {
      failedCount++;
    } else {
      // "pending", "expected", or any unknown/missing state stays pending (never passed).
      pendingCount++;
    }
  }

  const total = passedCount + failedCount + pendingCount;
  let checksState: ExternalPrState["checksState"];
  if (failedCount > 0) checksState = "failing";
  else if (pendingCount > 0) checksState = "pending";
  else if (!complete) checksState = "unknown";
  else if (total === 0) checksState = "no_checks";
  else checksState = "passing";

  return { checksState, passedCount, failedCount, pendingCount };
}

function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>[^,]*;\s*rel="next"(?:\s*;|$)/i.exec(part.trim());
    if (match !== null) return match[1]!;
  }
  return null;
}

async function fetchGitHubPages<T>(
  initialUrl: string,
  headers: Record<string, string>,
  extract: (json: unknown) => T[] | null,
  fetchImpl: typeof fetch,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let url: string | null = initialUrl;
  let pages = 0;

  while (url !== null && pages < MAX_CHECK_PAGES) {
    pages++;
    let res: Response;
    try {
      res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
    } catch {
      return { items, complete: false };
    }
    if (!res.ok) {
      return { items, complete: false };
    }
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      return { items, complete: false };
    }
    const pageItems = extract(json);
    if (pageItems === null) {
      return { items, complete: false };
    }
    items.push(...pageItems);
    const next = parseNextLink(res.headers?.get("link") ?? null);
    if (next === null) {
      url = null;
    } else {
      let parsed: URL;
      try {
        parsed = new URL(next);
      } catch {
        return { items, complete: false };
      }
      if (parsed.origin !== GITHUB_API_ORIGIN) {
        return { items, complete: false };
      }
      url = parsed.toString();
    }
  }

  return { items, complete: url === null };
}

/**
 * Fetches an external PR's merge state and combined check rollup (both GitHub
 * CheckRuns and Commit StatusContexts) via GitHub REST API using the same
 * org-scoped token path as refreshBase.
 */
export async function fetchGitHubPr(
  ref: GitHubPrRef,
  tokenCommand = "",
  options?: FetchGitHubPrOptions,
): Promise<ExternalPrState> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const token = options?.token ?? (await githubToken(ref.owner, tokenCommand));
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "bb-plugin-ariadne",
  };
  const owner = encodeURIComponent(ref.owner);
  const repo = encodeURIComponent(ref.repo);
  const prRes = await fetchImpl(`${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/pulls/${ref.number}`, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!prRes.ok) {
    throw new Error(`GitHub PR ${ref.owner}/${ref.repo}#${ref.number} returned HTTP ${prRes.status}`);
  }
  const prJson = (await prRes.json()) as {
    number: number;
    html_url: string;
    state: string;
    merged: boolean;
    head?: { sha?: string };
  };
  const state: ExternalPrState["state"] = prJson.merged ? "merged" : prJson.state === "closed" ? "closed" : "open";
  let summary: GitHubChecksSummary = {
    checksState: "unknown",
    passedCount: 0,
    failedCount: 0,
    pendingCount: 0,
  };

  const sha = prJson.head?.sha;
  if (typeof sha === "string" && sha !== "") {
    const encodedSha = encodeURIComponent(sha);
    const [checkRunsRes, statusesRes] = await Promise.all([
      fetchGitHubPages<GitHubCheckRun>(
        `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/commits/${encodedSha}/check-runs?per_page=100&filter=latest`,
        headers,
        (json) => {
          const runs = (json as { check_runs?: unknown } | null)?.check_runs;
          return Array.isArray(runs) ? (runs as GitHubCheckRun[]) : null;
        },
        fetchImpl,
      ),
      fetchGitHubPages<GitHubCommitStatus>(
        `${GITHUB_API_ORIGIN}/repos/${owner}/${repo}/commits/${encodedSha}/status?per_page=100`,
        headers,
        (json) => {
          const statuses = (json as { statuses?: unknown } | null)?.statuses;
          return Array.isArray(statuses) ? (statuses as GitHubCommitStatus[]) : null;
        },
        fetchImpl,
      ),
    ]);
    summary = summarizeGitHubChecks(checkRunsRes.items, statusesRes.items, {
      complete: checkRunsRes.complete && statusesRes.complete,
    });
  }

  return {
    number: prJson.number,
    url: prJson.html_url,
    state,
    checksState: summary.checksState,
    failedCount: summary.failedCount,
    pendingCount: summary.pendingCount,
    passedCount: summary.passedCount,
  };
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
