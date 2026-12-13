import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Bot,
  generateSecretKey,
  nsecSigner,
  type Transport,
} from "../src/index.js";
import { CommandCatalog } from "../src/commands.js";
import { localNip17Identity } from "../src/protocol.js";
import { MemoryRelay } from "../examples/_support.js";
import { npubEncode } from "nostr-tools/nip19";
const urls = ["ws://revision-memory.invalid"];
for (const initial of [false, true])
  test(`merged command synchronization includes registrations during the command catalog query (${initial ? "existing DM command" : "empty catalog"})`, async () => {
    const network = new MemoryRelay(),
      wire = network.transport(),
      filters: number[][] = [];
    let block = false,
      entered!: () => void,
      release!: () => void,
      calls = 0;
    const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    const transport: Transport = {
      ...wire,
      async query(relays, filter) {
        if (block && filter.kinds?.includes(31992)) {
          block = false;
          entered();
          await gate;
        }
        return wire.query(relays, filter);
      },
      subscribe: (relays, filter, receive, disconnect) => {
        const sub = wire.subscribe(relays, filter, receive, disconnect);
        if (filter.kinds?.some((kind) => [1, 1111].includes(kind))) {
          filters.push([...filter.kinds]);
        }
        return sub;
      },
    };
    const bot = new Bot({
      signer: nsecSigner(generateSecretKey()),
      database: ":memory:",
      subscriptions: [
        { relays: urls, filters: [{ kinds: [1, 1111] }, { kinds: [1111] }] },
      ],
      relays: urls,
      transport,
      readRelays: urls,
    });
    if (initial)
      bot.command({ command: "initial", scopes: ["kind:14"] }, () => {});
    try {
      await bot.start();
      block = true;
      const firstKind = initial ? 1111 : 1,
        secondKind = initial ? 1 : 1111;
      bot.command(
        { command: "first", scopes: [`kind:${firstKind}`] },
        () => {},
      );
      const first = bot.flushAnnouncements();
      await waiting;
      bot.command({ command: "second", scopes: [`kind:${secondKind}`] }, () => {
        calls++;
      });
      const second = bot.flushAnnouncements();

      let complete = false;
      void second.then(() => {
        complete = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(complete, false);
      release();
      await Promise.all([first, second]);
      const catalog = await bot.discoverCommands({
        authors: [bot.pubkey],
        relays: urls,
      });
      assert.deepEqual(
        catalog.commands.map((item) => item.definition.command).sort(),
        initial ? ["first", "initial", "second"] : ["first", "second"],
      );
      assert.deepEqual(filters, [[1, 1111], [1111]]);
      const author = localNip17Identity();
      const event = await author.sign({
        kind: secondKind,
        created_at: 2,
        tags:
          secondKind === 1
            ? [["p", bot.pubkey]]
            : [
                ["E", "e".repeat(64), "", author.pubkey],
                ["K", "1"],
                ["P", author.pubkey],
                ["e", "e".repeat(64), "", author.pubkey],
                ["k", "1"],
                ["p", bot.pubkey],
              ],
        content: `/second@${npubEncode(bot.pubkey)}`,
      });
      await wire.publish(urls, event);
      await bot.idle();
      assert.equal(calls, 1);
    } finally {
      release();
      await bot.close();
      wire.close();
    }
  });

test("flush covers a registration at the previous catalog write boundary", async (t) => {
  const wire = new MemoryRelay().transport();
  let reject = false;
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    relays: urls,
    transport: {
      ...wire,
      async publish(relays, event) {
        if (reject && event.kind === 31992) throw new Error("offline");
        return wire.publish(relays, event);
      },
    },
  });
  try {
    await bot.start();
    const sync = t.mock.method(CommandCatalog.prototype, "sync");
    bot.command({ command: "first" }, () => {});
    const first = bot.flushAnnouncements();
    // Resume immediately after the client consumes the first catalog result.
    await Promise.resolve();
    await sync.mock.calls[0].result;
    reject = true;
    bot.command({ command: "second" }, () => {});
    await assert.rejects(
      bot.flushAnnouncements(),
      /Command publication failed/,
    );
    await first;

    reject = false;
    await bot.flushAnnouncements();
    const catalog = await bot.discoverCommands({
      authors: [bot.pubkey],
      relays: urls,
    });
    assert.deepEqual(
      catalog.commands.map((item) => item.definition.command).sort(),
      ["first", "second"],
    );
  } finally {
    await bot.close();
    wire.close();
  }
});

test("stop cancels the coalesced catalog synchronization without reopening subscriptions", async () => {
  const network = new MemoryRelay(),
    wire = network.transport();
  let entered!: () => void,
    release!: () => void,
    publicSubscriptions = 0,
    block = false;
  const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
  const transport: Transport = {
    ...wire,
    async query(relays, filter) {
      if (block && filter.kinds?.includes(31992)) {
        block = false;
        entered();
        await gate;
      }
      return wire.query(relays, filter);
    },
    subscribe(relays, filter, receive, disconnect) {
      if (filter.kinds?.includes(1)) publicSubscriptions++;
      return wire.subscribe(relays, filter, receive, disconnect);
    },
  };
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    subscriptions: [
      { relays: urls, filters: [{ kinds: [1, 1111] }, { kinds: [1111] }] },
    ],
    relays: urls,
    transport,
    readRelays: urls,
  });
  try {
    await bot.start();
    block = true;
    bot.command({ command: "first", scopes: ["kind:1"] }, () => {});
    const sync = bot.flushAnnouncements(),
      rejected = assert.rejects(sync, /synchronization canceled/);
    await waiting;
    bot.command({ command: "second", scopes: ["kind:1111"] }, () => {});
    const stop = bot.stop();
    release();
    await rejected;
    await stop;
    assert.equal(publicSubscriptions, 1);
  } finally {
    release();
    await bot.close();
    wire.close();
  }
});
