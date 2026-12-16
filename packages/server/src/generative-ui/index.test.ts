import test from "node:test";
import assert from "node:assert/strict";
import { replaceGenerativeUi } from "@carmel-agent/shared";

test("surfaces without views get only the surrounding text, including for a cut-off view", () => {
  const view = "```ui\n<script>const a = `x`;</script>\n```";
  assert.equal(
    replaceGenerativeUi(`Before\n\n${view}\n\nBetween\n\n${view}\n\nAfter`, "[view]"),
    "Before\n\n[view]\n\nBetween\n\n[view]\n\nAfter",
  );
  assert.equal(
    replaceGenerativeUi("Before\n\n~~~~ui\n<b>\n~~~\n~~~~\nAfter", ""),
    "Before\n\n\nAfter",
  );
  assert.equal(replaceGenerativeUi("Before\n\n```ui\n<b>cut off", "[view]"), "Before\n\n[view]");
  const code = "```uikit\nkeep\n```\n\n```html\n<b>keep</b>\n```";
  assert.equal(replaceGenerativeUi(code, "[view]"), code);
});
