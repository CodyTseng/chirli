import { z } from "zod";
import { localNip17Identity } from "../src/protocol.js";
import { Client } from "./client.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { matchFilter, verifyEvent, type Event } from "nostr-tools";
import {
  Bot as PublicBot,
  generateSecretKey,
  nsecSigner,
  DEFAULT_DISCOVERY_RELAYS,
  DEFAULT_READ_RELAYS,
  DEFAULT_WRITE_RELAYS,
  type Transport,
} from "../src/index.js";
import { BotHandlers as Bot } from "../src/bot-handlers.js";
import { readWriteTags, relayRoles } from "../src/relay-roles.js";
import { configuration } from "../examples/live/config.js";
import { testRelay } from "./relay.js";
async function waitForKinds(events: Map<string, Event>, kinds: number[]) {
  const deadline = Date.now() + 1000;
  while (
    !kinds.every((kind) =>
      [...events.values()].some((event) => event.kind === kind),
    )
  ) {
    if (Date.now() > deadline)
      throw new Error("Missing discovery announcements");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
test("read/write defaults, role overrides and canonical NIP-65 tags", () => {
  const expected = [
    "wss://nos.lol/",
    "wss://relay.primal.net/",
    "wss://relay.ditto.pub/",
    "wss://offchain.pub/",
  ];
  assert.deepEqual(DEFAULT_READ_RELAYS, expected);
  assert.deepEqual(DEFAULT_WRITE_RELAYS, expected);
  assert.deepEqual(DEFAULT_DISCOVERY_RELAYS, expected);
  assert.deepEqual(relayRoles({}).discoveryRelays, expected);
  assert.deepEqual(configuration({}).discoveryRelays, expected);
  assert.deepEqual(relayRoles({ relays: ["ws://local.invalid"] }), {
    dmRelays: ["ws://local.invalid"],
    readRelays: ["ws://local.invalid"],
    writeRelays: ["ws://local.invalid"],
    discoveryRelays: ["ws://local.invalid"],
  });
  assert.deepEqual(
    readWriteTags(
      ["wss://shared.invalid", "wss://read.invalid"],
      ["wss://shared.invalid/", "wss://write.invalid"],
    ),
    [
      ["r", "wss://shared.invalid/"],
      ["r", "wss://read.invalid/", "read"],
      ["r", "wss://write.invalid/", "write"],
    ],
  );
  assert.throws(() => relayRoles({ writeRelays: [] }));
  assert.deepEqual(relayRoles({ readRelays: [] }).readRelays, []);
  const cfg = configuration({
    CHIRLI_RELAYS: "ws://common.invalid",
    CHIRLI_DM_RELAYS: "ws://dm.invalid",
    CHIRLI_READ_RELAYS: "",
    CHIRLI_WRITE_RELAYS: "ws://write.invalid",
  });
  assert.deepEqual(
    [cfg.relays, cfg.readRelays, cfg.writeRelays],
    [["ws://dm.invalid"], [], ["ws://write.invalid"]],
  );
});
function textNote(content: string) {
  return {
    kind: 1,
    content,
    tags: [],
    created_at: Math.floor(Date.now() / 1000),
  };
}

test("proactive publication defaults to write relays and accepts explicit destinations", async () => {
  const write = await testRelay();
  const dm = await testRelay();
  const custom = await testRelay();
  const signer = nsecSigner(generateSecretKey());
  let alter = false;
  const bot = new PublicBot({
    signer: {
      ...signer,
      signEvent: (template) =>
        signer.signEvent(
          alter ? { ...template, content: "altered" } : template,
        ),
    },
    database: ":memory:",
    writeRelays: [write.url],
    dmRelays: [dm.url],
    readRelays: [],
    discoveryRelays: [dm.url],
  });
  try {
    await bot.start();
    const post = await bot.publishEvent(textNote("First post"));
    const customNote = { ...textNote("Earlier post"), created_at: 0 };
    const backdated = await bot.publishEvent(customNote, [
      custom.url,
      `${custom.url}/`,
    ]);
    assert.equal(backdated.pubkey, bot.pubkey);
    assert.ok(verifyEvent(backdated));
    assert.equal(custom.events.get(backdated.id)?.created_at, 0);
    assert.equal(write.events.has(backdated.id), false);
    assert.equal(dm.events.has(backdated.id), false);
    await assert.rejects(
      bot.publishEvent({ ...customNote, created_at: -1 }),
      /Invalid Nostr event template/,
    );
    await assert.rejects(
      bot.publishEvent(customNote, []),
      /nonempty array of WebSocket URLs/,
    );
    for (const url of ["https://relay.invalid", `${custom.url}/#`]) {
      await assert.rejects(
        bot.publishEvent(customNote, [url]),
        /nonempty array of WebSocket URLs/,
      );
    }
    const template = {
      kind: 7,
      content: "+",
      created_at: post.created_at,
      tags: [
        ["e", post.id],
        ["p", post.pubkey],
      ],
    };
    const event = await bot.publishEvent(template);
    assert.deepEqual(
      [event.kind, event.content, event.created_at, event.tags],
      [template.kind, template.content, template.created_at, template.tags],
    );
    for (const signed of [post, event]) {
      assert.equal(signed.pubkey, bot.pubkey);
      assert.ok(verifyEvent(signed));
      assert.equal(write.events.get(signed.id)?.sig, signed.sig);
      assert.equal(dm.events.has(signed.id), false);
      assert.equal(custom.events.has(signed.id), false);
    }

    alter = true;
    await assert.rejects(
      bot.publishEvent(template),
      /invalid or altered event/,
    );
    alter = false;
    write.reject(true);
    await assert.rejects(bot.publishEvent(textNote("Rejected post")));
    write.reject(false);
    await bot.flushOutbox();
    assert.deepEqual(
      [...write.events.values()]
        .filter(({ kind }) => kind === 1)
        .map(({ id }) => id),
      [post.id],
    );
  } finally {
    await bot.close();
    await Promise.all([write.close(), dm.close(), custom.close()]);
  }
});

for (const shutdown of ["stop", "close"] as const) {
  test(`${shutdown} waits for proactive publication during signing`, async () => {
    const relay = await testRelay();
    const signer = nsecSigner(generateSecretKey());
    let beginSigning!: () => void;
    let releaseSigning!: () => void;
    const signing = new Promise<void>((resolve) => {
      beginSigning = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseSigning = resolve;
    });
    const bot = new PublicBot({
      signer: {
        ...signer,
        async signEvent(template) {
          if (template.content === "In-flight post") {
            beginSigning();
            await gate;
          }
          return signer.signEvent(template);
        },
      },
      database: ":memory:",
      relays: [relay.url],
      readRelays: [],
    });
    try {
      await bot.start();
      const publishing = bot.publishEvent(textNote("In-flight post"));
      await signing;
      let stopped = false;
      const stopping = bot[shutdown]().then(() => {
        stopped = true;
      });
      await assert.rejects(
        bot.publishEvent(textNote("New post during shutdown")),
        /start the bot|closed or closing/i,
      );
      await setImmediate();
      assert.equal(stopped, false);
      releaseSigning();
      const event = await publishing;
      await stopping;
      assert.equal(relay.events.get(event.id)?.content, "In-flight post");
      if (shutdown === "stop") {
        await assert.rejects(
          bot.publishEvent(textNote("New post after stop")),
          /start the bot/i,
        );
        await bot.start();
        const restarted = await bot.publishEvent(
          textNote("Post after restart"),
        );
        assert.ok(relay.events.has(restarted.id));
      }
    } finally {
      releaseSigning();
      await bot.close();
      await relay.close();
    }
  });
}

for (const mode of ["nip17", "nip4e"] as const)
  test(`${mode}: start auto-publishes commands and role metadata to distinct local relays`, async () => {
    const dm = await testRelay(),
      read = await testRelay(),
      write = await testRelay(),
      discover = await testRelay(),
      identity = localNip17Identity();
    const client = new Client({
        identity,
        mode,
        database: ":memory:",
        dmRelays: [dm.url],
        readRelays: [read.url],
        writeRelays: [write.url],
        discoveryRelays: [discover.url],
      }),
      bot = new Bot(client);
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
      () => {},
    );
    try {
      await bot.start();
      const events = [...write.events.values()];
      assert.deepEqual(new Set(events.map((e) => e.kind)), new Set([31992]));
      for (const e of events) {
        assert.ok(verifyEvent(e));
        assert.equal(e.pubkey, identity.pubkey);
      }
      assert.deepEqual(
        new Set([...dm.events.values()].map((e) => e.kind)),
        new Set([]),
      );
      assert.equal(read.events.size, 0);

      const command = events.find((e) => e.kind === 31992);
      assert.ok(command);
      assert.equal(command.tags.find((t) => t[0] === "d")?.[1], "ping");
      await client.announce();
      assert.deepEqual(
        [...write.events.values()].map((e) => e.kind).sort((a, b) => a - b),
        [10002, 10044, 10050, 10063, 31992],
        "explicit announce adds account metadata without duplicating commands",
      );
      assert.deepEqual(
        [...dm.events.values()].map((e) => e.kind).sort((a, b) => a - b),
        [10044, 10050],
      );
      await waitForKinds(discover.events, [10002, 10050, 10063]);
      assert.deepEqual(
        [...discover.events.values()].map((e) => e.kind).sort((a, b) => a - b),
        [10002, 10050, 10063],
      );
      assert.equal(read.events.size, 0);
    } finally {
      await bot.client.close();
      bot.dispose();
      await Promise.all([
        dm.close(),
        read.close(),
        write.close(),
        discover.close(),
      ]);
    }
  });
function fixture() {
  const calls: { urls: string[]; event: Event }[] = [];
  let fail = false;
  const transport: Transport = {
    query: async () => [],
    publish: async (urls, event) => {
      calls.push({ urls: [...urls], event });
      if (fail && urls.includes("ws://write.invalid"))
        throw new Error("offline");
    },
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
  };
  return {
    calls,
    transport,
    set fail(value: boolean) {
      fail = value;
    },
  };
}
test("key publication requires both role groups and retries the exact staged declaration", async () => {
  const f = fixture(),
    client = new Client({
      identity: localNip17Identity(),
      database: ":memory:",
      transport: f.transport,
      dmRelays: ["ws://dm.invalid"],
      writeRelays: ["ws://write.invalid"],
      readRelays: [],
    });
  try {
    f.fail = true;
    await assert.rejects(client.announce());
    const id = f.calls[0].event.id;
    f.fail = false;
    await client.flushAnnouncements();
    assert.ok(
      f.calls.some(
        (c) => c.urls.includes("ws://dm.invalid") && c.event.id === id,
      ),
    );
    assert.equal(
      new Set(
        f.calls.filter((c) => c.event.kind === 10044).map((c) => c.event.id),
      ).size,
      1,
    );
  } finally {
    await client.close();
  }
});
test("a discovery ACK cannot replace write or DM ACKs, and only failed groups survive restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-announcements-"));
  const database = join(directory, "bot.sqlite"),
    signer = nsecSigner(generateSecretKey());
  const write = "ws://write.invalid/",
    dm = "ws://dm.invalid/",
    discovery = "ws://discovery.invalid/";
  const calls: { kind: number; id: string; urls: string[] }[] = [];
  let rejectRequired = true;
  const transport: Transport = {
    query: async () => [],
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
    publish: async (urls, event) => {
      if (![10002, 10050, 10063].includes(event.kind)) return;
      calls.push({ kind: event.kind, id: event.id, urls: [...urls] });
      if (
        rejectRequired &&
        ((event.kind === 10002 && urls.includes(write)) ||
          (event.kind === 10050 && urls.includes(dm)))
      ) {
        throw new Error("Required relay rejected");
      }
    },
  };
  const open = () =>
    Client.create({
      signer,
      database,
      transport,
      dmRelays: [dm],
      readRelays: [],
      writeRelays: [write],
      discoveryRelays: [write.slice(0, -1), discovery, discovery.slice(0, -1)],
    });
  let client = await open();
  try {
    await assert.rejects(
      client.announce(),
      (error: unknown) =>
        error instanceof AggregateError && error.errors.length === 2,
    );
    const destinations = (kind: number) =>
      calls
        .filter((call) => call.kind === kind)
        .flatMap((call) => call.urls)
        .sort();
    assert.deepEqual(destinations(10002), [discovery, write]);
    assert.deepEqual(destinations(10050), [discovery, dm, write]);
    assert.deepEqual(destinations(10063), [discovery, write]);
    const failed = calls.filter(
      (call) =>
        (call.kind === 10002 && call.urls.includes(write)) ||
        (call.kind === 10050 && call.urls.includes(dm)),
    );

    await client.close();
    rejectRequired = false;
    calls.length = 0;
    client = await open();
    await client.start(true);
    assert.deepEqual(
      calls,
      failed,
      "restart retries just the failed required destinations with the original signed IDs",
    );
    await client.flushAnnouncements();
    assert.deepEqual(calls, failed, "completed work is not retried");
  } finally {
    await client.close();
    await signer.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const change of ["replaced", "cleared", "unchanged"] as const) {
  test(`an incomplete restart defers pending inbox writes until reconciliation: ${change}`, async () => {
    const signer = nsecSigner(generateSecretKey());
    const write = "ws://write.invalid";
    let current: Event | undefined;
    let incomplete = false;
    const attempts: string[] = [];
    const bot = new PublicBot({
      signer,
      dm: true,
      database: ":memory:",
      writeRelays: [write],
      discoveryRelays: [],
      recovery: false,
      transport: {
        async query(urls, filter) {
          if (incomplete && filter.kinds?.includes(10002))
            throw new Error("lookup offline");
          return current && urls.includes(write) && matchFilter(filter, current)
            ? [current]
            : [];
        },
        async publish(urls, event) {
          if (event.kind !== 10050) return;
          if (urls.includes(write)) current = event;
          else {
            attempts.push(event.id);
            if (attempts.length === 1) throw new Error("DM group offline");
          }
        },
        subscribe: () => ({ ready: Promise.resolve(), close() {} }),
        close() {},
      },
    });
    try {
      await assert.rejects(bot.start(), /DM group offline/);
      assert.ok(current);
      const original = current.id;
      assert.deepEqual(attempts, [original]);
      if (change !== "unchanged")
        current = await signer.signEvent({
          kind: 10050,
          created_at: current.created_at + 1,
          content: "",
          tags: change === "cleared" ? [] : [["relay", "ws://new.invalid"]],
        });
      incomplete = true;
      await bot.start();
      await bot.flushAnnouncements();
      assert.deepEqual(attempts, [original]);
      await bot.stop();
      incomplete = false;
      await bot.start();
      await bot.flushAnnouncements();
      assert.deepEqual(
        attempts,
        change === "unchanged" ? [original, original] : [original],
      );
    } finally {
      await bot.close();
      await signer.close();
    }
  });
}

