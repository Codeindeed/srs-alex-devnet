/**
 * Option B: hand the existing .alex class over to a Squads v4 multisig (devnet),
 * then prove (1) the old wallet can no longer register names and
 * (2) the multisig can, via propose → 2-of-3 approve → execute.
 *
 *   npx tsx multisig-handoff.ts
 *
 * Re-runnable: state lives in multisig-state.json; finished steps are skipped.
 * Uses wallet.json (from alex-tld.ts) as current authority and fee payer.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as squads from '@sqds/multisig';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createNoopSigner,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import {
  fetchClass,
  fetchMaybeRecord,
  findClassPda,
  findRecordPda,
  getCreateRecordInstructionAsync,
  getUpdateClassAuthorityInstruction,
} from '@solana/record';

const RPC = 'https://api.devnet.solana.com';
const TLD = 'alex';
const STATE_FILE = 'multisig-state.json'; // devnet-only secret keys!
const THRESHOLD = 2;

const connection = new Connection(RPC, 'confirmed');
const rpc = createSolanaRpc(RPC);
const sendAndConfirm = sendAndConfirmTransactionFactory({
  rpc,
  rpcSubscriptions: createSolanaRpcSubscriptions(RPC.replace(/^http/, 'ws')),
});
const utf8 = new TextEncoder();
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

type State = { createKey: number[]; members: number[][] };
function loadState(): State {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  const s: State = {
    createKey: [...Keypair.generate().secretKey],
    members: [0, 1, 2].map(() => [...Keypair.generate().secretKey]),
  };
  writeFileSync(STATE_FILE, JSON.stringify(s));
  return s;
}

async function sendKit(signer: KeyPairSigner, ixs: Instruction[]) {
  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const tx = await pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
    (m) => signTransactionMessageWithSigners(m),
  );
  assertIsTransactionWithBlockhashLifetime(tx);
  await sendAndConfirm(tx, { commitment: 'confirmed' });
  return getSignatureFromTransaction(tx);
}

/** @solana/kit instruction → @solana/web3.js v1 instruction (for Squads). */
function toWeb3(ix: Instruction): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys: (ix.accounts ?? []).map((a) => ({
      pubkey: new PublicKey(a.address),
      isSigner: a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER,
      isWritable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER,
    })),
    data: Buffer.from(ix.data ?? new Uint8Array()),
  });
}

