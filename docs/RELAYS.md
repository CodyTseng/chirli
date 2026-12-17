# Relay roles

Choose where to **listen** separately from where to **publish or look up data**.

Set `dm: true` to receive DMs. For public events, [register filters](PUBLIC.md#public-listening-and-registration) on specific relays. Relay settings alone do not enable either listener.

## How the Bot chooses a DM inbox

1. **Configured inbox.** If you set `dmRelays`, Chirli uses it and updates the account's kind 10050 announcement when the list changes. The shared `relays` option supplies `dmRelays` when you omit it.
2. **Existing inbox.** Otherwise, Chirli looks for a verified kind 10050 on `writeRelays`. Without configured write relays it uses the discovery relays and follows the account's advertised write relays. The built-in lookup also checks the default DM relays. Chirli reuses the latest verified list without republishing it.
3. **New inbox.** If the lookup finds no announcement, Chirli uses `DEFAULT_DM_RELAYS` and publishes the list. If the lookup fails, it uses the local fallback and defers the new announcement.

An explicitly empty announcement is preserved. Chirli uses the default relays locally until you configure a replacement. Setting `dm: false` or omitting `dm` turns off automatic reception. Sending and account announcements remain available.

To override the defaults, pass your own relay URLs.

```ts
const bot = new Bot({
  signer,
  dm: true,
  dmRelays: ["wss://inbox.example"],
  readRelays: ["wss://read.example"],
  writeRelays: ["wss://write.example"],
});
await bot.start();
```

| Role | Purpose | Default hosts |
| --- | --- | --- |
| `dmRelays` | Receive and recover DMs when enabled, and provide delivery fallback | relay.psstpsst.chat, nos.lol, relay.ditto.pub |
| `readRelays` | Look up threads and advertise where others should deliver tagged events | nos.lol, relay.primal.net, relay.ditto.pub, offchain.pub |
| `writeRelays` | Publish commands and account metadata | Same as `readRelays` |
| `discoveryRelays` | Find peer relay lists and distribute public account announcements | Same as `readRelays` and `writeRelays` |

Defaults are exported as `DEFAULT_DM_RELAYS`, `DEFAULT_READ_RELAYS`, `DEFAULT_WRITE_RELAYS` and `DEFAULT_DISCOVERY_RELAYS`. Explicit DM and write lists must be nonempty. Pass `readRelays: []` or `discoveryRelays: []` to omit the respective role. The live examples map these roles to [environment variables](https://github.com/CodyTseng/chirli/blob/main/examples/live/README.md).

## Account announcements

Before opening its inboxes, Chirli reads the account's verified relay list (10002), DM inbox (10050) and Blossom servers (10063). It checks discovery and configured relays for account metadata and uses the [inbox rules above](#how-the-bot-chooses-a-dm-inbox) for DMs.

Omitted read, write and Blossom lists inherit usable account values before falling back to built-in defaults. Explicit settings, including `relays` for read and write, take precedence. Chirli keeps the newest verified version of each list in the local database. Older replicas cannot roll back those settings. If an initial account lookup fails, Chirli reports the error and pauses list publication, including retries through `flushAnnouncements()`. The next successful startup checks pending lists against the latest verified announcements before retrying them. If an advertised write relay cannot be checked and an inherited DM or Blossom list is still unknown, Chirli uses its runtime fallback and defers publishing that list.

| Kind | Published data | Targets |
| --- | --- | --- |
| `10044` | Identity public key | Write and DM relays |
| `10002` | Read and write relay roles | Write + discovery relays |
| `10050` | Inbox relay URLs | Write + discovery relays, plus DM relays |
| `10063` | Ordered Blossom server list | Write + discovery relays |
| `31992`, `5` | Command definitions and withdrawals | Write relays |

Each public list requires one positive ACK from the configured write relays. The inbox list also requires a DM ACK unless the two groups are identical. Discovery-only destinations are tried best-effort: they cannot satisfy a required ACK, do not block readiness, and are not queued for retry. URLs already covered by a required group are not tried again for discovery; discovery-only URLs are not advertised as read/write or inbox role tags. A failed required group does not stop other lists from being attempted. An unchanged remote list is reused without publication. Already pending required groups retry the original signed event. Relay aliases and order changes alone do not change the Nostr relay lists. The order of Blossom servers is significant. [Command synchronization](NIP-CD.md) requires successful queries and publication on every configured write relay.

For kind `10044`, each distinct write and DM relay group must acknowledge the announcement. Startup reuses a matching declaration or replaces a separate key with the account public key. If another client publishes a conflicting key, stop that client and restart the bot to resolve `NIP4E_KEY_CONFLICT`. See [DM compatibility](INTEROPERABILITY.md).

## Readiness and delivery

- **Inbox startup.** When automatic DM reception is enabled, one DM relay must finish its initial read window (real EOSE or the long-lived inbox fallback below) and finish its initial recovery attempt. Other replicas can continue reconnecting. If all initial attempts fail, startup rejects. See [recovery](RECOVERY.md).
- **Discovery.** Metadata queries combine successful relay snapshots. If every query fails, discovery reports an error. Results reflect only what those relays returned.
- **Delivery.** Each encrypted peer or self copy needs one positive ACK. Relay acceptance indicates that a relay accepted the event. A wholly unsuccessful bundle stays in the outbox. `flushOutbox()`, startup and reconnect reuse the original ciphertext, IDs and targets.

Peer delivery uses verified inbox metadata. The Bot falls back to its own DM relays when it has no usable peer inbox list. Self copies use the Bot's advertised inbox or its configured DM relays.

## Transport and diagnostics

The default WebSocket transport pools normalized relay URLs and shares NIP-42 authentication per connection. Specify overrides through `transportOptions`.

| Deadline | Default |
| --- | --- |
| `connectionTimeoutMs` | 5 seconds |
| `eoseTimeoutMs` | 25 seconds |
| `publishTimeoutMs` | 5 seconds |
| `authTimeoutMs` | 8 seconds |
| `idleTimeoutMs` | 30 seconds |
| `heartbeatIntervalMs` / `heartbeatTimeoutMs` | Ping every 30 seconds, allow 10 seconds for pong |

An injected transport is application-owned. Its raw subscriptions report readiness and failures. The Bot manages reconnect and per-relay recovery above the transport.

`RelayError` includes an operation, error code and sanitized relay origin. Optional fields include a network code, HTTP status, WebSocket close code and event kind. An `AggregateError` can contain failures from multiple relays. The live runner formats these diagnostics and supports timing output. See [diagnosing slow replies](https://github.com/CodyTseng/chirli/blob/main/examples/live/README.md#diagnose-slow-replies).

## Own metadata and peer cache

The Bot subscribes to its own verified `10044` and `10050` events on its write and DM relays. This view informs routing and key checks. Changing an advertised inbox does not reconfigure the Bot's actual subscriptions. Recreate the Bot with the new `dmRelays` to change them.

For a peer, Chirli first looks up the latest verified NIP-65 list (`10002`) on `discoveryRelays`. Both `r` tags marked `write` and unmarked `r` tags supply write relays. Lists with more than eight distinct valid write URLs are ignored. Replies look up only the inbox list (`10050`) at this step because the incoming seal provides the reply key. Proactive sends and explicit refreshes request the messaging key (`10044`) and inbox list together. Chirli queries at most five distinct URLs, taking the peer's eligible write relays first, then the configured discovery, write and DM relays in that order. Giftwrap delivery uses the separate DM inbox list (`10050`).

The in-memory peer cache supports background refresh. Replies reuse cached inbox lists but never wait for an in-progress key lookup. Concurrent replies to the same peer share one inbox lookup. An inbox-only refresh does not count as a fresh messaging key lookup. Cached key evidence never overrides the seal of a message being answered.

| `metadataCache` setting | Default |
| --- | --- |
| `ttlMs` | 10 minutes for usable data |
| `negativeTtlMs` | 30 seconds for confirmed absence |
| `maxStaleMs` | 24 hours for previously usable data |
| `maxEntries` | 512 peers |

Call `await bot.refreshPeer(peerPubkey)` to force discovery, or set `metadataCache: false` to disable peer cache reads. Already queued outbox bundles retain their original encryption and targets.

Command startup synchronization reads the broad own-author 31992 snapshot once per write relay (bounded paging if needed), not one query per command and not remote withdrawal history. Local pending kind 5 requests retry unchanged even when relays already removed their targets. Confirmed local definitions absent from fresh snapshots do not trigger repeated withdrawals. Independent command discovery uses author-scoped 31992/5 snapshots to verify deletions across replicas. Silent relay caps/omissions cannot be detected universally.

## Custom event subscriptions

Configure public listening explicitly using `subscriptions` or `bot.subscribe()`. Each entry lists its own relays and Nostr filters. Command registration leaves these filters in place. Replicas reconnect through the managed subscription layer. Initial public history is claimed without running handlers. Replies route to configured write relays, the configured source relay, and the advertised NIP-65 read relays of tagged users. Thread lookups use `readRelays`. See [public input](PUBLIC.md).

## Current subscription health and initial recovery

Physical connection health, subscription usability and initial read completion are separate. The built-in pool considers a relay connected only while its current WebSocket is OPEN; EOSE, REQ rejection and AUTH completion are not connection signals. Heartbeat failure retires the socket. An OPEN socket waiting for EOSE remains connected, but an OPEN socket does not repair a failed REQ. These are internal checks, with no new public status API. A custom Transport without a physical socket probe remains unknown and uses its own subscription lifecycle; Chirli never infers its socket state from EOSE.

Automatic reconnect is enabled by default. Each relay retries independently. Callbacks from failed attempts are ignored. With `reconnect: false`, call `await bot.stop()` followed by `await bot.start()` to reopen the configured subscriptions. Command registration and announcement retries leave subscriptions alone.

Initial reads and reconnect scans can deliver DMs at or after first activation through the same middleware and router as live DMs. They can also restore eligible outgoing self copies and retry pending outgoing publications. They never rerun a previously claimed business input. Stop fences delayed recovery and cancels reconnect demand.

### Relays that omit EOSE

Only long-lived DM and public inbox subscriptions in the built-in transport use a local read-window fallback. After the socket opens and REQ is sent, `eoseTimeoutMs` without EOSE completes that subscription's initial window locally. It neither sends an EOSE frame nor claims the relay sent one. Pending AUTH, CLOSED and disconnect still fail through their normal paths. Real EOSE and local completion settle initialization at most once; real EOSE can still arrive later and restore normal live classification.

Before real EOSE, frames remain transport history and carry an internal local boundary. The verified public-input layer allows execution only when the signed event's `created_at` is strictly later than that boundary. DM business admission is independent of EOSE and uses the verified inner rumor timestamp relative to persisted first activation. The backdated giftwrap timestamp only selects relay query windows. Signature, authenticated identity, scope and deduplication still apply.

This is degraded compatibility, not proof of message ordering: signed timestamps are sender-controlled, clocks can differ, future-dated old messages may pass, and new messages from a slow clock may remain history. Real EOSE behavior is unchanged. Applications requiring a reliable history/live boundary should choose relays that provide EOSE.

Direct Transport subscriptions, bounded queries, command catalog reconciliation, pagination and recovery scans still require **real EOSE**. A timeout does not establish a complete command snapshot, permit withdrawals, or advance a durable recovery checkpoint. Startup stage ordering is unchanged; an initial inbox window is not a physical connection check or an archive-completeness guarantee.

### nostr-tools transport

Chirli uses one nostr-tools `AbstractRelay` per relay URL. The Node WebSocket adapter preserves the configured path and query. The library handles framing, ping/pong, event verification and acknowledgements (ACKs). Chirli manages reconnects and recovery, so the library's automatic reconnect is disabled.

### Authentication attempts and query isolation

A publication succeeds only on a positive ACK (boolean `true`). Concurrent calls publishing the same event to the same relay share one attempt. If the relay requests NIP-42 authentication, Chirli checks the signed response against the current challenge and exact relay URL. It resends the original signed event at most once, within the original deadline.

Each retried query starts with a fresh subscription ID and an empty page buffer. Late events and EOSE frames from previous attempts are ignored. Strict queries reject incomplete pages, including pages that lost events during validation.

### Malformed-frame logging boundary

The adapter performs a native JSON syntax preflight, rejects non-array/unknown controls, and normalizes a non-string CLOSED reason into a constant safe rejection. EVENT framing is canonicalized before the library's fast header scanner; Nostr verification and delivery remain in nostr-tools. Tests include truncated/invalid EVENT JSON, malformed EVENT shapes, unusual whitespace and fake query tokens/content and verify that these paths do not invoke the dependency's raw-frame/URL logger. The library's own relay label is origin-only; the actual socket and NIP-42 relay tag still use the exact configured URL.

There is a deliberate cost: valid EVENT JSON is decoded by the syntax preflight and again by nostr-tools. This small native framing guard is needed because the installed dependency has no public logger-suppression hook for parser failures. It does not add a second Nostr dispatcher, signature implementation, physical pool or EOSE timer. No global console patch or private library field is used. The previously reproduced malformed-EVENT URL-query warning path is covered by regressions; this is not an independent audit of every future dependency diagnostic.

Closing pending operations fences their results, but nostr-tools 2.26.0 can retain ACK/keepalive timeout handles until their configured deadline. This may briefly delay Node process exit; Chirli does not reach into private timer maps to cancel them.
