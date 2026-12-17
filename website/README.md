# Chirli documentation site

This Astro project builds a static website from the Chirli repository. Use a full checkout, Node.js 24 and npm. The site has its own lockfile and builds independently of the SDK.

## Build and preview

From the repository root, run:

```sh
cd website
npm ci
npm run build
npm run preview
```

Open the local URL printed by Astro. For development, run `npm run dev` instead. Refresh after editing Markdown outside this folder. The build checks page links, section anchors and search results. It writes only the website to `website/dist/`. The repository's top-level `dist/` contains the SDK.

## Read the docs with an AI agent

Give the agent `/llms.txt` on your docs domain. It lists the SDK version and links to each page by task. For a first bot, read `/tutorial.md`, then follow links to `/api.md` or a guide. Use `/llms-full.txt` to load the whole site in one request.

Each page links to its Markdown in the HTML head and in the **Markdown** link next to **Copy as Markdown**. The home page uses `/overview.md`. These files work without JavaScript and preserve the original code blocks. Links between guides open Markdown. Links to example source files open the raw files on GitHub.

## Search and link previews

Set `SITE_URL` to the public origin in your production build environment. Use the HTTPS address readers should see in search results, without a path. To test locally, run this from `website/` with your own domain in place of the example.

```sh
SITE_URL=https://docs.example.com npm run build
```

The build uses the same public address for canonical links, structured data, share previews and the HTML pages in `sitemap.xml`. The generated `robots.txt` links to that sitemap. On Cloudflare Pages, the generated [response headers](https://developers.cloudflare.com/pages/configuration/headers/) point each Markdown file to its HTML page for indexing. The search data and combined text carry `noindex` and remain available for direct requests.

- With only [`CF_PAGES_URL`](https://developers.cloudflare.com/pages/configuration/build-configuration/#environment-variables), AI links use that deployment. For an address like `https://abc123.example.pages.dev`, search and sharing use the stable `https://example.pages.dev` address. Set `SITE_URL` explicitly for a custom domain.
- Without either variable, local builds use root-relative links and omit canonical URLs, structured data, the sitemap and `robots.txt`.

## Deploy to Cloudflare Pages

Choose **Git integration** for automatic deployments or **Direct Upload** to publish from your computer. A Direct Upload project cannot later switch to Git integration. See [Cloudflare Pages upload options](https://developers.cloudflare.com/pages/get-started/direct-upload/).

### Git integration

Connect the repository to Pages and use these [build settings](https://developers.cloudflare.com/pages/configuration/build-configuration/).

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | `website` |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Node version | `NODE_VERSION=24` |
| Production environment variable | `SITE_URL` set to your public docs origin |

Keep the default build watch paths so changes to the Markdown outside `website/` also trigger builds. The site needs no server adapter, database, Nostr credentials or relay access.

### Direct Upload with Wrangler

Run the commands below from `website/` after `npm ci`. Replace `chirli-docs` with your Pages project name. Log in once, and skip project creation if the project already exists.

```sh
npx wrangler@4.175.0 login
npx wrangler@4.175.0 pages project create chirli-docs --production-branch main
```

Set `SITE_URL` in your shell before building or uploading. To build, check and upload to the production branch in one step, run:

```sh
npm run deploy -- --project-name chirli-docs --branch main
```

Use a different branch name for a preview deployment. Wrangler downloads on demand. For a manual dashboard upload, drag the contents of the built `dist/` folder as a ZIP with `index.html` at its root.

## Edit content

Edit the original Markdown to update the site.

- **Tutorial and homepage chapter links** come from [docs/TUTORIAL.md](../docs/TUTORIAL.md).
- **Meetup bot** uses the [A meetup bot section](../README.md#a-meetup-bot) of the repository README, up to the Tutorial heading.
- **Shopping list bot** uses [examples/shopping.md](../examples/shopping.md).

To add a page, register its route, label, icon and Markdown path in [src/content.js](src/content.js). Add a search title and description in [src/site.js](src/site.js). The AI index shares that description. Only registered pages are rendered. Links between pages resolve locally, while source files link to GitHub.
