# srs-alex-devnet

An experiment with the [Solana Record Service](https://github.com/solana-foundation/solana-record-service) (SRS) on **devnet**:

1. **`alex-tld.ts`** creates a custom `.alex` namespace (an SRS *class*), registers `bob.alex` (a *record*) and resolves it back.
2. **`multisig-handoff.ts`** hands `.alex` to a 2-of-3 [Squads v4](https://squads.so) multisig, checks that the old wallet is locked out, then registers `carol.alex` through a multisig proposal (propose → 2 approvals → execute).

For everything learned along the way (address seeds, who can sign what, SDK gotchas, naming design and the multisig pitfalls), see **[SRS-learnings.md](SRS-learnings.md)**.

## Run it

Requires Node 22+.

```bash
npm install
npm start          # create .alex + bob.alex (creates and saves wallet.json on the first run)
npm run resolve    # look up bob.alex only
npm run handoff    # create a Squads multisig and hand .alex over to it
npm run typecheck
```

- **First run:** if the faucet airdrop is rate-limited, fund the printed address at https://faucet.solana.com (devnet) and run again.
- **Re-runs are safe:** steps that already finished are skipped.
- **Other names:** `TLD=alex NAME=carol npm start`.

> **Order matters.** After `npm run handoff`, `alex-tld.ts` can no longer register names, because it signs as the old authority. Lookups still work.

## Key findings

- **Class address:** `["class", authority, name]`. Anyone can create an `alex` class, so resolvers must trust a specific class address.
- **Record address:** `["record", class, seed]`. Names are first come, first served within a class.
- **Only the class authority can edit a record's data or expiry.** Expiry is stored but **not enforced**.
- **`UpdateClassAuthority` doesn't move the class account.** It keeps the address derived from the *original* authority. **Hard-code the class address**, don't re-derive it from the current authority.
- **The docs give outdated package names.** The real ones are `@solana/record` (TypeScript, built on `@solana/kit`) and `solana-record` (Rust).

## Devnet deployment (from this run)

| | Address |
|---|---|
| SRS program | `srsWjm76StJucL7atFyPSdXFaVLNPFqEt1uFEDPrZsn` |
| `.alex` class | `14PEcJH6QQ5cSiCfR3jJf3ie8bwk2FpHXAWzESKWCBM4` |
| Squads vault (current authority) | `GWkPDGxLFLDSXPR3kMGW4q8YqiDqQiy9Z8Uh1MoYicqh` |
| `bob.alex` | `5X3ikKBzjFGcChBZmcx3dDbuejuiZKBzArmQw4mDn6tQ` |
| `carol.alex` | `SVNTerpPYKLRhWL9ZXFGfhtX45SNLJjBrvtUHJijDdm` |

Running the scripts yourself creates *your own* wallet, multisig and `.alex` class at different addresses.

## Security

`wallet.json` and `multisig-state.json` hold secret keys and are git-ignored. These scripts are for devnet only. On mainnet, each multisig member should be a separate person's own wallet.

## License

MIT
