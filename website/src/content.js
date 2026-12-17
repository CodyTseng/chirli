import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { posix, resolve } from "node:path";
import hljs from "highlight.js/lib/common";
import MarkdownIt from "markdown-it";

const root = resolve(process.cwd(), "..");
const read = (file) =>
  readFileSync(resolve(root, file), "utf8").replaceAll("\r\n", "\n");
export const repo = "https://github.com/CodyTseng/chirli";
const blob = repo + "/blob/main/";
export const groups = {
  "Getting started": [
    ["overview", "Overview", "home"],
    ["tutorial", "Your first bot", "rocket", "docs/TUTORIAL.md"],
  ],
  Examples: [
    ["meetup", "Meetup bot", "people", "README.md"],
    ["shopping", "Shopping list bot", "bag", "examples/shopping.md"],
    ["examples", "More examples", "grid", "examples/README.md"],
  ],
  Guides: [
    ["sessions", "Sessions", "chat", "docs/SESSIONS.md"],
    ["public", "Public events", "radio", "docs/PUBLIC.md"],
    ["access", "Access control", "shield", "docs/ACCESS.md"],
    ["relays", "Relays", "nodes", "docs/RELAYS.md"],
    ["storage", "Storage", "db", "docs/STORAGE.md"],
    ["recovery", "Recovery", "refresh", "docs/RECOVERY.md"],
    ["live", "Running a bot", "terminal", "examples/live/README.md"],
  ],
  Reference: [
    ["api", "API reference", "code", "docs/API.md"],
    ["commands", "Command definitions", "command", "docs/NIP-CD.md"],
    ["signers", "Signers", "pen", "docs/SIGNERS.md"],
    ["protocols", "Interoperability", "layers", "docs/INTEROPERABILITY.md"],
  ],
  Project: [
    ["architecture", "Architecture", "tree", "ARCHITECTURE.md"],
    ["security", "Security", "lock", "SECURITY.md"],
    ["contributing", "Contributing", "people", "CONTRIBUTING.md"],
  ],
};
export const pages = Object.values(groups).flat();
const byFile = new Map(pages.slice(1).map(([id, , , file]) => [file, id]));
const md = new MarkdownIt({ html: true });
const esc = md.utils.escapeHtml;
const icon = (name) =>
  `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const language = {
  js: "JavaScript",
  json: "JSON",
  ts: "TypeScript",
  sh: "Shell",
  dotenv: "Environment",
  text: "Text",
};
function codebox(code, lang) {
  const body =
    hljs.getLanguage(lang) && lang !== "text"
      ? hljs.highlight(code, { language: lang }).value
      : esc(code);
  return `<div class="codebox"><div class="language">${esc(language[lang] ?? lang)}</div><button class="copy" aria-label="Copy code" title="Copy code">${icon("copy")}</button><pre tabindex="0"><code>${body}</code></pre></div>`;
}
md.renderer.rules.fence = (tokens, i) =>
  codebox(tokens[i].content.trimEnd(), tokens[i].info);
md.renderer.rules.table_open = () => '<div class="scroll"><table>';
md.renderer.rules.table_close = () => "</table></div>";
export function resolveLink(file, url, markdown = false) {
  const local = url.startsWith(blob);
  if (!local && /^(?:[\w+.-]+:|\/)/.test(url)) return url;
  const [path, anchor] = url.replace(blob, "").split("#");
  const source = local
    ? path
    : path
      ? posix.join(posix.dirname(file), path)
      : file;
  const id = byFile.get(source);
  const suffix = anchor ? "#" + anchor : "";
  if (id) return "/" + id + (markdown ? ".md" : "/") + suffix;
  assert(
    !source.startsWith("../") && existsSync(resolve(root, source)),
    `${file}: missing ${url}`,
  );
  const base = markdown
    ? "https://raw.githubusercontent.com/CodyTseng/chirli/main/"
    : blob;
  return base + source + suffix;
}

md.renderer.rules.link_open = (tokens, i, options, { file }, renderer) => {
  const token = tokens[i];
  token.attrSet("href", resolveLink(file, token.attrGet("href")));
  return renderer.renderToken(tokens, i, options);
};

export function pageSource([id, , , file]) {
  if (id === "overview" || id === "meetup") {
    const readme = read("README.md");
    const meetup = readme.indexOf("## A meetup bot");
    const tutorial = readme.indexOf("## Tutorial");
    const guides = readme.indexOf("## More examples and guides");
    assert(
      meetup > 0 && tutorial > meetup && guides > tutorial,
      "Missing README sections",
    );
    if (id === "overview")
      return (
        readme.slice(0, meetup).replace(/^# .*/, "# Chirli") +
        readme.slice(tutorial, guides)
      );
    return readme.slice(meetup, tutorial).replace(/^## /, "# ");
  }
  return read(file);
}

export function renderPage(page) {
  const [, , , file] = page;
  const source = pageSource(page);
  const env = { file };
  const tokens = md.parse(source, env);
  const sections = [];
  let section;
  for (const [i, t] of tokens.entries()) {
    if (t.type === "heading_open") {
      const title = tokens[i + 1].content;
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, "")
        .replaceAll(" ", "-");
      t.attrSet("id", slug);
      section = { slug, title, level: t.tag, text: "" };
      sections.push(section);
    } else if (section && (t.type === "inline" || t.type === "fence")) {
      section.text += t.content + " ";
    }
  }
  return { body: md.renderer.render(tokens, md.options, env), sections };
}
