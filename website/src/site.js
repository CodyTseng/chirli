// Prefer the public site over a per-deployment Cloudflare Pages URL.
const site = process.env.SITE_URL || process.env.CF_PAGES_URL;
export const origin = site ? new URL(site).origin : "";
if (
  site &&
  (!/^https?:\/\//.test(origin) || ![origin, origin + "/"].includes(site))
)
  throw new Error(
    "Use a site origin such as https://docs.example.com for SITE_URL",
  );

// Keep AI links on the requested build, even when a preview points to production for indexing.
export const canonicalOrigin = process.env.SITE_URL
  ? origin
  : origin.replace(/^https:\/\/[^.]+\.([\w-]+\.pages\.dev)$/, "https://$1");
export const pagePath = (id) => (id === "overview" ? "/" : `/${id}/`);

// Keep the sidebar labels short. Search results and the AI index need context.
export const metadata = {
  overview: {
    title: "Chirli | Nostr bot framework for JavaScript and TypeScript",
    description:
      "Build a Nostr bot with Chirli. Follow a TypeScript tutorial to post notes, reply in public threads and handle encrypted direct messages on Node.js.",
  },
  tutorial: {
    title: "Build your first Nostr bot with TypeScript",
    description:
      "Write a /hello command that works in public replies and encrypted DMs. Add middleware, validate arguments and remember conversations in six lessons.",
  },
  meetup: {
    title: "Meetup bot example for Nostr",
    description:
      "Announce a meetup on Nostr, answer /when in a public thread or DM and share directions only in private. Includes a complete TypeScript example.",
  },
  shopping: {
    title: "Shopping list bot with encrypted DMs",
    description:
      "Build a private shopping list bot in TypeScript. Let each sender add items by DM, view their own list with /list and start over with /clear.",
  },
  examples: {
    title: "Nostr bot examples in TypeScript",
    description:
      "Run Chirli examples for public mentions, private messages, command validation and delayed replies. Try them offline or connect a bot to Nostr relays.",
  },
  sessions: {
    title: "Conversation sessions in Nostr bots",
    description:
      "Use ctx.session to keep private conversations and public threads separate. Save state in SQLite or supply a custom session store.",
  },
  public: {
    title: "Public notes, comments and Nostr threads",
    description:
      "Subscribe to public Nostr events, route mentions to commands and read earlier replies in a thread. Learn which context is safe to share publicly.",
  },
  access: {
    title: "Sender allowlists and command permissions",
    description:
      "Limit who can use a Chirli bot with allowlist middleware, check permissions for one command and see what happens to denied messages.",
  },
  relays: {
    title: "Configure Nostr relays and DM inboxes",
    description:
      "Choose where your bot reads and publishes events. Learn how Chirli discovers DM inboxes, announces relay lists and tracks subscription health.",
  },
  storage: {
    title: "Message storage and SQLite encryption",
    description:
      "Configure SQLite for retained DMs, implement MessageStorage and learn how Chirli records public commands and recovers after a restart.",
  },
  recovery: {
    title: "Relay reconnection and message recovery",
    description:
      "Handle Nostr relay disconnects, recover missed direct messages and inspect retries. Learn when Chirli reconnects and how to trigger a recovery pass.",
  },
  live: {
    title: "Run a bot on public Nostr relays",
    description:
      "Run the live Chirli examples, configure a local or remote signer, choose relays and diagnose slow replies from a running bot.",
  },
  api: {
    title: "Bot API reference",
    description:
      "Look up Chirli Bot options, methods and defaults for TypeScript and JavaScript. Find command handlers, event subscriptions, replies, history and errors.",
  },
  commands: {
    title: "NIP-CD command definitions and discovery",
    description:
      "Register commands in Chirli, publish and discover definitions on Nostr, and see how the bot parses invocations under the NIP-CD draft.",
  },
  signers: {
    title: "Local and remote Nostr signers",
    description:
      "Connect a Chirli bot to a local nsec or a remote bunker signer. Check required capabilities, connection ownership and signer failures.",
  },
  protocols: {
    title: "NIP-17 DMs and NIP-4E compatibility",
    description:
      "See how Chirli sends encrypted DMs with NIP-17 and handles peers with separate NIP-4E keys. The bot uses its own account key in both modes.",
  },
  architecture: {
    title: "Chirli SDK architecture and event flow",
    description:
      "Trace a Nostr event from relay subscriptions through verification, dispatch, storage and replies. Find the SDK module responsible for each step.",
  },
  security: {
    title: "Security policy and vulnerability reporting",
    description:
      "Review the security boundaries of the experimental Chirli SDK and learn how to report a suspected vulnerability privately.",
  },
  contributing: {
    title: "Contribute to Chirli",
    description:
      "Set up a local development checkout, build the SDK, run tests and prepare a focused contribution to the Chirli Nostr bot framework.",
  },
};