test("discovery failure or a slow discovery attempt cannot block readiness or queue retries", async () => {
  const write = "ws://write.invalid/",
    dm = "ws://dm.invalid/",
    discovery = "ws://discovery.invalid/";
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const discoveryKinds: number[] = [];
  const transport: Transport = {
    query: async () => [],
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
    publish: async (urls, event) => {
      if (!urls.includes(discovery)) return;
      discoveryKinds.push(event.kind);
      if (event.kind === 10063) await held;
      throw new Error("Optional discovery relay rejected");
    },
  };
  const signer = nsecSigner(generateSecretKey());
  const client = await Client.create({
    signer,
    database: ":memory:",
    transport,
    dmRelays: [dm],
    readRelays: [],
    writeRelays: [write],
    discoveryRelays: [discovery],
  });
  try {
    await client.start(true);
    await client.flushAnnouncements();
    assert.deepEqual(discoveryKinds, [10002, 10050, 10063]);
  } finally {
    release();
    await client.close();
    await signer.close();
  }
});

test("configured profile updates only selected fields and preserves tags from a prior write relay", async () => {
  const write = await testRelay();
  const previous = await testRelay();
  const signer = nsecSigner(generateSecretKey());
  const tags = [["emoji", "bot", "https://example.invalid/bot.png"]];
  const original = {
    name: "Old name",
    about: "Existing bio",
    display_name: "Display alias",
    lud06: "legacy address",
    picture: "https://example.invalid/avatar.png",
    custom: { value: [true, null, 12] },
  };
  const precise = '"precise":[9007199254740993,1e400,-0]';
  const originalContent = JSON.stringify(original).replace(
    /}$/,
    `,${precise}}`,
  );
  const now = Math.floor(Date.now() / 1000);
  const roles = await signer.signEvent({
    kind: 10002,
    content: "",
    tags: [["r", previous.url, "write"]],
    created_at: now - 10,
  });
  write.events.set(roles.id, roles);
  const oldProfile = await signer.signEvent({
    kind: 0,
    content: originalContent,
    tags,
    created_at: now,
  });
  previous.events.set(oldProfile.id, oldProfile);
  const profile = {
    name: "Configured name",
    lightningAddress: "bot@example.invalid",
  };
  const bot = new PublicBot({
    signer,
    database: ":memory:",
    writeRelays: [write.url],
    dmRelays: [write.url],
    readRelays: [previous.url],
    discoveryRelays: [write.url],
    profile,
  });
  profile.name = "Changed after construction";
  try {
    await bot.start();
    const events = () =>
      [...write.events.values()].filter(({ kind }) => kind === 0);
    const [event] = events();
    assert.equal(events().length, 1);
    assert.ok(verifyEvent(event));
    assert.equal(event.pubkey, bot.pubkey);
    assert.ok(event.created_at > now);
    assert.deepEqual(event.tags, tags);
    assert.ok(event.content.includes(precise));
    assert.deepEqual(JSON.parse(event.content), {
      ...JSON.parse(originalContent),
      name: "Configured name",
      lud16: "bot@example.invalid",
    });
    assert.equal(previous.events.has(event.id), false);
    await bot.stop();
    await bot.start();
    assert.deepEqual(
      events().map(({ id }) => id),
      [event.id],
    );
  } finally {
    await bot.close();
    await Promise.all([write.close(), previous.close()]);
  }
});

