import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchGitHubPr, githubToken, parseGitHubRemote, summarizeGitHubPr } from "./git.ts";

test("parseGitHubRemote parses SSH and HTTPS URLs", () => {
  assert.deepEqual(parseGitHubRemote("git@github.com:acme/app.git"), { owner: "acme", repo: "app" });
  assert.deepEqual(parseGitHubRemote("https://github.com/acme/app"), { owner: "acme", repo: "app" });
  assert.equal(parseGitHubRemote(null), null);
});

test("githubToken runs configured tokenCommand with org substitution and rejects unsafe org names", async () => {
  const token = await githubToken("acme-org", "printf 'tok-%s-%s' '{org}' \"$ARIADNE_GITHUB_ORG\"");
  assert.equal(token, "tok-acme-org-acme-org");

  await assert.rejects(
    () => githubToken("acme;echo pwned", "echo should-not-run"),
    /invalid GitHub org name/,
  );
});

test("summarizeGitHubPr deduplicates re-run check-runs, merges commit statuses, and derives review and mergeability", () => {
  const state = summarizeGitHubPr(
    {
      number: 42,
      title: "Update docs",
      html_url: "https://github.com/acme/docs/pull/42",
      state: "open",
      merged: false,
      draft: true,
      updated_at: "2026-11-30T21:40:00Z",
      mergeable: true,
      mergeable_state: "clean",
    },
    [
      // Newer passing re-run supersedes older failed run with the same name.
      { id: 200, name: "validate", status: "completed", conclusion: "success" },
      { id: 100, name: "validate", status: "completed", conclusion: "failure" },
      { id: 201, name: "mergegate", status: "in_progress", conclusion: null },
    ],
    [
      { context: "gitlab/preview", state: "success" },
      { context: "ci/status", state: "pending" },
    ],
    [
      { state: "CHANGES_REQUESTED", user: { login: "alice" } },
      { state: "APPROVED", user: { login: "alice" } },
      { state: "COMMENTED", user: { login: "alice" } },
    ],
  );

  assert.equal(state.state, "open");
  assert.equal(state.draft, true);
  assert.equal(state.checksState, "pending");
  assert.equal(state.passedCount, 2);
  assert.equal(state.failedCount, 0);
  assert.equal(state.pendingCount, 2);
  assert.deepEqual(state.pendingNames, ["mergegate", "ci/status"]);
  assert.deepEqual(state.failedNames, []);
  assert.equal(state.reviewState, "approved");
  assert.equal(state.mergeableState, "mergeable");

  const conflicted = summarizeGitHubPr(
    {
      number: 43,
      html_url: "https://github.com/acme/docs/pull/43",
      state: "open",
      mergeable: false,
      mergeable_state: "dirty",
    },
    null,
    null,
    [{ state: "CHANGES_REQUESTED", user: { login: "bob" } }],
  );
  assert.equal(conflicted.checksState, "unknown");
  assert.equal(conflicted.mergeableState, "conflicts");
  assert.equal(conflicted.reviewState, "changes_requested");
});

test("fetchGitHubPr fetches checks, statuses, and reviews for open PRs and short-circuits merged PRs", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/pulls/10")) {
      return new Response(
        JSON.stringify({
          number: 10,
          title: "Draft PR",
          html_url: "https://github.com/acme/app/pull/10",
          state: "open",
          merged: false,
          draft: true,
          updated_at: "2026-11-30T21:00:00Z",
          mergeable: true,
          head: { sha: "abc123" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/abc123/check-runs")) {
      return new Response(JSON.stringify({ check_runs: [{ id: 1, name: "lint", status: "completed", conclusion: "success" }] }), {
        status: 200,
      });
    }
    if (url.includes("/commits/abc123/status")) {
      return new Response(JSON.stringify({ statuses: [{ context: "ci/build", state: "failure" }] }), { status: 200 });
    }
    if (url.includes("/pulls/10/reviews")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (url.endsWith("/pulls/11")) {
      return new Response(
        JSON.stringify({
          number: 11,
          title: "Merged PR",
          html_url: "https://github.com/acme/app/pull/11",
          state: "closed",
          merged: true,
          draft: false,
          head: { sha: "def456" },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const openPr = await fetchGitHubPr({ owner: "acme", repo: "app", number: 10 }, "echo fake-token", fakeFetch);
  assert.equal(openPr.checksState, "failing");
  assert.equal(openPr.passedCount, 1);
  assert.equal(openPr.failedCount, 1);
  assert.deepEqual(openPr.failedNames, ["ci/build"]);
  assert.equal(calls.length, 4);

  calls.length = 0;
  const mergedPr = await fetchGitHubPr({ owner: "acme", repo: "app", number: 11 }, "echo fake-token", fakeFetch);
  assert.equal(mergedPr.state, "merged");
  assert.equal(calls.length, 1);
});
