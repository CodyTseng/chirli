import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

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
const search = JSON.parse(readFileSync("dist/search.json", "utf8"));
for (const row of search) links.push(["/search.json", row.href]);
for (const [from, href] of links) {
  const url = new URL(href, "https://docs.invalid" + from);
  if (url.origin !== "https://docs.invalid") continue;
  const ids = routes.get(url.pathname);
  assert(
    ids && (!url.hash || ids.has(decodeURIComponent(url.hash.slice(1)))),
    `Broken link on ${from}: ${href}`,
  );
}
console.log(
  `Verified ${search.length} search entries and local links in ${[...routes.keys()].filter((k) => k.endsWith("/")).length} pages.`,
);
