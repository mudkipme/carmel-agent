import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { GitStatus, GitFileDiff } from "@carmel-agent/shared";

type Fixture = {
  url: string;
  agentId: string;
  secondAgentId: string;
  proposalIssueId: string;
  homeIssueId: string;
  homeReviewIssueId: string;
  reviewIssueId: string;
  subtaskId: number;
  subtaskSessionId: string;
  backlogIssueId: string;
  previousSessionId: string;
  pendingSessionId: string;
  taskSessionId: string;
  taskName: string;
  chatSessionId: string;
  generativeUiSessionId: string;
  chartSessionId: string;
  collaborationSessionId: string;
  questionSessionId: string;
  multipleQuestionSessionId: string;
  secretSessionId: string;
  declineSessionId: string;
  receiptSessionId: string;
};
const binary = process.env.AGENT_BROWSER_BIN ?? "agent-browser";
const session = `carmel-regression-${randomUUID()}`;
let server: ChildProcess | undefined;
let fixture: Fixture;

/** No shell interpolation, shared browser session, or production server bootstrap. */
function browser<T = Record<string, unknown>>(...args: string[]): T {
  let output: string;
  try {
    output = execFileSync(binary, ["--session", session, "--json", ...args], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 2_000_000,
    });
  } catch (error) {
    execFileSync(binary, ["--session", session, "doctor", "--offline", "--quick"], {
      stdio: "ignore",
      timeout: 30_000,
    });
    for (const diagnostic of [
      ["get", "url"],
      ["snapshot", "-i"],
    ]) {
      try {
        process.stderr.write(
          execFileSync(binary, ["--session", session, ...diagnostic], {
            encoding: "utf8",
            timeout: 10_000,
          }),
        );
      } catch {
        // Diagnostics must not hide the original browser failure.
      }
    }
    throw error;
  }
  const response = JSON.parse(output) as {
    success: boolean;
    data: T;
    error?: string;
  };
  assert.equal(response.success, true, response.error);
  return response.data;
}
function waitForClickTarget(selector: string, name?: string, exact = true) {
  const waitId = randomUUID();
  browser(
    "wait",
    "--fn",
    `(() => {
      // agent-browser requires a boolean predicate; async predicates do not poll.
      if (window.carmelClickWait?.id !== ${JSON.stringify(waitId)}) {
        window.carmelClickWait = { id: ${JSON.stringify(waitId)}, bounds: new WeakMap() };
      }
      return Array.from(document.querySelectorAll(${JSON.stringify(selector)})).some(element => {
        const label = element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent.trim();
        if (!element.getClientRects().length || element.closest("[inert]") || element.matches(":disabled")) return false;
        if (!(${name === undefined ? "true" : exact ? `label === ${JSON.stringify(name)}` : `label.includes(${JSON.stringify(name)})`})) return false;
        // Avoid moving a visible option. Scrolling a Radix Select can reposition
        // its popup, so require the same bounds on consecutive polling checks.
        element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        const rect = element.getBoundingClientRect();
        const previous = window.carmelClickWait.bounds.get(element);
        window.carmelClickWait.bounds.set(element, rect);
        if (!previous || ["x", "y", "width", "height"].some(key => rect[key] !== previous[key])) return false;
        for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.getAnimations().some(animation => animation.pending || animation.playState === "running")) return false;
        }
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return hit !== null && element.contains(hit);
      });
    })()`,
  );
}
function clickSelector(selector: string) {
  waitForClickTarget(selector);
  browser("click", selector);
}
function click(role: string, name: string, exact = true) {
  const selector = role === "button" ? "button" : role === "link" ? "a" : `[role="${role}"]`;
  waitForClickTarget(selector, name, exact);
  browser("find", "role", role, "click", "--name", name, ...(exact ? ["--exact"] : []));
}
function open(path: string) {
  browser("open", `${fixture.url}${path}`);
  browser("wait", 'button[title="Settings"]');
}
function agentPath(tail: string) {
  return `/agents/${fixture.agentId}/${tail}`;
}
function value(selector: string) {
  browser("wait", selector);
  return browser<{ value: string }>("get", "value", selector).value;
}
function waitForValue(selector: string, expected: string) {
  browser(
    "wait",
    "--fn",
    `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(expected)}`,
  );
}
function replaceText(selector: string, text: string) {
  browser("focus", selector);
  browser("press", "Control+a");
  browser("keyboard", "type", text);
  waitForValue(selector, text);
}
function evaluate<T>(script: string) {
  return browser<{ result: T }>("eval", script).result;
}
function snapshot() {
  return browser<{ snapshot: string }>("snapshot", "-i").snapshot;
}

before(
  async () => {
    server = spawn(process.execPath, ["--import", "tsx", "scripts/browser-preview.ts"], {
      cwd: fileURLToPath(new URL("../../server/", import.meta.url)),
      stdio: ["ignore", "pipe", "pipe"],
    });
    fixture = await new Promise<Fixture>((resolve, reject) => {
      let output = "";
      let errors = "";
      const timeout = setTimeout(
        () => reject(new Error(`Preview startup timed out: ${errors}`)),
        40_000,
      );
      server!.stderr!.on("data", (chunk) => {
        errors += String(chunk);
      });
      server!.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      server!.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`Preview exited (${code}): ${errors}`));
      });
      server!.stdout!.on("data", (chunk) => {
        output += String(chunk);
        const line = output.split("\n").find((value) => value.startsWith('{"url":'));
        if (line) {
          clearTimeout(timeout);
          resolve(JSON.parse(line));
        }
      });
    });
    // Device emulation sets the user agent but does not enable a coarse pointer.
    browser("--args", "--blink-settings=primaryPointerType=2", "open", fixture.url);
    browser("wait", "--text", "Username");
    browser("find", "label", "Username", "fill", "browser-test");
    browser("find", "label", "Password", "fill", "browser-test-password");
    click("button", "Sign in");
    browser("wait", "--url", "**/agents/**");
  },
  { timeout: 60_000 },
);

after(async () => {
  try {
    browser("close");
  } finally {
    if (server && server.exitCode === null) {
      const stopped = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
      server.kill("SIGTERM");
      await stopped;
    }
  }
});

test(
  "Home memory can be pinned, edited, retained across context reset, and forgotten",
  { timeout: 120000 },
  () => {
    const path = `/agents/${fixture.secondAgentId}/home`;
    for (const width of [1280, 390]) {
      browser("set", "viewport", String(width), "900");
      open(path);
      click("button", "Memory");
      browser("wait", "--text", "Home memory");
      browser("wait", '[aria-label="Memory mode"]');
      assert.equal(
        evaluate(
          'document.querySelector(\'[aria-label="Memory mode"] [data-state="on"]\')?.textContent',
        ),
        "Learn from Home",
      );
      if (width === 1280) {
        click("button", "Delete source messages");
        browser("wait", '[role="alertdialog"]');
        assert.match(
          evaluate<string>("document.querySelector('[role=alertdialog]').textContent"),
          /Thursday updates it is/,
        );
        click("button", "Cancel");
        browser("wait", "--text", "Prefers Thursday updates.");
        browser("set", "viewport", "390", "760");
        open(path);
        click("button", "Memory");
        click("button", "Delete source messages");
        browser("wait", '[role="alertdialog"]');
        assert.ok(
          evaluate("document.querySelector('[role=alertdialog]').scrollWidth <= innerWidth"),
        );
        click("button", "Delete permanently");
        browser("wait", "--text", "No memories");
        click("button", "Close");
        browser("wait", "--fn", "!document.body.innerText.includes('Thursday updates it is.')");
        browser("set", "viewport", String(width), "900");
        open(path);
        click("button", "Memory");
      }
      clickSelector('#home-memory-cross-session[data-state="unchecked"]');
      browser("wait", '#home-memory-cross-session[data-state="checked"]');
      click("button", "Add");
      browser("fill", "#home-memory-title", "Carmel UI preference");
      browser("fill", "#home-memory-content", "Prefer minimal UI labels for Carmel.");
      browser("fill", "#home-memory-scope", "Carmel UI");
      browser("fill", "#home-memory-aliases", "layout, labels");
      click("button", "Save memory");
      browser("wait", "--text", "Prefer minimal UI labels for Carmel.");
      browser("wait", '[aria-label="Topics"]');
      click("combobox", "Search mode");
      click("option", "Semantic");
      browser("fill", '[aria-label="Search memory"]', "Carmel");
      browser("wait", "--text", "Embeddings are not ready; using keyword search.");
      browser("wait", "--text", "Prefer minimal UI labels for Carmel.");
      browser("fill", '[aria-label="Search memory"]', "");
      click("combobox", "Search mode");
      click("option", "Fast");
      clickSelector("details > summary");
      clickSelector("#memory-indexing");
      browser("wait", '#memory-indexing[data-state="checked"]');
      click("button", "Use as core");
      browser("wait", '[aria-label="Default context"]');
      browser("wait", "--text", "/ 200 lines");
      assert.match(
        evaluate<string>(`document.querySelector('[aria-label="Default context"]').textContent`),
        /Prefer minimal UI labels/,
      );
      click("button", "Move to topics");
      browser("wait", '[aria-label="Topics"]');
      click("button", "Use as core");
      browser("wait", '[aria-label="Default context"]');
      click("button", "Pin");
      browser(
        "wait",
        "--fn",
        'Array.from(document.querySelectorAll("button")).some(button => button.textContent.trim() === "Unpin")',
      );
      assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
      click("button", "Close");
      click("button", "New context");
      click("button", "Memory");
      browser("wait", "--text", "Prefer minimal UI labels for Carmel.");
      assert.equal(
        evaluate('document.querySelector("#memory-indexing").getAttribute("data-state")'),
        "checked",
      );
      clickSelector('#home-memory-cross-session[data-state="checked"]');
      browser("wait", '#home-memory-cross-session[data-state="unchecked"]');
      click("button", "Edit");
      clickSelector('#home-memory-about-user[data-state="unchecked"]');
      assert.equal(value("#home-memory-title"), "Carmel UI preference");
      assert.equal(value("#home-memory-scope"), "Carmel UI");
      assert.equal(value("#home-memory-aliases"), "layout, labels");
      browser("fill", "#home-memory-content", "Prefer descriptive UI labels for Carmel.");
      click("button", "Save memory");
      browser("wait", "--text", "Prefer descriptive UI labels for Carmel.");
      browser("wait", "--text", "Shared");
      click("button", "History");
      browser("wait", '[aria-label="Memory history"]');
      assert.match(
        evaluate<string>("document.querySelector('[aria-label=\"Memory history\"]').textContent"),
        /Prefer minimal UI labels for Carmel/,
      );
      click("button", "Forget");
      browser("wait", "--text", "No memories");
      click("button", "Add");
      browser("fill", "#home-memory-content", "A temporary saved note for Carmel.");
      click("button", "Save memory");
      browser("wait", "--text", "A temporary saved note for Carmel.");
      click("button", "Delete note");
      browser("wait", "--text", "No memories");
      clickSelector("details > summary");
      clickSelector("#memory-indexing");
      browser("wait", '#memory-indexing[data-state="unchecked"]');
      assert.equal(
        evaluate("document.querySelector('[aria-label=\"Memory history\"]') === null"),
        true,
      );
      click("button", "Close");
    }
    browser("set", "viewport", "1280", "900");
  },
);

test("global search keeps the matched keyword visible in multiline excerpts", () => {
  for (const width of [1280, 390]) {
    browser("set", "viewport", String(width), "900");
    open(agentPath("sessions"));
    evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).includes('/api/sessions/search?')) {
          return Promise.resolve(Response.json([{
            sessionId: '${fixture.chatSessionId}',
            agentId: '${fixture.agentId}',
            title: 'Search preview',
            entryId: 'preview-entry',
            excerpt: ('Context' + String.fromCharCode(10)).repeat(10) + 'The SEARCHNEEDLE is here.',
            link: '${agentPath(`sessions/${fixture.chatSessionId}`)}?entry=preview-entry',
          }]));
        }
        return originalFetch(input, init);
      };
    })()`);
    if (width < 1024) click("button", "Show sidebar");
    click("button", "Search");
    browser("fill", '[aria-label="Search titles and messages"]', "searchneedle");
    browser("wait", '[role="dialog"] mark');
    assert.equal(
      evaluate(`(() => {
      const match = document.querySelector('[role="dialog"] mark');
      const bounds = match.getBoundingClientRect();
      const row = match.closest('[data-slot="command-item"]').getBoundingClientRect();
      const dialog = match.closest('[role="dialog"]').getBoundingClientRect();
      return match.textContent === 'SEARCHNEEDLE' && bounds.top >= row.top && bounds.bottom <= row.bottom && bounds.left >= dialog.left && bounds.right <= dialog.right;
    })()`),
      true,
    );
    browser("press", "Escape");
    click("button", "Collapse sidebar");
    click("button", "Search");
    browser("wait", '[aria-label="Search titles and messages"]');
    browser("press", "Escape");
    if (width >= 1024) click("button", "Show sidebar");
  }
  browser("set", "viewport", "1280", "900");
});

test("Home and the Sessions page preserve separate drafts without starting a run", () => {
  browser("set", "viewport", "1280", "900");
  open("/");
  browser("wait", "--url", `**/agents/${fixture.agentId}/home`);
  assert.equal(evaluate(`document.querySelector('[aria-label="Navigation view"]')`), null);
  open(agentPath(`sessions/${fixture.chatSessionId}`));
  browser("wait", 'textarea[aria-label="Message"]');
  browser("fill", 'textarea[aria-label="Message"]', "Independent session draft");
  click("link", "Home");
  browser("wait", "--url", `**/agents/${fixture.agentId}/home`);
  browser("wait", "--text", "Browser test agent · Home");
  waitForValue('textarea[aria-label="Message"]', "");
  browser("fill", 'textarea[aria-label="Message"]', "Home draft");
  evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (String(input).endsWith('/api/sessions/${fixture.chatSessionId}/connection')) {
        window.fetch = originalFetch;
        await new Promise(resolve => { window.releaseSessionResponse = resolve; });
      }
      return response;
    };
  })()`);
  click("link", "All sessions", false);
  browser("wait", 'input[aria-label="Search sessions"]');
  click("button", "Open session Make the deployment guide easier to follow");
  browser("wait", "--url", `**/sessions/${fixture.chatSessionId}`);
  browser("wait", "--fn", 'typeof window.releaseSessionResponse === "function"');
  assert.equal(evaluate("document.querySelector('textarea[aria-label=\"Message\"]')"), null);
  evaluate("window.releaseSessionResponse()");
  waitForValue('textarea[aria-label="Message"]', "Independent session draft");
  click("link", "Home");
  browser("wait", "--text", "Browser test agent · Home");
  waitForValue('textarea[aria-label="Message"]', "Home draft");
  browser("reload");
  browser("wait", "--text", "Browser test agent · Home");
  waitForValue('textarea[aria-label="Message"]', "Home draft");
  for (const width of [1280, 390]) {
    browser("set", "viewport", String(width), "900");
    assert.equal(
      evaluate(`(() => {
      const welcome = document.querySelector('[data-slot="empty"]');
      const composer = document.querySelector('.chat-composer');
      const bounds = composer.getBoundingClientRect();
      return welcome && welcome.getBoundingClientRect().bottom <= bounds.top && bounds.bottom < innerHeight - 48 && bounds.left >= 0 && bounds.right <= innerWidth && !Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'New context') && document.documentElement.scrollWidth <= innerWidth;
    })()`),
      true,
      "Empty Home should center its welcome and composer without a reset action",
    );
    assert.equal(value('textarea[aria-label="Message"]'), "Home draft");
  }
  browser("set", "viewport", "1280", "900");
  assert.equal(evaluate('document.querySelector("nav[aria-label=Agents]") !== null'), true);
  assert.equal(
    evaluate(
      'Array.from(document.querySelectorAll("button")).some(button => button.textContent.trim() === "Stop Home")',
    ),
    false,
  );
  browser("fill", 'textarea[aria-label="Message"]', "");
  click("link", "All sessions", false);
  browser("wait", 'input[aria-label="Search sessions"]');
  click("button", "Open session Make the deployment guide easier to follow");
  browser("wait", "--url", `**/sessions/${fixture.chatSessionId}`);
  waitForValue('textarea[aria-label="Message"]', "Independent session draft");
  browser("fill", 'textarea[aria-label="Message"]', "");
});

