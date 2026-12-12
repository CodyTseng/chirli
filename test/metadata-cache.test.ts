import { localIdentity, localNip17Identity } from "../src/protocol.js";
import { Client } from "./client.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { matchFilter, type Event, type Filter } from "nostr-tools";
import {
  generateSecretKey,
  getPublicKey,
  Nip4eCompatibilityError,
  type Transport,
} from "../src/index.js";
import { MemoryRelay } from "../examples/_support.js";
import { rumor, wrap, unwrap } from "../src/protocol.js";
import { MessagingMetadata } from "../src/messaging-metadata.js";
import { Store } from "../src/store.js";
import { testRelay } from "./relay.js";
const url = "ws://memory.invalid";
test("peer refresh limits the latest signed write relays and sends to the separate DM inbox", async () => {
  const discovery = "ws://discovery.invalid",
    ownRead = "ws://own-read.invalid",
    peerRead = "ws://peer-read.invalid",
    peerWrite = "ws://peer-write.invalid",
    peerBoth = "ws://peer-both.invalid",
    firstWrites = [
      peerWrite,
      "ws://other-1.invalid",
      "ws://other-2.invalid",
      "ws://other-3.invalid",
    ],
    sixthWrite = "ws://sixth.invalid",
    peerDm = "ws://peer-dm.invalid",
    peer = localIdentity();
  const at = new Map<string, Event[]>();
  const queries: { relays: string[]; kinds?: number[] }[] = [];
  const published: { relays: string[]; event: Event }[] = [];
  const client = new Client({
    identity: localNip17Identity(),
    database: ":memory:",
    relays: [url],
    readRelays: [ownRead],
    discoveryRelays: [discovery],
    transport: {
      async query(relays, filter) {
        queries.push({ relays, kinds: filter.kinds });
        return relays.flatMap((relay) =>
          (at.get(relay) ?? []).filter((event) => matchFilter(filter, event)),
        );
      },
      subscribe: () => ({ ready: Promise.resolve(), close() {} }),
      async publish(relays, event) {
        published.push({ relays, event });
      },
      close() {},
    },
  });
  const announce = (created_at: number, tags: string[][]) =>
    peer.sign({ kind: 10002, created_at, tags, content: "" });
  try {
    const old = await announce(1, [["r", "ws://old.invalid", "write"]]);
    const latest = await announce(2, [
      ["r", peerRead, "read"],
      ["r", "https://not-websocket.invalid", "write"],
      ["r", peerWrite, "write"],
      ["r", `${peerWrite}/`],
      ["r", "ws://unknown-marker.invalid", "other"],
      ...firstWrites.slice(1).map((relay) => ["r", relay, "write"]),
      ["r", peerBoth],
      ["r", sixthWrite, "write"],
    ]);
    const forged = await announce(3, [["r", "ws://forged.invalid"]]);
    at.set(discovery, [old, latest, { ...forged, sig: "0".repeat(128) }]);
    at.set(peerWrite, [
      await peer.sign({
        kind: 10044,
        created_at: 10,
        tags: [["n", getPublicKey(peer.encryptionKey)]],
        content: "",
      }),
    ]);
    const dmList = await peer.sign({
      kind: 10050,
      created_at: 10,
      tags: [["relay", peerDm]],
      content: "",
    });
    at.set(peerBoth, [dmList]);
    at.set(sixthWrite, [
      await peer.sign({
        kind: 10050,
        created_at: 12,
        tags: [["relay", sixthWrite]],
        content: "",
      }),
    ]);
    assert.deepEqual(await client.refreshPeer(peer.pubkey), {
      encryptionPubkey: getPublicKey(peer.encryptionKey),
      relays: [peerDm],
    });
    assert.deepEqual(queries, [
      { relays: [discovery], kinds: [10002] },
      { relays: [...firstWrites, peerBoth], kinds: [10044, 10050] },
    ]);
    await client.send(peer.pubkey, "routed to peer inbox");
    assert.equal(
      queries.filter(({ kinds }) => kinds?.includes(10002)).length,
      1,
    );
    const copy = published.find(
      ({ event }) => event.kind === 1059 && event.tags[0][1] === peer.pubkey,
    );
    assert.ok(copy);
    assert.deepEqual(copy.relays, [peerDm]);
    assert.equal(
      unwrap(copy.event, peer)?.rumor.content,
      "routed to peer inbox",
    );

    const fallbackDm = "ws://fallback-dm.invalid";
    at.set(url, [
      await peer.sign({
        kind: 10050,
        created_at: 11,
        tags: [["relay", fallbackDm]],
        content: "",
      }),
    ]);
    for (const [index, tags] of [
      [
        ...Array.from({ length: 8 }, (_, i) => [
          "r",
          `ws://extra-${i}.invalid`,
        ]),
        ["r", sixthWrite],
      ],
      [["r", peerRead, "read"]],
    ].entries()) {
      at.set(discovery, [await announce(4 + index, tags)]);
      assert.deepEqual((await client.refreshPeer(peer.pubkey)).relays, [
        fallbackDm,
      ]);
      assert.deepEqual(queries.slice(-2), [
        { relays: [discovery], kinds: [10002] },
        { relays: [discovery, url], kinds: [10044, 10050] },
      ]);
    }

    at.set(discovery, [await announce(6, [["r", peerBoth]])]);
    await client.refreshPeer(peer.pubkey);
    assert.deepEqual(queries.slice(-2), [
      { relays: [discovery], kinds: [10002] },
      { relays: [peerBoth, discovery, url], kinds: [10044, 10050] },
    ]);
  } finally {
    await client.close();
  }
});

