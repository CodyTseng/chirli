import type { Event } from "nostr-tools";
import { messagingMetadata, websocketURL } from "./metadata.js";
import { relayUnion } from "./relay-roles.js";
import { signChecked, validTimestamp, type Identity } from "./protocol.js";
import { publicEvent } from "./public-thread.js";
import type { Transport } from "./relay.js";
import type { Store } from "./store.js";

export interface ProfileOptions {
  name?: string;
  bio?: string;
  lightningAddress?: string;
}

export function profileFields(
  profile?: ProfileOptions,
): Record<string, string> {
  if (profile === undefined) return {};
  if (!profile || typeof profile !== "object" || Array.isArray(profile))
    throw new TypeError("profile must be an object");
  const mapping = {
    name: "name",
    bio: "about",
    lightningAddress: "lud16",
  } as const;
  const fields: Record<string, string> = {};
  for (const [option, field] of Object.entries(mapping)) {
    const value = profile[option as keyof ProfileOptions];
    if (value === undefined) continue;
    if (typeof value !== "string")
      throw new TypeError(`profile.${option} must be a string`);
    fields[field] = value;
  }
  return fields;
}

// Node 24 supports these JSON APIs, which are absent from the ES2023 typings.
const losslessJSON = JSON as unknown as {
  parse(
    text: string,
    reviver: (
      key: string,
      value: unknown,
      context: { source: string },
    ) => unknown,
  ): unknown;
  rawJSON(text: string): object;
};

interface ProfileState {
  event?: Event;
  pendingWrites?: string[];
}

export async function syncAccountProfile(
  identity: Identity,
  store: Store,
  transport: Transport,
  fields: Record<string, string>,
  relays: {
    write: string[];
    discovery: string[];
    previousWrites: string[];
    configured: ReadonlySet<string>;
  },
  active: () => boolean,
): Promise<void> {
  const state = store.metadata<ProfileState>("account-profile");
  const cached = state?.event && publicEvent(state.event);
  const verified =
    cached?.kind === 0 && cached.pubkey === identity.pubkey ? [cached] : [];
  const previousWrites = relayUnion(
    state?.pendingWrites?.filter(websocketURL) ?? [],
    relays.previousWrites,
  );
  const lookupRelays = relayUnion(
    relays.write,
    previousWrites,
    relays.discovery,
  );
  // A failed replica read can hide fields that a replacement would erase.
  const results = await Promise.allSettled(
    lookupRelays.map((relay) =>
      messagingMetadata(
        identity.pubkey,
        [0],
        transport,
        [relay],
        relays.configured,
      ),
    ),
  );
  if (!active()) return;
  const remote: Event[] = [];
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === "fulfilled") remote.push(...result.value);
    else errors.push(result.reason);
  }
  const [current] = [...verified, ...remote].sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  );
  if (errors.length) {
    // A new kind-10002 event can supersede the write hints before the next retry.
    store.saveMetadata("account-profile", {
      event: current,
      pendingWrites: previousWrites,
    });
    throw new AggregateError(errors, "Account profile lookup failed");
  }
  if (current?.id !== cached?.id || state?.pendingWrites?.length)
    store.saveMetadata("account-profile", { event: current });

  const content = current
    ? losslessJSON.parse(current.content, (_key, value, { source }) =>
        typeof value === "number" ? losslessJSON.rawJSON(source) : value,
      )
    : {};
  if (!content || typeof content !== "object" || Array.isArray(content))
    throw new TypeError("Account profile content must be a JSON object");
  const unchanged = Object.entries(fields).every(
    ([key, value]) =>
      Object.hasOwn(content, key) &&
      (content as Record<string, unknown>)[key] === value,
  );
  if (current && unchanged) {
    if (!remote.some(({ id }) => id === current.id))
      await transport.publish(relays.write, current);
    return;
  }
  const created_at = Math.max(
    Math.floor(Date.now() / 1000),
    (current?.created_at ?? -1) + 1,
  );
  if (!validTimestamp(created_at))
    throw new Error("Account profile has no valid replacement timestamp");
  const event = await signChecked(identity, {
    kind: 0,
    created_at,
    content: JSON.stringify({ ...content, ...fields }),
    tags: current?.tags.map((tag) => tag.slice()) ?? [],
  });
  if (!active()) return;
  await transport.publish(relays.write, event);
  store.saveMetadata("account-profile", { event });
}
