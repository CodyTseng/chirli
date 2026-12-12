import type { EventTemplate } from "nostr-tools";
import { hexKey, type Identity } from "./protocol.js";
import { SignerError } from "./errors.js";
import type { Signer } from "./signer.js";
import { nsecSigner } from "./signers/nsec.js";
import { bunkerSigner } from "./signers/bunker.js";
export { nsecSigner, bunkerSigner };
export type { Signer } from "./signer.js";
export type { BunkerOptions } from "./signers/bunker.js";

/** Internal protocol capabilities resolved once from the account signer. */
export async function identityFromSigner(signer: Signer): Promise<Identity> {
  for (const capability of [
    "getPublicKey",
    "signEvent",
    "nip44Encrypt",
    "nip44Decrypt",
  ] as const) {
    if (typeof signer?.[capability] !== "function") {
      throw new TypeError(`Signer must implement ${capability}`);
    }
  }

  const pubkey = await signer.getPublicKey();
  if (!hexKey(pubkey)) {
    throw new SignerError("get_public_key validation");
  }
  const crypto = {
    publicKey: pubkey,
    asynchronous: true,
    encrypt: (text: string, peer: string) => signer.nip44Encrypt(peer, text),
    decrypt: (content: string, peer: string) =>
      signer.nip44Decrypt(peer, content),
  };
  return {
    pubkey,
    sign: (template: EventTemplate) => signer.signEvent(template),
    identityEncryption: crypto,
  };
}