test("profile initialization waits for a successful lookup and omission leaves the profile alone", async () => {
  const f = fixture();
  const signer = nsecSigner(generateSecretKey());
  let profileQueries = 0;
  let profileFailure = true;
  f.transport.query = async (_urls, filter) => {
    if (filter.kinds?.includes(0)) {
      profileQueries++;
      if (profileFailure) throw new Error("Profile relay offline");
    }
    return f.calls
      .map(({ event }) => event)
      .filter((event) => matchFilter(filter, event));
  };
  const options = {
    signer,
    database: ":memory:",
    relays: ["ws://write.invalid"],
    readRelays: [],
    transport: f.transport,
  };
  const unset = new PublicBot(options);
  try {
    await unset.start();
    assert.equal(profileQueries, 0);
    assert.equal(
      f.calls.some(({ event }) => event.kind === 0),
      false,
    );
  } finally {
    await unset.close();
  }
  const bot = new PublicBot({ ...options, profile: { bio: "Public bio" } });
  const errors: unknown[] = [];
  bot.onError((error) => {
    errors.push(error);
  });
  const profiles = () => f.calls.filter(({ event }) => event.kind === 0);
  try {
    await bot.start();
    assert.ok(profileQueries > 0);
    assert.ok(
      errors.some(
        (error) =>
          error instanceof Error && /profile lookup failed/.test(error.message),
      ),
    );
    assert.deepEqual(profiles(), []);
    profileFailure = false;
    await bot.stop();
    await bot.start();
    assert.equal(profiles().length, 1);
    assert.deepEqual(JSON.parse(profiles()[0].event.content), {
      about: "Public bio",
    });
    assert.deepEqual(profiles()[0].event.tags, []);
    await bot.stop();
    await bot.start();
    assert.equal(profiles().length, 1);
  } finally {
    await bot.close();
  }
});

