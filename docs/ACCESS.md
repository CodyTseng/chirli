# Incoming sender allowlist

Register `allowlist` as ordinary middleware to control which authenticated senders reach subsequent middleware, commands and the fallback handler.

```ts
import { Bot, allowlist } from "chirli";

const bot = new Bot({ signer, dm: true, database: "./chirli.sqlite" });
bot.use(allowlist([trustedIdentityPubkey]));
```

| Middleware | Live processing |
| --- | --- |
| No allowlist middleware | All otherwise eligible, authenticated inputs continue |
| `bot.use(allowlist([]))` | Stop every external live input |
| `bot.use(allowlist(pubkeys))` | Continue only for a listed sender |

Use lowercase 64-character hex **account public keys**. Convert an `npub` to hex in your application. For private input, the key is the authenticated author of the seal and decrypted rumor; for public input, it is the verified event author. A giftwrap author, split messaging key or bunker connection key is not an account identity. The helper validates and snapshots its list. Register it before any middleware whose effects should be restricted.

Custom access checks use the same `bot.use(async (ctx, next) => { ... })` API. Read the verified author from `ctx.input.sender` and call `await next()` only if allowed. Authentication and the atomic ID claim happen before these checks.

## Restrict one command

Check `ctx.sender` at the start of the handler. For example, given a Set of allowed account keys called `admins`:

```ts
bot.command({ command: "reset", scopes: ["kind:14"] }, async (ctx) => {
  if (!admins.has(ctx.sender)) return;
  ctx.session.clear();
  await ctx.reply("Session reset.");
});
```

The early return skips the reset, reply and fallback. At this point an incoming DM is already in history and any command arguments have passed validation. To prevent storage or usage replies for untrusted senders, filter them in middleware before calling `next()`.

## What happens to denied messages

- An eligible input ID stays claimed even if middleware returns without calling `next()` or throws. A duplicate does not revisit middleware after configuration changes, reconnection or restart. `bot.dispatch()` can return `"queued"` for a newly claimed input that middleware later stops; this does not mean the sender was authorized.
- If the allowlist stops a DM from reaching routing, the SDK does not add it to conversation history. DMs recovered after the first activation go through the same middleware. The allowlist does not erase existing history.
- Outgoing sends, eligible self copies and signed same-identity control traffic do not pass through this middleware. This is neither an outbound ACL nor a rate limiter. Crypto and remote signer work may occur before the sender is authenticated.

Replace the old `inboundPolicy`, `guards` or constructor `allowlist` option with registered middleware. These constructor options now throw instead of silently running unfiltered. See [security](../SECURITY.md) for signer and local storage boundaries.
