import type { Event } from "nostr-tools";
import { verifyEvent } from "nostr-tools";
import { hexKey, validTimestamp } from "./protocol.js";
import { messagingMetadata, standardRelays } from "./metadata.js";
import { InboxSubscription, type ReconnectOptions } from "./inbox.js";
import { advertisedRelays, relayUnion } from "./relay-roles.js";
import type { Store } from "./store.js";
import type { Transport } from "./relay.js";

export interface MetadataCacheOptions {
  ttlMs?: number;
  negativeTtlMs?: number;
  maxStaleMs?: number;
  maxEntries?: number;
}

interface Entry {
  inboxOnly: boolean;
  events: Event[];
  at: number;
}

export const newer = (a: Event, b: Event) =>
  a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
// Only completed cache entries can serve both lookups. Replies must never wait for 10044.
const lookupKey = (peer: string, inboxOnly: boolean) =>
  inboxOnly ? `inbox:${peer}` : peer;

const MAX_ADVERTISED_RELAYS_PER_ROLE = 8;
const MAX_PEER_METADATA_RELAYS = 5;

export class MessagingMetadata {
  private own = new Map<number, Event>();
  private peers = new Map<string, Entry>();
  private flights = new Map<string, Promise<Event[]>>();
  private refreshQueue: { peer: string; inboxOnly: boolean }[] = [];
  private queued = new Set<string>();
  private refreshing = 0;
  private retryAt = new Map<string, number>();
  private watcher?: InboxSubscription;
  private starting?: Promise<void>;
  private watching = false;
  private ttl: number;
  private negative: number;
  private stale: number;
  private capacity: number;
  private relayPolicy = new Set<string>();
  get configuredRelays(): ReadonlySet<string> {
    return this.relayPolicy;
  }

  setReadRelays(readRelays: string[]) {
    this.relayPolicy = new Set(
      [...this.ownMetadataRelays, ...this.discoveryRelays, ...readRelays].map(
        (url) => new URL(url).href,
      ),
    );
  }

  constructor(
    private pubkey: string,
    private store: Store,
    private transport: Transport,
    private ownMetadataRelays: string[],
    private discoveryRelays: string[],
    private error: (error: unknown) => void,
    private reconnect: false | ReconnectOptions | undefined,
    private options: false | MetadataCacheOptions = {},
    otherConfiguredRelays: string[] = [],
  ) {
    this.setReadRelays(otherConfiguredRelays);
    this.ttl = options === false ? 0 : (options.ttlMs ?? 600000);
    this.negative = options === false ? 0 : (options.negativeTtlMs ?? 30000);
    this.stale = options === false ? 0 : (options.maxStaleMs ?? 86400000);
    this.capacity = options === false ? 512 : (options.maxEntries ?? 512);
    for (const value of [this.ttl, this.negative, this.stale]) {
      if (!Number.isSafeInteger(value) || value < 0 || value > 31536000000) {
        throw new TypeError(
          "Metadata cache durations must be integers in 0..31536000000",
        );
      }
    }
    if (
      !Number.isSafeInteger(this.capacity) ||
      this.capacity < 1 ||
      this.capacity > 10000
    ) {
      throw new TypeError("metadataCache.maxEntries must be in 1..10000");
    }
  }

  validOwn(event: Event, kinds: number[]) {
    try {
      return (
        kinds.includes(event.kind) &&
        event.pubkey === this.pubkey &&
        validTimestamp(event.created_at) &&
        verifyEvent(JSON.parse(JSON.stringify(event)))
      );
    } catch {
      return false;
    }
  }

  rememberOwn(event: Event) {
    if (!this.validOwn(event, [10044, 10050])) {
      return;
    }
    const previous = this.own.get(event.kind);
    if (!previous || newer(event, previous)) {
      this.own.set(event.kind, structuredClone(event));
      if (event.kind === 10044) {
        this.store.rememberDeclaration(event);
      }
    }
  }

  private ownEvents(kinds: number[]) {
    return kinds.flatMap((kind) => {
      const event = this.own.get(kind);
      return event ? [structuredClone(event)] : [];
    });
  }

  ownDmRelays(fallback: string[]) {
    try {
      return standardRelays(this.ownEvents([10050]));
    } catch {
      return [...fallback];
    }
  }

  async start() {
    if (this.watching) {
      return;
    }
    if (this.starting) {
      return this.starting;
    }
    const task = (async () => {
      this.watcher = new InboxSubscription({
        transport: this.transport,
        store: this.store,
        relays: this.ownMetadataRelays,
        filter: {
          authors: [this.pubkey],
          kinds: [10044, 10050],
        },
        reconnect: this.reconnect,
        recovery: false,
        receive: (event) => this.rememberOwn(event),
        error: this.error,
        reconnected: async () => {},
      });
      await this.watcher.ready;
      this.watching = true;
    })()
      .catch((error) => {
        this.watcher?.close();
        this.watcher = undefined;
        throw error;
      })
      .finally(() => {
        this.starting = undefined;
      });
    this.starting = task;
    return task;
  }