test("profile retry remembers a failed old write relay after publishing new relay settings", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-profile-"));
  const f = fixture();
  const signer = nsecSigner(generateSecretKey());
  const write = "ws://write.invalid";
  const previous = "ws://previous.invalid";
  const oldRoles = await signer.signEvent({
    kind: 10002,
    content: "",
    tags: [["r", previous, "write"]],
    created_at: 10,
  });
  const oldProfile = await signer.signEvent({
    kind: 0,
    content: JSON.stringify({ picture: "https://example.invalid/avatar.png" }),
    tags: [],
    created_at: 11,
  });
  let offline = true;
  f.transport.query = async (urls, filter) => {
    if (filter.kinds?.includes(0) && urls.includes(previous) && offline)
      throw new Error("Old write relay offline");
    return [
      ...(urls.includes(write) ? [oldRoles] : []),
      ...(urls.includes(previous) ? [oldProfile] : []),
      ...f.calls
        .filter((call) => urls.some((url) => call.urls.includes(url)))
        .map(({ event }) => event),
    ].filter((event) => matchFilter(filter, event));
  };
  const options = {
    signer,
    database: join(directory, "bot.sqlite"),
    transport: f.transport,
    relays: [write],
    readRelays: [],
    profile: { name: "Bot" },
  };
  const first = new PublicBot(options);
  const second = new PublicBot(options);
  try {
    await first.start();
    assert.equal(
      f.calls.some(({ event }) => event.kind === 0),
      false,
    );
    assert.ok(
      f.calls.some(
        ({ event }) =>
          event.kind === 10002 &&
          event.tags.some((tag) => tag[1] === `${write}/`),
      ),
    );
    await first.close();
    offline = false;
    await second.start();
    const profiles = f.calls.filter(({ event }) => event.kind === 0);
    assert.equal(profiles.length, 1);
    assert.deepEqual(JSON.parse(profiles[0].event.content), {
      picture: "https://example.invalid/avatar.png",
      name: "Bot",
    });
  } finally {
    await first.close();
    await second.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup inherits verified account lists and skips unchanged announcements across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-account-lists-"));
  const signer = nsecSigner(generateSecretKey());
  const dm = "ws://dm.invalid/",
    read = "ws://read.invalid/",
    write = "ws://write.invalid/",
    discovery = "ws://discovery.invalid/",
    blossom = ["https://media-a.invalid/", "https://media-b.invalid/"];
  const announce = (kind: number, created_at: number, tags: string[][]) =>
    signer.signEvent({ kind, created_at, tags, content: "" });
  const relayLists = await announce(10002, 10, [
    ["r", read.slice(0, -1), "read"],
    ["r", write.slice(0, -1), "write"],
  ]);
  const forged = { ...relayLists, created_at: 99 };
  const media = await announce(
    10063,
    20,
    blossom.map((url) => ["server", url]),
  );
  const inbox = await announce(10050, 20, [["relay", dm.slice(0, -1)]]);
  const remote = new Map([
    [discovery, [forged, relayLists]],
    [write, [media, inbox]],
  ]);
  const publishes: Event[] = [];
  const subscriptions: { relay: string; kinds?: number[] }[] = [];
  const open = () =>
    Client.create({
      signer,
      database: join(directory, "bot.sqlite"),
      discoveryRelays: [discovery],
      transport: {
        query: async (urls, filter) =>
          urls.flatMap((url) =>
            (remote.get(new URL(url).href) ?? []).filter((event) =>
              matchFilter(filter, event),
            ),
          ),
        subscribe: ([relay], filter) => {
          subscriptions.push({ relay, kinds: filter.kinds });
          return { ready: Promise.resolve(), close() {} };
        },
        publish: async (_urls, event) => {
          publishes.push(event);
        },
        close() {},
      },
    });
  let client = await open();
  const announces = () =>
    publishes.filter(({ kind }) => [10002, 10050, 10063].includes(kind));
  try {
    await client.start(true);
    assert.deepEqual(
      client.options.dmRelays.map((url) => new URL(url).href),
      [dm],
    );
    assert.deepEqual(
      client.options.readRelays.map((url) => new URL(url).href),
      [read],
    );
    assert.deepEqual(
      client.options.writeRelays.map((url) => new URL(url).href),
      [write],
    );
    assert.deepEqual(client.options.blossomServers, blossom);
    assert.ok(
      subscriptions.some(
        ({ relay, kinds }) =>
          new URL(relay).href === dm && kinds?.includes(10050),
      ),
    );
    assert.ok(
      !subscriptions.some(({ kinds }) =>
        kinds?.some((kind) => [1, 1111, 1059].includes(kind)),
      ),
    );
    assert.deepEqual(announces(), []);

    await client.stop();
    remote.set(discovery, [await announce(10002, 30, [["r", write]])]);
    remote.set(write, [
      media,
      await announce(10050, 10, [["relay", "ws://stale-dm.invalid"]]),
    ]);
    subscriptions.length = 0;
    await client.start(true);
    assert.deepEqual(client.options.readRelays, [write]);
    assert.deepEqual(
      client.options.dmRelays.map((url) => new URL(url).href),
      [dm],
    );
    assert.ok(
      !subscriptions.some(({ kinds }) =>
        kinds?.some((kind) => [1, 1111, 1059].includes(kind)),
      ),
    );
    assert.deepEqual(announces(), []);
    await client.close();
    client = await open();
    await client.start(true);
    assert.deepEqual(
      client.options.dmRelays.map((url) => new URL(url).href),
      [dm],
    );
    assert.deepEqual(announces(), []);
  } finally {
    await client.close();
    await signer.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("failed account write relay reads defer inherited DM and Blossom announcements", async () => {
  const signer = nsecSigner(generateSecretKey());
  const discovery = "ws://discovery.invalid",
    write = "ws://write.invalid";
  const tags = (kind: number, tags: string[][]) =>
    signer.signEvent({ kind, created_at: 10, tags, content: "" });
  const roles = await tags(10002, [["r", write]]);
  const dm = await tags(10050, [["relay", "ws://published-dm.invalid"]]);
  const media = await tags(10063, [
    ["server", "https://published-media.invalid"],
  ]);
  const sent: Event[] = [];
  const errors: unknown[] = [];
  let reachable = false;
  const client = await Client.create({
    signer,
    database: ":memory:",
    discoveryRelays: [discovery],
    transport: {
      async query(urls, filter) {
        if (urls.includes(write) && !reachable)
          throw new Error("write relay offline");
        return (urls.includes(write) ? [dm, media] : [roles]).filter((event) =>
          matchFilter(filter, event),
        );
      },
      subscribe: () => ({ ready: Promise.resolve(), close() {} }),
      publish: async (_urls, event) => {
        sent.push(event);
      },
      close() {},
    },
  });
  client.onError((error) => {
    errors.push(error);
  });
  const lists = () =>
    sent.filter(({ kind }) => [10002, 10050, 10063].includes(kind));
  try {
    await client.start(true);
    await client.flushAnnouncements();
    assert.equal(errors.length, 1);
    assert.match(
      String(errors[0]),
      /Account DM and Blossom relay lookup failed/,
    );
    assert.deepEqual(lists(), []);
    await client.stop();
    reachable = true;
    await client.start(true);
    assert.deepEqual(client.options.dmRelays, ["ws://published-dm.invalid"]);
    assert.deepEqual(client.options.blossomServers, [
      "https://published-media.invalid/",
    ]);
    assert.deepEqual(lists(), []);
  } finally {
    await client.close();
    await signer.close();
  }
});

test("explicit role overrides replace only changed announcements and outdate the remote list", async () => {
  const signer = nsecSigner(generateSecretKey());
  const read = "ws://read.invalid/",
    write = "ws://write.invalid/",
    dm = "ws://dm.invalid/";
  const at = Math.floor(Date.now() / 1000) + 60;
  const remote = await Promise.all([
    signer.signEvent({
      kind: 10002,
      created_at: at,
      tags: [
        ["r", write],
        ["r", "ws://old-read.invalid", "read"],
      ],
      content: "",
    }),
    signer.signEvent({
      kind: 10050,
      created_at: at,
      tags: [["relay", dm.slice(0, -1)]],
      content: "",
    }),
    signer.signEvent({
      kind: 10063,
      created_at: at,
      tags: [["server", "https://media.invalid/"]],
      content: "",
    }),
  ]);
  const sent = new Map<string, Event>();
  const client = await Client.create({
    signer,
    database: ":memory:",
    readRelays: [read],
    dmRelays: [dm],
    discoveryRelays: [write],
    transport: {
      query: async (_, filter) =>
        remote.filter((event) => matchFilter(filter, event)),
      subscribe: () => ({ ready: Promise.resolve(), close() {} }),
      publish: async (_, event) => {
        sent.set(event.id, event);
      },
      close() {},
    },
  });
  try {
    await client.start(true);
    const lists = [...sent.values()].filter(({ kind }) =>
      [10002, 10050, 10063].includes(kind),
    );
    assert.equal(lists.length, 1);
    assert.equal(lists[0].kind, 10002);
    assert.equal(lists[0].created_at, at + 1);
    assert.deepEqual(lists[0].tags, [
      ["r", read, "read"],
      ["r", write, "write"],
    ]);
  } finally {
    await client.close();
    await signer.close();
  }
});
