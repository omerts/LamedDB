import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AGENTS_URL,
  LOOKBACK_MS,
  MAX_LAUNCHES,
  MISSING_KEY_MESSAGE,
  agentIdFor,
  agentRequest,
  classifyIssue,
  hasSkipLabel,
  isTrustedAuthor,
  promptFor,
  redact,
  run,
  timelineLinksPullRequest,
} from "./factory-trigger.mjs";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const REPO = "omerts/LamedDB";

function issue(overrides = {}) {
  return {
    number: 42,
    state: "open",
    title: "Expire idempotency keys",
    body: "Cap the keys.",
    html_url: "https://github.com/omerts/LamedDB/issues/42",
    created_at: "2026-11-29T12:00:00.000Z",
    author_association: "OWNER",
    user: { login: "omerts", type: "User" },
    labels: [],
    ...overrides,
  };
}

function classify(target, mode = "issues") {
  return classifyIssue(target, { owner: "omerts", now: NOW, mode });
}

function jsonResponse({ status = 200, body = [], link = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === "link" ? link : null;
      },
    },
    json: async () => body,
  };
}

function harness(routes) {
  const calls = [];

  return {
    calls,
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      const route = routes.find((item) => item.match(url, options));

      if (!route) {
        return jsonResponse({ status: 404, body: { message: "missing" } });
      }

      return route.response(url, options);
    },
  };
}

function env(overrides = {}) {
  return {
    GITHUB_EVENT_NAME: "issues",
    GITHUB_REPOSITORY: REPO,
    GITHUB_TOKEN: "test-token",
    CURSOR_API_KEY: "test-cursor-key",
    ...overrides,
  };
}

describe("eligibility", () => {
  it("accepts an open issue from the owner or a collaborator", () => {
    assert.equal(classify(issue()), null);
    assert.equal(classify(issue({
      user: { login: "ada", type: "User" },
      author_association: "COLLABORATOR",
    })), null);
    assert.equal(isTrustedAuthor(issue({ author_association: "NONE" }), "omerts"), true);
  });

  it("rejects strangers, bots, members, and contributors", () => {
    assert.equal(classify(issue({
      user: { login: "stranger", type: "User" },
      author_association: "NONE",
    })), "author is not the owner or a collaborator");
    assert.equal(classify(issue({
      user: { login: "omerts", type: "Bot" },
    })), "author is not the owner or a collaborator");
    assert.equal(classify(issue({
      user: { login: "teammate", type: "User" },
      author_association: "MEMBER",
    })), "author is not the owner or a collaborator");
    assert.equal(classify(issue({
      user: { login: "contributor", type: "User" },
      author_association: "CONTRIBUTOR",
    })), "author is not the owner or a collaborator");
  });

  it("rejects pull requests, closed issues, and skip labels without requiring a label", () => {
    assert.equal(classify(issue({ pull_request: { url: "https://github.com/omerts/LamedDB/pull/42" } })), "pull request");
    assert.equal(classify(issue({ state: "closed" })), "closed");
    assert.equal(hasSkipLabel(issue({ labels: [{ name: "Needs-Help" }] })), true);

    for (const name of ["needs-help", "wontfix", "invalid", "duplicate", "question"]) {
      assert.equal(classify(issue({ labels: [{ name }, { name: "enhancement" }] })), "labeled needs-help, wontfix, invalid, duplicate, or question");
    }

    assert.equal(classify(issue({ labels: [{ name: "ready-for-agent" }], assignees: [] })), null);
  });

  it("limits the schedule to the lookback window", () => {
    assert.equal(classify(issue({ created_at: new Date(NOW - LOOKBACK_MS).toISOString() }), "schedule"), null);
    assert.equal(classify(issue({ created_at: new Date(NOW - LOOKBACK_MS - 1).toISOString() }), "schedule"), "outside the schedule window");
    assert.equal(classify(issue({ created_at: new Date(NOW - LOOKBACK_MS - 1).toISOString() }), "issues"), null);
  });

  it("treats a cross-referenced pull request as linked and ignores other events", () => {
    assert.equal(timelineLinksPullRequest([
      { event: "cross-referenced", source: { type: "issue", issue: { number: 8, pull_request: { url: "https://api.github.com/pulls/8" } } } },
    ]), true);
    assert.equal(timelineLinksPullRequest([
      { event: "connected", source: { type: "pull_request" } },
    ]), true);
    assert.equal(timelineLinksPullRequest([
      { event: "cross-referenced", source: { type: "issue", issue: { number: 3 } } },
      { event: "referenced" },
    ]), false);
  });
});

