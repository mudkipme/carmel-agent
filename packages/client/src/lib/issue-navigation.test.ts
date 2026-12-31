import assert from "node:assert/strict";
import { test } from "node:test";
import { issueLinkFromHome, issueListSearch, readIssueFilter } from "./issue-navigation.ts";

test("issue links carry only valid list context and safely encode the search", () => {
  const params = new URLSearchParams({
    filter: "attention",
    q: "tools & docs",
    unrelated: "secret",
  });
  assert.equal(issueListSearch(params), "?filter=attention&q=tools+%26+docs");
  assert.equal(readIssueFilter(new URLSearchParams("filter=invalid")), "queue");
  assert.equal(issueListSearch(new URLSearchParams("filter=invalid")), "");
});

test("a delegated task links back to the Home that opened it", () => {
  assert.equal(
    issueLinkFromHome("/agents/b/tasks/1?view=result#files", "/agents/a/home"),
    "/agents/b/tasks/1?view=result&from=home&fromAgent=a#files",
  );
  assert.equal(
    issueLinkFromHome("/agents/a/tasks/1", "/agents/a/home"),
    "/agents/a/tasks/1?from=home",
  );
  assert.equal(issueLinkFromHome("/agents/b/tasks/1", "/agents/a/sessions/2"), "/agents/b/tasks/1");
});
