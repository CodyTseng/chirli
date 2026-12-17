import { z } from "zod";
import {
  localIdentity,
  localNip17Identity,
  type Identity,
} from "../src/protocol.js";
import { identityFromSigner } from "../src/signers.js";
import { Client } from "./client.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  finalizeEvent,
  matchFilter,
  nip44,
  verifyEvent,
  type Event,
  type Filter,
} from "nostr-tools";
import { nsecEncode } from "nostr-tools/nip19";
import {
  nsecSigner,
  bunkerSigner,
  generateSecretKey,
  getPublicKey,
  Nip4eCompatibilityError,
  WebSocketTransport,
  type Transport,
} from "../src/index.js";
import { BotHandlers as Bot } from "../src/bot-handlers.js";
import { identitySplitEnvelope, rumor, unwrap, wrap } from "../src/protocol.js";
import { testRelay } from "./relay.js";
import { mockBunker } from "./bunker.js";
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition timeout");
}
const decrypt = (event: Event, key: Uint8Array) =>
  JSON.parse(
    nip44.v2.decrypt(
      event.content,
      nip44.v2.utils.getConversationKey(key, event.pubkey),
    ),
  ) as Event;
const list = (identity: Identity, url: string) =>
  identity.sign({
    kind: 10050,
    created_at: 10,
    tags: [["relay", url]],
    content: "",
  });

for (const kind of ["local", "nsec", "bunker"] as const) {
  test(`${kind}: nip17 identity-key service exchanges live commands/replies with a NIP-4E peer`, async () => {
    const remote = kind === "bunker" ? await mockBunker() : undefined,
      relay = remote ? undefined : await testRelay(),
      url = remote?.relay ?? relay?.url;
    assert.ok(url);
    const signer = remote
      ? bunkerSigner(remote.uri, {
          clientSecret: generateSecretKey(),
          timeoutMs: 1000,
        })
      : kind === "nsec"
        ? nsecSigner(nsecEncode(generateSecretKey()))
        : undefined;
    const identity = signer
        ? await identityFromSigner(signer)
        : localNip17Identity(),
      peerIdentity = localNip17Identity();
    const wire = new WebSocketTransport(5000, (t) => identity.sign(t)),
      events: Event[] = [];
    const transport: Transport = {
      query: wire.query.bind(wire),
      subscribe: wire.subscribe.bind(wire),
      close: () => wire.close(),
      publish: async (relays, event) => {
        events.push(event);
        await wire.publish(relays, event);
      },
    };
    const service = new Client({
        mode: "nip17",
        identity,
        relays: [url],
        transport,
        database: ":memory:",
        storageKey: generateSecretKey(),
      }),
      peer = new Client({
        mode: "nip4e",
        identity: peerIdentity,
        relays: [url],
        database: ":memory:",
        storageKey: generateSecretKey(),
      });
    const bot = new Bot(service);
    let commands = 0,
      response = "";
    bot.command(
      {
        command: "ping",
        title: "ping",
        description: "Run /ping in a private message.",
        scopes: ["kind:14"],
        args: z.object({
          text: z
            .string()
            .optional()
            .meta({ label: "Text", nipcdType: "text" }),
        }),
      },
      async (ctx) => {
        commands++;
        await ctx.reply("identity-key pong");
      },
    );
    peer.handle((message) => {
      response = message.text;
    });
    try {
      await service.announce();
      await peer.announce();
      await wire.publish([url], await list(peerIdentity, url));
      const claim = events.find((event) => event.kind === 10044);
      assert.ok(claim);
      assert.equal(claim.pubkey, identity.pubkey);
      assert.deepEqual(claim.tags, [["n", identity.pubkey]]);
      assert.ok(verifyEvent(claim));
      if (remote) {
        assert.equal(claim.pubkey, remote.accountPubkey);
        assert.notEqual(claim.pubkey, remote.transportPubkey);
        assert.equal(identity.encryptionKey, undefined);
      }
      await service.announce();
      assert.equal(
        new Set(
          events
            .filter((event) => event.kind === 10044)
            .map((event) => event.id),
        ).size,
        1,
        "a matching announcement is reused",
      );
      await bot.start();
      await peer.start();
      await peer.send(identity.pubkey, "/ping");
      await until(() => response !== "");
      await service.idle();
      await peer.idle();
      assert.equal(response, "identity-key pong");
      assert.equal(commands, 1);
      const outgoing = events.find(
        (event) =>
          event.kind === 1059 &&
          event.tags.some(
            (tag) => tag[0] === "p" && tag[1] === peerIdentity.pubkey,
          ),
      );
      assert.ok(outgoing);
      const decoded = unwrap(outgoing, peerIdentity);
      assert.ok(decoded);
      assert.deepEqual(decoded.seal.tags, [["n", identity.pubkey]]);
      assert.equal(decoded.seal.created_at, decoded.rumor.created_at);
      await bot.stop();
      await bot.start();
      await service.idle();
      assert.equal(commands, 1, "history/restart does not replay commands");
    } finally {
      await peer.close();
      await bot.client.close();
      bot.dispose();
      await signer?.close();
      if (remote) await remote.close();
      else {
        assert.ok(relay);
        await relay.close();
      }
    }
  });
}

