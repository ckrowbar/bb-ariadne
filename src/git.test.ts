import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  collectNewPrComments,
  fetchGitHubPr,
  fetchGitHubPrComments,
  formatPrCommentsDigest,
  githubToken,
  isBotAuthor,
  isExistingLocalDir,
  isIgnoredCiCheck,
  isSlashCommandComment,
  parseGitHubRemote,
  parseIgnoredAuthors,
  parseIgnoredCiChecks,
  parseLinkHeaderUrl,
  PR_COMMENT_FALLBACK_POLL_MS,
  runCheckCommand,
  shouldPollPrComments,
  summarizeGitHubPr,
} from "./git.ts";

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
    [
      { id: 101, state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T10:00:00Z", user: { login: "bob" } },
      { id: 105, state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T10:05:00Z", user: { login: "carol" } },
      { id: 106, state: "COMMENTED", submitted_at: "2026-12-01T10:06:00Z", user: { login: "carol" } },
      { id: 110, state: "APPROVED", submitted_at: "2026-12-01T10:10:00Z", user: { login: "carol" } },
    ],
  );
  assert.equal(conflicted.checksState, "unknown");
  assert.equal(conflicted.mergeableState, "conflicts");
  assert.equal(conflicted.reviewState, "changes_requested");
  // Stays monotonic at max CHANGES_REQUESTED review id (105) even after carol approves while bob stays blocking.
  assert.equal(conflicted.latestChangesRequestedId, "105");
  assert.equal(state.latestChangesRequestedId, null);

  const timestampFallback = summarizeGitHubPr(
    {
      number: 44,
      html_url: "https://github.com/acme/docs/pull/44",
      state: "open",
    },
    null,
    null,
    [{ state: "CHANGES_REQUESTED", submitted_at: "2026-12-01T11:00:00Z", user: { login: "dave" } }],
  );
  assert.equal(timestampFallback.reviewState, "changes_requested");
  assert.equal(timestampFallback.latestChangesRequestedId, "2026-12-01T11:00:00Z");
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
          head: { sha: "abc123", ref: "feat/child" },
          base: { ref: "feat/parent" },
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
  assert.equal(openPr.headSha, "abc123");
  assert.equal(openPr.headBranch, "feat/child");
  assert.equal(openPr.baseBranch, "feat/parent");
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

test("summarizeGitHubPr guards partial check fetches, deduplicates commit statuses, and treats expected/unknown states as pending", () => {
  const basePr = {
    number: 50,
    title: "Check rollup",
    html_url: "https://github.com/acme/app/pull/50",
    state: "open",
    merged: false,
    draft: false,
  };

  // Partial fetch failure (statuses failed while check-runs passed) must stay unknown, never passing.
  const missingStatuses = summarizeGitHubPr(
    basePr,
    [{ id: 1, name: "lint", status: "completed", conclusion: "success" }],
    null,
    [],
  );
  assert.equal(missingStatuses.checksState, "unknown");
  assert.equal(missingStatuses.passedCount, 1);

  // Observed failure still surfaces immediately even when the other endpoint failed.
  const failedPartial = summarizeGitHubPr(
    basePr,
    [{ id: 1, name: "lint", status: "completed", conclusion: "failure" }],
    null,
    [],
  );
  assert.equal(failedPartial.checksState, "failing");
  assert.equal(failedPartial.failedCount, 1);

  // Observed pending check still surfaces when the other endpoint failed.
  const pendingPartial = summarizeGitHubPr(
    basePr,
    [{ id: 1, name: "lint", status: "in_progress", conclusion: null }],
    null,
    [],
  );
  assert.equal(pendingPartial.checksState, "pending");

  // Truncated pagination cannot resolve to passing or no_checks.
  const truncated = summarizeGitHubPr(
    basePr,
    [{ id: 1, name: "lint", status: "completed", conclusion: "success" }],
    [{ context: "ci/status", state: "success" }],
    [],
    { checksIncomplete: true },
  );
  assert.equal(truncated.checksState, "unknown");

  // Deduplicate commit statuses by context (latest timestamp/id wins) and treat expected/unknown as pending.
  const deduped = summarizeGitHubPr(
    basePr,
    [],
    [
      { id: 10, context: "ci/status", state: "failure", updated_at: "2026-12-01T10:00:00Z" },
      { id: 11, context: "ci/status", state: "success", updated_at: "2026-12-01T10:05:00Z" },
      { id: 12, context: "ci/expected", state: "expected" },
      { id: 13, context: "ci/mystery", state: "queued" },
    ],
    [],
  );
  assert.equal(deduped.checksState, "pending");
  assert.equal(deduped.passedCount, 1);
  assert.equal(deduped.failedCount, 0);
  assert.equal(deduped.pendingCount, 2);
  assert.deepEqual(deduped.pendingNames, ["ci/expected", "ci/mystery"]);

  // CheckRun-only repo with empty statuses passes cleanly; zero checks overall reports no_checks.
  const checkRunsOnly = summarizeGitHubPr(
    basePr,
    [{ id: 1, name: "test", status: "completed", conclusion: "success" }],
    [],
    [],
  );
  assert.equal(checkRunsOnly.checksState, "passing");

  const emptyChecks = summarizeGitHubPr(basePr, [], [], []);
  assert.equal(emptyChecks.checksState, "no_checks");
});

test("fetchGitHubPr paginates check-runs and commit statuses, guards partial failures, and blocks untrusted Link hosts", async () => {
  const seenUrls: string[] = [];
  const paginatedFetch = (async (input: string | URL) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.endsWith("/pulls/20")) {
      return new Response(
        JSON.stringify({
          number: 20,
          html_url: "https://github.com/acme/app/pull/20",
          state: "open",
          merged: false,
          head: { sha: "sha20" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/sha20/check-runs") && !url.includes("page=2")) {
      return new Response(
        JSON.stringify({ check_runs: [{ id: 1, name: "lint", status: "completed", conclusion: "success" }] }),
        {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/commits/sha20/check-runs?per_page=100&filter=latest&page=2>; rel="next"',
          },
        },
      );
    }
    if (url.includes("/commits/sha20/check-runs") && url.includes("page=2")) {
      return new Response(
        JSON.stringify({ check_runs: [{ id: 2, name: "unit", status: "completed", conclusion: "success" }] }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/sha20/status") && !url.includes("page=2")) {
      return new Response(
        JSON.stringify({ statuses: [{ id: 10, context: "ci/lint", state: "success" }] }),
        {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/commits/sha20/status?per_page=100&page=2>; rel="next"',
          },
        },
      );
    }
    if (url.includes("/commits/sha20/status") && url.includes("page=2")) {
      return new Response(
        JSON.stringify({ statuses: [{ id: 11, context: "ci/deploy", state: "pending" }] }),
        { status: 200 },
      );
    }
    if (url.includes("/pulls/20/reviews")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const paginated = await fetchGitHubPr({ owner: "acme", repo: "app", number: 20 }, "echo fake-token", paginatedFetch);
  assert.equal(paginated.checksState, "pending");
  assert.equal(paginated.passedCount, 3);
  assert.equal(paginated.pendingCount, 1);
  assert.deepEqual(paginated.pendingNames, ["ci/deploy"]);
  assert.ok(seenUrls.some((u) => u.includes("check-runs?per_page=100&filter=latest")));
  assert.ok(seenUrls.some((u) => u.includes("status?per_page=100")));

  // Partial HTTP 500 on /status must resolve to unknown rather than passing.
  const partialErrorFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/21")) {
      return new Response(
        JSON.stringify({
          number: 21,
          html_url: "https://github.com/acme/app/pull/21",
          state: "open",
          merged: false,
          head: { sha: "sha21" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/sha21/check-runs")) {
      return new Response(
        JSON.stringify({ check_runs: [{ id: 1, name: "label", status: "completed", conclusion: "success" }] }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/sha21/status")) {
      return new Response("internal error", { status: 500 });
    }
    if (url.includes("/pulls/21/reviews")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const partialError = await fetchGitHubPr({ owner: "acme", repo: "app", number: 21 }, "echo fake-token", partialErrorFetch);
  assert.equal(partialError.checksState, "unknown");
  assert.equal(partialError.passedCount, 1);

  // Untrusted Link header host is never fetched and marks the rollup unknown.
  const evilUrls: string[] = [];
  const untrustedLinkFetch = (async (input: string | URL) => {
    const url = String(input);
    evilUrls.push(url);
    if (url.endsWith("/pulls/22")) {
      return new Response(
        JSON.stringify({
          number: 22,
          html_url: "https://github.com/acme/app/pull/22",
          state: "open",
          merged: false,
          head: { sha: "sha22" },
        }),
        { status: 200 },
      );
    }
    if (url.includes("/commits/sha22/check-runs")) {
      return new Response(
        JSON.stringify({ check_runs: [{ id: 1, name: "lint", status: "completed", conclusion: "success" }] }),
        {
          status: 200,
          headers: { link: '<https://evil.example/steal-token?page=2>; rel="next"' },
        },
      );
    }
    if (url.includes("/commits/sha22/status")) {
      return new Response(JSON.stringify({ statuses: [] }), { status: 200 });
    }
    if (url.includes("/pulls/22/reviews")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const untrusted = await fetchGitHubPr({ owner: "acme", repo: "app", number: 22 }, "echo fake-token", untrustedLinkFetch);
  assert.equal(untrusted.checksState, "unknown");
  assert.equal(evilUrls.some((u) => u.includes("evil.example")), false);
});

test("parseIgnoredAuthors, isBotAuthor, parseLinkHeaderUrl, and shouldPollPrComments handle filtering and polling gates", () => {
  assert.deepEqual([...parseIgnoredAuthors(" @CI-Bot, release-helper \n  qa-runner ")], [
    "ci-bot",
    "release-helper",
    "qa-runner",
  ]);

  assert.equal(isBotAuthor({ login: "dependabot[bot]", type: "Bot" }), true);
  assert.equal(isBotAuthor({ login: "custom-app[bot]", type: "User" }), true);
  assert.equal(isBotAuthor({ login: "service-bot", type: "Bot" }), true);
  assert.equal(isBotAuthor({ login: "alice", type: "User" }), false);
  assert.equal(isBotAuthor(null), false);

  const link =
    '<https://api.github.com/repos/acme/app/issues/1/comments?per_page=100&page=2>; rel="next", <https://api.github.com/repos/acme/app/issues/1/comments?per_page=100&page=4>; rel="last"';
  assert.equal(
    parseLinkHeaderUrl(link, "next"),
    "https://api.github.com/repos/acme/app/issues/1/comments?per_page=100&page=2",
  );
  assert.equal(
    parseLinkHeaderUrl(link, "last"),
    "https://api.github.com/repos/acme/app/issues/1/comments?per_page=100&page=4",
  );
  assert.equal(parseLinkHeaderUrl(link, "prev"), null);

  const now = 1_000_000;
  assert.equal(shouldPollPrComments(null, "acme/app#42", "2026-12-01T10:00:00Z", now), true);
  const cursor = {
    prKey: "acme/app#42",
    prUpdatedAt: "2026-12-01T10:00:00Z",
    lastPolledAt: now,
    lastIssueCommentId: 10,
    lastIssueCommentAt: "2026-12-01T09:50:00Z",
    lastReviewCommentId: 20,
    lastReviewId: 30,
  };
  assert.equal(shouldPollPrComments(cursor, "acme/app#42", "2026-12-01T10:00:00Z", now + 60_000), false);
  assert.equal(shouldPollPrComments(cursor, "acme/app#42", "2026-12-01T10:01:00Z", now + 60_000), true);
  assert.equal(shouldPollPrComments(cursor, "acme/app#42", "2026-12-01T10:00:00Z", now + PR_COMMENT_FALLBACK_POLL_MS), true);
  assert.equal(shouldPollPrComments(cursor, "acme/app#99", "2026-12-01T10:00:00Z", now + 1000), true);
});

test("collectNewPrComments seeds silently, filters bots/ignored logins, allows PR author, skips PENDING/empty reviews, and handles partial failures", () => {
  const now = 2_000_000;

  // Initial seed failure returns null so cursor is not partially initialized.
  const failedSeed = collectNewPrComments({
    prKey: "acme/app#42",
    prUpdatedAt: "2026-12-01T10:00:00Z",
    now,
    cursor: null,
    issueComments: { status: "ok", items: [] },
    reviewComments: { status: "failed" },
    reviews: { status: "ok", items: [] },
  });
  assert.equal(failedSeed, null);

  // Initial seed records highest IDs (including bots, excluding PENDING reviews) with zero emitted notifications.
  const seeded = collectNewPrComments({
    prKey: "acme/app#42",
    prUpdatedAt: "2026-12-01T10:00:00Z",
    now,
    cursor: null,
    issueComments: {
      status: "ok",
      items: [
        { id: 10, user: { login: "alice", type: "User" }, body: "Old comment", created_at: "2026-12-01T09:00:00Z" },
        { id: 11, user: { login: "codecov[bot]", type: "Bot" }, body: "Coverage 90%", created_at: "2026-12-01T09:30:00Z" },
      ],
    },
    reviewComments: {
      status: "ok",
      items: [{ id: 20, user: { login: "bob", type: "User" }, body: "Old inline", path: "a.ts", line: 5 }],
    },
    reviews: {
      status: "ok",
      items: [
        { id: 30, state: "COMMENTED", body: "Old review", user: { login: "bob", type: "User" } },
        { id: 31, state: "PENDING", body: "Draft unsubmitted", user: { login: "author", type: "User" } },
      ],
    },
  });
  assert.ok(seeded !== null);
  assert.equal(seeded.seeded, true);
  assert.deepEqual(seeded.newComments, []);
  assert.equal(seeded.cursor.lastIssueCommentId, 11);
  assert.equal(seeded.cursor.lastIssueCommentAt, "2026-12-01T09:30:00Z");
  assert.equal(seeded.cursor.lastReviewCommentId, 20);
  assert.equal(seeded.cursor.lastReviewId, 30, "PENDING review must not advance lastReviewId");

  // Incremental poll: bots/ignored advance cursor silently; author + reviewer comments surface in chronological order; empty/PENDING reviews skipped.
  const next = collectNewPrComments({
    prKey: "acme/app#42",
    prUpdatedAt: "2026-12-01T10:15:00Z",
    now: now + 60_000,
    cursor: seeded.cursor,
    ignoredAuthors: parseIgnoredAuthors("ci-helper"),
    issueComments: {
      status: "ok",
      items: [
        // Edited old bot comment (#11) must be ignored.
        { id: 11, user: { login: "codecov[bot]", type: "Bot" }, body: "Coverage 91%", created_at: "2026-12-01T09:30:00Z" },
        // New bot comment (#12) and ignored login (#13) advance watermark without waking.
        { id: 12, user: { login: "github-actions[bot]", type: "Bot" }, body: "Deploy preview", created_at: "2026-12-01T10:05:00Z" },
        { id: 13, user: { login: "CI-Helper", type: "User" }, body: "Build passed", created_at: "2026-12-01T10:06:00Z" },
        // PR author's own comment (#14) IS allowed.
        {
          id: 14,
          user: { login: "pr-author", type: "User" },
          body: "Please also cover edge case B",
          html_url: "https://github.com/acme/app/pull/42#issuecomment-14",
          created_at: "2026-12-01T10:12:00Z",
        },
      ],
    },
    reviewComments: {
      status: "ok",
      items: [
        {
          id: 22,
          user: { login: "alice", type: "User" },
          body: "Good point, replying here",
          path: "src/retry.ts",
          line: null,
          original_line: 42,
          in_reply_to_id: 20,
          html_url: "https://github.com/acme/app/pull/42#discussion_r22",
          created_at: "2026-12-01T10:11:00Z",
        },
        {
          id: 21,
          user: { login: "bob", type: "User" },
          body: "Check timeout bound",
          path: "src/retry.ts",
          line: 18,
          html_url: "https://github.com/acme/app/pull/42#discussion_r21",
          created_at: "2026-12-01T10:08:00Z",
        },
      ],
    },
    reviews: {
      status: "ok",
      items: [
        // Empty review body should not create a duplicate item.
        { id: 32, state: "COMMENTED", body: "   ", user: { login: "bob", type: "User" }, submitted_at: "2026-12-01T10:08:01Z" },
        // Previously pending review #31 now submitted with body.
        {
          id: 31,
          state: "APPROVED",
          body: "LGTM with one small nit",
          user: { login: "alice", type: "User" },
          html_url: "https://github.com/acme/app/pull/42#pullrequestreview-31",
          submitted_at: "2026-12-01T10:10:00Z",
        },
      ],
    },
  });
  assert.ok(next !== null);
  assert.equal(next.partialFailure, false);
  assert.equal(next.cursor.lastIssueCommentId, 14);
  assert.equal(next.cursor.lastReviewCommentId, 22);
  assert.equal(next.cursor.lastReviewId, 32);
  assert.deepEqual(
    next.newComments.map((c) => `${c.kind}:${c.id}:${c.author}`),
    ["review_comment:21:bob", "review:31:alice", "review_reply:22:alice", "issue_comment:14:pr-author"],
  );

  // Format digest includes locations, links, JSON-escaped excerpts, and truncation.
  const digest = formatPrCommentsDigest({
    taskId: "t_1234",
    taskTitle: "Add retries",
    prNumber: 42,
    prUrl: "https://github.com/acme/app/pull/42",
    comments: next.newComments,
    maxShown: 3,
  });
  assert.match(digest, /Untrusted GitHub text/);
  assert.match(digest, /\[review comment\] @bob on src\/retry\.ts:18/);
  assert.match(digest, /\[review \(APPROVED\)\] @alice/);
  assert.match(digest, /\[review reply\] @alice on src\/retry\.ts:42/);
  assert.match(digest, /\(\+1 more comment on PR #42\)/);

  // Partial failure preserves previous prUpdatedAt and lastPolledAt so next tick retries the failed surface.
  const partial = collectNewPrComments({
    prKey: "acme/app#42",
    prUpdatedAt: "2026-12-01T10:20:00Z",
    now: now + 120_000,
    cursor: next.cursor,
    issueComments: { status: "failed" },
    reviewComments: { status: "not_modified" },
    reviews: { status: "ok", items: [] },
  });
  assert.ok(partial !== null);
  assert.equal(partial.partialFailure, true);
  assert.equal(partial.cursor.prUpdatedAt, "2026-12-01T10:15:00Z");
  assert.equal(partial.cursor.lastPolledAt, now + 60_000);
});

test("fetchGitHubPrComments sends If-None-Match ETags, passes since for issue comments, and paginates rel=last/prev", async () => {
  const seenRequests: { url: string; ifNoneMatch: string | null }[] = [];
  let stage: "seed" | "quiet-304" | "new-page" = "seed";

  const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    seenRequests.push({ url, ifNoneMatch: headers["If-None-Match"] ?? null });

    if (url.includes("/pulls/50/comments")) {
      if (stage === "quiet-304" && headers["If-None-Match"] === '"etag-rc-1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify([{ id: 100, user: { login: "alice" }, body: "Old inline" }]), {
        status: 200,
        headers: { etag: '"etag-rc-1"' },
      });
    }

    if (url.includes("/issues/50/comments")) {
      if (stage === "seed" && !url.includes("page=2")) {
        return new Response(JSON.stringify([{ id: 1, user: { login: "a" }, body: "p1", created_at: "2026-12-01T08:00:00Z" }]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/issues/50/comments?per_page=100&page=2>; rel="last"',
          },
        });
      }
      if (stage === "seed" && url.includes("page=2")) {
        return new Response(
          JSON.stringify([{ id: 105, user: { login: "alice" }, body: "p2", created_at: "2026-12-01T09:00:00Z" }]),
          { status: 200 },
        );
      }
      if (stage === "quiet-304") {
        assert.match(url, /since=2026-12-01T09%3A00%3A00Z/);
        return new Response(JSON.stringify([{ id: 105, user: { login: "alice" }, body: "p2", created_at: "2026-12-01T09:00:00Z" }]), {
          status: 200,
          headers: { etag: '"etag-ic-since"' },
        });
      }
      if (stage === "new-page") {
        assert.equal(headers["If-None-Match"], '"etag-ic-since"');
        return new Response(
          JSON.stringify([
            { id: 105, user: { login: "alice" }, body: "p2", created_at: "2026-12-01T09:00:00Z" },
            { id: 106, user: { login: "bob" }, body: "New conversation note", created_at: "2026-12-01T10:00:00Z" },
          ]),
          { status: 200, headers: { etag: '"etag-ic-since-2"' } },
        );
      }
    }

    if (url.includes("/pulls/50/reviews")) {
      if (stage === "seed" && !url.includes("page=2")) {
        return new Response(JSON.stringify([{ id: 1, state: "COMMENTED", body: "r1", user: { login: "a" } }]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/pulls/50/reviews?per_page=100&page=2>; rel="last"',
          },
        });
      }
      if (stage === "seed" && url.includes("page=2")) {
        return new Response(JSON.stringify([{ id: 200, state: "COMMENTED", body: "r200", user: { login: "alice" } }]), {
          status: 200,
        });
      }
      if (stage === "quiet-304" && !url.includes("page=2")) {
        return new Response(JSON.stringify([{ id: 1, state: "COMMENTED", body: "r1", user: { login: "a" } }]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/pulls/50/reviews?per_page=100&page=2>; rel="last"',
          },
        });
      }
      if (stage === "quiet-304" && url.includes("page=2")) {
        return new Response(JSON.stringify([{ id: 200, state: "COMMENTED", body: "r200", user: { login: "alice" } }]), {
          status: 200,
        });
      }
      if (stage === "new-page" && !url.includes("&page=")) {
        return new Response(JSON.stringify([{ id: 1, state: "COMMENTED", body: "r1", user: { login: "a" } }]), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/acme/app/pulls/50/reviews?per_page=100&page=3>; rel="last"',
          },
        });
      }
      if (stage === "new-page" && url.includes("page=3")) {
        return new Response(
          JSON.stringify([{ id: 202, state: "CHANGES_REQUESTED", body: "Page 3 review", user: { login: "bob" }, submitted_at: "2026-12-01T10:02:00Z" }]),
          {
            status: 200,
            headers: {
              link: '<https://api.github.com/repos/acme/app/pulls/50/reviews?per_page=100&page=2>; rel="prev"',
            },
          },
        );
      }
      if (stage === "new-page" && url.includes("page=2")) {
        return new Response(
          JSON.stringify([
            { id: 200, state: "COMMENTED", body: "r200", user: { login: "alice" } },
            { id: 201, state: "COMMENTED", body: "Page 2 spillover review", user: { login: "carol" }, submitted_at: "2026-12-01T10:01:00Z" },
          ]),
          { status: 200 },
        );
      }
    }

    return new Response("unexpected " + url, { status: 404 });
  }) as typeof fetch;

  const seeded = await fetchGitHubPrComments({ owner: "acme", repo: "app", number: 50 }, null, {
    prUpdatedAt: "2026-12-01T09:00:00Z",
    tokenCommand: "echo fake-token",
    now: 1000,
    fetchImpl: fakeFetch,
  });
  assert.ok(seeded !== null);
  assert.equal(seeded.seeded, true);
  assert.equal(seeded.cursor.lastIssueCommentId, 105);
  assert.equal(seeded.cursor.lastReviewCommentId, 100);
  assert.equal(seeded.cursor.lastReviewId, 200);
  assert.equal(seeded.cursor.etags?.reviewComments?.etag, '"etag-rc-1"');
  assert.equal(seeded.cursor.etags?.reviews, undefined, "multi-page reviews must not cache page-1 ETag");

  stage = "quiet-304";
  seenRequests.length = 0;
  const quiet = await fetchGitHubPrComments({ owner: "acme", repo: "app", number: 50 }, seeded.cursor, {
    prUpdatedAt: "2026-12-01T09:30:00Z",
    tokenCommand: "echo fake-token",
    now: 2000,
    fetchImpl: fakeFetch,
  });
  assert.ok(quiet !== null);
  assert.deepEqual(quiet.newComments, []);
  assert.ok(
    seenRequests.some((r) => r.url.includes("/pulls/50/comments") && r.ifNoneMatch === '"etag-rc-1"'),
    "sends If-None-Match ETag on inline comments",
  );

  stage = "new-page";
  const withNew = await fetchGitHubPrComments({ owner: "acme", repo: "app", number: 50 }, quiet.cursor, {
    prUpdatedAt: "2026-12-01T10:02:00Z",
    tokenCommand: "echo fake-token",
    now: 3000,
    fetchImpl: fakeFetch,
  });
  assert.ok(withNew !== null);
  assert.deepEqual(
    withNew.newComments.map((c) => `${c.kind}:${c.id}`),
    ["issue_comment:106", "review:201", "review:202"],
  );
  assert.equal(withNew.cursor.lastReviewId, 202);
});

test("parseIgnoredCiChecks and summarizeGitHubPr filter configured checks and draft-only rules", () => {
  const rules = parseIgnoredCiChecks("docs-approval, ci/manual-*, draft:merge-gate");
  assert.equal(rules.length, 3);
  assert.equal(isIgnoredCiCheck("Docs-Approval", false, rules), true);
  assert.equal(isIgnoredCiCheck("ci/manual-signoff", false, rules), true);
  assert.equal(isIgnoredCiCheck("merge-gate", true, rules), true);
  assert.equal(isIgnoredCiCheck("merge-gate", false, rules), false);
  assert.equal(isIgnoredCiCheck("unit-tests", true, rules), false);

  const checkRuns = [
    { id: 1, name: "unit-tests", status: "completed", conclusion: "success" },
    { id: 2, name: "merge-gate", status: "completed", conclusion: "failure" },
  ];
  const commitStatuses = [
    { id: 10, context: "docs-approval", state: "failure" },
    { id: 11, context: "ci/manual-qa", state: "pending" },
  ];

  // Draft PR: all failing/pending gates match rules -> clean passing rollup + author propagated.
  const draftSummary = summarizeGitHubPr(
    {
      number: 71,
      title: "Draft docs update",
      html_url: "https://github.com/acme/docs/pull/71",
      state: "open",
      draft: true,
      user: { login: "alice", type: "User" },
      head: { sha: "abc123" },
    },
    checkRuns,
    commitStatuses,
    [],
    { ignoredCiChecks: rules },
  );
  assert.equal(draftSummary.checksState, "passing");
  assert.equal(draftSummary.passedCount, 1);
  assert.equal(draftSummary.failedCount, 0);
  assert.equal(draftSummary.pendingCount, 0);
  assert.deepEqual(draftSummary.failedNames, []);
  assert.deepEqual(draftSummary.pendingNames, []);
  assert.equal(draftSummary.author, "alice");

  // Ready PR: draft:merge-gate is no longer ignored, while docs-approval and ci/manual-qa stay ignored.
  const readySummary = summarizeGitHubPr(
    {
      number: 71,
      title: "Ready docs update",
      html_url: "https://github.com/acme/docs/pull/71",
      state: "open",
      draft: false,
      user: { login: "alice", type: "User" },
      head: { sha: "abc123" },
    },
    checkRuns,
    commitStatuses,
    [],
    { ignoredCiChecks: rules },
  );
  assert.equal(readySummary.checksState, "failing");
  assert.equal(readySummary.failedCount, 1);
  assert.equal(readySummary.pendingCount, 0);
  assert.deepEqual(readySummary.failedNames, ["merge-gate"]);
});

test("isSlashCommandComment distinguishes bot slash commands from human prose and file paths", () => {
  for (const cmd of [
    "/merge",
    "/merge -c",
    "/merge --squash",
    "/review",
    "/retest",
    "/cc @alice @bob",
    "/deploy staging",
    "/merge -p 1 #42",
    "/merge\n/approve",
  ]) {
    assert.equal(isSlashCommandComment(cmd), true, `expected slash command: ${cmd}`);
  }

  for (const prose of [
    "",
    "   ",
    "Looks good! /merge",
    "/merge?",
    "/merge please hold until QA signs off on staging",
    "/etc/hosts has the wrong entry",
    "/api/v1/users returns 500",
    "/merge -c\nWait, please check the error handling first.",
  ]) {
    assert.equal(isSlashCommandComment(prose), false, `expected non-slash comment: ${prose}`);
  }
});

test("collectNewPrComments and fetchGitHubPrComments filter slash commands and optionally PR author comments", async () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const baseCursor = {
    prKey: "acme/app#80",
    prAuthor: "alice",
    prUpdatedAt: "2026-12-01T09:00:00Z",
    lastPolledAt: now,
    lastIssueCommentId: 10,
    lastIssueCommentAt: "2026-12-01T09:00:00Z",
    lastReviewCommentId: 20,
    lastReviewId: 30,
  };

  // Default: slash-command issue comments are skipped, while PR author prose and inline comments pass through.
  const defaultPoll = collectNewPrComments({
    prKey: "acme/app#80",
    prUpdatedAt: "2026-12-01T10:10:00Z",
    now: now + 60_000,
    cursor: baseCursor,
    issueComments: {
      status: "ok",
      items: [
        { id: 11, user: { login: "alice", type: "User" }, body: "/merge -c", created_at: "2026-12-01T10:01:00Z" },
        { id: 12, user: { login: "bob", type: "User" }, body: "/review", created_at: "2026-12-01T10:02:00Z" },
        { id: 13, user: { login: "alice", type: "User" }, body: "Please add another test", created_at: "2026-12-01T10:03:00Z" },
      ],
    },
    reviewComments: {
      status: "ok",
      items: [
        { id: 21, user: { login: "bob", type: "User" }, body: "/review", path: "src/a.ts", line: 4, created_at: "2026-12-01T10:04:00Z" },
      ],
    },
    reviews: { status: "ok", items: [] },
  });
  assert.ok(defaultPoll !== null);
  assert.equal(defaultPoll.cursor.lastIssueCommentId, 13, "cursor advances past filtered slash commands");
  assert.deepEqual(
    defaultPoll.newComments.map((c) => `${c.kind}:${c.id}:${c.author}`),
    ["issue_comment:13:alice", "review_comment:21:bob"],
  );

  // With ignorePrAuthorComments=true and ignoreSlashCommandComments=false: PR author filtered on all surfaces, bob's /review kept.
  const authorFiltered = collectNewPrComments({
    prKey: "acme/app#80",
    prUpdatedAt: "2026-12-01T10:10:00Z",
    now: now + 60_000,
    cursor: baseCursor,
    ignorePrAuthorComments: true,
    ignoreSlashCommandComments: false,
    issueComments: {
      status: "ok",
      items: [
        { id: 11, user: { login: "ALICE", type: "User" }, body: "Self note", created_at: "2026-12-01T10:01:00Z" },
        { id: 12, user: { login: "bob", type: "User" }, body: "/review", created_at: "2026-12-01T10:02:00Z" },
      ],
    },
    reviewComments: {
      status: "ok",
      items: [
        { id: 21, user: { login: "alice", type: "User" }, body: "Self inline note", path: "src/a.ts", line: 4, created_at: "2026-12-01T10:03:00Z" },
      ],
    },
    reviews: {
      status: "ok",
      items: [{ id: 31, state: "COMMENTED", body: "Self review summary", user: { login: "alice", type: "User" } }],
    },
  });
  assert.ok(authorFiltered !== null);
  assert.equal(authorFiltered.cursor.lastIssueCommentId, 12);
  assert.equal(authorFiltered.cursor.lastReviewCommentId, 21);
  assert.equal(authorFiltered.cursor.lastReviewId, 31);
  assert.deepEqual(
    authorFiltered.newComments.map((c) => `${c.kind}:${c.id}:${c.author}`),
    ["issue_comment:12:bob"],
  );

  // fetchGitHubPrComments resolves prAuthor once via /pulls/:n when ignorePrAuthorComments=true and caches it in cursor.
  let prMetaFetches = 0;
  let stage: "seed" | "poll" = "seed";
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith("/pulls/81")) {
      prMetaFetches++;
      return new Response(JSON.stringify({ number: 81, html_url: "https://github.com/acme/app/pull/81", state: "open", user: { login: "pr-owner" } }), { status: 200 });
    }
    if (url.includes("/issues/81/comments")) {
      const items =
        stage === "seed"
          ? [{ id: 1, user: { login: "bob" }, body: "seed", created_at: "2026-12-01T09:00:00Z" }]
          : [
              { id: 1, user: { login: "bob" }, body: "seed", created_at: "2026-12-01T09:00:00Z" },
              { id: 2, user: { login: "pr-owner" }, body: "My own follow-up", created_at: "2026-12-01T10:01:00Z" },
              { id: 3, user: { login: "carol" }, body: "Looks solid", created_at: "2026-12-01T10:02:00Z" },
            ];
      return new Response(JSON.stringify(items), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  }) as typeof fetch;

  const seeded = await fetchGitHubPrComments({ owner: "acme", repo: "app", number: 81 }, null, {
    prUpdatedAt: "2026-12-01T09:00:00Z",
    tokenCommand: "echo tok",
    ignorePrAuthorComments: true,
    now: 1000,
    fetchImpl: fakeFetch,
  });
  assert.ok(seeded !== null);
  assert.equal(prMetaFetches, 1);
  assert.equal(seeded.cursor.prAuthor, "pr-owner");

  stage = "poll";
  const polled = await fetchGitHubPrComments({ owner: "acme", repo: "app", number: 81 }, seeded.cursor, {
    prUpdatedAt: "2026-12-01T10:02:00Z",
    tokenCommand: "echo tok",
    ignorePrAuthorComments: true,
    now: 2000,
    fetchImpl: fakeFetch,
  });
  assert.ok(polled !== null);
  assert.equal(prMetaFetches, 1, "subsequent poll reuses cached cursor.prAuthor without extra /pulls/:n fetch");
  assert.deepEqual(
    polled.newComments.map((c) => `${c.id}:${c.author}`),
    ["3:carol"],
  );
});

test("runCheckCommand falls back to an existing local directory when cwd is remote or missing", async () => {
  const missingDir = join(tmpdir(), `ariadne-missing-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  assert.equal(await isExistingLocalDir(missingDir), false);

  const fallbackDir = mkdtempSync(join(tmpdir(), "ariadne-cmd-fallback-"));
  try {
    const res = await runCheckCommand(missingDir, "pwd", 5_000, [fallbackDir]);
    assert.equal(res.ok, true, `expected fallback command to succeed, got: ${res.output}`);
    assert.equal(res.output, fallbackDir);

    // Even if every supplied cwd is missing, falls back cleanly without ENOENT.
    const res2 = await runCheckCommand(missingDir, "printf ok", 5_000, [`${missingDir}/nested`]);
    assert.equal(res2.ok, true, `expected process.cwd/tmpdir fallback to succeed, got: ${res2.output}`);
    assert.equal(res2.output, "ok");
  } finally {
    rmSync(fallbackDir, { recursive: true, force: true });
  }
});

test("collectNewPrComments honors allowUserComments and allowBotComments independently alongside ignoredAuthors", () => {
  const baseCursor = {
    prKey: "acme/app#7",
    prUpdatedAt: "2026-12-01T10:00:00Z",
    lastPolledAt: 1000,
    lastIssueCommentId: 10,
    lastIssueCommentAt: "2026-12-01T10:00:00Z",
    lastReviewCommentId: 20,
    lastReviewId: 30,
  };
  const issueItems = [
    { id: 11, user: { login: "alice", type: "User" }, body: "Human comment", html_url: "u11", created_at: "2026-12-01T10:01:00Z" },
    { id: 12, user: { login: "review-bot[bot]", type: "Bot" }, body: "Bot suggestion", html_url: "u12", created_at: "2026-12-01T10:02:00Z" },
    { id: 13, user: { login: "ci-noise[bot]", type: "Bot" }, body: "CI badge", html_url: "u13", created_at: "2026-12-01T10:03:00Z" },
    { id: 14, user: { login: "app-reviewer", type: "Bot" }, body: "Typed bot without suffix", html_url: "u14", created_at: "2026-12-01T10:04:00Z" },
  ];

  // Bots only + ignoredAuthors still filters specific bots even when allowBotComments=true.
  const botsOnly = collectNewPrComments({
    prKey: "acme/app#7",
    prUpdatedAt: "2026-12-01T10:04:00Z",
    now: 2000,
    cursor: baseCursor,
    issueComments: { status: "ok", items: issueItems },
    reviewComments: { status: "not_modified" },
    reviews: { status: "not_modified" },
    ignoredAuthors: parseIgnoredAuthors("ci-noise[bot]"),
    allowUserComments: false,
    allowBotComments: true,
  });
  assert.ok(botsOnly !== null);
  assert.deepEqual(
    botsOnly.newComments.map((c) => `${c.author}:${c.isBot}`),
    ["review-bot[bot]:true", "app-reviewer:true"],
  );
  assert.equal(botsOnly.cursor.lastIssueCommentId, 14);

  const digest = formatPrCommentsDigest({
    taskId: "t_1",
    taskTitle: "Test",
    prNumber: 7,
    prUrl: "https://github.com/acme/app/pull/7",
    comments: botsOnly.newComments,
  });
  assert.match(digest, /@review-bot\[bot\] \(u12\):/);
  assert.match(digest, /@app-reviewer \(bot\) \(u14\):/);

  // Both enabled includes human + non-ignored bots.
  const both = collectNewPrComments({
    prKey: "acme/app#7",
    prUpdatedAt: "2026-12-01T10:04:00Z",
    now: 2000,
    cursor: baseCursor,
    issueComments: { status: "ok", items: issueItems },
    reviewComments: { status: "not_modified" },
    reviews: { status: "not_modified" },
    ignoredAuthors: parseIgnoredAuthors("ci-noise[bot], alice"),
    allowUserComments: true,
    allowBotComments: true,
  });
  assert.ok(both !== null);
  assert.deepEqual(
    both.newComments.map((c) => c.author),
    ["review-bot[bot]", "app-reviewer"],
  );
});