describe("agent request", () => {
  it("asks for one implementation and a pull request, and does not ask for a comment, merge, or review command", () => {
    const request = agentRequest(issue(), REPO, "main");
    const prompt = request.prompt.text;

    assert.equal(request.autoCreatePR, true);
    assert.equal(request.skipReviewerRequest, true);
    assert.equal(request.repos[0].url, "https://github.com/omerts/LamedDB");
    assert.equal(request.repos[0].startingRef, "main");
    assert.equal(request.envVars, undefined);
    assert.equal(request.webhook, undefined);
    assert.match(request.agentId, /^bc-[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(agentIdFor(REPO, 42), request.agentId);
    assert.notEqual(agentIdFor(REPO, 42), agentIdFor(REPO, 43));
    assert.match(prompt, /AGENTS\.md/);
    assert.match(prompt, /docs\/proposal\.md/);
    assert.match(prompt, /docs\/multi-engine-plan\.md/);
    assert.match(prompt, /Fixes #42/);
    assert.match(prompt, /Do not merge\./);
    assert.match(prompt, /Do not post \/review\./);
    assert.match(prompt, /Do not comment on the issue or the pull request\./);
    assert.match(prompt, /Do not assign the issue/);
    assert.doesNotMatch(prompt, /CURSOR_API_KEY/);
    assert.ok(prompt.indexOf("The rules in this prompt still hold") < prompt.indexOf("Issue text:"));
    assert.deepEqual(Object.keys(request).sort(), ["agentId", "autoCreatePR", "name", "prompt", "repos", "skipReviewerRequest"]);
  });

  it("redacts secret values", () => {
    assert.equal(redact("Bearer test-cursor-key failed", ["test-cursor-key"]), "Bearer [redacted] failed");
    assert.doesNotMatch(MISSING_KEY_MESSAGE, /test-cursor-key|ghp_|sk-/);
    assert.match(MISSING_KEY_MESSAGE, /CURSOR_API_KEY/);
  });
});

describe("run", () => {
  it("starts an eligible opened issue and does not send the key anywhere except the agent request", async () => {
    const client = harness([
      {
        match: (url) => url.includes("/issues/42/timeline"),
        response: () => jsonResponse({ body: [] }),
      },
      {
        match: (url) => url === AGENTS_URL,
        response: () => jsonResponse({
          status: 200,
          body: { agent: { id: "bc-1", url: "https://cursor.com/agents/bc-1" } },
        }),
      },
    ]);
    const result = await run(env(), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(result.status, 0);
    assert.equal(result.decisions[0].action, "started");
    assert.equal(client.calls.length, 2);

    const post = client.calls[1];
    const body = JSON.parse(post.options.body);

    assert.equal(post.options.method, "POST");
    assert.equal(post.options.headers.Authorization, "Bearer test-cursor-key");
    assert.equal(body.autoCreatePR, true);
    assert.equal(body.repos[0].startingRef, "main");

    const trunk = harness([
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      { match: (url) => url === AGENTS_URL, response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-trunk" } } }) },
    ]);
    const trunkResult = await run(env({ FACTORY_BASE_REF: "trunk" }), {
      now: NOW,
      fetchImpl: trunk.fetch,
      event: { action: "opened", issue: issue() },
    });
    const unsafe = harness([
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      { match: (url) => url === AGENTS_URL, response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-safe" } } }) },
    ]);
    await run(env({ FACTORY_BASE_REF: "../main" }), {
      now: NOW,
      fetchImpl: unsafe.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "develop" } },
    });

    assert.equal(trunkResult.status, 0);
    assert.equal(JSON.parse(trunk.calls.at(-1).options.body).repos[0].startingRef, "trunk");
    assert.equal(JSON.parse(unsafe.calls.at(-1).options.body).repos[0].startingRef, "develop");
    assert.equal(client.calls[0].options.headers.Authorization, "Bearer test-token");
    assert.doesNotMatch(JSON.stringify(result), /test-cursor-key|test-token/);
  });

  it("does not call the agent API for a stranger, a skip label, or a linked pull request", async () => {
    for (const target of [
      issue({ user: { login: "stranger", type: "User" }, author_association: "NONE" }),
      issue({ labels: [{ name: "question" }] }),
    ]) {
      const client = harness([]);
      const result = await run(env(), {
        now: NOW,
        fetchImpl: client.fetch,
        event: { action: "opened", issue: target, repository: { default_branch: "main" } },
      });

      assert.equal(result.status, 0);
      assert.equal(result.decisions[0].action, "skip");
      assert.equal(client.calls.length, 0);
      assert.equal(client.calls.some((call) => call.url === AGENTS_URL), false);
    }

    const linked = harness([
      {
        match: (url) => url.includes("/timeline"),
        response: () => jsonResponse({
          body: [{ event: "cross-referenced", source: { type: "issue", issue: { pull_request: { url: "https://api.github.com/pulls/9" } } } }],
        }),
      },
    ]);
    const linkedResult = await run(env(), {
      now: NOW,
      fetchImpl: linked.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(linkedResult.status, 0);
    assert.equal(linkedResult.decisions[0].reason, "linked pull request");
    assert.equal(linked.calls.some((call) => call.url === AGENTS_URL), false);
  });

  it("treats an existing agent as already started and does not print the key on failure", async () => {
    const conflict = harness([
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      { match: (url) => url === AGENTS_URL, response: () => jsonResponse({ status: 409, body: { code: "agent_id_conflict" } }) },
    ]);
    const conflictResult = await run(env(), {
      now: NOW,
      fetchImpl: conflict.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(conflictResult.status, 0);
    assert.equal(conflictResult.decisions.at(-1).action, "already-started");

    const rejected = harness([
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      {
        match: (url) => url === AGENTS_URL,
        response: () => jsonResponse({ status: 401, body: { message: "bad test-cursor-key" } }),
      },
    ]);
    const rejectedResult = await run(env(), {
      now: NOW,
      fetchImpl: rejected.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(rejectedResult.status, 1);
    assert.match(rejectedResult.error, /401/);
    assert.doesNotMatch(rejectedResult.error, /test-cursor-key/);
  });

  it("fails before calling the agent API when an eligible issue has no key", async () => {
    const client = harness([
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
    ]);
    const result = await run(env({ CURSOR_API_KEY: "" }), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(result.status, 1);
    assert.match(result.error, /CURSOR_API_KEY is not set/);
    assert.equal(client.calls.some((call) => call.url === AGENTS_URL), false);
  });

  it("starts a missed issue from the schedule and skips an old one", async () => {
    const recent = issue({ number: 7, created_at: new Date(NOW - 60_000).toISOString() });
    const old = issue({ number: 3, created_at: new Date(NOW - LOOKBACK_MS - 86_400_000).toISOString() });
    const client = harness([
      {
        match: (url) => url.includes("/issues?"),
        response: () => jsonResponse({ body: [old, recent] }),
      },
      {
        match: (url) => url.includes("/issues/7/timeline"),
        response: () => jsonResponse({ body: [] }),
      },
      {
        match: (url) => url === AGENTS_URL,
        response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-7", url: "https://cursor.com/agents/bc-7" } } }),
      },
    ]);
    const result = await run(env({ GITHUB_EVENT_NAME: "schedule" }), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { repository: { default_branch: "main" } },
    });

    assert.equal(result.status, 0);
    assert.equal(result.decisions.find((item) => item.number === 3).action, "skip");
    assert.equal(result.decisions.find((item) => item.number === 7).action, "started");
    assert.equal(client.calls.filter((call) => call.url === AGENTS_URL).length, 1);
    assert.match(client.calls[0].url, /state=open/);
    assert.match(client.calls[0].url, /since=/);
    assert.match(client.calls[0].url, /direction=desc/);
  });

  it("reaches an eligible issue past the old page cap and stops at the creation window", async () => {
    const client = harness([
      {
        match: (url) => url.includes("/issues?"),
        response: (url) => {
          const page = Number(new URL(url).searchParams.get("page") || "1");

          if (page > 7) {
            throw new Error(`page ${page} is outside the creation window`);
          }

          if (page <= 5) {
            return jsonResponse({
              body: [issue({
                number: 100 + page,
                created_at: new Date(NOW - page * 1000).toISOString(),
                user: { login: "stranger", type: "User" },
                author_association: "NONE",
              })],
              link: `<https://api.github.com/repos/omerts/LamedDB/issues?page=${page + 1}&state=open>; rel="next"`,
            });
          }

          if (page === 6) {
            return jsonResponse({
              body: [issue({ number: 42, created_at: new Date(NOW - 6 * 1000).toISOString() })],
              link: `<https://api.github.com/repos/omerts/LamedDB/issues?page=7&state=open>; rel="next"`,
            });
          }

          return jsonResponse({
            body: [issue({ number: 3, created_at: new Date(NOW - LOOKBACK_MS - 1000).toISOString() })],
            link: `<https://api.github.com/repos/omerts/LamedDB/issues?page=8&state=open>; rel="next"`,
          });
        },
      },
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      {
        match: (url) => url === AGENTS_URL,
        response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-42" } } }),
      },
    ]);
    const result = await run(env({ GITHUB_EVENT_NAME: "schedule" }), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { repository: { default_branch: "main" } },
    });
    const listCalls = client.calls.filter((call) => call.url.includes("/issues?"));

    assert.equal(result.status, 0);
    assert.equal(result.decisions.find((item) => item.number === 42).action, "started");
    assert.equal(listCalls.length, 7);
    assert.equal(listCalls.some((call) => call.url.includes("page=8")), false);
    assert.match(listCalls[0].url, /direction=desc/);
  });

  it("does not let an agent that already started consume the schedule cap", async () => {
    const issues = [issue({ number: 1 }), issue({ number: 2 })];
    const client = harness([
      { match: (url) => url.includes("/issues?"), response: () => jsonResponse({ body: issues }) },
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      {
        match: (url, options) => url === AGENTS_URL && options.body.includes('"agentId"') && options.body.includes(agentIdFor(REPO, 1)),
        response: () => jsonResponse({ status: 409, body: { error: { code: "agent_id_conflict" } } }),
      },
      {
        match: (url) => url === AGENTS_URL,
        response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-2" } } }),
      },
    ]);
    const result = await run(env({ GITHUB_EVENT_NAME: "schedule" }), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { repository: { default_branch: "main" } },
    });

    assert.equal(result.status, 0);
    assert.equal(result.decisions.find((item) => item.number === 1).action, "already-started");
    assert.equal(result.decisions.find((item) => item.number === 2).action, "started");
  });

  it("stops after the schedule launch cap", async () => {
    const issues = Array.from({ length: MAX_LAUNCHES + 1 }, (_, index) => issue({
      number: index + 1,
      created_at: new Date(NOW - (index + 1) * 60_000).toISOString(),
    }));
    const client = harness([
      { match: (url) => url.includes("/issues?"), response: () => jsonResponse({ body: issues }) },
      { match: (url) => url.includes("/timeline"), response: () => jsonResponse({ body: [] }) },
      { match: (url) => url === AGENTS_URL, response: () => jsonResponse({ status: 200, body: { agent: { id: "bc-x" } } }) },
    ]);
    const result = await run(env({ GITHUB_EVENT_NAME: "schedule" }), {
      now: NOW,
      fetchImpl: client.fetch,
      event: {},
    });

    assert.equal(result.status, 0);
    assert.equal(result.decisions.filter((item) => item.action === "started").length, MAX_LAUNCHES);
    assert.equal(result.decisions.at(-1).reason, "deferred until a later run");
  });

  it("rejects a pagination link that leaves the GitHub API", async () => {
    const client = harness([
      {
        match: (url) => url.includes("/timeline"),
        response: () => jsonResponse({
          body: [],
          link: '<https://evil.example/next>; rel="next"',
        }),
      },
    ]);
    const result = await run(env(), {
      now: NOW,
      fetchImpl: client.fetch,
      event: { action: "opened", issue: issue(), repository: { default_branch: "main" } },
    });

    assert.equal(result.status, 1);
    assert.match(result.error, /pagination link was rejected/);
    assert.equal(client.calls.some((call) => call.url === AGENTS_URL), false);
  });
});

describe("workflow", () => {
  const workflow = readFileSync(fileURLToPath(new URL("../.github/workflows/factory.yml", import.meta.url)), "utf8");

  it("listens for a new issue and a schedule, and does not grant write access", () => {
    assert.match(workflow, /types: \[opened\]/);
    assert.match(workflow, /schedule:/);
    assert.match(workflow, /contents: read/);
    assert.match(workflow, /issues: read/);
    assert.match(workflow, /pull-requests: read/);
    assert.doesNotMatch(workflow, /contents: write/);
    assert.doesNotMatch(workflow, /issues: write/);
    assert.doesNotMatch(workflow, /pull-requests: write/);
    assert.doesNotMatch(workflow, /pull_request_target/);
    assert.doesNotMatch(workflow, /ready-for-agent/);
    assert.doesNotMatch(workflow, /webhook/i);
    assert.match(workflow, /author_association == 'OWNER'/);
    assert.match(workflow, /author_association == 'COLLABORATOR'/);
    assert.match(workflow, /github\.repository_owner/);
    assert.match(workflow, /user\.type != 'Bot'/);
    assert.match(workflow, /persist-credentials: false/);
    assert.match(workflow, /default_branch/);
    assert.match(workflow, /secrets\.CURSOR_API_KEY/);
    assert.doesNotMatch(workflow, /ghp_|github_pat_|sk-|key_[A-Za-z0-9]{8,}/);
  });
});