test("Sessions manages conversations with search and filters, and agent navigation works on desktop and mobile", () => {
  for (const width of [1280, 390]) {
    browser("set", "viewport", String(width), "900");
    open(agentPath("sessions"));
    browser("wait", 'input[aria-label="Search sessions"]');
    const list = () =>
      evaluate<string>('document.querySelector("#workspace-conversation").textContent');
    assert.match(list(), /Make the deployment guide easier to follow/);
    assert.doesNotMatch(
      list(),
      /Previous issue conversation|Review the deployment guide|Open session Home/,
    );
    click("button", "Open session Make the deployment guide easier to follow");
    browser("wait", 'textarea[aria-label="Message"]');
    click(width >= 1024 ? "link" : "button", "New session");
    browser("wait", "--url", `**/agents/${fixture.agentId}/sessions/new`);
    browser("wait", "--text", "New session with Browser test agent");
    evaluate(`(() => {
      const originalFetch = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith('/run')) {
          window.sessionsPageSubmission = JSON.parse(init.body);
          window.fetch = originalFetch;
          return Promise.resolve(Response.json({ error: 'Session composer test rejection' }, { status: 400 }));
        }
        return originalFetch(input, init);
      };
    })()`);
    const prompt = `Start from Sessions at ${width}`;
    browser("fill", 'textarea[aria-label="Message"]', prompt);
    click("button", "Send");
    browser(
      "wait",
      "--fn",
      `location.pathname.startsWith('/agents/${fixture.agentId}/sessions/') && !location.pathname.endsWith('/new') && Boolean(window.sessionsPageSubmission)`,
    );
    assert.equal(evaluate("window.sessionsPageSubmission.promptInput.text"), prompt);
    waitForValue('textarea[aria-label="Message"]', prompt);
    click(width >= 1024 ? "link" : "button", "New session");
    browser("wait", "--url", `**/agents/${fixture.agentId}/sessions/new`);
    waitForValue('textarea[aria-label="Message"]', "");
    if (width < 1024) click("button", "Show sidebar");
    clickSelector(`nav[aria-label="Agents"] a[href="/agents/${fixture.secondAgentId}/home"]`);
    browser("wait", "--url", `**/agents/${fixture.secondAgentId}/home`);
    if (width < 1024) click("button", "Show sidebar");
    click("link", "All sessions", false);
    browser("wait", "--text", "No sessions yet");
    browser("reload");
    browser("wait", "--text", "No sessions yet");
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    const audit = browser<{ violations: { id: string }[] }>("a11y", "--tags", "wcag2a,wcag2aa");
    assert.deepEqual(audit.violations, []);
  }
  browser("set", "viewport", "1280", "900");
});

test("questions, credentials, and browser help share a request area beside the composer", () => {
  browser("set", "viewport", "1280", "900");
  open(agentPath(`sessions/${fixture.questionSessionId}`));
  browser("wait", '[data-agent-request-area] [data-agent-request-kind="question"]');
  browser("wait", '[data-agent-request-area] [data-agent-request-kind="browser"]');
  browser("wait", "--fn", 'document.querySelector("[data-chat-history]").scrollTop > 0');
  assert.equal(
    evaluate(`(() => {
    const host = document.querySelector('.agent-chat-host');
    const area = host.querySelector('[data-agent-request-area]');
    return area.contains(host.querySelector('[data-agent-request-kind="question"]')) && area.contains(host.querySelector('[data-agent-request-kind="browser"]')) && !host.querySelector('[data-chat-history]').contains(area);
  })()`),
    true,
  );
  const position = () =>
    evaluate<{ top: number; bottom: number }>(`(() => {
    const rect = document.querySelector('.agent-chat-host [data-agent-request-area]').getBoundingClientRect();
    return {top:rect.top,bottom:rect.bottom};
  })()`);
  const before = position();
  evaluate(`document.querySelector('[data-chat-history]').scrollTop = 0`);
  assert.deepEqual(position(), before, "requests stay visible while earlier messages are read");
  for (const width of [390, 1280]) {
    browser("set", "viewport", String(width), "900");
    open(agentPath(`sessions/${fixture.secretSessionId}`));
    browser("wait", '[data-agent-request-area] textarea[id$="-secret"]');
    assert.equal(
      evaluate(`(() => {
      const host = document.querySelector('.agent-chat-host').getBoundingClientRect();
      const area = document.querySelector('.agent-chat-host [data-agent-request-area]').getBoundingClientRect();
      return area.top >= host.top + host.height * 0.4 && area.bottom <= host.bottom + 1 && area.height <= host.height * 0.56;
    })()`),
      true,
      `request area stays near the composer at ${width}px`,
    );
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  }
  browser("fill", 'textarea[id$="-secret"]', "unsent-private-request-draft");
  clickSelector('[data-agent-request-kind="browser"] button');
  browser("wait", '[aria-label="Agent browser"] [data-agent-request-area]');
  clickSelector('header button[aria-label="Close browser"]');
  browser("wait", '[data-agent-request-area] textarea[id$="-secret"]');
  assert.equal(
    evaluate("document.querySelector('textarea[id$=\"-secret\"]').value"),
    "unsent-private-request-draft",
    "opening browser assistance preserves an unsent credential in component memory",
  );
  browser("fill", 'textarea[id$="-secret"]', "");
});

test(
  "question cards preserve requests across reloads and accept choices with text",
  { timeout: 60_000 },
  () => {
    browser("set", "viewport", "1280", "900");
    open(agentPath(`sessions/${fixture.questionSessionId}`));
    browser("wait", '[aria-label="Question from agent"]');
    assert.equal(
      evaluate(`document.querySelector('textarea[aria-label="Message"]').getClientRects().length`),
      0,
    );
    open(agentPath(`sessions/${fixture.questionSessionId}`));
    browser("wait", '[aria-label="Question from agent"]');
    clickSelector('button[aria-label="Main"]');
    browser("find", "label", "Your answer", "fill", "Use the stable branch.");
    click("button", "Submit answer");
    browser("wait", "--text", "Resume agent");
    open(agentPath(`sessions/${fixture.questionSessionId}`));
    browser("wait", "--text", "Use the stable branch.");
    assert.match(
      evaluate<string>(`document.querySelector('[aria-label="Question from agent"]').textContent`),
      /Main/,
    );
    assert.match(snapshot(), /Resume agent/);
  },
);

test(
  "multiple-choice and declined requests produce persisted continuation receipts",
  { timeout: 60_000 },
  () => {
    open(agentPath(`sessions/${fixture.multipleQuestionSessionId}`));
    browser("wait", '[aria-label="Question from agent"]');
    clickSelector('button[aria-label="Development"]');
    clickSelector('button[aria-label="Staging"]');
    click("button", "Submit answer");
    browser("wait", "--text", "Resume agent");
    const card = evaluate<string>(
      `document.querySelector('[aria-label="Question from agent"]').textContent`,
    );
    assert.match(card, /Development/);
    assert.match(card, /Staging/);
    open(agentPath(`sessions/${fixture.declineSessionId}`));
    browser("wait", '[aria-label="Question from agent"]');
    click("button", "Decline");
    browser("wait", "--text", "Resume agent");
    assert.match(
      evaluate<string>(`document.querySelector('[aria-label="Question from agent"]').textContent`),
      /Cancelled/,
    );
  },
);

test(
  "credential cards save privately, promote and demote, and revoke without displaying values",
  { timeout: 90_000 },
  () => {
    open(agentPath(`sessions/${fixture.secretSessionId}`));
    browser("wait", 'textarea[id$="-secret"]');
    const dummyToken =
      "-----BEGIN PRIVATE KEY-----\nghp_browser_fixture_private_value\n-----END PRIVATE KEY-----\n";
    browser("fill", 'textarea[id$="-secret"]', dummyToken);
    assert.equal(evaluate(`document.querySelector('textarea[id$="-secret"]').autocomplete`), "off");
    assert.equal(value('textarea[id$="-secret"]'), dummyToken);
    click("button", "Provide credential");
    browser("wait", "--text", "This session only");
    browser("wait", "--text", "Resume agent");
    browser("wait", '[data-chat-history] [data-agent-request-kind="secret"]');
    assert.equal(
      evaluate<number>(`document.querySelectorAll('[data-agent-request-kind="secret"]').length`),
      1,
    );
    assert.equal(
      evaluate<number>(
        `document.querySelectorAll('[data-agent-request-area] [data-agent-request-kind="secret"]').length`,
      ),
      0,
    );
    assert.ok(
      !evaluate<string>(`document.querySelector('.agent-chat-host').innerHTML`).includes(
        dummyToken,
      ),
    );
    open(agentPath(`sessions/${fixture.secretSessionId}`));
    browser("wait", "--text", "This session only");
    assert.equal(evaluate(`document.querySelectorAll('textarea[id$="-secret"]').length`), 0);
    click("button", "Save to environment");
    browser("wait", "--text", "Saved to environment");
    open(agentPath(`sessions/${fixture.secretSessionId}`));
    browser("wait", "--text", "Saved to environment");
    click("button", "Use in this session only");
    browser("wait", "--text", "This session only");
    click("button", "Revoke credential");
    browser("wait", "--text", "Credential revoked.");
    assert.ok(!evaluate<string>(`document.body.innerHTML`).includes(dummyToken));
  },
);

test("completed credentials stay in chat with their controls after reload", () => {
  open(agentPath(`sessions/${fixture.receiptSessionId}`));
  browser("wait", '[data-chat-history] [data-agent-request-kind="secret"]');
  browser("wait", '[data-testid="user-request-receipt"]');
  const secretCard = () =>
    evaluate<string>(
      `document.querySelector('[data-chat-history] [data-agent-request-kind="secret"]').innerText`,
    );
  const receipts = () =>
    evaluate<string>(
      `Array.from(document.querySelectorAll('[data-testid="user-request-receipt"]')).map(element => element.innerText).join('\\n')`,
    );
  assert.match(secretCard(), /GH_TOKEN/);
  assert.match(secretCard(), /Credential provided/);
  assert.match(secretCard(), /This session only/);
  assert.match(secretCard(), /Save to environment/);
  assert.equal(
    evaluate<number>(`document.querySelectorAll('[data-agent-request-kind="secret"]').length`),
    1,
  );
  assert.equal(
    evaluate<number>(
      `document.querySelectorAll('[data-agent-request-area] [data-agent-request-kind="secret"]').length`,
    ),
    0,
  );
  assert.match(receipts(), /Which branch\?/);
  assert.match(receipts(), /Main/);
  assert.doesNotMatch(receipts(), /GH_TOKEN/);
  assert.doesNotMatch(
    receipts(),
    /Response to request|Secret reference|Internal question response/,
  );
  assert.equal(
    evaluate<number>(
      `document.querySelectorAll('[data-testid="user-request-receipt"] button').length`,
    ),
    0,
  );
  browser("reload");
  browser("wait", '[data-chat-history] [data-agent-request-kind="secret"]');
  assert.match(secretCard(), /Credential provided/);
});

