import assert from "node:assert/strict";
import { test } from "node:test";
import type { Event, Filter } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";
import { MemoryRelay } from "../examples/_support.js";
import {
  Bot,
  DEFAULT_DM_RELAYS,
  generateSecretKey,
  nsecSigner,
  type Transport,
} from "../src/index.js";
import {
  localNip17Identity,
  rumor,
  standardEnvelope,
  wrap,
} from "../src/protocol.js";
import { InboxSubscription } from "../src/inbox.js";
import { commentReply } from "../src/public-thread.js";

const dm = "ws://dm.invalid";
const read = "ws://read.invalid";
const custom = "ws://custom.invalid";
const subscriber = () => {
  const signer = nsecSigner(generateSecretKey());
  const author = localNip17Identity();
  const wire = new MemoryRelay().transport();
  const requests: {
    relay: string;
    filter: Filter;
    receive: (event: Event, source: "live" | "history") => void;
  }[] = [];
  const transport: Transport = {
    ...wire,
    subscribe(relays, filter, receive, disconnect) {
      requests.push({ relay: relays[0], filter, receive });
      return wire.subscribe(relays, filter, receive, disconnect);
    },
  };
  const base = {
    signer,
    transport,
    database: ":memory:",
    dmRelays: [dm],
    readRelays: [read],
    writeRelays: [read],
    discoveryRelays: [read],
    recovery: false as const,
  };
  const business = () =>
    requests.filter(({ filter }) =>
      filter.kinds?.some((kind) => [1, 7, 1111, 1059].includes(kind)),
    );
  return { base, author, requests, business, wire };
};

test("a catalog opt-out leaves remote commands intact and runs local commands", async () => {
  const { base, author, wire } = subscriber();
  const owner = new Bot({ ...base, announceCommands: true });
  owner.command({ command: "existing" }, () => {});
  const catalogEvents: Event[] = [];
  let catalogQueries = 0;
  const listener = new Bot({
    ...base,
    announceCommands: false,
    transport: {
      ...base.transport,
      async query(relays, filter) {
        if (filter.kinds?.includes(31992)) {
          catalogQueries++;
          throw new Error("Catalog unavailable");
        }
        return base.transport.query(relays, filter);
      },
      async publish(relays, event) {
        if (event.kind === 31992 || event.kind === 5) catalogEvents.push(event);
        return base.transport.publish(relays, event);
      },
    },
  });
  let handled = 0;
  try {
    await owner.start();
    const filter = { kinds: [31992], authors: [owner.pubkey] };
    const [existing] = await wire.query([read], filter);
    assert.ok(existing);
    await owner.close();

    await listener.start();
    listener.command({ command: "local", scopes: ["kind:1"] }, () => {
      handled++;
    });
    assert.equal(
      await listener.dispatch(
        await author.sign({
          kind: 1,
          content: "/local",
          tags: [["p", listener.pubkey]],
          created_at: 1,
        }),
      ),
      "queued",
    );
    await listener.idle();
    await listener.stop();
    await listener.start();
    await listener.flushAnnouncements();
    assert.equal(handled, 1);
    assert.equal(catalogQueries, 0);
    assert.deepEqual(catalogEvents, []);
    assert.deepEqual(await wire.query([read], filter), [existing]);
  } finally {
    await listener.close();
    await owner.close();
    wire.close();
  }
});