test("default transport rejects unconfigured loopback write relays by literal or DNS name", async () => {
  const discovery = await testRelay();
  const privateRelay = await testRelay();
  const peer = localNip17Identity();
  const client = new Client({
    identity: localNip17Identity(),
    database: ":memory:",
    relays: [discovery.url],
  });
  const configured = new Client({
    identity: localNip17Identity(),
    database: ":memory:",
    relays: [discovery.url],
    writeRelays: [privateRelay.url],
  });
  try {
    for (const [index, relay] of [
      privateRelay.url,
      privateRelay.url.replace("127.0.0.1", "localhost"),
      privateRelay.url.replace("127.0.0.1", "[::ffff:7f00:1]"),
    ].entries()) {
      const announcement = await peer.sign({
        kind: 10002,
        created_at: index + 1,
        tags: [["r", relay, "write"]],
        content: "",
      });
      discovery.events.clear();
      discovery.events.set(announcement.id, announcement);
      assert.deepEqual((await client.refreshPeer(peer.pubkey)).relays, [
        discovery.url,
      ]);
      assert.equal(privateRelay.connections, 0);
    }
    const announcement = await peer.sign({
      kind: 10002,
      created_at: 4,
      tags: [["r", privateRelay.url, "write"]],
      content: "",
    });
    const dmList = await peer.sign({
      kind: 10050,
      created_at: 4,
      tags: [["relay", privateRelay.url]],
      content: "",
    });
    discovery.events.set(announcement.id, announcement);
    privateRelay.events.set(dmList.id, dmList);
    assert.deepEqual((await configured.refreshPeer(peer.pubkey)).relays, [
      privateRelay.url,
    ]);
    assert.equal(privateRelay.connections, 1);
  } finally {
    await configured.close();
    await client.close();
    await privateRelay.close();
    await discovery.close();
  }
});

