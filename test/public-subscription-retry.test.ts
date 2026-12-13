import { test } from "node:test";
import assert from "node:assert/strict";
import { Bot, nsecSigner, generateSecretKey } from "../src/index.js";
import { MemoryRelay } from "../examples/_support.js";

test("automatic command publication can retry without reopening subscriptions", async () => {
  const signer = nsecSigner(generateSecretKey());
  const wire = new MemoryRelay().transport();
  const relays = ["ws://retry-memory.invalid"];
  const attempts: string[] = [];
  let subscriptions = 0;
  const bot = new Bot({
    signer,
    database: ":memory:",
    relays,
    reconnect: false,
    subscriptions: [{ relays, filters: [{ kinds: [1] }] }],
    transport: {
      ...wire,
      subscribe(urls, filter, receive, disconnect) {
        if (filter.kinds?.includes(1)) subscriptions++;
        return wire.subscribe(urls, filter, receive, disconnect);
      },
      async publish(urls, event) {
        if (event.kind === 31992) {
          attempts.push(event.id);
          if (attempts.length === 1) throw new Error("offline");
        }
        return wire.publish(urls, event);
      },
    },
  });
  try {
    await bot.start();
    const failure = new Promise<unknown>((resolve) => {
      bot.onError((error) => resolve(error));
    });
    bot.command({ command: "ping", title: "Ping" }, () => {});
    assert.match(String(await failure), /Command publication failed/);
    assert.equal(attempts.length, 1);
    await bot.flushAnnouncements();
    await bot.flushAnnouncements();
    assert.deepEqual(attempts, [attempts[0], attempts[0]]);
    const snapshot = await bot.discoverCommands({
      authors: [bot.pubkey],
      relays,
    });
    assert.equal(snapshot.commands[0].definition.title, "Ping");
    assert.equal(subscriptions, 1);
  } finally {
    await bot.close();
    wire.close();
    await signer.close();
  }
});