test(
  "reference picker selects files, folders, and conversations and restores rejected submissions",
  { timeout: 90_000 },
  () => {
    browser("set", "viewport", "1280", "900");
    open(agentPath(`sessions/${fixture.chatSessionId}`));
    // The sidebar loads before the session connection mounts the composer.
    browser("wait", 'textarea[aria-label="Message"]');
    browser("focus", 'textarea[aria-label="Message"]');
    browser("press", "Control+a");
    browser("keyboard", "type", "Review @");
    browser("wait", '[role="dialog"][aria-labelledby] [cmdk-input]');
    browser("fill", "[cmdk-input]", "docs/guide");
    browser("wait", '[cmdk-item][data-value="file:docs/guide.md"]');
    browser("press", "Enter");
    browser(
      "wait",
      "--fn",
      'document.querySelector("textarea[aria-label=Message]").value === "Review docs/guide.md "',
    );
    click("button", "Mention a reference");
    browser("fill", "[cmdk-input]", "docs/");
    click("option", "Mention docs/");
    browser(
      "wait",
      "--fn",
      'document.querySelector("textarea[aria-label=Message]").value === "Review docs/guide.md docs/ "',
    );
    click("button", "Mention a reference");
    browser("fill", "[cmdk-input]", "Interrupted lookup");
    browser("press", "Enter");
    browser("wait", 'button[aria-label="Remove reference Interrupted lookup"]');
    assert.equal(
      evaluate<number>(
        `document.querySelectorAll('[aria-label="Selected references"] [data-slot="badge"]').length`,
      ),
      1,
    );
    evaluate(`void (window.referenceOriginalFetch = window.fetch); window.fetch = (input, init) => {
    if (String(input).endsWith('/run')) {
      window.referenceSubmission = JSON.parse(init.body);
      return Promise.resolve(Response.json({ error: 'Reference test rejection' }, { status: 400 }));
    }
    return window.referenceOriginalFetch(input, init);
  }`);
    try {
      click("button", "Send");
      browser("wait", "--text", "Reference test rejection");
      browser(
        "wait",
        "--fn",
        'document.querySelector("textarea[aria-label=Message]").value === "Review docs/guide.md docs/ "',
      );
      assert.deepEqual(evaluate("window.referenceSubmission.promptInput.references"), [
        { kind: "file", path: "docs/guide.md" },
        { kind: "folder", path: "docs" },
        {
          kind: "session",
          sessionId: fixture.pendingSessionId,
          agentId: fixture.agentId,
          label: "Interrupted lookup",
        },
      ]);
      browser("fill", 'textarea[aria-label="Message"]', "Review docs/ ");
      click("button", "Send");
      browser(
        "wait",
        "--fn",
        'window.referenceSubmission.promptInput.references.length === 2 && document.querySelector("textarea[aria-label=Message]").value === "Review docs/ "',
      );
      assert.deepEqual(evaluate("window.referenceSubmission.promptInput.references"), [
        { kind: "folder", path: "docs" },
        {
          kind: "session",
          sessionId: fixture.pendingSessionId,
          agentId: fixture.agentId,
          label: "Interrupted lookup",
        },
      ]);
    } finally {
      evaluate("window.fetch = window.referenceOriginalFetch");
    }
    browser("set", "viewport", "390", "844");
    click("button", "Mention a reference");
    browser("wait", "[cmdk-input]");
    assert.equal(
      evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"),
      true,
    );
    browser("press", "Escape");
    browser("fill", 'textarea[aria-label="Message"]', "me@example.com");
    assert.equal(evaluate<number>('document.querySelectorAll("[role=dialog]").length'), 0);
    browser("set", "viewport", "1280", "900");
  },
);

test(
  "file and folder mentions stay at the cursor and restore focus without moving the draft suffix",
  { timeout: 90_000 },
  () => {
    browser("set", "viewport", "1280", "900");
    open(agentPath(`sessions/${fixture.chatSessionId}`));
    browser("wait", 'textarea[aria-label="Message"]');
    const expectCaret = (text: string, cursor: number) =>
      browser(
        "wait",
        "--fn",
        `(() => {
    const input = document.querySelector('textarea[aria-label="Message"]');
    return document.activeElement === input && input.value === ${JSON.stringify(text)} && input.selectionStart === ${cursor} && input.selectionEnd === ${cursor};
  })()`,
      );
    replaceText('textarea[aria-label="Message"]', "Compare  with the current version.");
    evaluate('document.querySelector("textarea[aria-label=Message]").setSelectionRange(8, 8)');
    browser("keyboard", "type", "@");
    browser("wait", "[cmdk-input]");
    browser("fill", "[cmdk-input]", "docs/guide");
    browser("wait", '[cmdk-item][data-value="file:docs/guide.md"]');
    browser("press", "Enter");
    expectCaret("Compare docs/guide.md with the current version.", "Compare docs/guide.md ".length);
    browser("keyboard", "type", "alongside notes ");
    assert.equal(
      value('textarea[aria-label="Message"]'),
      "Compare docs/guide.md alongside notes with the current version.",
    );

    replaceText('textarea[aria-label="Message"]', "Inspect placeholder before making changes.");
    evaluate('document.querySelector("textarea[aria-label=Message]").setSelectionRange(8, 19)');
    click("button", "Mention a reference");
    browser("fill", "[cmdk-input]", "docs/");
    click("option", "Mention docs/");
    expectCaret("Inspect docs/ before making changes.", "Inspect docs/ ".length);
    browser("keyboard", "type", "carefully ");
    assert.equal(
      value('textarea[aria-label="Message"]'),
      "Inspect docs/ carefully before making changes.",
    );

    replaceText('textarea[aria-label="Message"]', "Compare  tomorrow.");
    evaluate('document.querySelector("textarea[aria-label=Message]").setSelectionRange(8, 8)');
    browser("keyboard", "type", "@");
    browser("wait", "[cmdk-input]");
    browser("press", "Escape");
    expectCaret("Compare @ tomorrow.", 9);
    browser("keyboard", "type", "person");
    assert.equal(value('textarea[aria-label="Message"]'), "Compare @person tomorrow.");
  },
);

test("tool disclosures preserve their output and fit desktop and mobile conversations", () => {
  for (const width of [1280, 390]) {
    browser("set", "viewport", String(width), "900");
    open(agentPath(`sessions/${fixture.chatSessionId}`));
    click("button", "Show work", false);
    assert.match(snapshot(), /1 failed/);
    click("button", "Run command", false);
    browser("wait", "--text", "All checks passed.");
    const output = evaluate<string>(
      `Array.from(document.querySelectorAll('.tool-call pre')).map(el => el.textContent).join('\\n')`,
    );
    assert.match(output, /<script>This is plain tool output, not markup\.<\/script>/);
    assert.match(snapshot(), /Copy input/);
    assert.match(snapshot(), /Copy output/);
    assert.equal(
      evaluate(`Array.from(document.querySelectorAll('.tool-call')).every(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth;
    })`),
      true,
    );
    click("button", "Run command", false);
    assert.equal(evaluate(`document.querySelectorAll('.tool-call pre').length`), 0);
    click("button", "Hide work", false);
    assert.equal(evaluate(`document.querySelectorAll('.tool-call').length`), 0);
    assert.match(
      evaluate<string>(`document.querySelector('.agent-chat-host').textContent`),
      /A clearer path to deployment/,
    );
  }
  browser("set", "viewport", "1280", "900");
});

test("a shared conversation link shows messages and answers without the agent's work", () => {
  browser("set", "viewport", "1280", "900");
  open(agentPath("sessions"));
  browser("wait", "--text", "Make the deployment guide easier to follow");
  evaluate(`[...document.querySelectorAll('.nav-item')]
    .find(el => el.textContent.includes('Make the deployment guide easier to follow'))
    .querySelector('button[aria-label="Session actions"]')
    .setAttribute('data-share-target', '')`);
  clickSelector("[data-share-target]");
  click("menuitem", "Share");
  click("button", "Create link");
  const link = value('input[aria-label="Public link"]');
  assert.match(link, /\/share\/[\w-]{22}$/);
  browser("press", "Escape");

  browser("open", link);
  browser("wait", "--text", "A clearer path to deployment");
  const page = evaluate<string>("document.body.innerText");
  assert.match(page, /Make the deployment guide easier to follow/);
  assert.match(page, /Review the deployment guide and make the setup instructions easier/);
  assert.doesNotMatch(page, /Show work|plain tool output|docs\/deployment\.md|Settings/);
  assert.equal(evaluate(`document.querySelectorAll('.tool-call, textarea').length`), 0);
  evaluate(`document.querySelector('article').style.paddingBottom = '3000px'`);
  browser("mouse", "move", "640", "300");
  browser("mouse", "wheel", "2000");
  browser("wait", "--fn", "document.querySelector('main').scrollTop > 0");

  evaluate(`fetch('/api/sessions/${fixture.chatSessionId}/share', { method: 'DELETE' })`);
  browser(
    "wait",
    "--fn",
    `fetch('/api/sessions/${fixture.chatSessionId}/share').then(r => r.json()).then(v => v === null)`,
  );
  browser("reload");
  browser("wait", "--text", "Conversation unavailable");
});

test("interactive views run isolated in chat and shares, and only draft messages", () => {
  browser("set", "viewport", "1280", "900");
  const frame = ".generative-ui iframe";
  const ready = `Boolean(document.querySelector('${frame}')?.style.height)`;
  const fillGuests = (guests: string) => {
    // Chrome ignores scripted focus in a sandboxed frame until the user interacts with it.
    browser("click", "#guests");
    browser("fill", "#guests", guests);
  };
  const probe = () => {
    browser("wait", "--fn", ready);
    browser("frame", frame);
    // `wait --fn` always runs in the main frame.
    const text = evaluate<string>(`new Promise(resolve => {
      const timer = setInterval(() => {
        const text = document.getElementById('probe').textContent;
        if (text) { clearInterval(timer); resolve(text); }
      }, 50);
    })`);
    assert.equal(text.match(/:blocked/g)?.length, 7, text);
    assert.doesNotMatch(text, /ALLOWED/);
    fillGuests("6");
    assert.equal(evaluate("document.getElementById('total').textContent"), "$150");
  };
  const composer = 'textarea[aria-label="Message"]';

  open(agentPath(`sessions/${fixture.generativeUiSessionId}`));
  probe();
  browser("frame", "main");
  // User-supplied blocks stay code, and the view's unprompted suggestion was ignored.
  assert.equal(evaluate("document.querySelectorAll('iframe').length"), 1);
  assert.equal(value(composer), "");
  replaceText(composer, "My own words");
  for (const guests of ["6", "8"]) {
    browser("frame", frame);
    fillGuests(guests);
    browser("click", "#use");
    browser("frame", "main");
    waitForValue(composer, `My own words\n\nPlan for ${guests} guests`);
  }
  browser("frame", frame);
  browser("click", "#docs");
  browser("frame", "main");
  browser("wait", "--text", "https://example.com/venue");
  click("button", "Cancel");

  const token = evaluate<string>(
    `fetch('/api/sessions/${fixture.generativeUiSessionId}/share', { method: 'PUT' }).then(r => r.json()).then(s => s.token)`,
  );
  browser("open", `${fixture.url}/share/${token}`);
  probe();
  browser("frame", "main");
});

test("charts draw in views with the colors of each theme and update in place", (t) => {
  t.after(() => evaluate("localStorage.removeItem('carmel-agent-theme')"));
  browser("set", "viewport", "1280", "900");
  open(agentPath(`sessions/${fixture.chartSessionId}`));
  evaluate("localStorage.setItem('carmel-agent-theme', 'light')");
  browser("reload");
  const frame = ".generative-ui iframe";
  // Samples inside the first bar, near the height only the updated value reaches.
  const color = (value: number) =>
    evaluate<string>(`(() => {
      const chart = Chart.getChart("sales");
      const ratio = chart.currentDevicePixelRatio;
      const x = chart.getDatasetMeta(0).data[0].x * ratio;
      const y = chart.scales.y.getPixelForValue(${value}) * ratio;
      const [r, g, b, a] = chart.ctx.getImageData(x, y, 1, 1).data;
      return a ? "#" + [r, g, b].map(v => v.toString(16).padStart(2, "0")).join("") : "";
    })()`);
  const enterFrame = () => {
    browser("wait", "--fn", `Boolean(document.querySelector('${frame}')?.style.height)`);
    browser("frame", frame);
  };
  enterFrame();
  assert.equal(color(1.1), "#257de0");
  assert.notEqual(color(6.9), "#257de0");
  browser("click", "#next");
  assert.equal(color(6.9), "#257de0");
  browser("frame", "main");
  evaluate("localStorage.setItem('carmel-agent-theme', 'dark')");
  browser("reload");
  enterFrame();
  assert.equal(color(1.1), "#338ced");
  browser("frame", "main");
});

test("new chat drafts retain text, references, and images across navigation and reload", () => {
  browser("set", "viewport", "1280", "900");
  open(agentPath("sessions/new"));
  browser("wait", 'textarea[aria-label="Message"]');
  browser("fill", 'textarea[aria-label="Message"]', "Keep my unfinished prompt");
  click("button", "Mention a reference");
  click("option", "workspace-review.md");
  evaluate(`(() => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWZkAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'draft.png', {type:'image/png'}));
    document.querySelector('.chat-composer').dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:data}));
  })()`);
  browser("wait", 'button[aria-label="Remove draft.png"]');
  const text = value('textarea[aria-label="Message"]');
  click("link", "Schedules");
  click("link", "New session");
  browser("wait", "--url", `**/agents/${fixture.agentId}/sessions/new`);
  browser("wait", 'textarea[aria-label="Message"]');
  assert.equal(value('textarea[aria-label="Message"]'), text);
  assert.match(snapshot(), /Remove draft.png/);
  browser("reload");
  browser("wait", 'textarea[aria-label="Message"]');
  assert.equal(value('textarea[aria-label="Message"]'), text);
  assert.match(snapshot(), /Remove draft.png/);
  open(`/agents/${fixture.secondAgentId}/sessions/new`);
  browser("wait", 'textarea[aria-label="Message"]');
  assert.equal(value('textarea[aria-label="Message"]'), "");
  open(agentPath("sessions/new"));
  assert.equal(value('textarea[aria-label="Message"]'), text);
  browser("fill", 'textarea[aria-label="Message"]', "");
  click("button", "Remove draft.png");
});