for (const mode of ["nip17", "nip4e"] as const)
  test(`${mode}: own subscribed state and peer cache remove repeated queries; seal key and own DM fallback deliver`, async () => {
    const network = new MemoryRelay(),
      raw = network.transport(),
      queries: Filter[] = [],
      published: { event: Event; relays: string[] }[] = [];
    const transport: Transport = {
      ...raw,
      query: async (relays, filter) => {
        queries.push(filter);
        return raw.query(relays, filter);
      },
      publish: async (relays, event) => {
        published.push({ event, relays: [...relays] });
        await raw.publish(relays, event);
      },
    };
    const client = new Client({
        mode,
        identity: localNip17Identity(),
        relays: [url],
        database: ":memory:",
        transport,
      }),
      peer = localIdentity();
    try {
      await client.announce();
      await client.start();
      const before = queries.length;
      await client.receive(
        await wrap(
          rumor(peer.pubkey, client.pubkey, "incoming evidence"),
          peer,
          client.pubkey,
          client.pubkey,
        ),
        "live",
      );
      await client.idle();
      assert.equal(
        client.store.evidence(peer.pubkey)?.key,
        getPublicKey(peer.encryptionKey),
      );
      await client.send(peer.pubkey, "first");
      assert.deepEqual(
        queries.slice(before).map((query) => query.kinds),
        [[10002], [10044, 10050]],
      );
      assert.deepEqual(queries.at(-1)?.authors, [peer.pubkey]);
      const reply = published.find(
        (item) =>
          item.event.kind === 1059 &&
          item.event.tags.some((t) => t[0] === "p" && t[1] === peer.pubkey),
      );
      assert.ok(reply);
      assert.deepEqual(reply.relays, [url]);
      assert.equal(unwrap(reply.event, peer)?.rumor.content, "first");
      await client.send(peer.pubkey, "second");
      assert.equal(
        queries.length,
        before + 2,
        "warm reply has no own or peer network query",
      );
      const nextRelay = "ws://new-inbox.invalid";
      await raw.publish(
        [url],
        await Reflect.get(client, "account").sign({
          kind: 10050,
          created_at: Math.floor(Date.now() / 1000) + 1,
          tags: [["relay", nextRelay]],
          content: "",
        }),
      );
      await client.send(peer.pubkey, "updated self inbox");
      assert.ok(
        published.some(
          (item) =>
            item.event.kind === 1059 &&
            item.event.tags[0][1] === client.pubkey &&
            item.relays[0] === nextRelay,
        ),
      );
      assert.equal(
        published
          .filter(
            (item) =>
              item.event.kind === 1059 && item.event.tags[0][1] === peer.pubkey,
          )
          .at(-1)?.relays[0],
        nextRelay,
      );
      const forged = await Reflect.get(client, "account").sign({
        kind: 10044,
        created_at: Math.floor(Date.now() / 1000) + 2,
        tags: [["n", peer.pubkey]],
        content: "",
      });
      await raw
        .publish([url], { ...forged, sig: "0".repeat(128) })
        .catch(() => {});
      await client.send(peer.pubkey, "forgery ignored");
      await raw.publish([url], forged);
      await assert.rejects(
        client.send(peer.pubkey, "conflict"),
        Nip4eCompatibilityError,
      );
      assert.equal(queries.length, before + 2);
    } finally {
      await client.close();
    }
  });
