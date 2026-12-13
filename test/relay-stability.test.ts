import { test } from "node:test";
import assert from "node:assert/strict";
import type { Event } from "nostr-tools";
import {
  Bot,
  nsecSigner,
  generateSecretKey,
  type Transport,
} from "../src/index.js";
import { testPublicSubscription } from "./public-inbox-fixture.js";
import { PublicInbox } from "../src/public-inbox.js";
import { localNip17Identity } from "../src/protocol.js";
import { MemoryRelay } from "../examples/_support.js";
import { npubEncode } from "nostr-tools/nip19";
const urls = ["ws://stability-one.invalid", "ws://stability-two.invalid"];
const canonical = (url: string) => new URL(url).href;
const until = async (check: () => boolean) => {
  const end = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Local fixture deadline");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
};
class ControlledRelays {
  network = new MemoryRelay();
  wire = this.network.transport();
  records: {
    url: string;
    attempt: number;
    closed: boolean;
    ready: boolean;
    receive: (event: Event, source: "live" | "history") => void;
    close(): void;
    drop(): void;
  }[] = [];
  readiness: (url: string, attempt: number) => Promise<void> | undefined = () =>
    undefined;
  transport: Transport = {
    ...this.wire,
    subscribe: (relays, filter, receive, disconnect) => {
      const sub = this.wire.subscribe(relays, filter, receive, disconnect);
      if (!filter.kinds?.some((kind) => [1, 1111].includes(kind))) return sub;
      const url = canonical(relays[0]),
        attempt =
          this.records.filter((record) => record.url === url).length + 1;
      const record = {
        url,
        attempt,
        closed: false,
        ready: false,
        receive,
        close() {
          if (!record.closed) {
            record.closed = true;
            sub.close();
          }
        },
        drop() {
          if (record.closed) return;
          record.close();
          disconnect?.(new Error("simulated relay disconnect"));
        },
      };
      this.records.push(record);
      const extra = this.readiness(url, attempt),
        ready = extra ? extra.then(() => sub.ready) : sub.ready;
      void ready.then(
        () => {
          if (!record.closed) record.ready = true;
        },
        () => {},
      );
      return { ready, close: record.close };
    },
  };
  latest(url: string) {
    return this.records
      .filter((record) => record.url === canonical(url) && !record.closed)
      .at(-1);
  }
  attempts(url: string) {
    return this.records.filter((record) => record.url === canonical(url))
      .length;
  }
  close() {
    this.wire.close();
  }
}
const makeEvent = (
  author: ReturnType<typeof localNip17Identity>,
  pubkey: string,
  time: number,
) =>
  author.sign({
    kind: 1,
    created_at: time,
    tags: [],
    content: `/ping@${npubEncode(pubkey)}`,
  });

test("restart restores a disconnected inbox with its original filter", async () => {
  const network = new ControlledRelays(),
    author = localNip17Identity();
  let calls = 0,
    failures = 0;
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    relays: [urls[0]],
    readRelays: [urls[0]],
    transport: network.transport,
    reconnect: false,
    subscriptions: [{ relays: [urls[0]], filters: [{ kinds: [1] }] }],
  });
  bot.command({ command: "ping", scopes: ["kind:1"] }, (ctx) => {
    calls++;
    if (ctx.input.event.created_at === 2) {
      failures++;
      throw new Error("business failure");
    }
  });
  try {
    await bot.start();
    await network.wire.publish(urls, await makeEvent(author, bot.pubkey, 1));
    await bot.idle();
    assert.equal(calls, 1);
    await network.wire.publish(urls, await makeEvent(author, bot.pubkey, 2));
    await bot.idle();
    assert.equal(failures, 1);
    const old = network.latest(urls[0]);
    assert.ok(old);
    old.drop();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(network.attempts(urls[0]), 1);
    const late = await makeEvent(author, bot.pubkey, 3);
    old.receive(late, "live");
    await bot.idle();
    assert.equal(calls, 2);
    await bot.stop();
    await bot.start();
    assert.equal(network.attempts(urls[0]), 2);
    await bot.idle();
    assert.equal(
      calls,
      2,
      "relay history and failed business work are not replayed by reconnect",
    );
    assert.equal(failures, 1);
    await network.wire.publish(urls, late);
    await bot.idle();
    assert.equal(calls, 3);
    await bot.stop();
    await bot.flushAnnouncements();
    assert.equal(
      network.attempts(urls[0]),
      2,
      "flushing after stop must not revive subscriptions",
    );
  } finally {
    await bot.close();
    network.close();
  }
});

