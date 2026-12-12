import { InboxSubscription, type ReconnectOptions } from "../src/inbox.js";
import type { PublicInbox } from "../src/public-inbox.js";
import { localReadBoundary, type Transport } from "../src/relay.js";
import { publicEvent } from "../src/public-thread.js";

export function testPublicSubscription(
  inbox: PublicInbox,
  transport: Transport,
  relays: string[],
  reconnect: false | ReconnectOptions,
) {
  return new InboxSubscription({
    transport,
    store: {} as never,
    relays,
    filter: { kinds: [1, 1111] },
    localReadWindow: true,
    reconnect,
    recovery: false,
    receive(event, source, relay) {
      const verified = publicEvent(event);
      if (verified)
        inbox.admit(verified, source, relay, localReadBoundary(event));
    },
    error() {},
    reconnected: () => inbox.flush(),
  });
}
