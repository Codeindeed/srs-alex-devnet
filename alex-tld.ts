/**
 * Create a ".alex" namespace on the Solana Record Service (devnet),
 * register "bob" under it, then resolve "bob.alex" back.
 *
 *   npx tsx alex-tld.ts            # create class + record (safe to re-run)
 *   npx tsx alex-tld.ts resolve    # only look up bob.alex
 *
 * Env overrides: TLD=alex NAME=bob RPC=https://api.devnet.solana.com
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import {
  address,
  airdropFactory,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getAddressEncoder,
  getSignatureFromTransaction,
  lamports,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import {
  fetchMaybeClass,
  fetchMaybeRecord,
  findClassPda,
  findRecordPda,
  getCreateClassInstructionAsync,
  getCreateRecordInstructionAsync,
} from '@solana/record';

const RPC = process.env.RPC ?? 'https://api.devnet.solana.com';
const TLD = process.env.TLD ?? 'alex';
const NAME = process.env.NAME ?? 'bob';
const WALLET_FILE = 'wallet.json'; // Solana CLI format (64-byte array). Devnet only!

const rpc = createSolanaRpc(RPC);
const rpcSubscriptions = createSolanaRpcSubscriptions(RPC.replace(/^http/, 'ws'));
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });
const utf8 = new TextEncoder();
const fromUtf8 = (b: ArrayLike<number>) => new TextDecoder().decode(Uint8Array.from(b));

// The class address is derived from YOUR wallet + the name, so keep the same wallet
// between runs or you'll be creating a different ".alex".
async function loadOrCreateWallet(): Promise<KeyPairSigner> {
  if (existsSync(WALLET_FILE)) {
    return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(WALLET_FILE, 'utf8'))));
  }
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(secret);
  const pub = getAddressEncoder().encode(signer.address);
  writeFileSync(WALLET_FILE, JSON.stringify([...secret, ...pub]));
  console.log(`New devnet wallet saved to ${WALLET_FILE}: ${signer.address}`);
  return signer;
}

async function ensureFunded(wallet: KeyPairSigner) {
  const { value: balance } = await rpc.getBalance(wallet.address).send();
  if (balance >= 10_000_000n) return; // 0.01 SOL is plenty for rent + fees
  console.log('Requesting a devnet airdrop...');
  try {
    await airdropFactory({ rpc, rpcSubscriptions })({
      recipientAddress: wallet.address,
      lamports: lamports(1_000_000_000n),
      commitment: 'confirmed',
    });
  } catch (e) {
    console.error(
      `Airdrop failed (the public faucet is often rate-limited).\n` +
        `Fund ${wallet.address} at https://faucet.solana.com (devnet), then re-run.`,
    );
    process.exit(1);
  }
}

async function send(wallet: KeyPairSigner, ixs: Instruction[]) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(wallet, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
    (m) => signTransactionMessageWithSigners(m),
  );
  assertIsTransactionWithBlockhashLifetime(tx);
  await sendAndConfirm(tx, { commitment: 'confirmed' });
  return getSignatureFromTransaction(tx);
}

/** Resolve "<name>.<tld>" given the authority that owns the TLD class. */
async function resolve(authority: string, tld: string, name: string) {
  const [classAddr] = await findClassPda({ authority: address(authority), name: tld });
  const [recordAddr] = await findRecordPda({ class: classAddr, seed: utf8.encode(name) });
  const rec = await fetchMaybeRecord(rpc, recordAddr);
  if (!rec.exists) return null;
  const expiry = rec.data.expiry;
  // SRS stores expiry but doesn't enforce it — resolvers must check it themselves.
  if (expiry !== 0n && expiry < BigInt(Math.floor(Date.now() / 1000))) return { expired: true, recordAddr };
  return { recordAddr, owner: rec.data.owner, data: JSON.parse(fromUtf8(rec.data.data)) };
}

async function main() {
  const wallet = await loadOrCreateWallet();
  const [classAddr] = await findClassPda({ authority: wallet.address, name: TLD });
  const [recordAddr] = await findRecordPda({ class: classAddr, seed: utf8.encode(NAME) });
  console.log(`Authority: ${wallet.address}\n.${TLD} class: ${classAddr}\n${NAME}.${TLD} record: ${recordAddr}`);

  if (process.argv[2] !== 'resolve') {
    await ensureFunded(wallet);

    if ((await fetchMaybeClass(rpc, classAddr)).exists) {
      console.log(`.${TLD} already exists — skipping`);
    } else {
      const ix = await getCreateClassInstructionAsync({
        authority: wallet,
        payer: wallet,
        isPermissioned: true, // only this wallet can register names under .alex
        isFrozen: false,
        name: TLD,
        metadata: JSON.stringify({ kind: 'tld', description: `The .${TLD} namespace` }),
      });
      console.log(`Created .${TLD}: ${await send(wallet, [ix])}`);
    }

    if ((await fetchMaybeRecord(rpc, recordAddr)).exists) {
      console.log(`${NAME}.${TLD} already exists — skipping`);
    } else {
      const ix = await getCreateRecordInstructionAsync({
        owner: wallet, // could be another signer; they'd own the name
        payer: wallet,
        authority: wallet, // required because the class is permissioned
        class: classAddr,
        expiry: BigInt(Math.floor(Date.now() / 1000) + 365 * 24 * 3600), // 1 year
        seed: utf8.encode(NAME),
        data: utf8.encode(JSON.stringify({ sol: wallet.address, twitter: `@${NAME}` })),
      });
      console.log(`Registered ${NAME}.${TLD}: ${await send(wallet, [ix])}`);
    }
  }

  console.log(`\nResolving ${NAME}.${TLD} ->`, await resolve(wallet.address, TLD, NAME));
  console.log(`Explorer: https://explorer.solana.com/address/${recordAddr}?cluster=devnet`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
