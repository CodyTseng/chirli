# NIP-CD command definitions

Command definitions and invocation syntax follow the [NIP-CD draft](https://github.com/nostr-protocol/nips/blob/master/CD.md). Each command has its own signed kind **31992** event and a stable `(31992, executor pubkey, d)` coordinate.

Kind **10992** is a user’s installed-command list. Chirli neither publishes it nor treats it as an executor-owned registry.

## Register the complete set before starting

Supply a `signer` and a Set of trusted account keys (`allowedSenders`). The example publishes both definitions. Anyone can request `/ping` by DM. Only listed senders can run `/sum 2 3`.

```ts
import { Bot } from "chirli";
import { z } from "zod";

const bot = new Bot({ signer, dm: true });
bot.command({ command: "ping", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("pong");
});
bot.command(
  {
    command: "sum",
    scopes: ["kind:14"],
    title: "Sum",
    description: "Add two integers.",
    args: z.object({
      left: z.bigint().meta({ label: "Left" }),
      right: z.bigint().meta({ label: "Right" }),
    }),
  },
  async (ctx, { left, right }) => {
    if (!allowedSenders.has(ctx.sender)) return;
    await ctx.reply(String(left + right));
  },
);
await bot.start();
```

Each `bot.command(definition, handler)` call registers one definition. Put `title` and `description` in the definition. `await bot.start()` publishes the registered definitions on `writeRelays` when catalog management is enabled (the default). The `/sum` handler checks the sender before replying. For checks before argument validation, use [middleware](ACCESS.md). Register the complete command set before startup. Use one registry owner per account so different processes do not withdraw each other's commands.

## Automatic startup reconciliation

When catalog management is enabled, startup reconciles commands before opening business subscriptions:

1. Reads the executor's complete kind 31992 snapshot from every configured write relay, scoped to its identity author. This is one broad logical scan per relay, with bounded paging when necessary, never one query per command. No `#d` filter or kind 5 query is used for startup reconciliation.
2. Compares that snapshot with the complete local registry, keeps unchanged definitions and publishes missing/changed definitions.
3. Publishes NIP-09 kind 5 coordinate withdrawals for definitions present remotely but absent locally, plus explicit removals and durable pending withdrawals.

No separate executor-list event is published. An empty registry on the catalog owner withdraws observed remote definitions. Command registration and running additions synchronize automatically on that owner. Set `announceCommands: false` on other instances to leave the catalog intact. They can still run local commands, while startup and announcement retries skip command synchronization.

Catalog reconciliation requires successful reads and any necessary writes on every configured write relay. A failed or detectably incomplete scan blocks reconciliation. A relay may silently cap or omit results, so a completed bounded scan is not proof of globally complete history. Local confirmed cache entries alone never establish fresh remote presence or cause repeated withdrawals after a relay removes the event. Durable pending definitions/withdrawals are distinct from confirmed cache and retain their exact event IDs on retry.

Relays commonly remove the targeted definition after accepting kind 5. Reconciliation therefore does not fetch remote deletion history. Local tombstones are retained for retries and monotonic re-registration timestamps. Definitions, withdrawals and different relay replicas are not published atomically; partial failure can expose mixed snapshots.

## Runtime addition and restart reconciliation

```ts
bot.command({ command: "help", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("Available commands…");
});
```

The published `d` is always the command name in `bot.command()`. Custom `id` arguments, even those matching the command name, are rejected. To remove a command, omit it from the next complete startup registry and restart with the same account and relays. A rename is removal of the old command plus registration of a new command at a different coordinate. Commands added while the Bot is running synchronize in the background.

If you need to wait for outstanding changes before reading a snapshot, call `await bot.flushAnnouncements()`. This also retries pending announcements after a failure. Closing the Bot preserves pending publications for restart. Incoming handlers are never replayed.

## Discovery

```ts
const snapshot = await bot.discoverCommands({
  authors: [knownExecutorPubkey],
  relays: discoveryRelays,
});
```

Discovery independently queries author-scoped kind 31992 definitions and kind 5 withdrawals, verifies signatures and author binding, and selects the newest non-withdrawn coordinates. Optional `ids` adds `#d` only to the definition query; deletion queries stay author-scoped. No executor membership list filters results. The result is read-only and reports `coverage: 'relay-snapshot'` and `complete: false`.

Unlike startup reconciliation, discovery retains deletion verification because relays and cross-relay snapshots can contain stale definitions. Protocol helpers preserve an external definition's actual `d` (`CommandDefinition.id`) even if it differs from its trigger. This is distinct from the Nostr event's hash `event.id`. Bot registration accepts neither a custom `d` nor a custom event ID.

## Invocation and parsing

Invocations begin at content index zero:

```text
/<command>[@nostr:<npub>] [<arg>...] [<text>]
```

The qualifier is optional. Both `@npub` and `@nostr:npub` target the executor's identity key.

- Registration uses one object form with optional scopes. To accept trailing text, declare an optional terminal `text` argument.
- A full definition supports positional `pubkey`, `event`, `address`, `relay`, `number`, `bool`, `enum`, `word` and `text` arguments. Numbers are parsed as `bigint`.
- A terminal `text` argument removes one separator and preserves the rest, including leading spaces and newlines.
- The first matching command owns the route. An unknown trigger, unselected target or scope mismatch can reach `handle()` for either private or public input. Recognized, correctly targeted/scoped commands with invalid arguments never fall through. Returning early from the handler also ends routing.

## Scope rules

Bot publishes `kind:14`, `kind:1` and `kind:1111` by default. An explicit `scopes` list replaces the defaults and must include at least one supported kind. Duplicate kind scopes are rejected. Text command routing checks the published scopes against verified input. Kind 15 files go through middleware and `handle()` because their content is an attachment URL. Additional scopes narrow command matching:

| Scope | Checks |
| --- | --- |
| `author:<pubkey>` | Verified sender identity |
| `relay:<url>` | The relay that actually supplied the message |
| `tag:<name>` | A nonempty value for that tag in the authenticated DM rumor or public event |
| `tag:<name>:<value>` | An exact tag value in the authenticated DM rumor or public event |

Scopes of the same type are alternatives. Different types must all match. Tag scopes are grouped by tag name. A configured relay alone does not establish message provenance. Bot rejects unsupported kind scopes. For public commands, receive the event via a subscription or `dispatch()` and [target the Bot unambiguously](PUBLIC.md#public-listening-and-registration). A direct dispatch has no source relay and cannot match a relay scope.

## Upgrade behavior

Replace `command('name', fn)` with `command({command:'name', scopes:['kind:14']}, fn)`; add an optional text argument schema if needed. Remove custom `id` from Bot registration code. Remove unwanted declarations from the next startup registry. On the next automatic reconciliation, old custom coordinates found in the relay snapshot are withdrawn and the name-derived coordinates are published. Existing foreign wire definitions remain decodable with their original identifiers.

The existing SQLite journal keys/schema are retained. Unsupported legacy executor-list events in command known/pending state and relay-announcement state are filtered out at load and never replayed. Supported pending definitions and kind 5 withdrawals retain their exact signed IDs. No remote legacy list is read, republished or automatically erased. Removed index exports/result fields are no longer part of the API.

Bot args are now a Zod 4 object; labels/types/order/required/enum choices generate the same protocol argument tags. The protocol CommandArgument structure and pure encode/decode/discovery APIs remain unchanged. See [supported schemas and terminal errors](API.md#zod-command-arguments).