for (const during of ["startup", "restart"] as const) {
  test(`stop closes subscriptions installed during ${during}`, async () => {
    const { base, author, wire } = subscriber();
    type Subscribe = Parameters<Transport["subscribe"]>;
    const installed: {
      receive: Subscribe[2];
      disconnect: Subscribe[3];
      closed: boolean;
    }[] = [];
    let stopAt = during === "startup" ? 2 : Infinity;
    let stopping: Promise<void> | undefined;
    const bot = new Bot({
      ...base,
      reconnect: false,
      subscriptions: [
        {
          relays: [custom],
          filters: [{ kinds: [1] }, { kinds: [7] }, { kinds: [1111] }],
        },
      ],
      transport: {
        ...base.transport,
        subscribe(relays, filter, receive, disconnect) {
          const subscription = base.transport.subscribe(
            relays,
            filter,
            receive,
            disconnect,
          );
          if (relays[0] !== custom) return subscription;
          const entry = { receive, disconnect, closed: false };
          installed.push(entry);
          if (installed.length === stopAt) stopping = bot.stop();
          return {
            ready: subscription.ready,
            close() {
              entry.closed = true;
              subscription.close();
            },
          };
        },
      },
    });
    const seen: string[] = [];
    bot.handle(({ input }) => {
      seen.push(input.text);
    });
    const note = (content: string) =>
      author.sign({ kind: 1, content, tags: [], created_at: 1 });
    try {
      await bot.start();
      if (during === "restart") {
        for (const entry of installed) entry.disconnect?.(new Error("Dropped"));
        stopAt = 4;
        await bot.stop();
        await bot.start();
      }
      assert.ok(stopping);
      await stopping;
      assert.equal(installed.length, stopAt);
      assert.ok(installed.every((entry) => entry.closed));

      await bot.start();
      const stale = await note("old callback");
      for (const entry of installed.slice(0, stopAt))
        entry.receive(stale, "live");
      installed[stopAt].receive(await note("current callback"), "live");
      await bot.idle();
      assert.deepEqual(seen, ["current callback"]);
    } finally {
      await bot.close();
      wire.close();
    }
    assert.ok(installed.every((entry) => entry.closed));
  });
}

test("subscribe appends explicit filters without broadening for commands", async () => {
  const { base, author, business, wire, requests } = subscriber();
  const pubkey = await base.signer.getPublicKey();
  const bot = new Bot({
    ...base,
    subscriptions: [
      { relays: [read], filters: [{ kinds: [1, 1111], "#p": [pubkey] }] },
    ],
  });
  const subscription = {
    relays: [read],
    filters: [{ kinds: [1111], "#P": [pubkey] }],
  };
  assert.equal(bot.subscribe(subscription), bot);
  subscription.relays[0] = custom;
  const seen: number[] = [];
  let commands = 0;
  bot.command({ command: "ping", scopes: ["kind:1"] }, () => {
    commands++;
  });
  bot.handle(({ input }) => {
    seen.push(input.kind);
  });
  try {
    await bot.start();
    assert.deepEqual(
      business().map(({ relay, filter }) => [
        relay,
        filter.kinds,
        filter["#p"],
        filter["#P"],
      ]),
      [
        [read, [1, 1111], [bot.pubkey], undefined],
        [read, [1111], undefined, [bot.pubkey]],
      ],
    );
    const root = await base.signer.signEvent({
      kind: 1,
      tags: [],
      content: "root",
      created_at: 1,
    });
    const reply = await author.sign(
      commentReply(
        root,
        { kind: "1", id: root.id, author: bot.pubkey },
        "P only",
      ),
    );
    assert.equal(
      reply.tags.some(([name, key]) => name === "p" && key === bot.pubkey),
      true,
    );
    // Keep the root author while replying to a different parent.
    const parent = await author.sign({
      kind: 1,
      tags: [],
      content: "parent",
      created_at: 1,
    });
    const pOnly = await author.sign(
      commentReply(
        parent,
        { kind: "1", id: root.id, author: bot.pubkey },
        "P only",
      ),
    );
    assert.ok(
      !pOnly.tags.some(([tag, key]) => tag === "p" && key === bot.pubkey),
    );
    const qualified = await author.sign({
      kind: 1,
      tags: [],
      content: `/ping@${npubEncode(bot.pubkey)}`,
      created_at: 2,
    });
    await wire.publish([read], pOnly);
    await wire.publish([read], qualified);
    await bot.idle();
    assert.deepEqual(seen, [1111]);
    assert.equal(commands, 0);
    assert.equal(await bot.dispatch(qualified), "queued");
    await bot.idle();
    assert.equal(commands, 1);
    await wire.publish([read], reply);
    await bot.idle();
    assert.deepEqual(seen, [1111, 1111]);
    assert.throws(
      () => bot.subscribe({ relays: [custom], filters: [{ kinds: [7] }] }),
      /before starting/,
    );
    await bot.stop();
    bot.subscribe({ relays: [custom], filters: [{ kinds: [7] }] });
    requests.length = 0;
    await bot.start();
    assert.deepEqual(
      business().map(({ relay }) => relay),
      [read, read, custom],
    );
  } finally {
    await bot.close();
    wire.close();
  }
});

