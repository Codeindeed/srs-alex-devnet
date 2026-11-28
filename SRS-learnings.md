# Solana Record Service (SRS): What We Learned

Notes from reading the docs and the source, and from building `.alex` on devnet (Nov 2026).

---

## 1. What SRS is (and isn't)

- **SRS**: a general-purpose Solana program from the Solana Foundation for on-chain records grouped under named namespaces called *classes*. You can optionally turn a record into a Token-2022 token.
- **Not SNS.** The Solana Name Service (Bonfida, `.sol`) is a separate system. SRS doesn't resolve names on its own, and no wallet understands an SRS class unless someone builds that support.
- **Program ID (devnet and mainnet):** `srsWjm76StJucL7atFyPSdXFaVLNPFqEt1uFEDPrZsn`
- **Repo:** https://github.com/solana-foundation/solana-record-service
- **Docs:** https://records.solana.com/docs/ (they lag behind the repo; see §8)

## 2. Accounts and address derivation

| Account | PDA seeds | Holds |
|---|---|---|
| Class | `["class", authority, name]` | authority, isPermissioned, isFrozen, name, metadata |
| Record | `["record", class, seed]` | class, ownerType, owner, isFrozen, expiry, seed, data |
| Mint (tokenized record) | `["mint", record]` | Token-2022 mint for one record |
| Group | `["group", class]` | Token-2022 group mint shared by the class |

What follows from these seeds:
- **Anyone can create a class**, and the only check is that the authority signs. Class names are not globally unique: your `alex` and someone else's `alex` are different accounts.
- **Within a class, record names (seeds) are first come, first served.**
- **The authority your app trusts is effectively the "TLD"**, so resolvers must hard-code it, or better, hard-code the class address (see §6).

## 3. Who can do what

| Action | Signer |
|---|---|
| Create class | Class authority |
| Update metadata, freeze class, change class authority | Class authority |
| Create record | Owner, plus the class authority if the class is permissioned |
| **Update record data or expiry** | **Class authority only** (the record's owner can't do this) |
| Freeze record | Class authority |
| Transfer or delete record | Owner, or the class authority if the class is permissioned |
| Mint, transfer or burn tokenized record | Owner or holder, or the class authority if the class is permissioned |

Things that surprised us:
- **Record owners can't edit their own data.** Only the class authority can rewrite it.
- **Expiry is stored, not enforced.** Your app has to treat expired names as dead.
- **A frozen class** blocks any new records.
- **A tokenized record's owner becomes its mint**, so whoever holds the token controls the record.
- **Cost is rent only**, with no protocol fee: about 0.0011 SOL for a small class and 0.0014 SOL for a small record. Deleting a record refunds its rent.

## 4. SDKs (use the repo names, not the docs names)

| | The docs say | What actually ships |
|---|---|---|
| TypeScript | `srs-lib` (Umi-based) | **`@solana/record` v2**, built on `@solana/kit` v8 |
| Rust | `solana-record-service-client` | **`solana-record`** |

Key TypeScript exports: `findClassPda`, `findRecordPda`, `getCreateClassInstructionAsync`, `getCreateRecordInstructionAsync`, `getUpdateClassAuthorityInstruction`, `fetchClass`, `fetchMaybeRecord`.
Record `seed` and `data` are **bytes**, so encode with `TextEncoder`.

## 5. Using it as a naming system (`bob.alex`)

**Resolving a name to an address, then sending:**
1. Split `bob.alex` into the name and the TLD.
2. Find the class, using a **hard-coded** class address.
3. Derive the record with `findRecordPda({ class, seed: "bob" })`.
4. Fetch it, then check that it exists, isn't expired and isn't frozen.
5. Show the user the resolved address and get a confirmation.
6. Send a normal SOL or SPL transfer from the user's own wallet. SRS is only involved in the lookup.

**Receiving** needs nothing on-chain: the sender's app does the lookup.

