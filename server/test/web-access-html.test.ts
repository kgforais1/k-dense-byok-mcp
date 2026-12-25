/**
 * Offline regression test for the HTML parsing chain behind `fetch_content`
 * and DuckDuckGo `web_search`.
 *
 * `server/package.json` overrides `linkedom` and `htmlparser2` to versions
 * outside the ranges their parents declare, so nothing upstream vouches for
 * the combination. These tests run the installed `pi-web-access` bundle, the
 * one the server loads, through its registered tools. Only `fetch` is
 * replaced; linkedom, htmlparser2, css-select, Readability, Turndown and
 * Defuddle are the real packages.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { webAccessPackageDir } from "../src/agent/web-access-bridge.ts";

interface ToolResult {
  content: { type: string; text?: string }[];
  isError?: boolean;
  details?: { title?: string };
}
interface Tool {
  name: string;
  execute(id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<ToolResult>;
}

// A literal public address, so the package's SSRF check needs no DNS lookup.
const PAGE_URL = "http://93.184.215.14/article";
const tools = new Map<string, Tool>();
let agentDir: string;

beforeAll(async () => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "kady-web-access-html-"));
  fs.writeFileSync(path.join(agentDir, "web-search.json"), JSON.stringify({ toolActivation: "eager" }));
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const entry = pathToFileURL(path.join(webAccessPackageDir(), "dist", "index.js")).href;
  const { default: register } = (await import(entry)) as { default: (pi: unknown) => unknown };
  // The extension registers handlers, commands and shortcuts too; only its
  // tools matter here.
  const pi = new Proxy(
    {
      registerTool: (tool: Tool) => {
        tools.set(tool.name, tool);
      },
      events: { on: () => vi.fn(), emit: vi.fn() },
    },
    { get: (target, key) => Reflect.get(target, key) ?? (() => undefined) },
  );
  await register(pi);
});

afterEach(() => vi.unstubAllGlobals());

afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(agentDir, { recursive: true, force: true });
});

/** Serve `html` for one host; any other request fails instead of going out. */
function serve(host: string, html: string) {
  const fetchStub = vi.fn((input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== host) return Promise.reject(new Error(`unexpected request to ${url.href}`));
    return Promise.resolve(new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }));
  });
  vi.stubGlobal("fetch", fetchStub);
  return fetchStub;
}

async function run(name: string, params: unknown): Promise<{ text: string; title?: string }> {
  const tool = tools.get(name);
  if (!tool) throw new Error(`${name} is not registered`);
  const result = await tool.execute("call", params, undefined, undefined, { hasUI: false, cwd: agentDir });
  const text = result.content.map((part) => part.text ?? "").join("\n");
  expect(result.isError, text).toBeFalsy();
  return { text, title: result.details?.title };
}

const FILLER = "Phantom measurements were repeated on three scanners and averaged. ".repeat(6);

describe("pi-web-access HTML parsing with the overridden parser packages", () => {
  it("turns an article into markdown through fetch_content", async () => {
    const fetchStub = serve(
      "93.184.215.14",
      `<!doctype html><html><head><title>Dose &amp; image quality</title>
        <script>if (a < b) { document.write("</p>script text"); }</script>
        <style>p > a { color: red }</style></head>
      <body><nav><ul><li><a href="/">Home</a></ul></nav>
      <article><h1>Dose &amp; image quality</h1>
        <p>${FILLER}See the <a href="/data?a=1&amp;b=2">raw data</a> at 5&nbsp;&mu;Gy &#128512;.</p>
        <h2>Method</h2>
        <ul><li>First <b>item</b><li>Second item</ul>
        <pre><code class="language-python">if x &lt; 1:
    y = 2</code></pre>
        <p>${FILLER}
        <p>${FILLER}
      </article></body></html>`,
    );
    const { text, title } = await run("fetch_content", { url: PAGE_URL });

    expect(fetchStub).toHaveBeenCalled();
    expect(title).toBe("Dose & image quality");
    expect(text).toMatch(/\[raw data\]\([^)]*\/data\?a=1&b=2\)/);
    expect(text).toMatch(/5\s\u03bcGy \u{1F600}/u);
    expect(text).toContain("## Method");
    // Unclosed <li> and <p> still come out as separate items and paragraphs.
    expect(text).toMatch(/^[-*]\s+First \*\*item\*\*\n[-*]\s+Second item\n\n/m);
    expect(text).toContain("if x < 1:\n    y = 2");
    expect(text.split("Phantom measurements").length - 1).toBe(18);
    expect(text).not.toContain("script text");
    expect(text).not.toContain("color: red");
  });

  it("falls back to Defuddle when Readability drops most of the page", async () => {
    // Readability strips short blocks whose class contains "share", which
    // leaves too little text here and sends the page through Defuddle.
    const site = (i: number) =>
      `<section class="data-share"><p>Site ${i} &amp; coil heating was recorded at every visit to the scanner.</p></section>`;
    serve(
      "93.184.215.14",
      `<html><head><title>Site report</title></head><body><article><h1>Site report</h1>
        <p>${FILLER.slice(0, 200)}</p>${Array.from({ length: 8 }, (_, i) => site(i)).join("")}
      </article></body></html>`,
    );
    const { text, title } = await run("fetch_content", { url: PAGE_URL });

    expect(title).toBe("Site report");
    for (let i = 0; i < 8; i++) {
      expect(text).toContain(`Site ${i} & coil heating was recorded at every visit to the scanner.`);
    }
  });

  it("parses DuckDuckGo results, skipping ads and unwrapping redirect links", async () => {
    const result = (cls: string, target: string, title: string, snippet: string) =>
      `<div class="result ${cls}"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}&amp;rut=x">${title}</a></h2>
       <a class="result__snippet">${snippet}</a></div>`;
    serve(
      "html.duckduckgo.com",
      `<html><body><div id="links">
        ${result("result--ad", "https://ads.example/", "Sponsored", "Buy now")}
        ${result("web-result", "https://example.org/mri?x=1&y=2", "MRI <b>safety</b> &amp; implants", "Fields &lt; 3&nbsp;T")}
        ${result("web-result", "https://example.com/ct", "CT dose", "Second snippet")}
      </div></body></html>`,
    );
    const { text } = await run("web_search", { query: "mri safety", provider: "duckduckgo", workflow: "none" });

    expect(text).toContain("MRI safety & implants");
    expect(text).toContain("https://example.org/mri?x=1&y=2");
    expect(text).toMatch(/Fields < 3\sT/);
    expect(text).toContain("https://example.com/ct");
    expect(text).not.toContain("Sponsored");
    expect(text).not.toContain("ads.example");
  });
});
