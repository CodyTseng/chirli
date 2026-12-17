# Direct message compatibility

Chirli uses [NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md) by default. The bot uses its account key to send and receive encrypted messages. You only need to configure a [signer](SIGNERS.md) and enable `dm: true` to listen for DMs.

## Limited NIP-4E support

Chirli can exchange messages with peers that use a separate encryption key under the [NIP-4E draft](https://github.com/nostr-protocol/nips/pull/1647). The bot itself always advertises its account public key in kind `10044`. It does not create, rotate or sync separate encryption keys.

- **Replying** uses the `n` tag in the message’s verified seal. If the tag is absent, Chirli uses the sender’s account key. An invalid tag causes rejection.
- **Starting a conversation** uses the recipient’s verified declaration and previously authenticated seals. See [relay discovery](RELAYS.md).
- **Receiving** requires a message encrypted to the bot’s account key. If a sender used an old separate key, ask them to refresh the declaration and resend.

Leave `mode` at its default, `nip17`, for new bots. Both modes can talk to these peers. The `nip4e` setting adds the account public key to the seal of the bot’s own copy. Each mode stores history and sessions separately, so keep the same mode when restarting an existing bot.