test("confirmed absence is cached, identical cold requests coalesce, explicit refresh bypasses, stale usable entry refreshes in background", async (ctx) => {
  let now = Date.now();
  ctx.mock.method(Date, "now", () => now);
  const store = new Store(":memory:", undefined, "cache-test"),
    identity = localNip17Identity(),
    peer = localNip17Identity();
  let events: Event[] = [],
    queries = 0;
  const transport: Transport = {
    query: async (_urls, filter) => {
      queries++;
      return events.filter((e) => matchFilter(filter, e));
    },
    publish: async () => {},
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
  };
  const cache = new MessagingMetadata(
    identity.pubkey,
    store,
    transport,
    [url],
    [url],
    () => {},
    false,
    { ttlMs: 1000, negativeTtlMs: 100, maxStaleMs: 10000, maxEntries: 2 },
  );
  try {
    await Promise.all([
      cache.read(peer.pubkey, [10044, 10050]),
      cache.read(peer.pubkey, [10044, 10050]),
    ]);
    assert.equal(queries, 2);
    await cache.read(peer.pubkey, [10050]);
    assert.equal(queries, 2);
    events = [
      await peer.sign({
        kind: 10050,
        created_at: 10,
        tags: [["relay", url]],
        content: "",
      }),
    ];
    await cache.read(peer.pubkey, [10050], true);
    assert.equal(queries, 4);
    now += 1001;
    events = [
      await peer.sign({
        kind: 10050,
        created_at: 20,
        tags: [["relay", "ws://new.invalid"]],
        content: "",
      }),
    ];
    const stale = await cache.read(peer.pubkey, [10050]);
    assert.equal(stale[0].created_at, 10);
    await cache.idle();
    assert.equal((await cache.read(peer.pubkey, [10050]))[0].created_at, 20);
    assert.equal(queries, 6);
    transport.query = async () => {
      throw new Error("offline");
    };
    await assert.rejects(cache.read(peer.pubkey, [10050], true));
  } finally {
    await cache.stop();
    store.close();
  }
});
test("all peer lookup failures can use a verified incoming seal key and local inbox fallback, but explicit refresh reports the failure", async () => {
  const client = new Client({
      identity: localNip17Identity(),
      database: ":memory:",
      relays: [url],
      transport: {
        query: async () => {
          throw new Error("offline");
        },
        publish: async () => {},
        subscribe: () => ({ ready: Promise.resolve(), close() {} }),
        close() {},
      },
    }),
    peer = localIdentity();
  try {
    await client.start();
    await client.receive(
      await wrap(
        rumor(peer.pubkey, client.pubkey, "key evidence"),
        peer,
        client.pubkey,
        client.pubkey,
      ),
      "live",
    );
    await client.idle();
    assert.equal(
      (await client.send(peer.pubkey, "reply")).status,
      "relay-accepted",
    );
    await assert.rejects(client.refreshPeer(peer.pubkey), /offline/);
  } finally {
    await client.close();
  }
});
for (const mode of ["nip17", "nip4e"] as const)
  test(`${mode}: newer authenticated seal key wins over a warm older announcement cache`, async () => {
    const network = new MemoryRelay(),
      wire = network.transport(),
      senderSecret = generateSecretKey(),
      old = localIdentity(senderSecret),
      current = localIdentity(senderSecret),
      sent: Event[] = [];
    const transport: Transport = {
      ...wire,
      publish: async (relays, event) => {
        sent.push(event);
        await wire.publish(relays, event);
      },
    };
    const client = new Client({
      identity: localNip17Identity(),
      mode,
      relays: [url],
      database: ":memory:",
      transport,
    });
    try {
      await client.announce();
      await client.start();
      await wire.publish(
        [url],
        await old.sign({
          kind: 10044,
          created_at: 10,
          tags: [["n", getPublicKey(old.encryptionKey)]],
          content: "",
        }),
      );
      await wire.publish(
        [url],
        await old.sign({
          kind: 10050,
          created_at: 10,
          tags: [["relay", url]],
          content: "",
        }),
      );
      await client.refreshPeer(old.pubkey);
      await client.receive(
        await wrap(
          rumor(current.pubkey, client.pubkey, "new signed seal"),
          current,
          client.pubkey,
          client.pubkey,
        ),
        "live",
      );
      await client.idle();
      await client.send(current.pubkey, "new-key reply");
      const reply = sent.find(
        (event) => event.kind === 1059 && event.tags[0][1] === current.pubkey,
      );
      assert.ok(reply);
      assert.equal(unwrap(reply, current)?.rumor.content, "new-key reply");
      assert.equal(unwrap(reply, old), undefined);
    } finally {
      await client.close();
    }
  });

test("stale peer refresh uses at most four background workers and drains on idle", async (ctx) => {
  let now = Date.now();
  ctx.mock.method(Date, "now", () => now);
  const store = new Store(":memory:", undefined, "bounded-cache"),
    own = localNip17Identity(),
    peers = Array.from({ length: 6 }, () => localNip17Identity()),
    events = await Promise.all(
      peers.map((peer) =>
        peer.sign({
          kind: 10050,
          created_at: 10,
          tags: [["relay", url]],
          content: "",
        }),
      ),
    );
  let blocked = false,
    active = 0,
    maximum = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transport: Transport = {
    query: async (_urls, filter) => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        if (blocked) await gate;
        return events.filter((event) => matchFilter(filter, event));
      } finally {
        active--;
      }
    },
    publish: async () => {},
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
  };
  const cache = new MessagingMetadata(
    own.pubkey,
    store,
    transport,
    [url],
    [url],
    () => {},
    false,
    { ttlMs: 1, maxStaleMs: 10000 },
  );
  try {
    for (const peer of peers) await cache.read(peer.pubkey, [10050]);
    now += 2;
    blocked = true;
    maximum = 0;
    await Promise.all(peers.map((peer) => cache.read(peer.pubkey, [10050])));
    assert.equal(active, 4);
    release();
    await cache.idle();
    assert.equal(maximum, 4);
    assert.equal(active, 0);
  } finally {
    release();
    await cache.stop();
    store.close();
  }
});
