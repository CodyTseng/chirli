import { readFileSync } from "node:fs";
import { groups, pages, pageSource, resolveLink } from "./content.js";
import { metadata, origin, canonicalOrigin, pagePath } from "./site.js";

const { version } = JSON.parse(readFileSync("../package.json", "utf8"));

function index() {
  const lines = [
    "# Chirli",
    "",
    `> Nostr bot framework for JavaScript and TypeScript. SDK ${version}, Node.js 24+, ES modules.`,
    "",
    "Start with the tutorial for a working bot or look up individual methods in the API reference. Before `bot.start()`, enable `dm: true` for DMs and use `bot.subscribe()` for public events. Both listeners are off by default.",
  ];
  for (const [group, items] of Object.entries(groups)) {
    lines.push("", "## " + group, "");
    for (const [id, label] of items)
      lines.push(
        `- [${label}](${origin}/${id}.md) · ${metadata[id].description}`,
      );
  }
  lines.push(
    "",
    "## Optional",
    "",
    `- [All documentation](${origin}/llms-full.txt) · All pages in one file.`,
  );
  return lines.join("\n") + "\n";
}

// Only rewrite link destinations in prose. Keep code and casing intact.
function markdown(page) {
  const file = page[3] ?? "README.md";
  return (
    pageSource(page)
      .trim()
      .replace(/(`+)[\s\S]*?\1|\]\(([^\s)]+)\)/g, (match, code, target) => {
        if (code) return match;
        const url = resolveLink(file, target, true);
        return "](" + (url.startsWith("/") ? origin : "") + url + ")";
      }) + "\n"
  );
}

export function documents() {
  const files = new Map(pages.map((page) => [page[0] + ".md", markdown(page)]));
  const sections = Array.from(
    files,
    ([path, body]) => `Source: ${origin}/${path}\n\n${body}`,
  );
  files.set("llms.txt", index());
  files.set(
    "llms-full.txt",
    [`# Chirli SDK ${version}\n`, ...sections].join("\n---\n\n"),
  );
  if (canonicalOrigin) {
    files.set("robots.txt", `Sitemap: ${canonicalOrigin}/sitemap.xml\n`);
    const urls = pages.map(
      ([id]) => `  <url><loc>${canonicalOrigin}${pagePath(id)}</loc></url>`,
    );
    files.set(
      "sitemap.xml",
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        ...urls,
        "</urlset>",
        "",
      ].join("\n"),
    );
  }
  return files;
}
