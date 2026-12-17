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
| Environment variable | `NODE_VERSION=24` |

Keep the default build watch paths so changes to the Markdown outside `website/` also trigger builds. The site needs no server adapter, database, Nostr credentials or relay access.

### Direct Upload with Wrangler

Run the commands below from `website/` after `npm ci`. Replace `chirli-docs` with your Pages project name. Log in once, and skip project creation if the project already exists.

```sh
npx wrangler@4.175.0 login
npx wrangler@4.175.0 pages project create chirli-docs --production-branch main
```

To build, check and upload to the production branch in one step, run:

```sh
npm run deploy -- --project-name chirli-docs --branch main
```

Use a different branch name for a preview deployment. Wrangler downloads on demand. For a manual dashboard upload, drag the contents of the built `dist/` folder as a ZIP with `index.html` at its root.

## Edit content

Edit the original Markdown to update the site.

- **Tutorial and homepage chapter links** come from [docs/TUTORIAL.md](../docs/TUTORIAL.md).
- **Meetup bot** uses the [A meetup bot section](../README.md#a-meetup-bot) of the repository README, up to the Tutorial heading.
- **Shopping list bot** uses [examples/shopping.md](../examples/shopping.md).

To add a page, register its route, label, icon and Markdown path in [src/content.js](src/content.js). Only registered pages are rendered. Links between pages resolve locally, while source files link to GitHub.