test("a reconnect retries the same public reply despite a failed DM outbox", async () => {
  const network = new ControlledRelays();
  const author = localNip17Identity();
  const replies: string[] = [];
  let failPublic = true;
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    relays: [urls[0]],
    subscriptions: [{ relays: [urls[0]], filters: [{ kinds: [1] }] }],
    reconnect: { initialDelayMs: 1, maxDelayMs: 1, jitter: 0 },
    transport: {
      ...network.transport,
      async publish(relays, event) {
        if (event.kind === 1059) throw new Error("DM destination unavailable");
        if (event.kind === 1111) {
          replies.push(event.id);
          if (failPublic) throw new Error("Public destination unavailable");
        }
        await network.wire.publish(relays, event);
      },
    },
  });
  bot.command({ command: "ping", scopes: ["kind:1"] }, async (ctx) => {
    await ctx.reply("pong");
  });
  try {
    await bot.start();
    assert.equal(
      (await bot.send(author.pubkey, "pending DM")).status,
      "pending",
    );
    await network.wire.publish(urls, await makeEvent(author, bot.pubkey, 1));
    await bot.idle();
    assert.equal(replies.length, 1);
    const replica = network.latest(urls[0]);
    assert.ok(replica);
    failPublic = false;
    replica.drop();
    await until(() => replies.length === 2);
    assert.equal(replies[1], replies[0]);
    await assert.rejects(bot.flushOutbox(), AggregateError);
    assert.equal(replies.length, 2);
  } finally {
    await bot.close();
    network.close();
  }
});

test("command announcements leave both healthy and disconnected public replicas alone", async () => {
  const network = new ControlledRelays(),
    author = localNip17Identity();
  let calls = 0;
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    relays: urls,
    readRelays: urls,
    transport: network.transport,
    reconnect: false,
    subscriptions: [{ relays: urls, filters: [{ kinds: [1] }] }],
  });
  bot.command({ command: "ping", scopes: ["kind:1"] }, () => {
    calls++;
  });
  try {
    await bot.start();
    await until(
      () => network.records.filter((record) => record.ready).length === 2,
    );
    const healthy = network.latest(urls[1]);
    const failed = network.latest(urls[0]);
    assert.ok(healthy && failed);
    failed.drop();
    bot.command({ command: "first" }, () => {});
    await bot.flushAnnouncements();
    assert.equal(healthy.closed, false);
    assert.deepEqual(
      urls.map((url) => network.attempts(url)),
      [1, 1],
    );
    await network.wire.publish(urls, await makeEvent(author, bot.pubkey, 1));
    await bot.idle();
    assert.equal(calls, 1);
    healthy.drop();
    bot.command({ command: "second" }, () => {});
    await bot.flushAnnouncements();
    assert.deepEqual(
      urls.map((url) => network.attempts(url)),
      [1, 1],
    );
    await bot.stop();
    await bot.start();
    assert.deepEqual(
      urls.map((url) => network.attempts(url)),
      [2, 2],
    );
    await network.wire.publish(urls, await makeEvent(author, bot.pubkey, 2));
    await bot.idle();
    assert.equal(calls, 2);
  } finally {
    await bot.close();
    network.close();
  }
});

