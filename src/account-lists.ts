import { verifyEvent, type Event, type EventTemplate } from "nostr-tools";
import { normalizeBlossomServers } from "./blossom.js";
import { messagingMetadata, websocketURL } from "./metadata.js";
import { advertisedRelays, relayUnion } from "./relay-roles.js";
import type { Transport } from "./relay.js";
import { validTimestamp } from "./protocol.js";

const ACCOUNT_LIST_KINDS = [10002, 10050, 10063];

export function latestAccountLists(...snapshots: Event[][]): Event[] {
  const newest = new Map<number, Event>();
  for (const event of snapshots.flat()) {
    const previous = newest.get(event.kind);
    if (
      !previous ||
      event.created_at > previous.created_at ||
      (event.created_at === previous.created_at && event.id < previous.id)
    ) {
      newest.set(event.kind, event);
    }
  }
  return [...newest.values()];
}

export function savedAccountLists(pubkey: string, events: Event[]): Event[] {
  return latestAccountLists(
    events.filter((event) => {
      try {
        return (
          event?.pubkey === pubkey &&
          ACCOUNT_LIST_KINDS.includes(event.kind) &&
          validTimestamp(event.created_at) &&
          verifyEvent(structuredClone(event))
        );
      } catch {
        return false;
      }
    }),
  );
}

export async function readAccountLists(
  pubkey: string,
  transport: Transport,
  relays: string[],
  known: Event[],
  inboxWrites?: string[],
): Promise<{
  events: Event[];
  bootstrapError?: Error;
  followupError?: unknown;
}> {
  // Keep the inbox lookup independent of discovery when write relays are configured.
  const requests = inboxWrites
    ? [
        messagingMetadata(pubkey, [10002, 10063], transport, relays),
        messagingMetadata(pubkey, [10050], transport, inboxWrites),
      ]
    : [messagingMetadata(pubkey, ACCOUNT_LIST_KINDS, transport, relays)];
  const initial: Event[] = [];
  const failures: unknown[] = [];
  for (const result of await Promise.allSettled(requests)) {
    if (result.status === "fulfilled") initial.push(...result.value);
    else failures.push(result.reason);
  }
  const observed = latestAccountLists(known, initial);
  if (failures.length) {
    // Use any verified lists locally, but do not replace lists after an incomplete read.
    return {
      events: observed,
      bootstrapError: new AggregateError(
        failures,
        "Account relay lookup failed",
      ),
    };
  }
  const roles = observed.find((event) => event.kind === 10002);
  if (!roles) return { events: observed };

  const queried = new Set(relays.map((url) => new URL(url).href));
  const followupKinds = inboxWrites ? [10063] : [10050, 10063];
  const missing = followupKinds.some(
    (kind) => !initial.some((event) => event.kind === kind),
  );
  const writes = advertisedRelays(roles.tags, "write")
    .filter(
      (url) => !queried.has(new URL(url).href) || (missing && queried.size > 1),
    )
    .slice(0, 5);
  if (!writes.length) return { events: observed };
  const other = await Promise.allSettled(
    writes.map((url) =>
      messagingMetadata(pubkey, followupKinds, transport, [url]),
    ),
  );
  const errors = other.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  return {
    events: latestAccountLists(
      observed,
      other.flatMap((result) =>
        result.status === "fulfilled" ? result.value : [],
      ),
    ),
    ...(errors.length
      ? {
          followupError: new AggregateError(
            errors,
            "Account DM and Blossom relay lookup failed",
          ),
        }
      : {}),
  };
}

export function dmList(tags: string[][]): string[] {
  return relayUnion(
    tags
      .filter(([name, url]) => name === "relay" && websocketURL(url))
      .map((tag) => tag[1]),
  );
}

export function blossomList(tags: string[][]): string[] {
  const servers = tags.flatMap(([name, url]) => {
    if (name !== "server" || !url) return [];
    try {
      return normalizeBlossomServers([url]);
    } catch {
      return [];
    }
  });
  return [...new Set(servers)];
}

export function sameAccountList(a: EventTemplate, b: EventTemplate): boolean {
  const sets = (urls: string[]) => urls.map((url) => new URL(url).href).sort();
  const contents = (event: EventTemplate) => {
    if (event.kind === 10002) {
      return [
        sets(advertisedRelays(event.tags, "read")),
        sets(advertisedRelays(event.tags, "write")),
      ];
    }
    if (event.kind === 10050) return sets(dmList(event.tags));
    return blossomList(event.tags);
  };
  return (
    a.kind === b.kind &&
    JSON.stringify(contents(a)) === JSON.stringify(contents(b))
  );
}
