# XEC reusable payment codes

AbcPay XEC payment codes are public, reusable receive identifiers. A sender pays a fresh P2PKH address derived from the code, and publishes a notification so the recipient can find and spend that address. The format uses the prefix `xec` with no colon, in the same style as Lotus `xpi1…` addresses. CashAddr destinations stay `ecash:…`.

## Encoding

- Network HRP: `xec` on livenet, `xect` on testnet
- Encoding: Bech32m, checksum included, no `:` separator
- Encoded length: 114 characters on livenet, 115 on testnet. Decoders must allow these lengths; the common 90-character Bech32 limit rejects every code.
- Accept uniformly lowercase or uniformly uppercase codes. Reject mixed case.
- Payload, 65 bytes:
  - `0x01` version
  - 32-byte scan x-only public key
  - 32-byte spend x-only public key
- Both keys are the even-Y lift of the published x-only key

Example shape: `xec1…`

## Key derivation

For a BIP44 account path `m/44'/coin_type'/account'`:

- scan secret: `…/3'/0'`
- spend secret: `…/3'/1'`

If a derived public key has odd Y, the secret is negated before the x-only key is published.

Payment codes are defined for single-signature accounts.

## Payment

1. Sender decodes the payment code.
2. Sender draws ephemeral scalar `e` and publishes x-only `E = e·G`, using the even-Y form of `e`.
3. `shared = ECDH(scan_pub, E)` as a compressed point.
4. `tweak = SHA256("XEC/payment-code/tweak/1\0" || network || shared || spend_xonly) mod n`
5. Destination public key = `spend_pub + tweak·G`
6. Destination address = P2PKH CashAddr of that public key
7. Recipient spend secret = `spend_secret + tweak mod n`

`network` is one byte: `0x00` livenet, `0x01` testnet.

## Notification

The first transaction output is a zero-value OP_RETURN:

```
OP_RETURN
  PUSH "XPC1"
  PUSH 0x01
  PUSH E          // 32-byte x-only ephemeral key
  PUSH tag        // 32-byte recognition tag
```

`tag = SHA256("XEC/payment-code/recognize/1\0" || network || shared || spend_xonly)`

Chronik lokad id: `58504331` (`XPC1`).

The recipient scans lokad history, recomputes `shared` with the scan secret, and accepts the notification when the tag matches. The derived address is then watched and spent with the tweaked key.

## Scope

This version pays XEC. SLP and ALP token sends still require a direct CashAddr, because those protocols require their own OP_RETURN as the first output.
