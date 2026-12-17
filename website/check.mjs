import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import MarkdownIt from "markdown-it";
import { pages, pageSource } from "./src/content.js";
import { canonicalOrigin, origin } from "./src/site.js";

const root = "dist";
const routes = new Map();
const links = [];
for (const file of readdirSync(root, { recursive: true })) {
  const route = "/" + file.replaceAll(sep, "/").replace(/index\.html$/, "");
  const ids = new Set();
  routes.set(route, ids);
  if (!file.endsWith(".html")) continue;
  const html = readFileSync(join(root, file), "utf8");
  assert(html.includes("<h1"), "No title: " + file);
  for (const [, id] of html.matchAll(/\sid="([^"]+)"/g)) {
    assert(!ids.has(id), `Duplicate ID ${id} on ${route}`);
    ids.add(id);
  }
  for (const [, href] of html.matchAll(/\s(?:href|src)="([^"]+)"/g))
    links.push([route, href]);
}
// Walk the same files a reader can fetch without running JavaScript.
const read = (path) => readFileSync(join(root, path), "utf8");
const md = new MarkdownIt();
const index = read("llms.txt");
const full = read("llms-full.txt");
const site = origin || "https://docs.invalid";
const codeBlocks = (text) =>
  md
    .parse(text, {})
    .filter((t) => t.type === "fence" || t.type === "code_block")
    .map((t) => [t.info, t.content]);
let examples = 0;
function collectLinks(path, text) {
  for (const token of md.parse(text, {})) {
    for (const child of token.children ?? []) {
      if (child.type !== "link_open") continue;
      const href = child.attrGet("href");
      assert(
        /^(https?:\/\/|\/)/.test(href),
        `Unresolved link in ${path}: ${href}`,
      );
      links.push([path, href]);
    }
  }
}
assert(!index.includes("undefined"), "Missing AI index description");
collectLinks("/llms.txt", index);
assert(index.includes(`(${origin}/llms-full.txt)`));
const headers = read("_headers").replaceAll("\r\n", "\n");
assert(headers.includes("/*.md\n  Content-Type: text/markdown"));
const missing = read("404.html");
assert(missing.includes('name="robots" content="noindex"'));
assert(!missing.includes('rel="canonical"'));
const sitemap = canonicalOrigin && read("sitemap.xml");
if (canonicalOrigin) {
  assert(read("robots.txt").includes(canonicalOrigin + "/sitemap.xml"));
  assert.equal(sitemap.match(/<loc>/g)?.length, pages.length);
  assert(routes.has("/logo.png"));
} else {
  assert(!routes.has("/sitemap.xml") && !routes.has("/robots.txt"));
}
const titles = new Set();
const summaries = new Set();
function checkMetadata(html, route, path) {
  const head = html.split("</head>")[0];
  const title = head.match(/<title>([^<]+)<\/title>/)?.[1];
  const description = head.match(/name="description" content="([^"]+)"/)?.[1];
  assert(title && !titles.has(title), "Missing or duplicate title: " + route);
  assert(
    description && !summaries.has(description),
    "Missing or duplicate description: " + route,
  );
  titles.add(title);
  summaries.add(description);
  assert(head.includes(`property="og:title" content="${title}"`), route);
  assert(
    head.includes(`property="og:description" content="${description}"`),
    route,
  );
  assert(!head.includes("noindex"), route);
  if (!canonicalOrigin) {
    assert(
      !head.includes('rel="canonical"') && !head.includes('property="og:url"'),
      route,
    );
    return;
  }
  const url = canonicalOrigin + route;
  assert(sitemap.includes(`<loc>${url}</loc>`), route);
  assert(headers.includes(`${path}\n  Link: <${url}>; rel="canonical"`), path);
  assert(head.includes(`rel="canonical" href="${url}"`), route);
  assert(head.includes(`property="og:url" content="${url}"`), route);
  assert(
    head.includes(`property="og:image" content="${canonicalOrigin}/logo.png"`),
    route,
  );
  const json = head.match(
    /<script type="application\/ld\+json">(.+?)<\/script>/s,
  );
  assert(json, "Missing structured data: " + route);
  const data = JSON.parse(json[1]);
  assert.equal(data.url, url);
  assert.equal(data["@type"], route === "/" ? "WebSite" : "TechArticle");
}
for (const page of pages) {
  const [id] = page;
  const route = id === "overview" ? "/" : `/${id}/`;
  const path = `/${id}.md`;
  const body = read(path);
  const html = read(route + "index.html");
  assert(
    html.includes(`rel="alternate" type="text/markdown" href="${path}"`),
    route,
  );
  assert(
    html.includes('href="/llms.txt"') && html.includes("Copy as Markdown"),
    route,
  );
  assert(index.includes(`(${origin}${path})`), `Missing index entry: ${path}`);
  checkMetadata(html, route, path);
  assert(
    body.startsWith("# ") &&
      full.includes(`Source: ${origin}${path}\n\n${body}`),
    path,
  );
  const blocks = codeBlocks(pageSource(page));
  assert.deepEqual(codeBlocks(body), blocks, `Code changed in ${path}`);
  examples += blocks.length;
  collectLinks(path, body);
  // Markdown fragments correspond to section IDs on the HTML page.
  routes.set(path, routes.get(route));
}
console.log(
  `Verified ${titles.size} page titles and descriptions${canonicalOrigin ? ", canonical URLs and structured data" : ""}.`,
);
console.log(
  `Verified ${pages.length} Markdown pages, ${examples} code blocks, AI index and full text.`,
);

const search = JSON.parse(readFileSync("dist/search.json", "utf8"));
for (const row of search) links.push(["/search.json", row.href]);
for (const [from, href] of links) {
  const url = new URL(href, site + from);
  if (url.origin !== site) continue;
  const ids = routes.get(url.pathname);
  assert(
    ids && (!url.hash || ids.has(decodeURIComponent(url.hash.slice(1)))),
    `Broken link on ${from}: ${href}`,
  );
}
console.log(
  `Verified ${search.length} search entries and local links in ${[...routes.keys()].filter((k) => k.endsWith("/")).length} pages.`,
);