test("custom subscriptions share verification and claims with direct intake", async () => {
  const { base, author, business, wire } = subscriber();
  const bot = new Bot({
    ...base,
    subscriptions: [
      { relays: [custom], filters: [{ kinds: [7], "#t": ["chirli"] }] },
      { relays: [read], filters: [{ kinds: [7], authors: [author.pubkey] }] },
    ],
  });
  const seen: [number, string][] = [];
  bot.use(({ input }, next) => {
    seen.push([input.kind, input.id]);
    return next();
  });
  try {
    await bot.start();
    assert.deepEqual(
      business().map(({ relay }) => relay),
      [custom, read],
    );
    const event = await author.sign({
      kind: 7,
      tags: [["t", "chirli"]],
      content: "+",
      created_at: 1,
    });
    const mismatch = await author.sign({
      kind: 7,
      tags: [],
      content: "-",
      created_at: 2,
    });
    // Inject a relay frame that does not match that relay's filter.
    business()[0].receive(mismatch, "live");
    await bot.idle();
    assert.deepEqual(seen, []);
    await wire.publish([custom], event);
    assert.equal(await bot.dispatch(event), "duplicate");
    await assert.rejects(
      bot.dispatch({ ...mismatch, sig: "0".repeat(128) }),
      /valid signed/,
    );
    assert.equal(await bot.dispatch(mismatch), "queued");
    await bot.idle();
    assert.deepEqual(seen, [
      [7, event.id],
      [7, mismatch.id],
    ]);
  } finally {
    await bot.close();
    wire.close();
  }
});

test("the same DM delivered by either entry is handled once as its authenticated rumor", async () => {
  const { base, author, wire, business } = subscriber();
  const other = localNip17Identity();
  const bot = new Bot({
    ...base,
    dm: true,
    subscriptions: [{ relays: [custom], filters: [{ kinds: [1059] }] }],
  });
  const seen: string[] = [];
  bot.command({ command: "ping", scopes: ["kind:14"] }, ({ input }) => {
    assert.equal(input.kind, 14);
    assert.equal(input.sender, author.pubkey);
    assert.equal("sig" in input.event, false);
    seen.push(input.id);
  });
  try {
    await bot.start();
    const r = rumor(author.pubkey, bot.pubkey, "/ping");
    const first = await wrap(
      r,
      author,
      bot.pubkey,
      bot.pubkey,
      standardEnvelope,
    );
    const second = await wrap(
      r,
      author,
      bot.pubkey,
      bot.pubkey,
      standardEnvelope,
    );
    const foreign = await wrap(
      rumor(author.pubkey, other.pubkey, "/ping"),
      author,
      other.pubkey,
      other.pubkey,
      standardEnvelope,
    );
    assert.equal(await bot.dispatch(foreign), "ignored");
    assert.deepEqual(
      business().map(({ relay }) => relay),
      [dm, custom],
    );
    business()
      .find(({ relay }) => relay === custom)
      ?.receive(first, "live");
    await bot.idle();
    assert.deepEqual(seen, []);
    await wire.publish([dm], first);
    await bot.idle();
    assert.equal(await bot.dispatch(second), "duplicate");
    assert.deepEqual(seen, [r.id]);
    await bot.stop();
    await assert.rejects(bot.dispatch(second), /Start the bot/);
  } finally {
    await bot.close();
    wire.close();
  }
});

