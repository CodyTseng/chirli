import { documents } from "../markdown.js";

export function getStaticPaths() {
  return Array.from(documents(), ([filename, body]) => {
    const [document, ext] = filename.split(".");
    return { params: { document, ext }, props: { body } };
  });
}

export function GET({ params, props }) {
  const type = {
    md: "text/markdown",
    txt: "text/plain",
    xml: "application/xml",
  };
  return new Response(props.body, {
    headers: { "Content-Type": type[params.ext] + "; charset=utf-8" },
  });
}
