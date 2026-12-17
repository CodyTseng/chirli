import { readFileSync } from "node:fs";
import { groups, pages, pageSource, resolveLink } from "./content.js";

const { version } = JSON.parse(readFileSync("../package.json", "utf8"));
const site = process.env.SITE_URL || process.env.CF_PAGES_URL;
export const origin = site ? new URL(site).origin : "";
if (
  site &&
  (!/^https?:\/\//.test(origin) || ![origin, origin + "/"].includes(site))
)
  throw new Error(
    "Use a site origin such as https://docs.example.com for SITE_URL",
  );

const summary = {
  overview: "Framework capabilities and the six tutorial chapters.",
  tutorial:
    "Build a TypeScript bot that handles public replies and encrypted DMs.",
  meetup: "Publish an event and answer public and private commands.",
  shopping: "Keep a separate shopping list for each sender.",
  examples: "Find runnable examples by task.",
  sessions: "Store state per private conversation or public thread.",
  public: "Filter notes and comments, target commands and follow threads.",
  access: "Restrict senders with middleware or check one command.",
  relays: "Configure relay roles, discovery and account announcements.",
  storage: "Choose a message backend and protect local data.",
  recovery: "Handle disconnects, history and delivery retries.",
  live: "Run and troubleshoot the repository’s live examples.",
  api: "Look up Bot options, methods, context, arguments and errors.",
  commands: "Publish, discover and parse NIP-CD command definitions.",
  signers: "Use a local key or remote signer.",
  protocols: "Understand NIP-17 and limited NIP-4E compatibility.",
  architecture: "Trace events from intake through dispatch and storage.",
  security: "Review security boundaries and report vulnerabilities.",
  contributing: "Build, test and contribute to Chirli.",
};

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
      lines.push(`- [${label}](${origin}/${id}.md) · ${summary[id]}`);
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
  if (origin) {
    files.set("robots.txt", `Sitemap: ${origin}/sitemap.xml\n`);
    const urls = pages.map(
      ([id]) =>
        `  <url><loc>${origin}/${id === "overview" ? "" : id + "/"}</loc></url>`,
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