test("automatic relay recovery does not dispatch history or repeat failed handlers across replicas", async () => {
  const network = new ControlledRelays(),
    identity = localNip17Identity(),
    author = localNip17Identity(),
    history = await makeEvent(author, identity.pubkey, 3),
    liveFailure = await makeEvent(author, identity.pubkey, 4),
    offlineHistory = await makeEvent(author, identity.pubkey, 5);
  const claims = new Set<string>();
  const store = {
    metadata: () => undefined,
    saveMetadata() {},
    claimInput(id: string) {
      if (claims.has(id)) return false;
      claims.add(id);
      return true;
    },
  };
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  network.readiness = (url, attempt) =>
    attempt === 1
      ? Promise.reject(new Error("initial EOSE failed"))
      : url === canonical(urls[1]) && attempt === 2
        ? secondGate
        : undefined;
  const calls = new Map<string, number>();
  await network.wire.publish(urls, history);
  const inbox = new PublicInbox(
    identity,
    store as never,
    network.transport,
    { relays: urls },
    urls,
    async (input) => {
      calls.set(input.event.id, (calls.get(input.event.id) ?? 0) + 1);
      if (input.event.id === liveFailure.id)
        throw new Error("application failure");
    },
    () => {},
  );
  const subscription = testPublicSubscription(inbox, network.transport, urls, {
    initialDelayMs: 1,
    maxDelayMs: 1,
    jitter: 0,
  });
  try {
    await assert.rejects(subscription.ready);
    await until(() => network.latest(urls[0])?.ready === true);
    await inbox.idle();
    assert.equal(calls.size, 0);
    releaseSecond();
    await until(() => network.latest(urls[1])?.ready === true);
    await new Promise((resolve) => setImmediate(resolve));
    await inbox.idle();
    assert.equal(calls.size, 0);
    await network.wire.publish(urls, liveFailure);
    await inbox.idle();
    assert.deepEqual(calls, new Map([[liveFailure.id, 1]]));
    for (const url of urls) {
      const replica = network.latest(url);
      assert.ok(replica);
      replica.drop();
    }
    await network.wire.publish(urls, offlineHistory);
    await until(() =>
      urls.every(
        (url) => network.attempts(url) >= 3 && network.latest(url)?.ready,
      ),
    );
    await new Promise((resolve) => setImmediate(resolve));
    await inbox.idle();
    assert.deepEqual(calls, new Map([[liveFailure.id, 1]]));
    assert.ok(claims.has(history.id));
    assert.ok(claims.has(offlineHistory.id));
  } finally {
    releaseSecond();
    subscription.close();
    await inbox.idle();
    network.close();
  }
});

test("stop fences delayed first relay recovery before the pending publication flush", async () => {
  const network = new ControlledRelays(),
    identity = localNip17Identity(),
    pending = await makeEvent(identity, identity.pubkey, 1);
  let calls = 0,
    writes = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  network.readiness = (_url, attempt) =>
    attempt === 1 ? Promise.reject(new Error("initial failure")) : gate;
  const original = {
    version: 2,
    outbox: [{ event: structuredClone(pending), relays: [urls[0]] }],
  };
  let saved: unknown = structuredClone(original);
  const store = {
    metadata: () => structuredClone(saved),
    saveMetadata: (_key: string, value: unknown) => {
      saved = structuredClone(value);
    },
  };
  const transport: Transport = {
    ...network.transport,
    publish: async () => {
      writes++;
    },
  };
  const inbox = new PublicInbox(
    identity,
    store as never,
    transport,
    { relays: [urls[0]] },
    urls,
    async () => {
      calls++;
    },
    () => {},
  );
  const subscription = testPublicSubscription(inbox, transport, [urls[0]], {
    initialDelayMs: 1,
    maxDelayMs: 1,
    jitter: 0,
  });
  try {
    await assert.rejects(subscription.ready);
    await until(() => network.attempts(urls[0]) === 2);
    subscription.close();
    release();
    await new Promise((resolve) => setImmediate(resolve));
    await inbox.idle();
    assert.equal(calls, 0);
    assert.equal(writes, 0);
    assert.deepEqual(saved, original);
    assert.equal(network.latest(urls[0]), undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(network.attempts(urls[0]), 2);
  } finally {
    release();
    subscription.close();
    await inbox.idle();
    network.close();
  }
});
