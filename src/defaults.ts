/** Fallback inbox for accounts without a configured or advertised DM relay list. */
export const DEFAULT_DM_RELAYS: readonly string[] = Object.freeze([
  "wss://relay.psstpsst.chat/",
  "wss://nos.lol/",
  "wss://relay.ditto.pub/",
]);

/** Read, write and discovery roles share the same default relay URLs. */
export const DEFAULT_READ_RELAYS: readonly string[] = Object.freeze([
  "wss://nos.lol/",
  "wss://relay.primal.net/",
  "wss://relay.ditto.pub/",
  "wss://offchain.pub/",
]);

export const DEFAULT_WRITE_RELAYS: readonly string[] = Object.freeze([
  ...DEFAULT_READ_RELAYS,
]);

/** Default Blossom server for encrypted attachment uploads. */
export const DEFAULT_BLOSSOM_SERVERS: readonly string[] = Object.freeze([
  "https://blossom.jumble.social/",
]);

/** Large relays used to help clients discover public account metadata. */
export const DEFAULT_DISCOVERY_RELAYS = DEFAULT_READ_RELAYS;
