# Messaging identity

Both `nip17` and `nip4e` use the account signer's identity key for NIP-44 encryption and decryption. After `await bot.start()`, `bot.pubkey` is the public key the Bot advertises for private messages.

## Startup and retries

Chirli checks the latest verified kind `10044` declaration for the account. The event has empty content and an `n` tag containing the account public key. Chirli reuses a matching signed event. When a valid declaration points to a different key, startup signs a newer identity declaration. A malformed key blocks startup.

The Bot saves the signed event before publishing it to the configured write and DM relays. Each distinct relay group must acknowledge it. If publication fails, a subsequent start can retry the same event. If another device publishes a conflicting declaration that takes precedence during startup, `start()` rejects with `NIP4E_KEY_CONFLICT`. Stop the competing publisher before retrying startup. A newer conflicting declaration observed while the Bot is running blocks outgoing private messages until the account is reconciled at startup.

## Upgrading an existing account

Keep the same signer, database, storage key and mode to access existing local history. Use `await bot.start()` without migration arguments. The Bot leaves older keyring data in place and ignores pending split-key operations. It uses the identity key for new messages and cannot decrypt envelopes sent exclusively to a former split key. Peers with stale key information need to refresh the account declaration before resending.

For a reply, Chirli uses the authenticated seal's `n` key or, when absent, the sender's account public key. Only proactive sends use the peer's signed declaration and stored seal evidence to choose the destination key. See [interoperability](INTEROPERABILITY.md) and [relay discovery](RELAYS.md).