test("compatibility retains standard envelopes for peers without NIP-4E evidence", async () => {
  const relay = await testRelay(),
    identity = localNip17Identity(),
    strictIdentity = localNip17Identity(),
    wire = new WebSocketTransport(),
    sent: Event[] = [];
  const transport: Transport = {
    query: wire.query.bind(wire),
    subscribe: wire.subscribe.bind(wire),
    close: () => wire.close(),
    publish: async (relays, event) => {
      sent.push(event);
      await wire.publish(relays, event);
    },
  };
  const compatible = new Client({
      mode: "nip17",
      identity,
      relays: [relay.url],
      transport,
      database: ":memory:",
      storageKey: generateSecretKey(),
    }),
    strict = new Client({
      mode: "nip17",
      identity: strictIdentity,
      relays: [relay.url],
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
  let a = "",
    b = "";
  compatible.handle((message) => {
    a = message.text;
  });
  strict.handle((message) => {
    b = message.text;
  });
  try {
    await compatible.announce();
    await compatible.start();
    await strict.start();
    await wire.publish(
      [relay.url],
      await wrap(
        rumor(strictIdentity.pubkey, identity.pubkey, "from strict"),
        strictIdentity,
        identity.pubkey,
        identity.pubkey,
        (await import("../src/protocol.js")).standardEnvelope,
      ),
    );
    await until(() => a === "from strict");
    await compatible.send(strictIdentity.pubkey, "to strict");
    await until(() => b === "to strict");
    const event = sent.find(
      (event) =>
        event.kind === 1059 && event.tags[0][1] === strictIdentity.pubkey,
    );
    assert.ok(event);
    assert.deepEqual(decrypt(event, strictIdentity.encryptionKey).tags, []);
    assert.equal(compatible.store.isSplitPeer(strictIdentity.pubkey), false);
  } finally {
    await compatible.close();
    await strict.close();
    await relay.close();
  }
});

function simulated(current: () => Event[] | Promise<Event[]>) {
  const published: Event[] = [],
    filters: Filter[] = [];
  let subscriptions = 0;
  const transport: Transport = {
    query: async (_relays, filter) => {
      filters.push(filter);
      return current();
    },
    publish: async (_relays, event) => {
      published.push(event);
    },
    close() {},
    subscribe: (_relays, filter, receive) => {
      filters.push(filter);
      if (filter.kinds?.includes(1059)) subscriptions++;
      return {
        ready: Promise.resolve()
          .then(current)
          .then((events) => {
            for (const event of events)
              if (matchFilter(filter, event)) receive(event, "history");
          }),
        close() {},
      };
    },
  };
  return {
    transport,
    published,
    filters,
    get subscriptions() {
      return subscriptions;
    },
  };
}
test("no automatic key publication on lifecycle; matching/fresh declarations are reused or created explicitly", async () => {
  const identity = localNip17Identity(),
    fixture = simulated(() => []),
    client = new Client({
      mode: "nip17",
      identity,
      relays: ["ws://metadata.invalid"],
      transport: fixture.transport,
      recovery: false,
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
  try {
    await client.start();
    assert.equal(fixture.published.length, 0);
    await client.stop();
    await client.announce();
    assert.deepEqual(
      fixture.published.map((event) => event.kind),
      [10044, 10002, 10050, 10063],
    );
    assert.deepEqual(fixture.published[0].tags, [["n", identity.pubkey]]);
    await client.announce();
    assert.equal(
      new Set(
        fixture.published
          .filter((event) => event.kind === 10044)
          .map((event) => event.id),
      ).size,
      1,
    );
  } finally {
    await client.close();
  }
});
test("malformed declarations block startup and sending, while a valid old key is replaced on announcement", async () => {
  for (const key of [getPublicKey(generateSecretKey()), "invalid"]) {
    const identity = localNip17Identity(),
      claim = await identity.sign({
        kind: 10044,
        created_at: 10,
        tags: [["n", key]],
        content: "",
      }),
      fixture = simulated(() => [claim]);
    const client = new Client({
      mode: "nip17",
      identity,
      relays: ["ws://metadata.invalid"],
      transport: fixture.transport,
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
    try {
      const code =
        key === "invalid" ? "NIP4E_DECLARATION_INVALID" : "NIP4E_KEY_CONFLICT";
      await assert.rejects(client.start(), Nip4eCompatibilityError);
      await assert.rejects(
        client.send(getPublicKey(generateSecretKey()), "must not send"),
        Nip4eCompatibilityError,
      );
      if (key === "invalid") {
        await assert.rejects(
          client.announce(),
          (error) =>
            error instanceof Nip4eCompatibilityError && error.code === code,
        );
        assert.equal(fixture.published.length, 0);
      } else {
        await client.announce();
        assert.deepEqual(fixture.published[0].tags, [["n", identity.pubkey]]);
      }
      assert.equal(fixture.subscriptions, 0);
      assert.equal(client.store.outbox().length, 0);
      assert.equal(getPublicKey(identity.encryptionKey), identity.pubkey);
    } finally {
      await client.close();
    }
  }
});
test("conflict evidence survives restart and incomplete later relay views; owner updates are respected", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chirli-key-claim-")),
    identity = localNip17Identity(),
    storageKey = generateSecretKey(),
    other = getPublicKey(generateSecretKey());
  let view: Event[] = [
    await identity.sign({
      kind: 10044,
      created_at: 10,
      tags: [["n", other]],
      content: "",
    }),
  ];
  const fixture = simulated(() => view);
  const options = {
    mode: "nip17" as const,
    identity,
    storageKey,
    relays: ["ws://metadata.invalid"],
    database: join(dir, "inbox.sqlite"),
    transport: fixture.transport,
  };
  let client = new Client(options);
  try {
    await assert.rejects(client.start(), Nip4eCompatibilityError);
    await client.close();
    view = [];
    client = new Client(options);
    await assert.rejects(client.start(), Nip4eCompatibilityError);
    assert.equal(fixture.published.length, 0);
    await client.announce();
    assert.deepEqual(
      fixture.published.map((event) => event.kind),
      [10044, 10002, 10050, 10063],
    );
    view = [
      await identity.sign({
        kind: 10044,
        created_at: fixture.published[0].created_at + 1,
        tags: [["n", other]],
        content: "",
      }),
    ];
    await client.refreshPeer(identity.pubkey);
    await client.announce();
    assert.equal(fixture.published.length, 5);
    assert.ok(fixture.published[4].created_at > view[0].created_at);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("failed self lookup blocks a new key claim, and startup announces the identity key", async () => {
  const identity = localNip17Identity(),
    fixture = simulated(() => {
      throw new Error("offline");
    }),
    client = new Client({
      mode: "nip17",
      identity,
      relays: ["ws://metadata.invalid"],
      transport: fixture.transport,
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
  try {
    await assert.rejects(client.announce(), /offline/);
    assert.equal(fixture.published.length, 0);
  } finally {
    await client.close();
  }
  const strictFixture = simulated(() => []),
    strict = new Client({
      mode: "nip17",
      identity,
      relays: ["ws://metadata.invalid"],
      transport: strictFixture.transport,
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
  try {
    await strict.start(true);
    assert.deepEqual(
      strictFixture.published.map((event) => event.kind),
      [10044, 10002, 10050, 10063],
    );
    const declaration = strictFixture.published[0];
    assert.equal(declaration.pubkey, strict.pubkey);
    assert.deepEqual(declaration.tags, [["n", strict.pubkey]]);
    assert.ok(
      strictFixture.filters.some((filter) => filter.kinds?.includes(10044)),
    );
  } finally {
    await strict.close();
  }
});
test("forged declarations cannot select keys and pending outbox cannot override a later own-key conflict", async () => {
  const identity = localNip17Identity(),
    other = localIdentity(),
    original = await identity.sign({
      kind: 10044,
      created_at: 10,
      tags: [["n", other.pubkey]],
      content: "",
    });
  let view: Event[] = [
    { ...original, sig: "0".repeat(128) },
    await other.sign({
      kind: 10044,
      created_at: 999,
      tags: [["n", other.pubkey]],
      content: "",
    }),
  ];
  const fixture = simulated(() => view);
  const client = new Client({
    mode: "nip17",
    identity,
    relays: ["ws://metadata.invalid"],
    transport: fixture.transport,
    database: ":memory:",
    storageKey: generateSecretKey(),
  });
  try {
    await client.announce();
    assert.deepEqual(fixture.published[0].tags, [["n", identity.pubkey]]);
    const message = rumor(identity.pubkey, other.pubkey, "persisted pending"),
      event = await wrap(
        message,
        identity,
        other.pubkey,
        getPublicKey(other.encryptionKey),
        identitySplitEnvelope,
      );
    client.store.putOutbox(message.id, [
      { event, relays: ["ws://metadata.invalid"] },
    ]);
    view = [
      await identity.sign({
        kind: 10044,
        created_at: fixture.published[0].created_at + 1,
        tags: [["n", getPublicKey(other.encryptionKey)]],
        content: "",
      }),
    ];
    const count = fixture.published.length;
    await client.refreshPeer(identity.pubkey);
    await assert.rejects(client.flushOutbox(), Nip4eCompatibilityError);
    assert.equal(fixture.published.length, count);
    assert.equal(client.store.outbox()[0].id, message.id);
  } finally {
    await client.close();
  }
});
test("peer seal and declaration key evidence preserve rotation order without implicit identity fallback", async () => {
  const identity = localNip17Identity(),
    peer = localIdentity(),
    newKey = generateSecretKey(),
    relay = "ws://metadata.invalid";
  const claim = await peer.sign({
      kind: 10044,
      created_at: Math.floor(Date.now() / 1000) + 10,
      tags: [["n", getPublicKey(newKey)]],
      content: "",
    }),
    dm = await list(peer, relay),
    fixture = simulated(() => [claim, dm]);
  const client = new Client({
    mode: "nip17",
    identity,
    relays: [relay],
    transport: fixture.transport,
    database: ":memory:",
    storageKey: generateSecretKey(),
  });
  try {
    await client.start();
    assert.equal(
      (await client.refreshPeer(peer.pubkey)).encryptionPubkey,
      getPublicKey(newKey),
    );
    const older = rumor(peer.pubkey, identity.pubkey, "older history");
    assert.ok(older.created_at < claim.created_at);
    assert.equal(
      await client.receive(
        await wrap(older, peer, identity.pubkey, identity.pubkey),
        "history",
      ),
      true,
    );
    await client.idle();
    assert.equal(
      (await client.refreshPeer(peer.pubkey)).encryptionPubkey,
      getPublicKey(newKey),
    );
    const newer = rumor(
      peer.pubkey,
      identity.pubkey,
      "newer seal",
      (claim.created_at + 1) * 1000,
    );
    assert.equal(
      await client.receive(
        await wrap(newer, peer, identity.pubkey, identity.pubkey),
        "live",
      ),
      true,
    );
    await client.idle();
    assert.equal(
      (await client.refreshPeer(peer.pubkey)).encryptionPubkey,
      getPublicKey(peer.encryptionKey),
    );
  } finally {
    await client.close();
  }
});

test("compatibility rejects malformed first n tags, invalid seals and mismatched routing before storing plaintext", async () => {
  const identity = localNip17Identity(),
    peer = localIdentity(),
    client = new Client({
      mode: "nip17",
      identity,
      relays: ["ws://unused.invalid"],
      database: ":memory:",
      storageKey: generateSecretKey(),
    });
  const message = rumor(peer.pubkey, identity.pubkey, "verified boundary"),
    key = getPublicKey(peer.encryptionKey);
  const encrypted = nip44.v2.encrypt(
    JSON.stringify(message),
    nip44.v2.utils.getConversationKey(peer.encryptionKey, identity.pubkey),
  );
  try {
    for (const tags of [
      [["n", "invalid"]],
      [
        ["n", "invalid"],
        ["n", key],
      ],
      [["other", key]],
    ] as string[][][]) {
      const seal = await peer.sign({
          kind: 13,
          created_at: message.created_at,
          tags,
          content: encrypted,
        }),
        ephemeral = generateSecretKey();
      const event = finalizeEvent(
        {
          kind: 1059,
          created_at: message.created_at,
          tags: [["p", identity.pubkey]],
          content: nip44.v2.encrypt(
            JSON.stringify(seal),
            nip44.v2.utils.getConversationKey(ephemeral, identity.pubkey),
          ),
        },
        ephemeral,
      );
      assert.equal(await client.receive(event, "history"), false);
    }
    const valid = await wrap(message, peer, identity.pubkey, identity.pubkey),
      seal = decrypt(valid, identity.encryptionKey),
      ephemeral = generateSecretKey();
    seal.sig = "0".repeat(128);
    const forged = finalizeEvent(
      {
        kind: 1059,
        created_at: message.created_at,
        tags: [["p", identity.pubkey]],
        content: nip44.v2.encrypt(
          JSON.stringify(seal),
          nip44.v2.utils.getConversationKey(ephemeral, identity.pubkey),
        ),
      },
      ephemeral,
    );
    assert.equal(await client.receive(forged, "history"), false);
    const wrong = await wrap(
      message,
      peer,
      getPublicKey(generateSecretKey()),
      identity.pubkey,
    );
    assert.equal(await client.receive(wrong, "history"), false);
    assert.equal(client.history(peer.pubkey).messages.length, 0);
  } finally {
    await client.close();
  }
});