  async read(peer: string, kinds: number[], force = false): Promise<Event[]> {
    if (!hexKey(peer)) {
      throw new TypeError("Invalid peer identity");
    }
    if (peer === this.pubkey && this.watching && !force) {
      return this.ownEvents(kinds);
    }
    if (peer === this.pubkey) {
      const events = await messagingMetadata(
        peer,
        kinds,
        this.transport,
        this.ownMetadataRelays,
      );
      for (const event of events) {
        this.rememberOwn(event);
      }
      return this.ownEvents(kinds);
    }
    const inboxOnly = !kinds.includes(10044);
    const entry = this.peers.get(peer),
      age = entry ? Math.max(0, Date.now() - entry.at) : Infinity;
    const usable =
      entry &&
      (() => {
        try {
          standardRelays(entry.events);
          return true;
        } catch {
          return false;
        }
      })();
    const ttl = usable ? this.ttl : this.negative;
    if (
      !force &&
      this.options !== false &&
      entry &&
      (inboxOnly || !entry.inboxOnly) &&
      (age < ttl || (usable && age < this.stale))
    ) {
      this.peers.delete(peer);
      this.peers.set(peer, entry);
      if (age >= ttl) {
        this.refresh(peer, inboxOnly);
      }
      return structuredClone(
        entry.events.filter((event) => kinds.includes(event.kind)),
      );
    }
    try {
      return (await this.fetch(peer, inboxOnly)).filter((event) =>
        kinds.includes(event.kind),
      );
    } catch (error) {
      if (!force && (inboxOnly || this.store.evidence(peer))) {
        this.savePeer(peer, {
          inboxOnly,
          events: [],
          at: Date.now(),
        });
        return [];
      }
      throw error;
    }
  }

  private refresh(peer: string, inboxOnly: boolean) {
    if (
      this.flights.has(lookupKey(peer, inboxOnly)) ||
      this.queued.has(peer) ||
      Date.now() < (this.retryAt.get(peer) ?? 0) ||
      this.refreshQueue.length >= this.capacity
    ) {
      return;
    }
    this.queued.add(peer);
    this.refreshQueue.push({ peer, inboxOnly });
    this.drain();
  }

  private drain() {
    while (this.refreshing < 4 && this.refreshQueue.length) {
      const item = this.refreshQueue.shift();
      if (!item) break;
      const { peer, inboxOnly } = item;
      this.queued.delete(peer);
      if (!this.peers.has(peer)) {
        continue;
      }
      this.refreshing++;
      void this.fetch(peer, inboxOnly)
        .catch(() => {
          if (this.peers.has(peer)) {
            this.retryAt.set(peer, Date.now() + Math.max(1000, this.negative));
          }
        })
        .finally(() => {
          this.refreshing--;
          this.drain();
        });
    }
  }

  private savePeer(peer: string, entry: Entry) {
    this.peers.delete(peer);
    this.peers.set(peer, entry);
    while (this.peers.size > this.capacity) {
      const first = this.peers.keys().next();
      if (first.done) break;
      const oldest = first.value;
      this.peers.delete(oldest);
      this.retryAt.delete(oldest);
      this.queued.delete(oldest);
    }
  }

  async recipientReadRelays(recipients: string[]) {
    const announcements = await this.discoverRelayLists(recipients);
    const results = recipients.map((peer) => {
      const event = announcements.find((event) => event.pubkey === peer);
      const relays = advertisedRelays(event?.tags ?? [], "read");
      return relays.length <= MAX_ADVERTISED_RELAYS_PER_ROLE ? relays : [];
    });
    return relayUnion(...results);
  }

  private discoverRelayLists(recipients: string[]) {
    return this.discoveryRelays.length
      ? messagingMetadata(
          recipients,
          [10002],
          this.transport,
          this.discoveryRelays,
        ).catch(() => [])
      : Promise.resolve([]);
  }

  private async queryPeer(peer: string, inboxOnly: boolean) {
    const [announcement] = await this.discoverRelayLists([peer]);
    const writeRelays = advertisedRelays(announcement?.tags ?? [], "write");
    const peerWrites =
      writeRelays.length <= MAX_ADVERTISED_RELAYS_PER_ROLE ? writeRelays : [];
    const relays = relayUnion(
      peerWrites,
      this.discoveryRelays,
      this.ownMetadataRelays,
    ).slice(0, MAX_PEER_METADATA_RELAYS);
    return messagingMetadata(
      peer,
      inboxOnly ? [10050] : [10044, 10050],
      this.transport,
      relays,
      peerWrites.length ? this.configuredRelays : undefined,
    );
  }

  private fetch(peer: string, inboxOnly: boolean) {
    const flight = lookupKey(peer, inboxOnly);
    const existing = this.flights.get(flight);
    if (existing) {
      return existing;
    }
    const task = this.queryPeer(peer, inboxOnly)
      .then((events) => {
        const previous = this.peers.get(peer),
          selected = new Map<number, Event>();
        for (const event of [...(previous?.events ?? []), ...events]) {
          const old = selected.get(event.kind);
          if (!old || newer(event, old)) {
            selected.set(event.kind, event);
          }
        }
        const result = [...selected.values()];
        this.savePeer(peer, {
          inboxOnly,
          events: structuredClone(result),
          at: Date.now(),
        });
        this.retryAt.delete(peer);
        return structuredClone(result);
      })
      .finally(() => {
        this.flights.delete(flight);
      });
    this.flights.set(flight, task);
    return task;
  }

  async stop() {
    this.refreshQueue = [];
    this.queued.clear();
    this.watching = false;
    this.watcher?.close();
    this.watcher = undefined;
    await this.starting?.catch(() => {});
    this.watching = false;
    await this.idle();
  }

  async idle() {
    while (this.flights.size || this.refreshQueue.length || this.refreshing)
      await Promise.allSettled(this.flights.values());
  }
}
