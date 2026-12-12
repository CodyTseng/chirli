import { localNip17Identity } from "../src/protocol.js";
import { Client } from "./client.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Bot,
  getPublicKey,
  nsecSigner,
  generateSecretKey,
  sqliteMessageStorage,
  type Transport,
} from "../src/index.js";
import { Store } from "../src/store.js";
import { SQLiteStorage } from "../src/storage-sqlite.js";
import { JsonMessageStorage } from "../examples/_json-storage.js";
import { JsonStorage } from "./json-storage.js";
import { MemoryRelay } from "../examples/_support.js";
import { storageContract } from "./storage-contract.js";
for (const [name, Adapter] of [
  ["SQLite", SQLiteStorage],
  ["custom JSON", JsonStorage],
] as const) {
  storageContract(name, async () => {
    const dir = await mkdtemp(join(tmpdir(), "chirli-contract-")),
      path = join(dir, "state");
    return {
      open: () => new Adapter(path),
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  });
  test(`${name}: message storage ownership and identity announcement recovery after uncertain ACK`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "chirli-adapter-"));
    const path = join(dir, "core.sqlite"),
      relay = new MemoryRelay(),
      wire = relay.transport();
    const identity = localNip17Identity(),
      storageKey = generateSecretKey();
    const messageStorage =
      name === "SQLite"
        ? sqliteMessageStorage(join(dir, "messages.sqlite"))
        : new JsonMessageStorage(join(dir, "messages.json"));
    const attempts: string[] = [];
    const transport: Transport = {
      ...wire,
      publish: async (relays, event) => {
        await wire.publish(relays, event);
        if (event.kind === 10044) {
          attempts.push(event.id);
          if (attempts.length === 1) throw new Error("ACK lost");
        }
      },
    };
    const open = (transport: Transport) =>
      new Client({
        mode: "nip4e",
        identity,
        storageKey,
        database: path,
        messageStorage,
        relays: ["ws://demo.invalid"],
        transport,
      });
    let client = open(transport);
    try {
      const adapter = Reflect.get(client.store, "adapter") as SQLiteStorage;
      await assert.rejects(client.announce(), /ACK lost/);
      assert.equal(adapter.getKeyring(identity.pubkey), undefined);
      await client.close();
      assert.throws(
        () => adapter.getKeyring(identity.pubkey),
        /closed|not open/i,
      );
      assert.doesNotThrow(() => messageStorage.query(identity.pubkey));
      client = open(transport);
      await client.start();
      assert.equal(attempts.length, 2);
      assert.equal(attempts[0], attempts[1]);
      const secret = Buffer.from(identity.encryptionKey);
      await client.close();
      const file = await readFile(path);
      assert.ok(!file.includes(secret));
      assert.ok(!file.includes(Buffer.from(secret.toString("hex"))));
    } finally {
      await client.close();
      if ("close" in messageStorage) messageStorage.close();
      wire.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("internal storage replacement is rejected even by the private constructor", () => {
  assert.throws(
    () =>
      new Client({
        identity: localNip17Identity(),
        storage: {},
        database: ":memory:",
      } as never),
    /database path/,
  );
});

test("custom adapter refuses corrupt/future schemas without replacing the stored file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-custom-schema-")),
    path = join(directory, "state.json");
  try {
    const adapter = new JsonStorage(path);
    adapter.setCheckpoint("account", "relay", 1);
    adapter.close();
    const original = JSON.parse(await readFile(path, "utf8"));
    for (const document of [
      { ...original, schema: 2 },
      { ...original, keyrings: [] },
      { ...original, messages: null },
    ]) {
      const bytes = JSON.stringify(document);
      await writeFile(path, bytes);
      assert.throws(() => new JsonStorage(path));
      assert.equal(await readFile(path, "utf8"), bytes);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("upgrading a split-key database ignores pending rotation and preserves the old keyring", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chirli-upgrade-"));
  const path = join(dir, "core.sqlite");
  const signer = nsecSigner(generateSecretKey());
  const pubkey = await signer.getPublicKey();
  const storageKey = generateSecretKey();
  const active = generateSecretKey(),
    candidate = generateSecretKey();
  const declaration = (key: Uint8Array, created_at: number) =>
    signer.signEvent({
      kind: 10044,
      created_at,
      tags: [["n", getPublicKey(key)]],
      content: "",
    });
  const legacy = {
    version: 1,
    active: { secret: Buffer.from(active).toString("hex"), since: 1 },
    legacy: [],
    pending: {
      event: await declaration(candidate, 11),
      secret: Buffer.from(candidate).toString("hex"),
      previous: getPublicKey(active),
    },
  };
  const wire = new MemoryRelay().transport();
  const relays = ["ws://memory.invalid"];
  try {
    const readKeyring = () => {
      const db = new SQLiteStorage(path);
      try {
        return db.getKeyring(pubkey);
      } finally {
        db.close();
      }
    };
    const original = new Store(path, storageKey, pubkey);
    try {
      original.saveKeyring(pubkey, legacy);
      original.rememberDeclaration(await declaration(active, 10));
    } finally {
      original.close();
    }
    const before = readKeyring();
    assert.ok(before);
    const bot = new Bot({
      mode: "nip4e",
      database: path,
      storageKey,
      signer,
      relays,
      transport: wire,
    });
    try {
      await bot.start();
      const events = await wire.query(relays, {
        kinds: [10044],
        authors: [pubkey],
      });
      assert.deepEqual(
        events.map((event) => event.tags),
        [[["n", pubkey]]],
      );
    } finally {
      await bot.close();
    }
    assert.deepEqual(readKeyring(), before);
    const reopened = new Store(path, storageKey, pubkey);
    try {
      assert.deepEqual(reopened.declaration(pubkey)?.tags, [["n", pubkey]]);
    } finally {
      reopened.close();
    }
  } finally {
    wire.close();
    await signer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
