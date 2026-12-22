# Chirli examples

## Start with one command in two conversations

Run the [public and private command example](public.ts) from the repository root with Node.js 24+. You don’t need a Nostr account or a relay.

```sh
npm ci --ignore-scripts
npm run build
npm run example:public
```

Compare the encrypted `pong` in a DM with the public comments on a note and a reply. The example reads earlier posts in a thread and queries the bot’s saved public replies by parent and root.

For a bot you can run on Nostr, follow the [tutorial](../docs/TUTORIAL.md) or start from the [meetup bot](../README.md#a-meetup-bot) or [private shopping list](shopping.md).

## Pick an offline example

Build once, then run any command below. Each demo checks its own replies or other results and exits. Run `npm run examples:smoke` to check all 13. Rebuild after editing TypeScript.

### Handle messages and commands

| Goal | Run | What to look for |
| --- | --- | --- |
| [Handle ordinary DMs and commands](shopping.ts) | `npm run example:shopping` | `milk` adds an item. `/list` reads the saved list. |
| [Validate arguments](commands.ts) | `npm run example:commands` | `/roll 6` rolls a die. `/roll 21` gets a usage hint. |
| [Limit who can use a bot](allowlist.ts) | `npm run example:allowlist` | Only the allowed account gets a reply and a saved conversation. |
| [Answer a public mention](public.ts) | `npm run example:public` | The same `/ping` gets a private reply in a DM and a public reply on a note or comment. |
| [Reply after a job finishes](async-reply.ts) | `npm run example:async-reply` | A worker uses the original event after the handler returns. Protect saved DM events because they contain plaintext. |

### Remember conversations

| Goal | Run | What to look for |
| --- | --- | --- |
| [Collect a name](session.ts) | `npm run example:session` | `/start` asks for a name. Subsequent replies use it and count visits. |
| [Recall earlier messages](history.ts) | `npm run example:history` | Browse DM conversations, inspect a message and its replies, then use `recap` to read two pages of local history. |
| [Connect an AI service](ai-handler.ts) | `npm run example:ai-handler` | Your app chooses what to send. The demo uses a mock and calls no model. |
| [Keep state across restarts](storage.ts) | `npm run example:storage` | Reopen the same database with a [custom message store](_json-storage.ts) and recover a session. |

### Understand accounts and protocols

| Goal | Run | What to look for |
| --- | --- | --- |
| [Publish a command catalog](nipcd.ts) | `npm run example:nipcd` | Add and withdraw definitions across restarts. The catalog size changes from 2 to 1 to 2 to 0. |
| [Use a signer](signers.ts) | `npm run example:signers` | The bot signs through a local signer. For a remote signer, see [bunker setup](../docs/SIGNERS.md#remote-bunker). |
| [Compare messaging modes](protocol-modes.ts) | `npm run example:protocol-modes` | Try the same command in the default and compatibility modes. |
| [Message across modes](interop.ts) | `npm run example:interop` | Two accounts using different modes exchange a command and reply. |

The [demo helper](_support.ts) provides temporary accounts and an in-memory relay. The storage and command catalog demos use temporary files that they clean up. For reusable code without a runner, see [handler snippets](handlers.ts).

## Run on public relays

Read the [live setup guide](live/README.md) first. These bots can reuse credentials, connect to public relays, update announcements and store messages on disk. Use a dedicated account.
