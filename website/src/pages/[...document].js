import { pages } from "../content.js";
import headers from "../headers.txt?raw";
import { documents } from "../markdown.js";
import { canonicalOrigin as origin, pagePath } from "../site.js";

export function getStaticPaths() {
  const files = documents();
  // The Markdown is an alternate representation of the corresponding HTML.
  const canonicals = origin
    ? pages.map(
        ([id]) =>
          `/${id}.md\n  Link: <${origin}${pagePath(id)}>; rel="canonical"\n`,
      )
    : [];
  files.set("_headers", [headers, ...canonicals].join("\n"));
  return Array.from(files, ([document, body]) => ({
    params: { document },
    props: { body },
  }));
}

export function GET({ params, props }) {
  const ext = params.document.split(".").pop();
  const type = { md: "text/markdown", xml: "application/xml" };
  return new Response(props.body, {
    headers: {
      "Content-Type": (type[ext] ?? "text/plain") + "; charset=utf-8",
    },
  });
}