test("omitting subscriptions and the DM switch leaves direct intake available", async () => {
  const { base, author, business, wire } = subscriber();
  const bot = new Bot(base);
  try {
    await bot.start();
    assert.deepEqual(business(), []);
    assert.equal("receive" in bot, false);
    assert.equal("ingestEvent" in bot, false);
    assert.deepEqual(await bot.syncHistory(), []);
    const event = await author.sign({
      kind: 1,
      created_at: 1,
      tags: [],
      content: "manual",
    });
    assert.equal(await bot.dispatch(event), "queued");
    const message = rumor(author.pubkey, bot.pubkey, "manual DM");
    const gift = await wrap(
      message,
      author,
      bot.pubkey,
      bot.pubkey,
      standardEnvelope,
    );
    assert.equal(await bot.dispatch(gift), "queued");
  } finally {
    await bot.close();
    wire.close();
  }
});

const sharedRelays = [read];
for (const [name, options, advertised, expected] of [
  ["defaults", { dm: true }, false, DEFAULT_DM_RELAYS],
  ["the existing inbox", { dm: true }, true, [dm]],
  ["shared relays", { dm: true, relays: sharedRelays }, false, [read]],
  [
    "explicit overrides",
    { dm: true, relays: sharedRelays, dmRelays: [custom] },
    true,
    [custom],
  ],
] as const) {
  test(`automatic DM intake uses ${name}`, async () => {
    const { base, business, wire } = subscriber();
    const bot = new Bot({
      ...base,
      dmRelays: undefined,
      ...options,
    });
    try {
      if (advertised)
        await wire.publish(
          [read],
          await base.signer.signEvent({
            kind: 10050,
            created_at: 1,
            tags: [["relay", dm]],
            content: "",
          }),
        );
      await bot.start();
      assert.deepEqual(
        business().map(({ relay }) => relay),
        expected,
      );
      const [inbox] = await wire.query([read], {
        kinds: [10050],
        authors: [bot.pubkey],
        limit: 1,
      });
      assert.deepEqual(
        inbox.tags,
        expected.map((url) => ["relay", url]),
      );
    } finally {
      await bot.close();
      wire.close();
    }
  });
}

for (const mode of ["nip17", "nip4e"] as const) {
  test(`${mode}: clearing the inbox resets subscriptions and self delivery`, async () => {
    const { base, business, wire } = subscriber();
    const sent: string[] = [];
    let inbox: Event;
    const bot = new Bot({
      ...base,
      mode,
      dm: true,
      dmRelays: undefined,
      writeRelays: undefined,
      discoveryRelays: [custom],
      transport: {
        ...base.transport,
        async query(relays, filter) {
          const events = await wire.query(relays, filter);
          // Only the discovery relay has the account's signed inbox list.
          if (relays.includes(custom) && filter.kinds?.includes(10050))
            events.push(inbox);
          return events;
        },
        async publish(relays, event) {
          if (event.kind === 1059) sent.push(...relays);
          return wire.publish(relays, event);
        },
      },
    });
    const announce = (created_at: number, tags: string[][]) =>
      base.signer.signEvent({ kind: 10050, created_at, tags, content: "" });
    try {
      inbox = await announce(1, [["relay", dm]]);
      await bot.start();
      assert.deepEqual(
        business().map(({ relay }) => relay),
        [dm],
      );
      await bot.stop();
      inbox = await announce(2, []);
      await bot.start();
      assert.deepEqual(
        business()
          .slice(1)
          .map(({ relay }) => relay),
        DEFAULT_DM_RELAYS,
      );
      await bot.send(bot.pubkey, "note to self");
      assert.deepEqual(sent, DEFAULT_DM_RELAYS);
      assert.deepEqual(await wire.query([read], { kinds: [10050] }), []);
    } finally {
      await bot.close();
      wire.close();
    }
  });
}