test("agent icons and colors preview, save, and survive reload on desktop and mobile", () => {
  open(`/agents/${fixture.secondAgentId}`);
  click("button", "Agent settings");
  browser("wait", '[data-settings-content] input[id$="-name"]');
  const preview = "[data-settings-content] [data-agent-icon]";
  assert.equal(
    evaluate(`document.querySelector(${JSON.stringify(preview)}).dataset.agentIcon`),
    "bot",
  );
  for (const [width, icon, color, iconValue, colorValue] of [
    [1280, "Orbit", "Violet", "orbit", "purple"],
    [390, "Rocket", "Rose", "rocket", "pink"],
  ] as const) {
    browser("set", "viewport", String(width), "900");
    click("radio", icon);
    click("radio", color);
    assert.deepEqual(
      evaluate(`(() => {
      const preview = document.querySelector(${JSON.stringify(preview)});
      return [preview.dataset.agentIcon, preview.dataset.agentColor];
    })()`),
      [iconValue, colorValue],
    );
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    click("button", "Save");
    browser("wait", "--text", "Agent saved.");
    browser("reload");
    browser("wait", '[data-settings-content] input[id$="-name"]');
    assert.deepEqual(
      evaluate(`(() => {
      const preview = document.querySelector(${JSON.stringify(preview)});
      return [preview.dataset.agentIcon, preview.dataset.agentColor];
    })()`),
      [iconValue, colorValue],
    );
  }
  browser("set", "viewport", "1280", "900");
  click("button", "Back to agent");
  browser("wait", 'nav[aria-label="Agents"] [data-agent-icon="rocket"][data-agent-color="pink"]');
  assert.equal(
    evaluate(
      `document.querySelector('nav[aria-label="Agents"] a[href^="/agents/${fixture.secondAgentId}/"] [data-agent-icon="rocket"][data-agent-color="pink"]') !== null`,
    ),
    true,
  );
  click("link", "All sessions", false);
});

