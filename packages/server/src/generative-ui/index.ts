import { readFileSync } from "node:fs";
import type { Context } from "hono";
import { GENERATIVE_UI_LANGUAGE } from "@carmel-agent/shared";

const frame = readFileSync(new URL("./frame.html", import.meta.url), "utf8");

/**
 * The page is the same for everyone and holds no data: the chat posts a view's HTML into it.
 * `sandbox` gives it an opaque origin even when opened directly, and nothing in it can reach
 * the network. `allow-forms` only lets submit events fire; `form-action` blocks the submission.
 */
const FRAME_POLICY = [
  "sandbox allow-scripts allow-forms",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

export const serveGenerativeUiFrame = (c: Context) =>
  c.html(frame, 200, {
    "content-security-policy": FRAME_POLICY,
    "cache-control": "no-cache",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });

const fence = "```";

export const generativeUiInstructions = `Interactive views: your final answer may include HTML that runs inline in the chat, in a fenced code block with the language "${GENERATIVE_UI_LANGUAGE}":

${fence}${GENERATIVE_UI_LANGUAGE}
<label>Guests <input id="guests" type="number" value="4"></label>
<p>Total: <strong id="total"></strong></p>
<button id="use">Use this</button>
<script>
  const guests = document.getElementById("guests");
  const update = () => { document.getElementById("total").textContent = guests.value * 25; };
  guests.addEventListener("input", update);
  document.getElementById("use").addEventListener("click", () => chat.suggestMessage(\`Plan for \${guests.value} guests\`));
  update();
</script>
${fence}

- Use one when seeing or manipulating something beats reading it: calculators, comparisons, charts, explorable explanations. Otherwise answer in Markdown. Keep the key point in the text around it; the view may not be visible everywhere.
- Write a self-contained fragment with inline CSS and JavaScript. There is no network, storage, or remote resource: no CDN libraries, external images, or fetch.
- For charts, Chart.js 4 is already loaded as the global Chart: call new Chart(canvas, config) without a script tag. Colors, fonts, legends, and tooltips follow the theme, so leave them unset. To pick a series color use var(--chart-1) to var(--chart-8), in that order. Keep the default aspect ratio, use one value axis, label dates as plain categories (there is no time scale), and give each canvas role="img" and an aria-label stating the takeaway. State the key values in text or a small table, not only on hover. To update, change chart.data and call chart.update(). Use inline SVG for diagrams.
- It sits on the chat background and sizes to its content, so avoid page-level backgrounds, outer cards, fixed positioning, and viewport height units. It must work from 300px wide, in light and dark.
- Basic elements are already styled. Use the theme: --foreground, --muted-foreground, --background, --muted, --secondary, --border, --primary, --primary-foreground, --destructive, --radius, and --color-red, -orange, -yellow, -green, -cyan, -blue, -purple, -pink for accents.
- To let the user reply from it, call chat.suggestMessage(text) on a click, or put data-message="text" on a button. This only drafts the message for the user to review and send. Use ask_user_question instead when you need an answer to continue.
- Never ask for credentials in a view, and never put one in send_user_message, files, tasks, or messages to other agents.`;