**Design choices:**
- **Resolve to `record.owner`, not to an address stored in `data`.** The owner can change `record.owner` by transferring the record, but only the class authority can change `data`. For tokenized records, resolve to whoever holds the token.
- **Reverse lookup** (address → name) has no index. Either scan the class with `getProgramAccounts` or run an indexer.
- **To get real adoption**, ship your own app, publish a resolver SDK or API, or get wallets to integrate it (that's how SNS got `.sol` support).

## 6. Multisig as the class authority (tested on devnet)

**A multisig works**, because the authority only needs to be a signer and a Squads v4 vault signs when a proposal executes.

**Handing over an existing class:** run `UpdateClassAuthority` once, signed by the current authority.

**The big pitfall:** the authority field changes, but **the class address stays derived from the original wallet.** `findClassPda(newAuthority, name)` then points at an empty account. **Hard-code the class address in resolvers.**

**After the handoff:**
- The old wallet's attempt to create a record fails with `Invalid account data`, which is the program's authority-mismatch error.
- New names need propose → threshold approvals → execute.

**Squads quirks we hit:**
- `proposalCreate` charged rent to the member creating the proposal, not to the `rentPayer` we passed, so that member needs SOL.
- If the vault is the record's payer, fund the vault.
- Squads SDK v2 uses web3.js v1, so convert kit instructions:

```ts
new TransactionInstruction({ programId, data, keys: accounts.map(a => ({
  pubkey, isSigner: role is *_SIGNER, isWritable: role is WRITABLE* })) })
```

- Use `createNoopSigner(vault)` from kit when building SRS instructions the vault will sign.

**Practical model:**
- The multisig holds admin powers: freezes, authority changes, edits.
- Asking the multisig to approve every sign-up doesn't scale. Use a registrar service or program for day-to-day registrations.

## 7. Security and audit status

**Audits:**
- Zenith, Sep 2025: 3 critical, 1 high finding, all fixed.
- Accretion, Oct 2025 – Feb 2026.
- **OtterSec, Nov 2026: no findings** on `release/program-v1`.

**Only `release/program-v1`, up to commit `ee7b214`, is audited**, and that's the deployed v1. `master` has diverged and isn't covered.

## 8. Errors in the docs

- They show the wrong package names (see §4).
- Some links are broken (`/vercel/path0/...`).
- There are typos.
- One snippet uses `const class =`, which is invalid JavaScript.
- They mention `ownerType` but leave it out of the type definition.
- They don't list the program ID, the PDA seeds, or the rule that only the authority can edit a record's data.

**When the docs disagree with the source, trust the README and source code.**

## 9. What we deployed on devnet

| Item | Address |
|---|---|
| `.alex` class (hard-code this) | `14PEcJH6QQ5cSiCfR3jJf3ie8bwk2FpHXAWzESKWCBM4` |
| Original authority (wallet.json) | `GtrziWczprBxjnGHL8xWkApT9JEr7nYdX8KVzyjkMf4H` |
| Current authority: Squads 2-of-3 vault | `GWkPDGxLFLDSXPR3kMGW4q8YqiDqQiy9Z8Uh1MoYicqh` |
| Squads multisig | `HHBgyFbc5eXEgN7XD4xz7ziLCdNbyiJKFgx1a1foQjVz` |
| `bob.alex` (created before the handoff) | `5X3ikKBzjFGcChBZmcx3dDbuejuiZKBzArmQw4mDn6tQ` |
| `carol.alex` (created by the multisig) | `SVNTerpPYKLRhWL9ZXFGfhtX45SNLJjBrvtUHJijDdm` |

**Scripts:**
- `alex-tld.ts` creates a class and a record and resolves names. Since the handoff it can only look names up.
- `multisig-handoff.ts` creates the multisig, hands over authority, tests that the old wallet is locked out, and registers a name through a proposal.

**Key files:** `wallet.json` and `multisig-state.json` hold devnet-only secret keys. Never reuse them on mainnet.