test("agent settings fields have accessible names and navigation protects unsaved edits", () => {
  const openSettings = () => {
    click("button", "Agent settings");
    // The header mounts before the settings request finishes. Wait for the form itself.
    browser("wait", '[data-settings-content] input[id$="-description"]');
  };
  open(agentPath("sessions/new"));
  // Hold the first real response so this also exercises a slow settings load on fast machines.
  evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (String(input).endsWith('/api/agents/${fixture.agentId}/settings')) {
        window.fetch = originalFetch;
        await new Promise(resolve => { window.releaseSettingsResponse = resolve; });
      }
      return response;
    };
  })()`);
  click("button", "Agent settings");
  browser("wait", "--fn", 'typeof window.releaseSettingsResponse === "function"');
  assert.match(evaluate<string>("document.body.innerText"), /Loading agent settings/);
  evaluate("window.releaseSettingsResponse()");
  browser("wait", '[data-settings-content] input[id$="-description"]');
  browser("find", "label", "Description", "fill", "Keep this settings draft");
  // A browser history exit is protected just like the app's Back button.
  browser("back");
  browser("wait", '[role="alertdialog"]');
  click("button", "Cancel");
  browser("wait", "--fn", 'document.querySelector("[role=alertdialog]") === null');
  assert.match(browser<{ url: string }>("get", "url").url, /settings\/general$/);
  const fields = snapshot();
  for (const name of ["Name", "Description", "System prompt"]) {
    assert.match(fields, new RegExp(`textbox "${name}"`));
  }
  for (const name of ["Working folder", "Default model", "Default thinking"]) {
    assert.match(fields, new RegExp(`combobox "${name}"`));
  }
  assert.match(fields, /textbox "Subfolder"/);
  click("link", "Environment");
  browser("wait", "#agent-environment");
  assert.match(snapshot(), /combobox "Environment"/);
  click("button", "Add mount");
  browser("find", "label", "Host path", "fill", "/tmp/unsaved-mount");
  browser("find", "label", "Container path", "fill", "/mount");
  click("button", "Remove mount");
  click("link", "Templates");
  browser("wait", 'input[id$="-template-name"]');
  assert.match(snapshot(), /textbox "Template name"/);
  assert.match(snapshot(), /textbox "Template text"/);
  click("link", "General");
  click("button", "Back to agent");
  browser("wait", '[role="alertdialog"]');
  click("button", "Cancel");
  browser("wait", "--fn", 'document.querySelector("[role=alertdialog]") === null');
  assert.equal(evaluate('document.querySelectorAll("[role=alertdialog]").length'), 0);
  assert.match(snapshot(), /Keep this settings draft/);
  assert.equal(
    evaluate(
      `(() => { const e = new Event('beforeunload', {cancelable:true}); window.dispatchEvent(e); return e.defaultPrevented; })()`,
    ),
    true,
  );
  const settingsUrl = `${fixture.url}/api/agents/${fixture.agentId}`;
  browser("network", "route", settingsUrl, "--abort");
  try {
    click("button", "Back to agent");
    click("button", "Save and leave");
    browser("wait", "--text", "Unable to save. Your changes are still here.");
    assert.match(browser<{ url: string }>("get", "url").url, /settings\/general$/);
  } finally {
    browser("network", "unroute", settingsUrl);
  }
  click("button", "Cancel");
  click("button", "Back to agent");
  click("button", "Discard changes");
  openSettings();
  assert.doesNotMatch(snapshot(), /Keep this settings draft/);
  browser("find", "label", "Description", "fill", "A saved settings description");
  click("button", "Back to agent");
  click("button", "Save and leave");
  browser("wait", "--url", `**/agents/${fixture.agentId}/sessions/new`);
  openSettings();
  assert.match(snapshot(), /A saved settings description/);
  browser("find", "label", "Description", "fill", "");
  click("button", "Save");
  browser("wait", "--text", "Agent saved.");
});

test("file navigation offers cancel, discard, and save; failed saves keep the draft", () => {
  open(agentPath(`files/workspace-review.md?chat=${fixture.chatSessionId}`));
  const edit = (text: string) => {
    click("tab", "Edit");
    browser("focus", "#workspace-pane .cm-content");
    browser("press", "Control+a");
    browser("keyboard", "inserttext", text);
  };
  edit("# A protected file draft");
  click("button", "Back to files");
  browser("wait", '[role="alertdialog"]');
  click("button", "Cancel");
  assert.match(
    evaluate<string>('document.querySelector(".cm-content").textContent'),
    /A protected file draft/,
  );
  const fileUrl = `${fixture.url}/api/agents/${fixture.agentId}/files/content`;
  browser("network", "route", `${fileUrl}*`, "--abort");
  try {
    click("button", "Back to files");
    click("button", "Save and leave");
    browser("wait", "--text", "Unable to save. Your changes are still here.");
    assert.match(browser<{ url: string }>("get", "url").url, /files\/workspace-review.md/);
  } finally {
    browser("network", "unroute", `${fileUrl}*`);
  }
  click("button", "Cancel");
  click("button", "Back to files");
  click("button", "Discard changes");
  clickSelector(
    '#workspace-pane [role="button"]:has(button[title="Actions for workspace-review.md"])',
  );
  browser("wait", "--text", "Updated draft.");
  edit("# A saved file draft");
  click("button", "Back to files");
  click("button", "Save and leave");
  browser("wait", 'button[title="Actions for workspace-review.md"]');
  clickSelector(
    '#workspace-pane [role="button"]:has(button[title="Actions for workspace-review.md"])',
  );
  browser("wait", "--text", "A saved file draft");
  edit("# Workspace review\n\nUpdated draft.\n");
  click("button", "Save");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane button[aria-label=Save]").disabled',
  );
});

test("mobile settings keep the selected section visible and permission labels toggle their switches", (t) => {
  t.after(() => browser("set", "viewport", "1280", "900"));
  const waitForSelectedSection = (section: string) => {
    // The URL can change before React commits the new selection and scrolls
    // the navigation. Wait for that visible state without scrolling it ourselves.
    browser(
      "wait",
      "--fn",
      `(() => {
        const active = document.querySelector('nav a[aria-current="page"][href$="/settings/${section}"]');
        if (!active) return false;
        const rect = active.getBoundingClientRect();
        const nav = active.closest('nav').getBoundingClientRect();
        const roundingTolerance = 1;
        return rect.width > 0 && rect.left >= Math.max(0, nav.left) - roundingTolerance && rect.right <= Math.min(innerWidth, nav.right) + roundingTolerance;
      })()`,
    );
  };
  browser("set", "viewport", "320", "740");
  browser("open", `${fixture.url}/settings/appearance`);
  browser("wait", "#appearance-theme");
  waitForSelectedSection("appearance");
  click("link", "Account");
  browser("wait", "#account-email");
  assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);

  browser("open", `${fixture.url}${agentPath("settings/permissions")}`);
  browser("wait", '[role="switch"]');
  assert.match(snapshot(), /switch "Write files".*checked/);
  browser("find", "text", "Write files", "click", "--exact");
  assert.equal(
    evaluate(`(() => {
    const label = [...document.querySelectorAll('label')].find(el => el.textContent === 'Write files');
    return document.getElementById(label.htmlFor).getAttribute('aria-checked');
  })()`),
    "false",
  );
  browser("find", "text", "Write files", "click", "--exact");
  assert.match(snapshot(), /switch "Write files".*checked/);
  click("link", "Archived");
  browser("wait", "--url", "**/settings/archived");
  waitForSelectedSection("archived");
  assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  click("button", "Back to agent");
  open(agentPath("tasks"));
  browser("wait", '[role="tab"]');
  assert.equal(
    evaluate(`Array.from(document.querySelectorAll('[role="tab"]')).every(el => {
    const rect = el.getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth;
  })`),
    true,
  );
});

test("private integrations show QR setup, cancel it, and persist proactive messaging controls on mobile", (t) => {
  t.after(() => browser("set", "viewport", "1280", "900"));
  browser("set", "viewport", "320", "740");
  browser("open", `${fixture.url}${agentPath("settings/integrations")}`);
  browser("wait", "#telegram-proactive");
  assert.equal(
    evaluate(
      'document.querySelector(\'[aria-label="Telegram integration"]\').textContent.includes("Carmel test bot")',
    ),
    true,
  );
  browser("wait", 'img[alt="Scan to create your Feishu or Lark bot"]');
  assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  clickSelector("#telegram-proactive");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#telegram-proactive").getAttribute("aria-checked") === "false"',
  );
  browser("open", `${fixture.url}${agentPath("settings/integrations")}`);
  browser(
    "wait",
    "--fn",
    'document.querySelector("#telegram-proactive")?.getAttribute("aria-checked") === "false"',
  );
  click("button", "Cancel setup");
  browser(
    "wait",
    "--fn",
    "!document.querySelector('img[alt=\"Scan to create your Feishu or Lark bot\"]')",
  );
  clickSelector('[aria-label="Feishu integration"] button:last-child');
  browser("wait", "#feishu-app-secret");
  assert.equal(evaluate('document.querySelector("#feishu-app-secret").type'), "password");
  assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
  clickSelector("#telegram-proactive");
});

test("earlier issue conversations open the correct persisted session", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("tab", "Activity");
  clickSelector('a[href="' + agentPath(`sessions/${fixture.previousSessionId}`) + '"]');
  browser("wait", "--url", `**/sessions/${fixture.previousSessionId}`);
  assert.equal(
    browser<{ url: string }>("get", "url").url,
    `${fixture.url}${agentPath(`sessions/${fixture.previousSessionId}`)}`,
  );
});

test("native subtasks open inside their parent task and legacy helper links redirect there", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("button", "Subtasks");
  click("button", "Database verification");
  browser("wait", "--text", "Verified database connections.");
  assert.equal(
    new URL(browser<{ url: string }>("get", "url").url).searchParams.get("subtask"),
    String(fixture.subtaskId),
  );
  assert.equal(evaluate<boolean>('document.body.innerText.includes("Open helper")'), false);
  open(agentPath(`sessions/${fixture.subtaskSessionId}/helpers/${fixture.subtaskId}`));
  browser("wait", "--url", `**/tasks/${fixture.reviewIssueId}?subtask=*`);
  browser("wait", "--text", "Verified database connections.");
  assert.match(snapshot(), /button "Database verification" \[expanded/);
  assertSelectedSubtaskVisible();
  click("button", "Close subtasks");
  click("tab", "Conversation");
  rememberSubtaskPage("[data-task-conversation]");
  click("link", "View subtask result");
  browser("wait", "--text", "Verified database connections.");
  assertSelectedSubtaskVisible();
  assertSubtaskPagePreserved();
  assert.equal(
    evaluate(
      'document.querySelector("[data-task-conversation]").scrollTop === window.subtaskPage.scrollTop',
    ),
    true,
  );
  assert.equal(
    new URL(browser<{ url: string }>("get", "url").url).searchParams.get("view"),
    "conversation",
  );
});

function rememberSubtaskPage(transcript: string) {
  waitForClickTarget("a", "View subtask result");
  evaluate(`(() => { window.subtaskPage = {
    pathname: location.pathname,
    workspace: document.querySelector('[data-workspace-layout]'),
    transcript: document.querySelector(${JSON.stringify(transcript)}),
    composer: document.querySelector('textarea[aria-label="Message"]'),
    scrollTop: document.querySelector(${JSON.stringify(transcript)}).scrollTop,
  }; return true; })()`);
}

function assertSubtaskPagePreserved() {
  assert.equal(
    evaluate(`(() => {
    const saved = window.subtaskPage;
    return saved.pathname === location.pathname && saved.workspace.isConnected && saved.transcript.isConnected && saved.composer === document.querySelector('textarea[aria-label="Message"]');
  })()`),
    true,
    "Opening a subtask must preserve the workspace, conversation, and composer",
  );
}

function assertSelectedSubtaskVisible() {
  assert.equal(
    evaluate<boolean>(`(() => {
    const panel = document.querySelector('[id^="subtask-"]');
    if (!panel || document.activeElement !== panel) return false;
    const bounds = panel.getBoundingClientRect();
    return bounds.top >= 0 && bounds.top < innerHeight && bounds.left >= 0;
  })()`),
    true,
    "Selected subtask should receive focus and be scrolled into view",
  );
}

test("Home subtask result links reveal the selected result", () => {
  open(`/agents/${fixture.secondAgentId}/home`);
  browser("wait", 'textarea[aria-label="Message"]');
  browser("fill", 'textarea[aria-label="Message"]', "Keep my Home draft");
  rememberSubtaskPage("[data-chat-history]");
  click("link", "View subtask result");
  browser("wait", "--text", "Verified database connections.");
  assertSelectedSubtaskVisible();
  assertSubtaskPagePreserved();
  assert.equal(value('textarea[aria-label="Message"]'), "Keep my Home draft");
});

test("returning from an issue preserves the selected tab and search", () => {
  open(agentPath("tasks"));
  click("tab", "Needs you");
  browser("find", "label", "Search tasks", "fill", "guide");
  click("link", "Review the deployment guide", false);
  click("link", "Browser test agent / Tasks");
  browser("wait", '[role="tab"][aria-label="Needs you"][aria-selected="true"]');
  assert.match(snapshot(), /tab "Needs you" \[selected/);
  assert.equal(value('[aria-label="Search tasks"]'), "guide");
  assert.match(browser<{ url: string }>("get", "url").url, /filter=attention&q=guide$/);
});

test("creating a task from selected conversation text preserves the normal draft", () => {
  open(agentPath("tasks/new"));
  browser("find", "label", "Title", "fill", "Separate draft");
  open(agentPath(`sessions/${fixture.chatSessionId}`));
  browser("wait", "--text", "make the setup instructions easier");
  evaluate(`(() => {
    const walker=document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const text="make the setup instructions easier";
    while(walker.nextNode()) {
      const node=walker.currentNode;
      const start=node.textContent.indexOf(text);
      if(start<0) continue;
      const range=document.createRange();
      range.setStart(node,start);
      range.setEnd(node,start+text.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return true;
    }
    return false;
  })()`);
  click("button", "Create task from selection");
  browser("wait", "#issue-description");
  const description = value("#issue-description");
  assert.ok(description.startsWith("make the setup instructions easier\n\n[Source conversation]("));
  assert.ok(description.includes(`/sessions/${fixture.chatSessionId}`));
  assert.equal(value("#issue-title"), "");
  browser("find", "label", "Title", "fill", "Selected task");
  click("button", "Save to backlog");
  browser("wait", "--text", "Selected task");
  open(agentPath("tasks/new"));
  browser("wait", "#issue-title");
  assert.equal(value("#issue-title"), "Separate draft");
  click("button", "Cancel");
});

test("receiving owners adopt proposals and parent reports show delegated evidence", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("tab", "Result");
  browser("wait", "--text", "Delegated tasks");
  const report = evaluate<string>(
    `document.querySelector('[role="tabpanel"][data-state="active"]').innerText`,
  );
  assert.match(report, /Check k3s cluster health/);
  assert.match(report, /Needs input/);
  assert.match(report, /Client scan: kubectl is missing/);
  open(`/agents/${fixture.secondAgentId}/tasks/${fixture.proposalIssueId}`);
  browser("wait", "--text", "Adopt and queue");
  assert.doesNotMatch(snapshot(), /button "Queue task"/);
  click("button", "Adopt and queue");
  browser("wait", "--text", "Queued");
  assert.doesNotMatch(snapshot(), /Adopt and queue/);
});

test("new issue drafts survive navigation and reload, remain scoped to their agent, and clear on cancel", () => {
  open(agentPath("tasks/new"));
  browser("find", "label", "Title", "fill", "Keep my unfinished brief");
  browser("find", "label", "Details", "fill", "Keep the context too");
  click("link", "Schedules");
  click("link", "Tasks");
  click("link", "New task");
  assert.equal(value("#issue-title"), "Keep my unfinished brief");
  browser("reload");
  browser("wait", "#issue-title");
  assert.equal(value("#issue-description"), "Keep the context too");
  open(`/agents/${fixture.secondAgentId}/tasks/new`);
  browser("wait", "#issue-title");
  assert.equal(value("#issue-title"), "");
  open(agentPath("tasks/new"));
  browser("wait", "#issue-title");
  assert.equal(value("#issue-title"), "Keep my unfinished brief");
  click("button", "Cancel");
  click("link", "New task");
  assert.equal(value("#issue-title"), "");
});

test("saved issue drafts clear only after the server accepts them", () => {
  open(agentPath("tasks/new"));
  browser("find", "label", "Title", "fill", "A saved backlog brief");
  click("button", "Save to backlog");
  browser("wait", "--text", "A saved backlog brief");
  click("link", "Browser test agent / Tasks");
  click("link", "New task");
  assert.equal(value("#issue-title"), "");
});

test("issue replies survive leaving the conversation and clear after saving", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("tab", "Conversation");
  browser("wait", "#issue-reply");
  browser("focus", "#issue-reply");
  browser("press", "Control+a");
  browser("keyboard", "type", "Please verify the setup commands");
  assert.equal(value("#issue-reply"), "Please verify the setup commands");
  click("tab", "Result");
  browser("wait", '[role="tab"][data-state="active"][id$="trigger-result"]');
  click("tab", "Conversation");
  assert.equal(value("#issue-reply"), "Please verify the setup commands");
  click("link", "Schedules");
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("tab", "Conversation");
  assert.equal(value("#issue-reply"), "Please verify the setup commands");
  click("button", "Reply options");
  click("menuitem", "Save as note");
  browser("wait", "--fn", 'document.querySelector("#issue-reply").value === ""');
});

test("task results keep saved run versions and view selection across reloads", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  browser("wait", '[role="tab"][data-state="active"][id$="trigger-result"]');
  assert.equal(evaluate('document.querySelectorAll("header h1").length'), 1);
  clickSelector('summary[title="docs/deployment.md"], summary:has([title="docs/deployment.md"])');
  browser("wait", "--text", "Final verified deployment guide");
  click("tab", "Activity");
  click("button", "View result for run 1");
  browser("wait", "--text", "Earlier verification result.");
  assert.equal(
    evaluate('document.querySelector("button[disabled]")?.textContent.includes("Accept result")'),
    true,
  );
  clickSelector('summary:has([title="docs/deployment.md"])');
  browser("wait", "--text", "First draft of the deployment guide");
  assert.equal(
    evaluate(
      `document.querySelector('[role="tabpanel"][data-state="active"]').innerText.includes("Final verified deployment guide")`,
    ),
    false,
  );
  browser("reload");
  browser("wait", "--text", "Earlier verification result.");
  click("button", "Latest result");
  browser("wait", "--text", "Ready for review.");
  click("button", "Request changes");
  browser("wait", "--fn", 'document.activeElement?.id === "issue-reply"');
  browser("find", "label", "Message", "fill", "A preserved task draft");
  click("tab", "Activity");
  browser("reload");
  browser("wait", '[role="tab"][data-state="active"][id$="trigger-activity"]');
  click("tab", "Conversation");
  assert.equal(value("#issue-reply"), "A preserved task draft");
  browser("fill", "#issue-reply", "");
});

test("task actions preserve the selected conversation when accepting and reopening", () => {
  open(agentPath(`tasks/${fixture.reviewIssueId}`));
  click("tab", "Conversation");
  click("button", "Accept result");
  browser("wait", "--text", "Reopen task");
  assert.match(snapshot(), /tab "Conversation" \[selected/);
  assert.match(snapshot(), /button "Save note"/);
  click("button", "Reopen task");
  browser("wait", "--text", "Queue task");
  assert.match(snapshot(), /tab "Conversation" \[selected/);
});

test("task panels and the pinned composer fit desktop and mobile", (t) => {
  t.after(() => browser("set", "viewport", "1440", "900"));
  for (const width of [1440, 390]) {
    browser("set", "viewport", String(width), "900");
    open(agentPath(`tasks/${fixture.reviewIssueId}`));
    click("tab", "Conversation");
    browser("wait", "[data-task-conversation]");
    assert.equal(
      evaluate(`(() => {
      const input = document.querySelector('[aria-label="Task reply"]');
      const transcript = document.querySelector('[data-task-conversation]');
      transcript.scrollTop = 0;
      const bounds = input.getBoundingClientRect();
      return bounds.top > 0 && bounds.bottom <= innerHeight && transcript.scrollHeight > transcript.clientHeight && document.documentElement.scrollWidth <= innerWidth;
    })()`),
      true,
    );
    click("button", "Details");
    browser("wait", "--text", "Task details");
    assert.equal(
      evaluate(
        width === 1440
          ? `Boolean(document.querySelector('aside[aria-label="Task details"]'))`
          : `Boolean(document.querySelector('[role="dialog"]'))`,
      ),
      true,
    );
    click("button", "Edit brief");
    browser("find", "label", "Details", "fill", `Updated brief at width ${width}`);
    browser(
      "find",
      "label",
      "Title",
      "fill",
      "Review the deployment guide and verify that the documented setup, backup, migration, and recovery commands all work across development and production environments",
    );
    click("button", "Save brief");
    browser("wait", "--text", `Updated brief at width ${width}`);
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    click("button", "Close task details");
    assert.equal(
      evaluate(`(() => {
      const header = document.querySelector('header');
      return header.getBoundingClientRect().bottom < innerHeight / 3 && Array.from(header.querySelectorAll('button, a')).filter(el => el.getClientRects().length).every(el => el.getBoundingClientRect().right <= innerWidth);
    })()`),
      true,
    );
    click("button", "Subtasks");
    click("button", "Database verification");
    browser("wait", "--text", "Verified database connections.");
    assertSelectedSubtaskVisible();
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    click("button", "Close subtasks");
    const audit = browser<{ violations: { id: string }[] }>("a11y", "--tags", "wcag2a,wcag2aa");
    assert.deepEqual(audit.violations, []);
  }
});

test("long task titles and controls fit mobile; creation controls have accessible labels", (t) => {
  t.after(() => browser("set", "viewport", "1440", "900"));
  browser("set", "viewport", "390", "844");
  open(agentPath("schedules"));
  browser("wait", "--text", fixture.taskName);
  assert.equal(
    evaluate<boolean>(
      'Array.from(document.querySelectorAll("li button")).every(button => { const bounds = button.getBoundingClientRect(); return bounds.left >= 0 && bounds.right <= innerWidth; })',
    ),
    true,
  );
  assert.match(snapshot(), /Edit Review/);
  click("button", "New schedule");
  browser("find", "label", "Name", "fill", "A labelled task");
  // Sample the first enabled frame in the same browser call as the input event.
  // CLI latency otherwise hides an opacity fade from the disabled appearance.
  const enabledAppearance = evaluate<{ disabled: boolean; opacity: string }>(`(async () => {
    const prompt = document.querySelector('#task-prompt');
    const submit = document.querySelector('button[type="submit"]');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(prompt, 'Check the guide');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    for (let frame = 0; frame < 60; frame++) {
      await new Promise(requestAnimationFrame);
      if (!submit.disabled) break;
    }
    return { disabled: submit.disabled, opacity: getComputedStyle(submit).opacity };
  })()`);
  assert.deepEqual(enabledAppearance, { disabled: false, opacity: "1" });
  assert.equal(value("#task-name"), "A labelled task");
  assert.equal(
    evaluate<boolean>('Boolean(document.querySelector("#task-repeats").labels.length)'),
    true,
  );
  const audit = browser<{ violations: { id: string }[] }>("a11y", "--tags", "wcag2a,wcag2aa");
  assert.deepEqual(audit.violations, []);
  click("button", "Cancel");
});

test("existing tasks can be edited without changing their paused state", () => {
  open(agentPath("schedules"));
  click("button", `Edit ${fixture.taskName}`);
  assert.equal(value("#task-prompt"), "Review the guide.");
  assert.equal(value("#task-schedule"), "1440");
  browser("find", "label", "Prompt", "fill", "Review the guide and verify backups.");
  click("button", "Save schedule");
  browser("wait", "--fn", '!document.querySelector("#task-name")');
  click("button", `Edit ${fixture.taskName}`);
  assert.equal(value("#task-prompt"), "Review the guide and verify backups.");
  assert.match(browser<{ snapshot: string }>("snapshot").snapshot, /Paused/);
  click("button", "Cancel");
});

test("workspace layout keeps chat and editor drafts mounted while resizing, expanding, and narrowing", (t) => {
  t.after(() => {
    browser("set", "viewport", "1440", "900");
    evaluate('localStorage.setItem("carmel-workspace-mode", "split")');
  });
  browser("set", "viewport", "1440", "900");
  open(agentPath(`sessions/${fixture.chatSessionId}`));
  // The shell is ready before the asynchronous session connection mounts the composer.
  browser("wait", ".agent-chat-host textarea");
  replaceText(".agent-chat-host textarea", "Keep this conversation draft");
  evaluate(
    'void (window.workspaceChatInput = document.querySelector(".agent-chat-host textarea"))',
  );
  click("button", "Browse files");
  browser("wait", '[data-workspace-layout="split"]');
  assert.match(browser<{ url: string }>("get", "url").url, /chat=browser-chat-session/);
  clickSelector(
    '#workspace-pane [role="button"]:has(button[title="Actions for workspace-review.md"])',
  );
  click("tab", "Edit");
  browser("wait", "#workspace-pane .cm-content");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane .cm-content").textContent.includes("Updated draft.")',
  );
  browser("focus", "#workspace-pane .cm-content");
  browser("press", "Control+a");
  browser("keyboard", "type", "An unsaved workspace draft");
  evaluate('void (window.workspaceEditor = document.querySelector("#workspace-pane .cm-content"))');
  const width = () =>
    evaluate<number>('document.querySelector("#workspace-pane").getBoundingClientRect().width');
  const originalWidth = width();
  browser("focus", 'button[aria-label="Resize workspace pane"]');
  browser("press", "ArrowLeft");
  assert.equal(width(), originalWidth + 20);
  const divider = evaluate<{ x: number; y: number }>(`(() => {
    const rect = document.querySelector('button[aria-label="Resize workspace pane"]').getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  browser("mouse", "move", String(divider.x), String(divider.y));
  browser("mouse", "down");
  browser("mouse", "move", String(divider.x - 30), String(divider.y));
  browser("mouse", "up");
  assert.equal(width(), originalWidth + 50);
  const resizedWidth = width();
  const checkDrafts = () => {
    assert.equal(
      evaluate<boolean>(
        'window.workspaceChatInput === document.querySelector(".agent-chat-host textarea")',
      ),
      true,
    );
    assert.equal(
      evaluate<boolean>(
        'window.workspaceEditor === document.querySelector("#workspace-pane .cm-content")',
      ),
      true,
    );
    assert.equal(
      evaluate<string>("window.workspaceChatInput.value"),
      "Keep this conversation draft",
    );
    assert.equal(
      evaluate<string>('document.querySelector("#workspace-pane .cm-content").textContent'),
      "An unsaved workspace draft",
    );
  };
  click("button", "Expand files");
  browser("wait", '[data-workspace-layout="full"]');
  checkDrafts();
  assert.equal(
    evaluate<number>('document.querySelector("#workspace-conversation").getClientRects().length'),
    0,
  );
  click("button", "Show beside chat");
  browser("wait", '[data-workspace-layout="split"]');
  checkDrafts();
  assert.equal(width(), resizedWidth);
  browser("set", "viewport", "390", "844");
  browser("wait", '[data-workspace-layout="full"]');
  checkDrafts();
  assert.equal(evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"), true);
  browser("set", "viewport", "1440", "900");
  browser("wait", '[data-workspace-layout="split"]');
  checkDrafts();
  assert.equal(width(), resizedWidth);
  click("button", "Expand files");
  // The reload is intentional; first explicitly discard the editor draft.
  click("button", "Discard");
  browser("reload");
  browser("wait", '[data-workspace-layout="full"]');
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-conversation .agent-chat-host textarea") !== null',
  );
  click("tab", "Edit");
  browser("wait", "#workspace-pane .cm-content");
  assert.match(
    evaluate<string>('document.querySelector("#workspace-pane .cm-content").textContent'),
    /Updated draft/,
  );
  assert.match(
    evaluate<string>('document.querySelector("#workspace-conversation").textContent'),
    /A clearer path to deployment/,
  );
  click("button", "Show beside chat");
  assert.equal(width(), resizedWidth);
  evaluate(
    'void (window.restoredWorkspaceEditor = document.querySelector("#workspace-pane .cm-content"))',
  );
  click("button", "Switch conversation");
  click("button", "New session");
  browser("wait", "--fn", 'new URL(location.href).searchParams.get("chat") === "new"');
  browser("wait", "--text", "New session with Browser test agent");
  assert.equal(
    evaluate<boolean>(
      'window.restoredWorkspaceEditor === document.querySelector("#workspace-pane .cm-content")',
    ),
    true,
  );
  click("button", "Switch conversation");
  click("button", "Open session Make the deployment guide easier to follow");
  browser(
    "wait",
    "--fn",
    'new URL(location.href).searchParams.get("chat") === "browser-chat-session"',
  );
  assert.equal(
    evaluate<boolean>(
      'window.restoredWorkspaceEditor === document.querySelector("#workspace-pane .cm-content")',
    ),
    true,
  );
  click("button", "Switch conversation");
  click("button", "Home");
  browser("wait", "--fn", 'document.querySelector("header h2")?.textContent === "Home"');
  assert.equal(
    evaluate<boolean>(
      'window.restoredWorkspaceEditor === document.querySelector("#workspace-pane .cm-content")',
    ),
    true,
  );
  click("button", "Switch conversation");
  click("button", "Open session Make the deployment guide easier to follow");
  browser(
    "wait",
    "--fn",
    'new URL(location.href).searchParams.get("chat") === "browser-chat-session"',
  );
  click("button", "Close workspace");
  browser("wait", "--url", `**/sessions/${fixture.chatSessionId}`);
});

test("Markdown previews render workspace documents and preserve drafts, undo history, saving, and relative resources", (t) => {
  t.after(() => browser("set", "viewport", "1440", "900"));
  browser("set", "viewport", "1440", "900");
  open(agentPath(`files/docs/guide.md?chat=${fixture.chatSessionId}`));
  browser("wait", '#workspace-pane [role="tabpanel"][data-state="active"] h1');
  const previewText = () =>
    evaluate<string>(
      'document.querySelector("#workspace-pane [role=tabpanel][data-state=active]").textContent',
    );
  assert.match(previewText(), /Preview guide/);
  assert.equal(
    evaluate<string>(
      'document.querySelector("#workspace-pane [role=tab][aria-selected=true]").textContent',
    ),
    "Preview",
  );
  assert.equal(
    evaluate<string>(
      'document.querySelector("#workspace-pane .markdown-content strong").textContent',
    ),
    "formatted",
  );
  assert.equal(
    evaluate<number>('document.querySelectorAll("#workspace-pane .markdown-content table").length'),
    1,
  );
  assert.match(
    evaluate<string>('document.querySelector("#workspace-pane .markdown-content pre").textContent'),
    /const ready = true/,
  );
  assert.equal(evaluate<boolean>("window.markdownPreviewExecuted === true"), false);
  browser(
    "wait",
    "--fn",
    `document.querySelector('#workspace-pane img[alt="A local diagram"]')?.naturalWidth > 0`,
  );
  const resource = evaluate<string>(
    'document.querySelector("#workspace-pane img").getAttribute("src")',
  );
  assert.equal(new URL(resource, fixture.url).searchParams.get("path"), "docs/diagram.svg");
  assert.match(
    evaluate<string>('document.querySelector("#workspace-pane a").getAttribute("href")'),
    /files\/docs\/notes.markdown\?chat=browser-chat-session$/,
  );

  const readSavedFile = () =>
    evaluate<string>(
      `fetch(${JSON.stringify(`${fixture.url}/api/agents/${fixture.agentId}/files/content?path=docs%2Fguide.md`)}).then(response => response.json()).then(file => file.content)`,
    );
  const original = readSavedFile();
  const draft =
    "# Revised guide\n\nStill **unsaved**.\n\n[Related notes](notes.markdown)\n\n![A local diagram](diagram.svg)\n";
  click("tab", "Edit");
  browser("wait", "#workspace-pane .cm-content");
  evaluate('void (window.markdownEditor = document.querySelector("#workspace-pane .cm-content"))');
  browser("focus", "#workspace-pane .cm-content");
  browser("press", "Control+a");
  browser("keyboard", "inserttext", draft);
  click("tab", "Preview");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane .markdown-content h1")?.textContent === "Revised guide"',
  );
  assert.match(
    evaluate<string>('document.querySelector("#workspace-pane").textContent'),
    /Unsaved changes/,
  );
  assert.equal(readSavedFile(), original);
  click("tab", "Edit");
  assert.equal(
    evaluate<boolean>(
      'window.markdownEditor === document.querySelector("#workspace-pane .cm-content")',
    ),
    true,
  );
  browser("focus", "#workspace-pane .cm-content");
  browser("press", "Control+z");
  click("tab", "Preview");
  assert.match(previewText(), /Preview guide/);
  click("tab", "Edit");
  browser("focus", "#workspace-pane .cm-content");
  browser("press", "Control+y");
  click("tab", "Preview");
  assert.match(previewText(), /Revised guide/);
  click("button", "Save");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane button[aria-label=Save]")?.disabled',
  );
  assert.equal(readSavedFile(), draft);

  browser("reload");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane .markdown-content h1")?.textContent === "Revised guide"',
  );
  click("tab", "Edit");
  browser("focus", "#workspace-pane .cm-content");
  browser("press", "Control+a");
  browser("keyboard", "inserttext", "# Throw away this draft");
  click("tab", "Preview");
  assert.match(previewText(), /Throw away/);
  click("button", "Discard");
  assert.match(previewText(), /Revised guide/);
  assert.equal(readSavedFile(), draft);

  for (const width of [320, 390, 1440]) {
    browser("set", "viewport", String(width), "900");
    assert.equal(
      evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
      true,
      `Markdown preview at ${width}px`,
    );
    const overflow = evaluate<boolean>(`(() => {
      const pane = document.querySelector('#workspace-pane').getBoundingClientRect();
      return [...document.querySelectorAll('#workspace-pane [data-slot=tabs] > div:first-child button')].some(button => {
        const rect = button.getBoundingClientRect();
        return rect.left < pane.left || rect.right > pane.right;
      });
    })()`);
    assert.equal(overflow, false, `Markdown toolbar at ${width}px`);
  }
  click("link", "Related notes");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane .markdown-content h1")?.textContent === "Related notes"',
  );
  assert.match(
    browser<{ url: string }>("get", "url").url,
    /notes.markdown\?chat=browser-chat-session$/,
  );
  open(agentPath("files/docs/plain.txt"));
  browser("wait", "#workspace-pane .cm-content");
  assert.equal(
    evaluate<number>('document.querySelectorAll("#workspace-pane [role=tablist]").length'),
    0,
  );
  browser(
    "wait",
    "--fn",
    'document.querySelector("#workspace-pane .cm-content").textContent.includes("Plain text stays editable.")',
  );
});

