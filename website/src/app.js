const $ = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];
$(".theme").onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  try {
    localStorage.setItem("chirli-theme", root.dataset.theme);
  } catch {}
};
function menu(open) {
  $("nav").classList.toggle("open", open);
  $(".menu").setAttribute("aria-expanded", String(open));
  $(".shade").hidden = !open;
}
$(".menu").onclick = () => menu($(".shade").hidden);
$(".shade").onclick = () => menu(false);
matchMedia("(max-width: 880px)").addEventListener("change", () => menu(false));

for (const button of all(".copy")) {
  const original = button.innerHTML;
  button.onclick = async () => {
    const code = button.nextElementSibling;
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      window.getSelection().selectAllChildren(code);
      button.textContent = "Selected";
    }
    setTimeout(() => {
      button.innerHTML = original;
    }, 1500);
  };
}
const copyPage = $(".copy-page");
if (copyPage && navigator.clipboard) {
  const label = copyPage.querySelector("span");
  const initial = label.textContent;
  let reset;
  copyPage.hidden = false;
  copyPage.onclick = async () => {
    clearTimeout(reset);
    copyPage.disabled = true;
    const source = $(".markdown-tools a");
    try {
      const text = fetch(source.href).then(async (response) => {
        if (!response.ok) throw new Error("Markdown unavailable");
        const body = await response.text();
        if (!body.startsWith("# ")) throw new Error("Invalid Markdown");
        return body;
      });
      // Start the clipboard write during the click, even on slow connections.
      if (window.ClipboardItem && navigator.clipboard.write) {
        const data = text.then(
          (body) => new Blob([body], { type: "text/plain" }),
        );
        await navigator.clipboard.write([
          new ClipboardItem({ "text/plain": data }),
        ]);
      } else {
        await navigator.clipboard.writeText(await text);
      }
      label.textContent = "Copied";
    } catch {
      label.textContent = "Open Markdown to copy";
      source.focus();
    } finally {
      copyPage.disabled = false;
      reset = setTimeout(() => {
        label.textContent = initial;
      }, 3000);
    }
  };
}

const links = all("aside a");
if (links.length) {
  const headings = links.map((a) => document.getElementById(a.hash.slice(1)));
  let current;
  const update = () => {
    const index = headings.findLastIndex(
      (h) => h.getBoundingClientRect().top < 120,
    );
    if (index === current) return;
    current = index;
    links.forEach((link, i) => link.classList.toggle("active", i === index));
  };
  update();
  window.addEventListener("scroll", update, { passive: true });
}
const dialog = $("dialog");
const input = $("dialog input");
const results = $(".results");
let index;
function search() {
  if (!index) return;
  const terms = input.value.toLowerCase().trim().split(/\s+/);
  results.replaceChildren();
  const hits = index
    .map((row) => {
      const title = row.title.toLowerCase();
      const haystack = title + " " + row.label.toLowerCase() + " " + row.text;
      if (!terms.every((t) => haystack.includes(t))) return null;
      const score =
        terms.filter((t) => title.includes(t)).length * 3 +
        Number(title.startsWith(terms[0]));
      return { ...row, score };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  const list = terms[0]
    ? hits.slice(0, 16)
    : hits.filter((row) => /^\/tutorial\/#\d+-/.test(row.href));
  for (const row of list) {
    const link = document.createElement("a");
    link.href = row.href;
    const label = document.createElement("small");
    label.textContent = row.label;
    link.append(label, row.title);
    link.onclick = () => dialog.close();
    results.append(link);
  }
  if (!list.length)
    results.textContent = "No results. Try a method name or a shorter phrase.";
  results.scrollTop = 0;
}
async function openSearch() {
  menu(false);
  dialog.showModal();
  input.focus();
  input.select();
  if (!index) {
    results.textContent = "Loading…";
    try {
      const response = await fetch("/search.json");
      index = await response.json();
    } catch {
      results.textContent =
        "Could not load search. Close and reopen to try again.";
      return;
    }
  }
  search();
}
$(".find").onclick = openSearch;
if (!/Mac|iPhone|iPad/.test(navigator.platform))
  $("kbd").textContent = "Ctrl K";
input.oninput = search;
dialog.onclick = (e) => {
  if (e.target === dialog) dialog.close();
};
dialog.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    dialog.close();
    return;
  }
  const links = all(".results a");
  const i = links.indexOf(document.activeElement);
  if (e.key === "Enter" && e.target === input) {
    e.preventDefault();
    links[0]?.click();
  }
  if (["ArrowDown", "ArrowUp"].includes(e.key)) {
    e.preventDefault();
    (links[i + (e.key === "ArrowDown" ? 1 : -1)] ?? input).focus();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") menu(false);
  if (
    (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) ||
    (e.key === "/" && !dialog.open)
  ) {
    e.preventDefault();
    openSearch();
  }
});
