import type { Event } from "nostr-tools";
import type { Transport } from "../src/relay.js";

export function relayFrames(wire: Transport) {
  const listeners = new Map<
    string,
    Set<Parameters<Transport["subscribe"]>[2]>
  >();
  const transport: Transport = {
    ...wire,
    subscribe(relays, filter, receive, disconnect) {
      const subscription = wire.subscribe(relays, filter, receive, disconnect);
      const url = new URL(relays[0]).href;
      const callbacks = listeners.get(url) ?? new Set();
      listeners.set(url, callbacks);
      callbacks.add(receive);
      return {
        ready: subscription.ready,
        close() {
          callbacks.delete(receive);
          subscription.close();
        },
      };
    },
  };
  return {
    transport,
    deliver(relay: string, event: Event, source: "live" | "history" = "live") {
      for (const receive of listeners.get(new URL(relay).href) ?? [])
        receive(event, source);
    },
  };
}