test("Changes uses its pane width and keeps the selected diff and conversation in navigation", (t) => {
  // Exercise the client at its Git API boundary; the fixture deliberately has
  // no container runtime. Git execution/security has separate server coverage.
  const statusUrl = `${fixture.url}/api/agents/${fixture.agentId}/git/status`;
  const diffUrl = `${fixture.url}/api/agents/${fixture.agentId}/git/diff*`;
  const status: GitStatus = {
    repository: true,
    branch: "workspace-review",
    changes: [
      {
        path: "workspace-review.md",
        workspacePath: "workspace-review.md",
        area: "unstaged",
        kind: "modified",
      },
    ],
    truncated: false,
  };
  const diff: GitFileDiff = {
    path: "workspace-review.md",
    area: "unstaged",
    original: { kind: "text", text: "# Workspace review\n\nOriginal draft.\n" },
    modified: { kind: "text", text: "# Workspace review\n\nUpdated draft.\n" },
  };
  browser("network", "route", statusUrl, "--body", JSON.stringify(status));
  browser("network", "route", diffUrl, "--body", JSON.stringify(diff));
  t.after(() => {
    browser("network", "unroute", statusUrl);
    browser("network", "unroute", diffUrl);
  });
  browser("set", "viewport", "1440", "900");
  open(agentPath(`sessions/${fixture.chatSessionId}`));
  click("button", "Uncommitted changes");
  browser("wait", '[data-workspace-layout="split"]');
  clickSelector('#workspace-pane button[title="workspace-review.md"]');
  browser("wait", "#workspace-pane .diff-viewer .cm-editor");
  assert.equal(
    evaluate<number>('document.querySelectorAll("#workspace-pane .cm-mergeView").length'),
    0,
  );
  assert.match(
    browser<{ url: string }>("get", "url").url,
    /area=unstaged&chat=browser-chat-session/,
  );
  click("button", "Expand changes");
  browser("wait", "#workspace-pane .cm-mergeView");
  click("button", "Show beside chat");
  browser("wait", "--fn", '!document.querySelector("#workspace-pane .cm-mergeView")');
  click("button", "All changes");
  browser("wait", '#workspace-pane button[title="workspace-review.md"]');
  clickSelector('#workspace-pane button[title="workspace-review.md"]');
  browser("wait", "#workspace-pane .diff-viewer .cm-editor");
  click("button", "Open file");
  click("tab", "Edit");
  browser("wait", "#workspace-pane .cm-content");
  assert.match(
    browser<{ url: string }>("get", "url").url,
    /files\/workspace-review.md\?chat=browser-chat-session/,
  );
  click("button", "Open terminal");
  browser("wait", "#workspace-pane .xterm");
  evaluate('void (window.workspaceTerminal = document.querySelector("#workspace-pane .xterm"))');
  click("button", "Expand terminal");
  assert.equal(
    evaluate<boolean>(
      'window.workspaceTerminal === document.querySelector("#workspace-pane .xterm")',
    ),
    true,
  );
  click("button", "Show beside chat");
  assert.equal(
    evaluate<boolean>(
      'window.workspaceTerminal === document.querySelector("#workspace-pane .xterm")',
    ),
    true,
  );
  click("button", "Close workspace");
});

