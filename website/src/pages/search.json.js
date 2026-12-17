import { pages, renderPage } from "../content.js";

export function GET() {
  return Response.json(
    pages.slice(1).flatMap((page) => {
      const [id, label] = page;
      return renderPage(page).sections.map(({ slug, title, text }) => ({
        href: `/${id}/#${slug}`,
        label,
        title,
        text: text.toLowerCase(),
      }));
    }),
  );
}
