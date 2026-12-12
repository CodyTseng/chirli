# NIP-17 and NIP-4E interoperability

Both modes use the account identity for NIP-44 operations. A Bot can receive standard NIP-17 and PsstPsst NIP-4E messages addressed to its identity key.

## Key selection and envelopes

At startup, the Bot announces its inbox relays (kind `10050`) and identity public key (kind `10044`). Public giftwrap routing uses the recipient's account key. Replies follow the triggering message's verified seal. A valid `n` tag supplies the encryption key. An absent tag selects the sender's identity key, while an invalid tag causes rejection. Proactive messages use the recipient's verified declaration and authenticated seal evidence. See [relay routing](RELAYS.md) for discovery and caching.

- For a standard peer, the Bot uses an empty-tag seal, a randomized seal timestamp and the peer's account key.
- For an extension peer, the seal carries the sender's identity public key in the `n` tag and uses the message timestamp. Both encryption layers target the peer's verified messaging key.
- On receipt, the Bot verifies the wrap, seal, message hash, author and one-to-one routing before exposing text.

The default `nip17` mode uses standard seals for self copies. The `nip4e` mode adds the identity public key in the self-copy seal's `n` tag. Each mode retains its own local history and session namespace. See [messaging identity](KEYS.md) for account upgrades and [signers](SIGNERS.md) for key access.

## References and example

Chirli's extension behavior follows the [PsstPsst profile](https://psstpsst.chat/docs/private-messages/) and the [NIP-4E draft](https://github.com/nostr-protocol/nips/pull/1647). The standard envelope uses [NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md), [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) and [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md).

Run `npm run example:interop` after building for an offline mixed-mode command and reply. The [contributor guide](../CONTRIBUTING.md) describes the optional interop fixtures and tests.