for (const source of [
  "write",
  "default",
  "offline",
  "discovery-failure",
] as const) {
  test(`DM inbox lookup uses ${source} relays without replacing an existing declaration`, async () => {
    const { base, business, wire } = subscriber();
    const inbox = await base.signer.signEvent({
      kind: 10050,
      created_at: 1,
      tags: [["relay", dm]],
      content: "",
    });
    const queries: string[][] = [];
    const errors: unknown[] = [];
    const bot = new Bot({
      ...base,
      dm: true,
      dmRelays: undefined,
      writeRelays: source === "default" ? undefined : [read],
      discoveryRelays: source === "default" ? undefined : [custom],
      transport: {
        ...base.transport,
        async query(relays, filter) {
          if (source === "discovery-failure" && filter.kinds?.includes(10002))
            throw new Error("discovery unavailable");
          if (!filter.kinds?.includes(10050)) return wire.query(relays, filter);
          queries.push(relays);
          if (source === "offline") throw new Error("inbox unavailable");
          return relays.includes(
            source === "default" ? DEFAULT_DM_RELAYS[0] : read,
          )
            ? [inbox]
            : [];
        },
      },
    });
    bot.onError((error) => {
      errors.push(error);
    });
    try {
      await bot.start();
      if (source === "default") {
        assert.ok(queries[0].includes("wss://relay.primal.net/"));
      } else {
        assert.deepEqual(queries, [[read]]);
      }
      assert.equal(
        errors.length,
        source === "offline" || source === "discovery-failure" ? 1 : 0,
      );
      assert.deepEqual(
        business().map(({ relay }) => relay),
        source === "offline" ? DEFAULT_DM_RELAYS : [dm],
      );
      await bot.flushAnnouncements();
      assert.deepEqual(await wire.query([read], { kinds: [10050] }), []);
    } finally {
      await bot.close();
      wire.close();
    }
  });
}

test("invalid DM settings never enable default relays", async () => {
  const { base, wire, requests } = subscriber();
  const defaults = { ...base, dm: true, dmRelays: undefined };
  for (const [options, error] of [
    [{ dm: "inherit" }, /dm must be boolean/],
    [{ relays: null }, /relays must be a nonempty array/],
    [{ writeRelays: null }, /writeRelays must be a nonempty array/],
    [{ readRelays: null }, /readRelays must be an array/],
    [{ discoveryRelays: null }, /discoveryRelays must be an array/],
    [{ dmRelays: null }, /dmRelays must be a nonempty array/],
    [{ dmRelays: [], relays: [dm] }, /dmRelays must be a nonempty array/],
    [
      { dmRelays: ["https://invalid.example"] },
      /dmRelays must be a nonempty array/,
    ],
  ] as const) {
    const bot = Reflect.construct(Bot, [{ ...defaults, ...options }]) as Bot;
    try {
      await assert.rejects(bot.start(), error);
    } finally {
      await bot.close();
    }
  }
  assert.deepEqual(requests, []);
  wire.close();
});

test("bounded DM recovery revisits late arrivals up to the filter's until", async () => {
  const { base, author, wire } = subscriber();
  const upper = Math.floor(Date.now() / 1000) - 200_000;
  const pubkey = await base.signer.getPublicKey();
  const filter = { kinds: [1059], "#p": [pubkey], until: upper };
  const requests: Filter[] = [];
  const received: string[] = [];
  let checkpoint: number | undefined;
  let available: Event | undefined;
  const subscription = new InboxSubscription({
    store: {
      checkpoint: () => checkpoint,
      saveCheckpoint(_key: string, through: number) {
        checkpoint = through;
      },
    } as never,
    transport: {
      ...wire,
      subscribe(_relays, req, receive) {
        if (req.since !== undefined) {
          requests.push(req);
          if (available) receive(available, "history");
        }
        return { ready: Promise.resolve(), close() {} };
      },
    },
    relays: [custom],
    filter,
    recoveryBaseline: upper - 60,
    recovery: { overlapSeconds: 172_800 },
    reconnect: false,
    receive(event) {
      received.push(event.id);
    },
    error: assert.fail,
    async reconnected() {},
  });
  try {
    await subscription.ready;
    assert.equal(requests[0]?.until, upper);
    assert.equal(checkpoint, upper);

    available = await author.sign({
      kind: 1059,
      created_at: upper - 2,
      tags: [["p", pubkey]],
      content: "late frame",
    });
    checkpoint = upper + 200_000; // A checkpoint left by the prior implementation.
    const [result] = await subscription.sync();
    assert.equal(result?.until, upper);
    assert.equal(result?.since, upper - 172_800);
    assert.equal(result?.status, "window-complete");
    assert.equal(requests[1]?.until, upper);
    assert.deepEqual(received, [available.id]);
  } finally {
    subscription.close();
    wire.close();
  }
});