test("browser handoff survives reload, supports navigation, and resumes explicitly", () => {
  open(agentPath("sessions/new"));
  browser("wait", "--text", "Please sign in to the billing portal.");
  // The assistance callout and header both open the same pane.
  clickSelector('header button[aria-label="Open browser"]');
  browser(
    "wait",
    "--fn",
    'document.querySelector("#browser-address")?.value === "https://example.test/login?stream=live"',
  );
  browser(
    "wait",
    "--fn",
    'Array.from(document.querySelectorAll("button")).some(b => b.textContent === "Take control" && !b.disabled)',
  );
  click("button", "Take control");
  browser("wait", "--text", "You have control");
  assert.equal(
    evaluate(
      `Boolean(document.querySelector('[aria-label="Agent browser"] [data-agent-request-area] [data-agent-request-kind="browser"]'))`,
    ),
    true,
  );
  assert.equal(
    evaluate(
      `document.querySelector('[aria-label="Agent browser"] [data-agent-request-area] button').textContent`,
    ),
    "Resume agent",
  );
  click("button", "Expand browser");
  browser("wait", "--text", "You have control");
  click("button", "Show beside chat");
  browser("wait", "--text", "You have control");
  browser("find", "label", "Browser address", "fill", "example.test/account");
  click("button", "Go");
  browser(
    "wait",
    "--fn",
    'document.querySelector("#browser-address").value === "https://example.test/account"',
  );
  browser("reload");
  browser("wait", "--text", "Waiting for help");
  click("button", "Take control");
  browser("wait", "--text", "You have control");
  click("button", "Resume agent");
  browser("wait", "--text", "Agent has control");
  click("button", "Expand browser");
  assert.equal(
    evaluate<string>('document.querySelector("[data-workspace-layout]").dataset.workspaceLayout'),
    "full",
  );
  click("button", "Show beside chat");
  browser("set", "viewport", "390", "844");
  assert.equal(evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"), true);
  const audit = browser<{ violations: { id: string }[] }>("a11y", "--tags", "wcag2a,wcag2aa");
  assert.deepEqual(audit.violations, []);
  clickSelector('header button[aria-label="Close browser"]');
  browser("set", "viewport", "1440", "900");
});

test("browser clipboard controls and shortcuts transfer text without adding chat messages", () => {
  open(agentPath("sessions/new"));
  clickSelector('header button[aria-label="Open browser"]');
  browser(
    "wait",
    "--fn",
    'Array.from(document.querySelectorAll("button")).some(button => button.textContent === "Take control" && !button.disabled)',
  );
  click("button", "Take control");
  browser("wait", "--text", "You have control");
  // Device clipboard permissions vary; exercise both successful access and its manual fallback.
  evaluate(`Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
    readText:async () => 'First line 🌍\\n第二行',
    writeText:async text => {window.carmelCopied = text;}
  }});`);
  click("button", "Paste");
  browser("wait", "--text", "Pasted into browser");
  click("button", "Copy selection");
  browser("wait", "--fn", `window.carmelCopied === 'First line 🌍\\n第二行'`);
  evaluate(
    `window.carmelCopied = ''; document.querySelector('textarea[aria-label="Remote browser keyboard input"]').focus();`,
  );
  browser("press", "Control+c");
  browser("wait", "--fn", `window.carmelCopied === 'First line 🌍\\n第二行'`);
  evaluate(
    `const data = new DataTransfer(); data.setData('text/plain','Pasted with keyboard 🌍'); document.querySelector('textarea[aria-label="Remote browser keyboard input"]').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));`,
  );
  browser(
    "wait",
    "--fn",
    'Array.from(document.querySelectorAll("button")).some(button => button.textContent.includes("Copy selection") && !button.disabled)',
  );
  click("button", "Copy selection");
  browser("wait", "--fn", `window.carmelCopied === 'Pasted with keyboard 🌍'`);
  evaluate(
    `navigator.clipboard.readText = async () => {throw new Error('Permission denied')}; navigator.clipboard.writeText = async () => {throw new Error('Permission denied')};`,
  );
  click("button", "Paste");
  browser("wait", "#browser-text");
  browser("fill", "#browser-text", "Manual fallback\nmultiline");
  click("button", "Send text");
  browser("wait", "--fn", 'document.querySelector("#browser-text").value === ""');
  click("button", "Copy selection");
  browser("wait", "#browser-copied-text");
  assert.equal(
    evaluate('document.querySelector("#browser-copied-text").value'),
    "Manual fallback\nmultiline",
  );
  assert.ok(
    !evaluate<string>('document.querySelector(".agent-chat-host").innerText').includes(
      "Manual fallback",
    ),
  );
  click("button", "Resume agent");
  browser("wait", "--text", "Agent has control");
  assert.equal(evaluate('document.querySelector("#browser-copied-text")'), null);
  clickSelector('header button[aria-label="Close browser"]');
});

test("a task conversation returns to its run history and keeps it open after reload", () => {
  open(agentPath(`sessions/${fixture.taskSessionId}`));
  click("link", "Run history");
  browser("wait", "--url", "**/schedules?task=browser-task");
  click("link", "Open conversation");
  browser("wait", "--url", `**/sessions/${fixture.taskSessionId}`);
  click("link", "Run history");
  browser("reload");
  browser("wait", "--text", "Open conversation");
  assert.equal(
    evaluate<boolean>(
      `Boolean(document.querySelector('button[aria-label^="Run history for"][aria-expanded="true"]'))`,
    ),
    true,
  );
});

test("failed issue loading shows an error and Retry instead of an empty list", () => {
  const url = `${fixture.url}/api/agents/${fixture.agentId}/issues`;
  browser("network", "route", url, "--abort");
  try {
    open(agentPath("tasks"));
    browser("wait", "--text", "Unable to load tasks");
    assert.match(snapshot(), /button "Retry"/);
    assert.equal(evaluate<boolean>('document.body.innerText.includes("No queued work")'), false);
  } finally {
    browser("network", "unroute", url);
  }
  click("button", "Retry");
  browser("wait", "--fn", '!document.body.innerText.includes("Unable to load tasks")');
  click("tab", "Backlog");
  // Retry clears the error before the response and route transition finish.
  browser("wait", `[role="tabpanel"] a[href^="${agentPath(`tasks/${fixture.backlogIssueId}`)}"]`);
  assert.match(snapshot(), /Explain backups/);
});

test("failed task loading can be retried and successful edits are not reported as failures when refresh fails", () => {
  const url = `${fixture.url}/api/agents/${fixture.agentId}/tasks`;
  browser("network", "route", url, "--abort");
  try {
    open(agentPath("schedules"));
    browser("wait", "--text", "Unable to load schedules");
    assert.equal(
      evaluate<boolean>('document.body.innerText.includes("No scheduled tasks")'),
      false,
    );
  } finally {
    browser("network", "unroute", url);
  }
  click("button", "Retry");
  browser("wait", "--text", fixture.taskName);
  click("button", `Edit ${fixture.taskName}`);
  browser("find", "label", "Prompt", "fill", "An edit accepted before refresh fails.");
  browser("network", "route", url, "--abort");
  try {
    click("button", "Save schedule");
    browser("wait", "--text", "Unable to load schedules");
    assert.equal(
      evaluate<boolean>('document.body.innerText.includes("Unable to save schedule")'),
      false,
    );
    assert.equal(evaluate<boolean>('Boolean(document.querySelector("#task-name"))'), false);
  } finally {
    browser("network", "unroute", url);
  }
  click("button", "Retry");
  browser("wait", "--fn", '!document.body.innerText.includes("Unable to load schedules")');
  click("button", `Edit ${fixture.taskName}`);
  assert.equal(value("#task-prompt"), "An edit accepted before refresh fails.");
  click("button", "Cancel");
});

test("chat controls fit narrow touch screens with reasoning and long model names", () => {
  assert.equal(evaluate<boolean>('matchMedia("(pointer: coarse)").matches'), true);
  for (const path of [
    agentPath("home"),
    agentPath("sessions/new"),
    agentPath(`sessions/${fixture.taskSessionId}`),
  ]) {
    open(path);
    browser("wait", ".agent-chat-host textarea");
    for (const [width, height] of [
      [320, 740],
      [390, 844],
      [430, 932],
      [844, 390],
      [1440, 900],
    ]) {
      browser("set", "viewport", String(width), String(height));
      const failures = evaluate<string[]>(`(() => {
        const failures = [];
        const composer = document.querySelector('.agent-chat-host textarea').parentElement;
        const bounds = composer.getBoundingClientRect();
        const controls = [...composer.querySelectorAll('button, [role="combobox"]')]
          .filter(element => element.getClientRects().length)
          .map(element => ({ element, rect: element.getBoundingClientRect(), label: element.getAttribute('aria-label') || element.title }));
        if (controls.length < 5) failures.push('Missing composer controls');
        for (const [index, control] of controls.entries()) {
          const { rect, label, element } = control;
          if (rect.left < bounds.left || rect.right > bounds.right || rect.top < bounds.top || rect.bottom > bounds.bottom) failures.push(label + ' outside composer');
          if (rect.height < 40) failures.push(label + ' below touch height');
          for (const child of element.querySelectorAll('svg, span')) {
            const childRect = child.getBoundingClientRect();
            if (childRect.width && (childRect.left < rect.left || childRect.right > rect.right)) failures.push(label + ' has overflowing content');
          }
          for (const other of controls.slice(index + 1)) {
            if (rect.left < other.rect.right && rect.right > other.rect.left && rect.top < other.rect.bottom && rect.bottom > other.rect.top) failures.push(label + ' overlaps ' + other.label);
          }
        }
        if (innerWidth === 1440 && controls.some(control => control.rect.top !== controls[0].rect.top)) failures.push('Desktop toolbar wraps');
        if (document.documentElement.scrollWidth > innerWidth) failures.push('Page overflows horizontally');
        if (document.querySelector('header h2').getBoundingClientRect().width < 40) failures.push('Header title is squeezed out');
        return failures;
      })()`);
      assert.deepEqual(failures, [], `${path} at ${width}×${height}`);
    }
    // Sample the first layout after a workspace-sized resize in the same browser
    // call, so CLI latency cannot hide briefly overflowing animated controls.
    const resizeFailures = evaluate<string[]>(`(() => {
      const composer = document.querySelector('.agent-chat-host textarea').parentElement;
      const modelButton = composer.querySelector('button[aria-label^="Choose model"]');
      const originalWidth = composer.style.width;
      modelButton.getBoundingClientRect();
      composer.style.width = '280px';
      try {
        const bounds = modelButton.getBoundingClientRect();
        return [...modelButton.querySelectorAll('svg, span')].filter(child => {
          const rect = child.getBoundingClientRect();
          return rect.width && (rect.left < bounds.left || rect.right > bounds.right);
        }).map(child => child.tagName + ' overflows the model chooser during resize');
      } finally {
        composer.style.width = originalWidth;
      }
    })()`);
    assert.deepEqual(resizeFailures, [], `${path} during composer resize`);
    browser("set", "viewport", "320", "740");
    click("combobox", "Thinking level");
    click("option", "High");
    browser(
      "wait",
      "--fn",
      'document.querySelector(\'[role="combobox"][aria-label="Thinking level"]\')?.textContent.trim() === "High"',
    );
    assert.match(snapshot(), /combobox "Thinking level".*High/);
    clickSelector('.agent-chat-host button[aria-label^="Choose model"]');
    browser("wait", '[role="dialog"]');
    assert.match(browser<{ snapshot: string }>("snapshot").snapshot, /Select model/);
    browser("press", "Escape");
    browser("fill", 'textarea[aria-label="Message"]', "A mobile draft");
    assert.equal(
      browser<{ enabled: boolean }>("is", "enabled", 'button[aria-label="Send"]').enabled,
      true,
    );
  }
});

test(
  "a restarted session offers recovery and Stop clears its pending checkpoint",
  { timeout: 60_000 },
  () => {
    browser("set", "viewport", "375", "812");
    open(agentPath(`sessions/${fixture.pendingSessionId}`));
    browser("wait", "--text", "This conversation has unfinished work.");
    assert.match(snapshot(), /button "Resume"/);
    assert.match(snapshot(), /button "Stop"/);
    assert.equal(
      evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"),
      true,
    );
    click("button", "Stop");
    browser(
      "wait",
      "--fn",
      "!document.body.innerText.includes('This conversation has unfinished work.')",
    );
    browser("reload");
    browser("wait", 'textarea[placeholder="Type a message..."]');
    assert.doesNotMatch(snapshot(), /button "Resume"/);
    assert.equal(
      evaluate<number>("document.querySelectorAll('.agent-chat-host textarea').length"),
      1,
    );
  },
);

test("Knowledge settings persist and Knowledge has no memory editor", { timeout: 90_000 }, () => {
  browser("set", "viewport", "1280", "900");
  open(agentPath("knowledge"));
  browser("wait", "--text", "Knowledge is off");
  assert.doesNotMatch(snapshot(), /link "Knowledge"/);
  click("link", "Knowledge settings");
  browser("wait", "--url", `**${agentPath("settings/knowledge")}`);
  browser("wait", "#knowledge-enabled");
  assert.equal(evaluate<string>('document.querySelector("h1").textContent'), "Agent settings");
  assert.equal(evaluate<number>('document.querySelectorAll("footer button").length'), 0);
  clickSelector("#knowledge-enabled");
  click("option", "On");
  click("button", "Save settings");
  browser("wait", "--text", "Knowledge settings saved.");
  browser("open", `${fixture.url}${agentPath("settings/knowledge")}`);
  browser("wait", "#knowledge-enabled");
  assert.match(snapshot(), /combobox "Knowledge".*On/);
  click("link", "General");
  click("link", "Knowledge");
  browser("wait", "#knowledge-enabled");
  click("link", "Open knowledge");
  browser("wait", `nav[aria-label="Agent work"] a[href="${agentPath("knowledge")}"]`);
  assert.deepEqual(
    evaluate(
      `Array.from(document.querySelectorAll('nav[aria-label="Agent work"] a[title]'), link => link.title)`,
    ),
    ["Home", "Tasks", "Schedules", "Knowledge"],
  );
  open(`/agents/${fixture.secondAgentId}/knowledge`);
  browser("wait", "--text", "Knowledge is off");
  assert.doesNotMatch(snapshot(), /link "Knowledge"/);
  open(agentPath("knowledge"));
  browser("wait", `nav[aria-label="Agent work"] a[href="${agentPath("knowledge")}"]`);
  assert.doesNotMatch(snapshot(), /New memory|Saved memories|Edit memory/);
  browser("set", "viewport", "375", "812");
  assert.equal(
    evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"),
    true,
  );
  browser("set", "viewport", "1280", "900");
  click("link", "Knowledge settings");
  browser("wait", "#knowledge-enabled");
  clickSelector("#knowledge-enabled");
  click("option", "Off");
  click("button", "Save settings");
  browser("wait", "--text", "Knowledge settings saved.");
  click("link", "Open knowledge");
  browser("wait", "--text", "Knowledge is off");
  assert.doesNotMatch(snapshot(), /link "Knowledge"/);
});

test("Home shows compact issue cards and opens evidence in the same app while preserving drafts", () => {
  const homePath = `/agents/${fixture.secondAgentId}/home`;
  for (const width of [1280, 390]) {
    browser("set", "viewport", String(width), "900");
    open(homePath);
    browser("wait", `[data-home-issue="${fixture.homeIssueId}"]`);
    browser("wait", `[data-home-issue="${fixture.homeReviewIssueId}"]`);
    assert.match(
      evaluate<string>(
        `document.querySelector('[data-home-issue="${fixture.homeIssueId}"]').textContent`,
      ),
      /Needs input/,
    );
    assert.match(
      evaluate<string>(
        `document.querySelector('[data-home-issue="${fixture.homeReviewIssueId}"]').textContent`,
      ),
      /In review/,
    );
    assert.doesNotMatch(
      evaluate<string>('document.querySelector("[data-chat-history]").innerText'),
      /Client scan|KUBECONFIG|needs_input|Checks, artifacts, and uncertainty/,
    );
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    browser("wait", 'textarea[aria-label="Message"]');
    browser("fill", 'textarea[aria-label="Message"]', "You can install the missing clients.");
    click("link", "Open task: Check k3s cluster health");
    browser("wait", "--url", `**/tasks/${fixture.homeIssueId}?from=home`);
    browser("wait", "--text", "A read-only kubeconfig is needed.");
    assert.match(snapshot(), /tab "Conversation" \[selected/);
    click("tab", "Result");
    browser("wait", "--text", "Verification & evidence");
    browser("wait", "--text", "Client scan: kubectl is missing.");
    click("link", "Second agent / Home");
    browser("wait", "--url", `**${homePath}`);
    waitForValue('textarea[aria-label="Message"]', "You can install the missing clients.");
    assert.equal(
      evaluate(
        `Array.from(document.querySelectorAll('a')).find(link => link.textContent === 'a read-only cluster check').getAttribute('target')`,
      ),
      null,
    );
    click("link", "a read-only cluster check");
    browser("wait", "--url", `**/tasks/${fixture.homeIssueId}?from=home`);
    click("link", "Second agent / Home");
    browser("wait", "--url", `**${homePath}`);
    waitForValue('textarea[aria-label="Message"]', "You can install the missing clients.");
    click("button", "New context");
    browser("wait", '[role="separator"][aria-label="New context"]');
    assert.equal(
      evaluate(`Boolean(document.querySelector('[data-home-issue="${fixture.homeIssueId}"]'))`),
      true,
    );
    assert.equal(
      evaluate(
        `document.querySelector('[role="separator"][aria-label="New context"]').getBoundingClientRect().height < 48`,
      ),
      true,
    );
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    waitForValue('textarea[aria-label="Message"]', "You can install the missing clients.");
    browser("fill", 'textarea[aria-label="Message"]', "");
  }
});

test("language selection updates settings in place and persists across reload and navigation", (t) => {
  t.after(() => {
    evaluate(`localStorage.setItem('carmel-agent-language', 'en')`);
    browser("reload");
    browser("wait", "--text", "Save appearance");
  });
  browser("open", `${fixture.url}/settings/appearance`);
  browser("wait", '[role="combobox"]#appearance-theme');
  clickSelector('[role="combobox"]#appearance-theme');
  click("option", "Dark");

  const selectLanguage = (label: string, option: string) => {
    browser("find", "label", label, "click");
    click("option", option);
  };
  selectLanguage("Language", "日本語");
  browser("wait", "--text", "外観を保存");
  assert.equal(evaluate("document.documentElement.lang"), "ja");
  assert.equal(
    evaluate(`document.querySelector('#appearance-theme').textContent.trim()`),
    "ダーク",
  );
  assert.match(snapshot(), /モデル/);

  selectLanguage("言語", "简体中文");
  browser("wait", "--text", "保存外观");
  assert.equal(evaluate("document.documentElement.lang"), "zh-Hans");
  assert.equal(evaluate(`document.querySelector('#appearance-theme').textContent.trim()`), "深色");
  assert.match(snapshot(), /模型/);

  selectLanguage("语言", "繁體中文");
  browser("wait", "--text", "儲存外觀");
  assert.equal(evaluate("document.documentElement.lang"), "zh-Hant");
  assert.equal(evaluate(`document.querySelector('#appearance-theme').textContent.trim()`), "深色");
  assert.equal(evaluate(`localStorage.getItem('carmel-agent-language')`), "zh-Hant");
  browser("reload");
  browser("wait", "--text", "儲存外觀");
  assert.equal(evaluate("document.documentElement.lang"), "zh-Hant");
  click("link", "帳號");
  browser("wait", "--text", "登出");
  click("link", "外觀");
  browser("wait", "--text", "儲存外觀");
  selectLanguage("語言", "English");
  browser("wait", "--text", "Save appearance");
  assert.equal(evaluate("document.documentElement.lang"), "en");
});

test("collaboration settings enable outgoing calls without configuring the receiving agent", () => {
  browser("open", `${fixture.url}${agentPath("settings/collaboration")}`);
  browser("wait", 'button[role="switch"]');
  assert.match(snapshot(), /Consultations/);
  evaluate(`document.querySelector('button[role="switch"]').click()`);
  browser(
    "wait",
    "--fn",
    `document.querySelector('button[role="switch"]').getAttribute('aria-checked') === 'true'`,
  );
  browser("reload");
  browser(
    "wait",
    "--fn",
    `document.querySelector('button[role="switch"]')?.getAttribute('aria-checked') === 'true'`,
  );
  const saved = evaluate<{ direction: string; capabilities: { consult: boolean } }[]>(
    `fetch('/api/agents/${fixture.agentId}/collaboration-connections').then(response => response.json())`,
  );
  assert.ok(saved.some((row) => row.direction === "outgoing" && row.capabilities.consult));
  assert.ok(!saved.some((row) => row.direction === "incoming" && row.capabilities.consult));
  assert.doesNotMatch(snapshot(), /Allow requests from this agent/);
  const reverse = evaluate<{ peerAgentId: string; capabilities: { consult: boolean } }[]>(
    `fetch('/api/agents/${fixture.secondAgentId}/collaboration-connections').then(response => response.json())`,
  );
  assert.ok(
    !reverse.some((row) => row.peerAgentId === fixture.agentId && row.capabilities.consult),
  );
});

test("Home collaboration replies show agent names and expandable cards for new and saved notices", (t) => {
  t.after(() => browser("set", "viewport", "1280", "900"));
  for (const width of [1280, 320]) {
    browser("set", "viewport", String(width), "900");
    open(`/agents/${fixture.secondAgentId}/home`);
    const card = '[data-collaboration-reply="collaboration_browser_reply"]';
    browser("wait", card);
    browser("wait", '[data-collaboration-reply="collaboration_legacy_reply"]');
    const text = evaluate<string>(`document.querySelector('${card}').textContent`);
    assert.match(text, /Browser test agent/);
    assert.doesNotMatch(text, /agent_|collaboration_|Old agent name/);
    assert.match(
      evaluate<string>(
        `document.querySelector('[data-collaboration-reply="collaboration_legacy_reply"]').textContent`,
      ),
      /Browser test agent/,
    );
    assert.equal(
      evaluate(
        `document.querySelector('${card} [data-reply-content]').classList.contains('line-clamp-3')`,
      ),
      true,
    );
    clickSelector(`${card} button[aria-expanded="false"]`);
    browser("wait", `${card} button[aria-expanded="true"]`);
    assert.equal(
      evaluate(
        `document.querySelector('${card} [data-reply-content]').classList.contains('line-clamp-3')`,
      ),
      false,
    );
    assert.equal(evaluate("document.documentElement.scrollWidth <= innerWidth"), true);
    clickSelector(`${card} button[aria-expanded="true"]`);
    clickSelector(`${card} a`);
    browser(
      "wait",
      "--url",
      `**/tasks/${fixture.reviewIssueId}?from=home&fromAgent=${fixture.secondAgentId}`,
    );
    click("link", "Second agent / Home");
    browser("wait", "--url", `**/agents/${fixture.secondAgentId}/home`);
  }
});

test("completed collaborations stay with their original turn across later messages and reload", () => {
  open(agentPath(`sessions/${fixture.collaborationSessionId}`));
  const card = '[data-collaboration-activity="collaboration_timeline"]';
  for (let visit = 0; visit < 2; visit++) {
    browser("wait", card);
    browser("wait", "--text", "Latest unrelated answer");
    const text = evaluate<string>('document.querySelector("[data-chat-history]").innerText');
    assert.ok(text.indexOf("Start collaboration") < text.indexOf("Answered"));
    assert.ok(text.indexOf("Answered") < text.indexOf("Original collaboration result"));
    assert.ok(
      text.indexOf("Original collaboration result") < text.indexOf("Later follow-up message"),
    );
    assert.ok(text.indexOf("Later follow-up message") < text.indexOf("Latest unrelated answer"));
    assert.equal(evaluate(`document.querySelectorAll('${card}').length`), 1);
    if (visit === 0) browser("reload");
  }
});

test("retrying a message removes collaboration activity from the discarded branch", () => {
  open(agentPath(`sessions/${fixture.collaborationSessionId}`));
  const card = '[data-collaboration-activity="collaboration_timeline"]';
  browser("wait", card);
  evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (input, init) => String(input).endsWith('/api/agents/${fixture.agentId}/run')
      ? Promise.resolve(Response.json({error: 'Fixture retry paused after truncation'}, {status: 400}))
      : original(input, init);
  })()`);
  clickSelector('button[aria-label="Retry from this message"]');
  browser("wait", "--text", "Fixture retry paused after truncation");
  assert.equal(evaluate(`document.querySelector('${card}') === null`), true);
  browser("reload");
  browser("wait", "--text", "Start collaboration");
  assert.equal(evaluate(`document.querySelector('${card}') === null`), true);
  const retained = evaluate<{ id: string }[]>(
    `fetch('/api/agents/${fixture.agentId}/collaborations').then(response => response.json())`,
  );
  assert.ok(retained.some((row) => row.id === "collaboration_timeline"));
});

test("agent mentions select permitted collaborators and backspacing to an at sign does not open the picker", () => {
  open(agentPath(`sessions/${fixture.collaborationSessionId}`));
  browser("wait", 'textarea[aria-label="Message"]');
  const saved = evaluate<{ ok: boolean }>(
    `fetch('/api/agents/${fixture.agentId}/collaboration-connections', {method:'PUT', headers:{'Content-Type':'application/json'}, body:JSON.stringify({peerAgentId:'${fixture.secondAgentId}',direction:'outgoing',capabilities:{consult:true,createTask:false,queueTask:false}})}).then(response=>({ok:response.ok}))`,
  );
  assert.equal(saved.ok, true);
  browser("fill", 'textarea[aria-label="Message"]', "@aaa");
  browser("press", "Backspace");
  browser("press", "Backspace");
  browser("press", "Backspace");
  assert.equal(value('textarea[aria-label="Message"]'), "@");
  assert.equal(evaluate('document.querySelector("[role=dialog] [cmdk-input]") === null'), true);
  browser("fill", 'textarea[aria-label="Message"]', "Ask ");
  browser("keyboard", "type", "@");
  browser("wait", '[role="dialog"] [cmdk-input]');
  const option = `[cmdk-item][data-value="agent:${fixture.secondAgentId}:Second agent"]`;
  browser("wait", option);
  browser("fill", "[cmdk-input]", "Second agent");
  clickSelector(option);
  waitForValue('textarea[aria-label="Message"]', 'Ask @"Second agent" ');
  browser("reload");
  waitForValue('textarea[aria-label="Message"]', 'Ask @"Second agent" ');
  evaluate(
    `(() => { const original=window.fetch; window.fetch=(input,init)=> { if(String(input).endsWith('/run')) { window.agentMentionSubmission=JSON.parse(init.body); return Promise.resolve(Response.json({error:'Agent mention fixture rejection'},{status:400})); } return original(input,init); }; })()`,
  );
  click("button", "Send");
  browser("wait", "--text", "Agent mention fixture rejection");
  assert.deepEqual(evaluate("window.agentMentionSubmission.promptInput.references"), [
    { kind: "agent", agentId: fixture.secondAgentId, label: "Second agent" },
  ]);
});

test("providers are added and edited in a dialog with provider-specific fields", () => {
  browser("open", `${fixture.url}/settings/providers`);
  browser("wait", "--text", "No providers yet");
  click("button", "Add provider");
  browser("wait", '[role="dialog"]');
  assert.equal(evaluate('document.querySelector("#provider-api-key") === null'), true);

  clickSelector("#provider-type");
  click("option", "Ollama");
  waitForValue("#provider-base-url", "http://localhost:11434/v1");
  assert.equal(evaluate('document.querySelector("#provider-api-key") === null'), true);

  clickSelector("#provider-type");
  click("option", "Anthropic");
  browser("wait", "#provider-api-key");
  assert.equal(value("#provider-base-url"), "");
  assert.equal(
    evaluate<string>('document.querySelector("#provider-base-url").placeholder'),
    "https://api.anthropic.com",
  );
  click("radio", "Sign in with account");
  browser("wait", "--text", "Add and sign in");
  click("radio", "API key");

  browser("fill", "#provider-label", "Browser test Anthropic");
  browser("fill", "#provider-api-key", "sk-browser-test");
  click("button", "Add provider");
  browser("wait", "--fn", 'document.querySelector("[role=dialog]") === null');
  browser("wait", "--text", "Browser test Anthropic");
  assert.match(
    evaluate<string>(
      "document.querySelector('[data-settings-content]')?.innerText ?? document.body.innerText",
    ),
    /Anthropic · 0 models/,
  );

  click("button", "Browser test Anthropic", false);
  browser("wait", "--text", "Edit provider");
  assert.equal(evaluate('document.querySelector("#provider-type").disabled'), true);
  assert.match(
    evaluate<string>('document.querySelector("#provider-api-key").placeholder'),
    /^Saved/,
  );
  click("button", "Cancel");
  browser("wait", "--fn", 'document.querySelector("[role=dialog]") === null');
});

test("OpenAI-compatible providers take a base URL, an API, and described models", () => {
  browser("open", `${fixture.url}/settings/providers`);
  click("button", "Add provider");
  browser("wait", '[role="dialog"]');
  clickSelector("#provider-type");
  click("option", "OpenAI-compatible");
  browser("wait", "#provider-api");
  assert.equal(
    evaluate<string>('document.querySelector("#provider-api-key").placeholder'),
    "Optional",
  );
  assert.equal(
    evaluate('[...document.querySelectorAll("[role=dialog] button[type=submit]")].at(-1).disabled'),
    true,
  );
  clickSelector("#provider-api");
  click("option", "Responses");
  browser("fill", "#provider-label", "Browser test vLLM");
  browser("fill", "#provider-base-url", "http://127.0.0.1:9/v1");
  click("button", "Add provider");
  browser("wait", "--fn", 'document.querySelector("[role=dialog]") === null');
  browser("wait", "--text", "Browser test vLLM");
  assert.doesNotMatch(
    evaluate<string>("document.querySelector('[data-settings-content]')?.innerText ?? ''"),
    /Browser test vLLM\s*No API key/,
  );

  click("button", "Browser test vLLM", false);
  browser("wait", "--text", "Edit provider");
  assert.match(evaluate<string>('document.querySelector("#provider-api").innerText'), /Responses/);
  click("button", "Cancel");
  browser("wait", "--fn", 'document.querySelector("[role=dialog]") === null');

  browser("open", `${fixture.url}/settings/models`);
  clickSelector('[aria-label="Model provider"]');
  click("option", "Browser test vLLM", false);
  browser("wait", "#custom-model-context-window");
  browser("fill", "#custom-model-id", "Qwen/Qwen3-8B");
  browser("fill", "#custom-model-context-window", "32768");
  clickSelector("#custom-model-reasoning");
  click("button", "Add model");
  browser("wait", "--text", "Qwen/Qwen3-8B");
  assert.equal(value("#custom-model-context-window"), "");
});
