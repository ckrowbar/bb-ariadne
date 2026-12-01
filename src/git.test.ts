import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchGitHubPr, githubToken, parseGitHubRemote, summarizeGitHubChecks } from "./git.ts";

function jsonResponse(body: unknown, init?: { status?: number; headers?: Record<string, string> }): Response {
  return new Response(JSON.stringify(body), {
    status: init?.status ?? 200,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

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

test("summarizeGitHubChecks combines CheckRuns and Commit StatusContexts accurately", () => {
  // CheckRun passed ("label") + Commit StatusContext pending ("DDCI Status") => pending (NOT passing).
  assert.deepEqual(
    summarizeGitHubChecks(
      [{ name: "label", status: "completed", conclusion: "success" }],
      [
        { context: "dd-gitlab/dynamic-build-create", state: "success" },
        { context: "DDCI Status", state: "pending" },
      ],
    ),
    { checksState: "pending", passedCount: 2, failedCount: 0, pendingCount: 1 },
  );

  // EXPECTED status context (including uppercase GraphQL casing) stays pending, never passed.
  assert.deepEqual(
    summarizeGitHubChecks(
      [{ name: "label", status: "COMPLETED", conclusion: "SUCCESS" }],
      [{ context: "DDCI Status", state: "EXPECTED" }],
    ),
    { checksState: "pending", passedCount: 1, failedCount: 0, pendingCount: 1 },
  );

  // CheckRun passed + Commit StatusContext failure => failing.
  assert.deepEqual(
    summarizeGitHubChecks(
      [{ name: "label", status: "completed", conclusion: "success" }],
      [
        { context: "dd-gitlab/dynamic-build-create", state: "success" },
        { context: "DDCI Status", state: "failure" },
      ],
    ),
    { checksState: "failing", passedCount: 2, failedCount: 1, pendingCount: 0 },
  );

  // CheckRun passed + Commit StatusContext error => failing.
  assert.deepEqual(
    summarizeGitHubChecks(
      [{ name: "label", status: "completed", conclusion: "success" }],
      [{ context: "DDCI Status", state: "ERROR" }],
    ),
    { checksState: "failing", passedCount: 1, failedCount: 1, pendingCount: 0 },
  );

  // CheckRun passed + all Commit StatusContexts succeeded => passing with accurate total count.
  assert.deepEqual(
    summarizeGitHubChecks(
      [
        { name: "label", status: "completed", conclusion: "success" },
        { name: "PR Gates", status: "completed", conclusion: "neutral" },
      ],
      [
        { context: "dd-gitlab/dynamic-build-create", state: "success" },
        { context: "DDCI Status", state: "success" },
      ],
    ),
    { checksState: "passing", passedCount: 4, failedCount: 0, pendingCount: 0 },
  );

  // Only CheckRuns (existing behavior preserved).
  assert.deepEqual(
    summarizeGitHubChecks(
      [
        { name: "test", status: "completed", conclusion: "success" },
        { name: "optional", status: "completed", conclusion: "skipped" },
      ],
      [],
    ),
    { checksState: "passing", passedCount: 2, failedCount: 0, pendingCount: 0 },
  );
  assert.deepEqual(
    summarizeGitHubChecks(
      [
        { name: "test", status: "completed", conclusion: "success" },
        { name: "build", status: "in_progress", conclusion: null },
      ],
      [],
    ),
    { checksState: "pending", passedCount: 1, failedCount: 0, pendingCount: 1 },
  );
  assert.deepEqual(
    summarizeGitHubChecks(
      [{ name: "test", status: "completed", conclusion: "timed_out" }],
      [],
    ),
    { checksState: "failing", passedCount: 0, failedCount: 1, pendingCount: 0 },
  );

  // Only Commit StatusContexts (pending, failed, passed).
  assert.deepEqual(
    summarizeGitHubChecks([], [{ context: "DDCI Status", state: "pending" }]),
    { checksState: "pending", passedCount: 0, failedCount: 0, pendingCount: 1 },
  );
  assert.deepEqual(
    summarizeGitHubChecks([], [{ context: "DDCI Status", state: "failure" }]),
    { checksState: "failing", passedCount: 0, failedCount: 1, pendingCount: 0 },
  );
  assert.deepEqual(
    summarizeGitHubChecks(
      [],
      [
        { context: "dd-gitlab/dynamic-build-create", state: "success" },
        { context: "DDCI Status", state: "success" },
      ],
    ),
    { checksState: "passing", passedCount: 2, failedCount: 0, pendingCount: 0 },
  );

  // Empty checks + empty statuses => no_checks (never passing).
  assert.deepEqual(summarizeGitHubChecks([], []), {
    checksState: "no_checks",
    passedCount: 0,
    failedCount: 0,
    pendingCount: 0,
  });

  // Unknown commit status state is treated as pending rather than passed.
  assert.deepEqual(summarizeGitHubChecks([], [{ context: "custom", state: "mystery" }]), {
    checksState: "pending",
    passedCount: 0,
    failedCount: 0,
    pendingCount: 1,
  });
});

test("summarizeGitHubChecks deduplicates Commit StatusContexts by context name and handles incomplete fetches safely", () => {
  // Reverse-chronological timestamps: newer "success" beats older "pending".
  assert.deepEqual(
    summarizeGitHubChecks(
      [],
      [
        { context: "DDCI Status", state: "success", updated_at: "2026-12-01T10:05:00Z" },
        { context: "DDCI Status", state: "pending", updated_at: "2026-12-01T10:00:00Z" },
      ],
    ),
    { checksState: "passing", passedCount: 1, failedCount: 0, pendingCount: 0 },
  );

  // Chronological timestamps: newer "failure" beats older "success".
  assert.deepEqual(
    summarizeGitHubChecks(
      [],
      [
        { context: "DDCI Status", state: "success", updated_at: "2026-12-01T10:00:00Z" },
        { context: "DDCI Status", state: "failure", updated_at: "2026-12-01T10:05:00Z" },
      ],
    ),
    { checksState: "failing", passedCount: 0, failedCount: 1, pendingCount: 0 },
  );

  // Numeric id tiebreaker when timestamps are absent.
  assert.deepEqual(
    summarizeGitHubChecks(
      [],
      [
        { id: 20, context: "DDCI Status", state: "success" },
        { id: 10, context: "DDCI Status", state: "pending" },
      ],
    ),
    { checksState: "passing", passedCount: 1, failedCount: 0, pendingCount: 0 },
  );

  // Unnamed statuses are not collapsed into one key.
  assert.deepEqual(
    summarizeGitHubChecks([], [{ state: "pending" }, { state: "success" }]),
    { checksState: "pending", passedCount: 1, failedCount: 0, pendingCount: 1 },
  );

  // Incomplete fetches never claim passing or no_checks, but still surface failing/pending.
  assert.deepEqual(
    summarizeGitHubChecks([{ name: "label", status: "completed", conclusion: "success" }], [], { complete: false }),
    { checksState: "unknown", passedCount: 1, failedCount: 0, pendingCount: 0 },
  );
  assert.deepEqual(summarizeGitHubChecks([], [], { complete: false }), {
    checksState: "unknown",
    passedCount: 0,
    failedCount: 0,
    pendingCount: 0,
  });
  assert.deepEqual(
    summarizeGitHubChecks([{ name: "test", status: "completed", conclusion: "failure" }], [], { complete: false }),
    { checksState: "failing", passedCount: 0, failedCount: 1, pendingCount: 0 },
  );
});

test("fetchGitHubPr queries both check-runs and combined commit status, paginates, and handles partial errors", async () => {
  const sha = "da69c04058ee8e30d346d239addf6bb8d97927c9";
  const ref = { owner: "ddoghq", repo: "dd-source", number: 189159 };

  // 1. Exact dd-source PR #189159 scenario: CheckRun "label" passed, DDCI Status still pending.
  const requestedUrls: string[] = [];
  const pendingPr = await fetchGitHubPr(ref, "", {
    token: "tok",
    fetchImpl: async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/pulls/189159")) {
        return jsonResponse({
          number: 189159,
          html_url: "https://github.com/ddoghq/dd-source/pull/189159",
          state: "open",
          merged: false,
          head: { sha },
        });
      }
      if (url.includes(`/commits/${sha}/check-runs`)) {
        return jsonResponse({
          total_count: 1,
          check_runs: [{ id: 1, name: "label", status: "completed", conclusion: "success" }],
        });
      }
      if (url.includes(`/commits/${sha}/status`)) {
        return jsonResponse({
          state: "pending",
          total_count: 2,
          statuses: [
            { id: 10, context: "dd-gitlab/dynamic-build-create", state: "success" },
            { id: 11, context: "DDCI Status", state: "pending" },
          ],
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    },
  });
  assert.equal(requestedUrls.some((u) => u.includes(`/commits/${sha}/check-runs`)), true);
  assert.equal(requestedUrls.some((u) => u.includes(`/commits/${sha}/status`)), true);
  assert.deepEqual(pendingPr, {
    number: 189159,
    url: "https://github.com/ddoghq/dd-source/pull/189159",
    state: "open",
    checksState: "pending",
    passedCount: 2,
    failedCount: 0,
    pendingCount: 1,
  });

  // 2. Repo with only CheckRuns: GitHub returns top-level status.state="pending" with statuses=[].
  const onlyCheckRuns = await fetchGitHubPr(ref, "", {
    token: "tok",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/189159")) {
        return jsonResponse({ number: 189159, html_url: "https://github.com/ddoghq/dd-source/pull/189159", state: "open", merged: false, head: { sha } });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ total_count: 1, check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] });
      }
      return jsonResponse({ state: "pending", total_count: 0, statuses: [] });
    },
  });
  assert.equal(onlyCheckRuns.checksState, "passing");
  assert.equal(onlyCheckRuns.passedCount, 1);
  assert.equal(onlyCheckRuns.pendingCount, 0);

  // 3. /status returns HTTP 500 while /check-runs passed => "unknown" (must NOT falsely pass!).
  const partialFailure = await fetchGitHubPr(ref, "", {
    token: "tok",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/189159")) {
        return jsonResponse({ number: 189159, html_url: "https://github.com/ddoghq/dd-source/pull/189159", state: "open", merged: false, head: { sha } });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ total_count: 1, check_runs: [{ name: "label", status: "completed", conclusion: "success" }] });
      }
      return jsonResponse({ message: "server error" }, { status: 500 });
    },
  });
  assert.equal(partialFailure.checksState, "unknown");
  assert.equal(partialFailure.passedCount, 1);

  // 4. Pagination via Link header follows page 2 of /status and catches a pending status there.
  const page2Url = `https://api.github.com/repos/ddoghq/dd-source/commits/${sha}/status?per_page=100&page=2`;
  const paginated = await fetchGitHubPr(ref, "", {
    token: "tok",
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/189159")) {
        return jsonResponse({ number: 189159, html_url: "https://github.com/ddoghq/dd-source/pull/189159", state: "open", merged: false, head: { sha } });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ total_count: 1, check_runs: [{ name: "label", status: "completed", conclusion: "success" }] });
      }
      if (url === page2Url) {
        return jsonResponse({ state: "pending", total_count: 2, statuses: [{ context: "DDCI Status", state: "pending" }] });
      }
      return jsonResponse(
        { state: "pending", total_count: 2, statuses: [{ context: "dd-gitlab/dynamic-build-create", state: "success" }] },
        { headers: { link: `<${page2Url}>; rel="next", <${page2Url}>; rel="last"` } },
      );
    },
  });
  assert.deepEqual(
    {
      checksState: paginated.checksState,
      passedCount: paginated.passedCount,
      failedCount: paginated.failedCount,
      pendingCount: paginated.pendingCount,
    },
    { checksState: "pending", passedCount: 2, failedCount: 0, pendingCount: 1 },
  );

  // 5. Untrusted Link header origin is never followed and marks rollup incomplete ("unknown").
  const untrustedCalls: string[] = [];
  const untrustedLink = await fetchGitHubPr(ref, "", {
    token: "tok",
    fetchImpl: async (input) => {
      const url = String(input);
      untrustedCalls.push(url);
      if (url.endsWith("/pulls/189159")) {
        return jsonResponse({ number: 189159, html_url: "https://github.com/ddoghq/dd-source/pull/189159", state: "open", merged: false, head: { sha } });
      }
      if (url.includes("/check-runs")) {
        return jsonResponse({ total_count: 1, check_runs: [{ name: "label", status: "completed", conclusion: "success" }] });
      }
      return jsonResponse(
        { state: "success", total_count: 1, statuses: [{ context: "DDCI Status", state: "success" }] },
        { headers: { link: '<https://evil.example/steal>; rel="next"' } },
      );
    },
  });
  assert.equal(untrustedCalls.some((u) => u.includes("evil.example")), false);
  assert.equal(untrustedLink.checksState, "unknown");
});