async function main() {
  const walletBytes = Uint8Array.from(JSON.parse(readFileSync('wallet.json', 'utf8')));
  const wallet = await createKeyPairSignerFromBytes(walletBytes);
  const payer = Keypair.fromSecretKey(walletBytes); // same key, web3.js form

  // The class address was derived from the ORIGINAL wallet. It never moves,
  // so after the handoff apps must use this address directly, not re-derive it.
  const [classAddr] = await findClassPda({ authority: wallet.address, name: TLD });
  console.log(`.${TLD} class (hard-code this): ${classAddr}`);

  // ── 1. Multisig (2-of-3) ────────────────────────────────────────────────
  const state = loadState();
  const createKey = Keypair.fromSecretKey(Uint8Array.from(state.createKey));
  const members = state.members.map((m) => Keypair.fromSecretKey(Uint8Array.from(m)));
  const [multisigPda] = squads.getMultisigPda({ createKey: createKey.publicKey });
  const [vaultPda] = squads.getVaultPda({ multisigPda, index: 0 });
  const vault = address(vaultPda.toBase58());

  if (!(await connection.getAccountInfo(multisigPda))) {
    const [programConfigPda] = squads.getProgramConfigPda({});
    const { treasury } = await squads.accounts.ProgramConfig.fromAccountAddress(connection, programConfigPda);
    const sig = await squads.rpc.multisigCreateV2({
      connection,
      treasury,
      createKey,
      creator: payer,
      multisigPda,
      configAuthority: null,
      threshold: THRESHOLD,
      members: members.map((m) => ({ key: m.publicKey, permissions: squads.types.Permissions.all() })),
      timeLock: 0,
      rentCollector: null,
    });
    await connection.confirmTransaction(sig, 'confirmed');
    console.log(`Created ${THRESHOLD}-of-${members.length} multisig: ${sig}`);
  }
  console.log(`Multisig: ${multisigPda.toBase58()}\nVault (new authority): ${vault}`);
  members.forEach((m, i) => console.log(`  member ${i + 1}: ${m.publicKey.toBase58()}`));

  // ── 2. Hand the class to the vault ──────────────────────────────────────
  let cls = await fetchClass(rpc, classAddr);
  if (cls.data.authority === wallet.address) {
    const ix = getUpdateClassAuthorityInstruction({
      authority: wallet,
      payer: wallet,
      class: classAddr,
      newAuthority: vault,
    });
    console.log(`UpdateClassAuthority → vault: ${await sendKit(wallet, [ix])}`);
    cls = await fetchClass(rpc, classAddr);
  }
  if (cls.data.authority !== vault) throw new Error(`Class authority is ${cls.data.authority}, not this vault`);
  console.log(`Class authority on-chain: ${cls.data.authority}  ✓ vault`);

  const [derivedFromVault] = await findClassPda({ authority: vault, name: TLD });
  const derivedInfo = await rpc.getAccountInfo(derivedFromVault, { encoding: 'base64' }).send();
  console.log(`findClassPda(vault, "${TLD}") = ${short(derivedFromVault)} → ${derivedInfo.value ? 'exists' : 'EMPTY (as expected)'}`);

  // ── 3. Old wallet is locked out ─────────────────────────────────────────
  try {
    const ix = await getCreateRecordInstructionAsync({
      owner: wallet,
      payer: wallet,
      authority: wallet,
      class: classAddr,
      expiry: 0n,
      seed: utf8.encode('dave'),
      data: utf8.encode('{}'),
    });
    await sendKit(wallet, [ix]);
    throw new Error('UNEXPECTED: old wallet still registered dave.alex');
  } catch (e) {
    if (String(e).includes('UNEXPECTED')) throw e;
    const cause = (e as { cause?: { message?: string } }).cause?.message ?? String(e);
    console.log(`Old wallet tries to register dave.${TLD} → rejected ✓ (${cause.split('\n')[0]})`);
  }

  // ── 4. Multisig registers carol.alex ────────────────────────────────────
  const NAME = 'carol';
  const [recordAddr] = await findRecordPda({ class: classAddr, seed: utf8.encode(NAME) });
  if ((await fetchMaybeRecord(rpc, recordAddr)).exists) {
    console.log(`${NAME}.${TLD} already exists — skipping multisig registration`);
  } else {
    // The vault pays rent for the record, so give it a little SOL.
    if ((await connection.getBalance(vaultPda)) < 20_000_000) {
      await sendAndConfirmTransaction(
        connection,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: vaultPda, lamports: 50_000_000 })),
        [payer],
      );
      console.log('Funded vault with 0.05 SOL');
    }

    const vaultSigner = createNoopSigner(vault); // Squads signs for the vault at execution
    const srsIx = await getCreateRecordInstructionAsync({
      owner: vaultSigner,
      payer: vaultSigner,
      authority: vaultSigner,
      class: classAddr,
      expiry: 0n,
      seed: utf8.encode(NAME),
      data: utf8.encode(JSON.stringify({ note: `registered by ${THRESHOLD}-of-3 multisig` })),
    });

    // Squads charges the proposal rent to the creating member, so member 1 needs a little SOL.
    if ((await connection.getBalance(members[0].publicKey)) < 10_000_000) {
      await sendAndConfirmTransaction(
        connection,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: members[0].publicKey, lamports: 20_000_000 })),
        [payer],
      );
      console.log('Funded member 1 with 0.02 SOL');
    }

    const ms = await squads.accounts.Multisig.fromAccountAddress(connection, multisigPda);
    const lastIndex = BigInt(ms.transactionIndex.toString());
    const [lastProposal] = squads.getProposalPda({ multisigPda, transactionIndex: lastIndex });
    // Resume: a vault transaction from an earlier run that never got its proposal.
    const resume = lastIndex > 0n && !(await connection.getAccountInfo(lastProposal));
    const transactionIndex = resume ? lastIndex : lastIndex + 1n;
    const { blockhash } = await connection.getLatestBlockhash();
    const confirm = (sig: string) => connection.confirmTransaction(sig, 'confirmed');

    if (!resume) await confirm(
      await squads.rpc.vaultTransactionCreate({
        connection,
        feePayer: payer,
        multisigPda,
        transactionIndex,
        creator: members[0].publicKey,
        rentPayer: payer.publicKey,
        vaultIndex: 0,
        ephemeralSigners: 0,
        transactionMessage: new TransactionMessage({ payerKey: vaultPda, recentBlockhash: blockhash, instructions: [toWeb3(srsIx)] }),
        signers: [members[0]],
      }),
    );
    await confirm(await squads.rpc.proposalCreate({ connection, feePayer: payer, creator: members[0], rentPayer: payer, multisigPda, transactionIndex }));
    console.log(`Proposal #${transactionIndex}: register ${NAME}.${TLD}`);

    for (const m of members.slice(0, THRESHOLD)) {
      await confirm(await squads.rpc.proposalApprove({ connection, feePayer: payer, member: m, multisigPda, transactionIndex }));
      console.log(`  approved by ${short(m.publicKey.toBase58())}`);
    }

    const execSig = await squads.rpc.vaultTransactionExecute({
      connection,
      feePayer: payer,
      multisigPda,
      transactionIndex,
      member: members[0].publicKey,
      signers: [members[0]],
    });
    await confirm(execSig);
    console.log(`  executed: ${execSig}`);
  }

  // ── 5. Resolve via the hard-coded class address ─────────────────────────
  const rec = await fetchMaybeRecord(rpc, recordAddr);
  if (!rec.exists) throw new Error(`${NAME}.${TLD} not found`);
  console.log(`\n${NAME}.${TLD} → owner ${rec.data.owner}, data ${new TextDecoder().decode(Uint8Array.from(rec.data.data))}`);
  const [bobAddr] = await findRecordPda({ class: classAddr, seed: utf8.encode('bob') });
  console.log(`bob.${TLD} still resolves: ${(await fetchMaybeRecord(rpc, bobAddr)).exists ? 'yes ✓' : 'NO'}`);
  console.log(`Explorer: https://explorer.solana.com/address/${recordAddr}?cluster=devnet`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
