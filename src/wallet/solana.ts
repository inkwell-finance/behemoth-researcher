/**
 * Solana wallet integration for signing and staking.
 *
 * Signing uses the Node.js built-in `crypto` module with the Ed25519 algorithm.
 * When a real Solana keypair file (64-byte secret key in JSON format) is provided
 * via `keypairPath`, the first 32 bytes are used as the private key seed and the
 * last 32 bytes are the canonical public key.  When no file is present a fresh
 * Ed25519 key pair is generated at startup and the public key is encoded in
 * base58 so that it satisfies the protocol's researcher address format.
 */

import { createPrivateKey, createPublicKey, sign, verify, generateKeyPairSync, createHash } from 'crypto';
import { readFileSync } from 'fs';
import logger from '../shared/logger.js';

// ---------------------------------------------------------------------------
// Base58 helpers (no external deps — Solana uses Bitcoin's base58check alphabet)
// ---------------------------------------------------------------------------

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function encodeBase58(bytes: Uint8Array): string {
  let leadingZeros = 0;
  for (const b of bytes) {
    if (b === 0) leadingZeros++;
    else break;
  }

  const digits: number[] = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }

  return (
    '1'.repeat(leadingZeros) +
    digits
      .reverse()
      .map(d => BASE58_ALPHABET[d])
      .join('')
  );
}

function decodeBase58(s: string): Uint8Array {
  const bytes = [0];
  for (const char of s) {
    const value = BASE58_ALPHABET.indexOf(char);
    if (value < 0) throw new Error(`Invalid base58 character: ${char}`);
    let carry = value;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  let leadingZeros = 0;
  for (const char of s) {
    if (char === '1') leadingZeros++;
    else break;
  }

  return new Uint8Array([...new Array(leadingZeros).fill(0), ...bytes.reverse()]);
}

// ---------------------------------------------------------------------------
// Key material holder
// ---------------------------------------------------------------------------

interface Ed25519KeyPair {
  /** DER/PEM private key for use with crypto.sign */
  privateKey: ReturnType<typeof createPrivateKey>;
  /** DER/PEM public key for use with crypto.verify */
  publicKey: ReturnType<typeof createPublicKey>;
  /** Base58-encoded 32-byte raw public key (Solana address format) */
  publicKeyBase58: string;
  /** Raw 32-byte ed25519 seed (private key material) */
  seed: Uint8Array;
}

/**
 * Build an Ed25519KeyPair from a 64-byte Solana keypair buffer.
 * Solana's JSON keypair is [secretSeed(32), pubkey(32)].
 */
function keypairFromSolanaBytes(raw: Uint8Array): Ed25519KeyPair {
  if (raw.length !== 64) {
    throw new Error(`Expected 64-byte Solana keypair, got ${raw.length}`);
  }
  const seed = raw.slice(0, 32);
  const pubkeyBytes = raw.slice(32, 64);

  // DER-encode the Ed25519 private key from its 32-byte seed:
  //   SEQUENCE { SEQUENCE { OID 1.3.101.112 } OCTET STRING { OCTET STRING { <seed> } } }
  const oid = Buffer.from('302e020100300506032b657004220420', 'hex');
  const der = Buffer.concat([oid, seed]);

  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);

  return {
    privateKey,
    publicKey,
    publicKeyBase58: encodeBase58(pubkeyBytes),
    seed,
  };
}

/**
 * Generate a fresh Ed25519 key pair.
 */
function generateEd25519KeyPair(): Ed25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  // Extract the 32-byte raw public key from the DER-encoded SubjectPublicKeyInfo.
  // DER for Ed25519 pubkey: 302a300506032b6570032100 + 32 bytes
  const pubkeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const pubkeyBytes = pubkeyDer.slice(pubkeyDer.length - 32);

  // Extract the 32-byte seed from the PKCS8 DER-encoded private key.
  // PKCS8 Ed25519: 302e020100300506032b657004220420 (16 bytes OID header) + 32-byte seed
  const privkeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  const seed = new Uint8Array(privkeyDer.slice(privkeyDer.length - 32));

  return {
    privateKey,
    publicKey,
    publicKeyBase58: encodeBase58(pubkeyBytes),
    seed,
  };
}

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

export interface WalletConfig {
  keypairPath?: string;
  rpcEndpoint: string;
}

export interface Wallet {
  publicKey: string;
  sign(message: Uint8Array): Promise<Uint8Array>;
  getBalance(): Promise<number>;
  /**
   * Returns the 32-byte ed25519 seed for this wallet.
   * Handle with care — this is raw private key material.
   */
  getSeed(): Uint8Array;
}

/**
 * Load or create a Solana wallet.
 *
 * If `keypairPath` points to a Solana JSON keypair file (an array of 64
 * numbers) that file is loaded.  Otherwise a fresh ephemeral key pair is
 * generated for this process lifetime — useful for development and testing.
 */
export async function loadWallet(config: WalletConfig): Promise<Wallet> {
  let kp: Ed25519KeyPair;

  if (config.keypairPath) {
    try {
      const raw = JSON.parse(readFileSync(config.keypairPath, 'utf8')) as number[];
      kp = keypairFromSolanaBytes(new Uint8Array(raw));
      logger.info({ keypairPath: config.keypairPath }, 'Loaded wallet keypair');
    } catch (err) {
      logger.warn({ err, keypairPath: config.keypairPath }, 'Could not load keypair, generating ephemeral key');
      kp = generateEd25519KeyPair();
    }
  } else {
    logger.warn('No keypairPath provided — generating ephemeral Ed25519 key pair');
    kp = generateEd25519KeyPair();
  }

  // Capture for closure
  const capturedKp = kp;

  return {
    publicKey: capturedKp.publicKeyBase58,

    async sign(message: Uint8Array): Promise<Uint8Array> {
      // crypto.sign with null algorithm uses the key's own algorithm (Ed25519).
      const sig = sign(null, Buffer.from(message), capturedKp.privateKey);
      return new Uint8Array(sig);
    },

    async getBalance(): Promise<number> {
      const { PublicKey } = await requireWeb3();
      const connection = await getConnection(config.rpcEndpoint);
      const balance = await connection.getBalance(new PublicKey(capturedKp.publicKeyBase58));
      return balance;
    },

    getSeed(): Uint8Array {
      // Return a copy so callers cannot mutate our internal key material.
      return capturedKp.seed.slice();
    },
  };
}

/**
 * Sign a message for proof of authorship.
 * Returns the 64-byte Ed25519 signature as a base64 string.
 */
export async function signMessage(
  wallet: Wallet,
  message: string
): Promise<string> {
  const encoded = new TextEncoder().encode(message);
  const signature = await wallet.sign(encoded);
  return Buffer.from(signature).toString('base64');
}

/**
 * Verify an Ed25519 signature produced by `signMessage` / `wallet.sign`.
 *
 * @param publicKeyBase58 - Base58-encoded 32-byte Ed25519 public key
 * @param message         - The original plaintext message
 * @param signatureBase64 - Base64-encoded 64-byte signature
 */
export function verifySignature(
  publicKeyBase58: string,
  message: string,
  signatureBase64: string
): boolean {
  try {
    const pubkeyBytes = decodeBase58(publicKeyBase58);
    if (pubkeyBytes.length !== 32) return false;

    // DER-encode the 32-byte raw public key as SubjectPublicKeyInfo for Ed25519:
    //   302a300506032b6570032100 + <32 bytes>
    const spkiHeader = Buffer.from('302a300506032b6570032100', 'hex');
    const der = Buffer.concat([spkiHeader, pubkeyBytes]);
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });

    const msgBuf = Buffer.from(message, 'utf8');
    const sigBuf = Buffer.from(signatureBase64, 'base64');

    return verify(null, msgBuf, publicKey, sigBuf);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Signed result structure
// ---------------------------------------------------------------------------

/**
 * Signed result structure for backtest results.
 */
export interface SignedResult<T> {
  result: T;
  computeNode: string;
  signature: string;
  submittedAt: number;
}

/**
 * Sign a backtest result for submission to the P2P network.
 * Creates a deterministic message from the full result object and signs it.
 *
 * Canonicalization: The result object is serialized by extracting all keys,
 * sorting them alphabetically, and then JSON.stringify-ing the sorted object.
 * This ensures identical serializations regardless of key insertion order.
 */
export async function signResult<T extends { jobId: string; proposalId: string; score: number; hash: string }>(
  wallet: Wallet,
  result: T
): Promise<SignedResult<T>> {
  // Create deterministic message from full result object by sorting keys alphabetically
  const sortedKeys = Object.keys(result).sort();
  const sortedResult: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    sortedResult[key] = result[key as keyof T];
  }
  const message = JSON.stringify(sortedResult);

  const encoded = new TextEncoder().encode(message);
  const signatureBytes = await wallet.sign(encoded);
  const signature = Buffer.from(signatureBytes).toString('base64');

  return {
    result,
    computeNode: wallet.publicKey,
    signature,
    submittedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Solana on-chain interactions
// ---------------------------------------------------------------------------

// Lazily import @solana/web3.js so that the rest of the module still loads
// even if the package is absent (it is listed as a dependency, but guard
// anyway to produce a clear error message rather than a cryptic import fail).
async function requireWeb3(): Promise<typeof import('@solana/web3.js')> {
  try {
    const mod = await import('@solana/web3.js');
    return mod;
  } catch {
    throw new Error(
      'Missing required dependency @solana/web3.js. ' +
      'Install it with: npm install @solana/web3.js'
    );
  }
}

/**
 * Return a `Connection` using SOLANA_RPC_URL env var, falling back to
 * the provided `rpcEndpoint` argument or devnet.
 */
async function getConnection(rpcEndpoint: string): Promise<import('@solana/web3.js').Connection> {
  const { Connection, clusterApiUrl } = await requireWeb3();
  const url = process.env.SOLANA_RPC_URL || rpcEndpoint || clusterApiUrl('devnet');
  return new Connection(url, 'confirmed');
}

// Well-known program IDs (Solana system/token programs)
const TOKEN_PROGRAM_ID_BASE58 = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM_PROGRAM_ID_BASE58 = '11111111111111111111111111111111';

/**
 * Derive the Associated Token Account (ATA) address for a given wallet and mint.
 * ATA PDA: seeds = [walletPubkey, TOKEN_PROGRAM_ID, mintPubkey],
 * program = ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL
 */
function deriveAta(
  PublicKey: typeof import('@solana/web3.js').PublicKey,
  walletPubkey: import('@solana/web3.js').PublicKey,
  mintPubkey: import('@solana/web3.js').PublicKey,
): import('@solana/web3.js').PublicKey {
  const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const tokenProgramId = new PublicKey(TOKEN_PROGRAM_ID_BASE58);
  const [ata] = PublicKey.findProgramAddressSync(
    [walletPubkey.toBuffer(), tokenProgramId.toBuffer(), mintPubkey.toBuffer()],
    ATA_PROGRAM_ID,
  );
  return ata;
}

/**
 * Compute an 8-byte Anchor instruction discriminator.
 * Anchor derives it as the first 8 bytes of sha256("global:<instructionName>").
 */
function anchorDiscriminator(instructionName: string): Buffer {
  const hash = createHash('sha256').update(`global:${instructionName}`).digest();
  return hash.subarray(0, 8) as Buffer;
}

/**
 * Retry an async operation with exponential backoff.
 *
 * @param fn        - async factory; receives the attempt index (0-based)
 * @param maxTries  - total attempts before throwing the last error
 * @param baseMs    - initial delay in milliseconds (doubles each retry)
 */
async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  maxTries = 3,
  baseMs = 500,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxTries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < maxTries - 1) {
        const delay = baseMs * 2 ** attempt;
        await new Promise(res => setTimeout(res, delay));
      }
    }
  }
  throw lastErr;
}

export interface StakeAsResearcherConfig {
  /** Base58 program ID of the registry program. Defaults to REGISTRY_PROGRAM_ID env var. */
  registryProgramId?: string;
  /** Base58 USDC mint address. Defaults to USDC_MINT env var. */
  usdcMint?: string;
  /**
   * Base58 address of the registry's own USDC token account (the vault that holds staked funds).
   * If omitted, falls back to REGISTRY_USDC env var, then derives as the ATA of the registry
   * PDA for the USDC mint.  On localnet the vault must already exist (or be auto-created below).
   */
  registryUsdcAccount?: string;
  /** Solana RPC URL. Falls back to SOLANA_RPC_URL env var then devnet. */
  rpcEndpoint?: string;
}

export interface StakeAsComputeConfig {
  /** Base58 program ID of the registry program. Defaults to REGISTRY_PROGRAM_ID env var. */
  registryProgramId?: string;
  /** Base58 USDC mint address. Defaults to USDC_MINT env var. */
  usdcMint?: string;
  /**
   * Base58 address of the registry's own USDC token account.
   * If omitted, falls back to REGISTRY_USDC env var, then derives as the ATA of the registry
   * PDA for the USDC mint.
   */
  registryUsdcAccount?: string;
  /** Solana RPC URL. Falls back to SOLANA_RPC_URL env var then devnet. */
  rpcEndpoint?: string;
}

export interface ClaimRewardsConfig {
  /** Base58 program ID of the rewards program. Defaults to REWARDS_PROGRAM_ID env var. */
  rewardsProgramId?: string;
  /** Base58 USDC mint address. Defaults to USDC_MINT env var. */
  usdcMint?: string;
  /**
   * Base58 address of the rewards distributor's USDC token account (the vault).
   * If omitted, falls back to REWARDS_USDC env var, then derives as the ATA of the
   * distributor PDA for the USDC mint.
   */
  rewardsUsdcAccount?: string;
  /** Epoch number to claim rewards for. */
  epoch: number;
  /** Solana RPC URL. Falls back to SOLANA_RPC_URL env var then devnet. */
  rpcEndpoint?: string;
}

/**
 * Build an SPL Associated Token Account creation instruction (idempotent variant).
 *
 * Uses the `create_idempotent` instruction (discriminator 1) from the Associated
 * Token Account program so the instruction is a no-op when the account already exists.
 * This avoids a separate on-chain existence check and makes the function safe to call
 * on localnet where vaults may not have been set up yet.
 *
 * ATA program instruction layout:
 *   1 byte: 0x01  (create_idempotent)
 *
 * Accounts:
 *   0. payer          — signer, writable (pays rent)
 *   1. ata            — writable (the account to create)
 *   2. owner          — not signer, not writable
 *   3. mint           — not signer, not writable
 *   4. system_program — not signer, not writable
 *   5. token_program  — not signer, not writable
 */
function makeCreateAtaIdempotentInstruction(
  TransactionInstruction: typeof import('@solana/web3.js').TransactionInstruction,
  PublicKey: typeof import('@solana/web3.js').PublicKey,
  payer: import('@solana/web3.js').PublicKey,
  ata: import('@solana/web3.js').PublicKey,
  owner: import('@solana/web3.js').PublicKey,
  mint: import('@solana/web3.js').PublicKey,
): import('@solana/web3.js').TransactionInstruction {
  const ATA_PROGRAM_ID = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
  const tokenProgramId = new PublicKey(TOKEN_PROGRAM_ID_BASE58);
  const systemProgramId = new PublicKey(SYSTEM_PROGRAM_ID_BASE58);

  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      { pubkey: payer,           isSigner: true,  isWritable: true  }, // payer
      { pubkey: ata,             isSigner: false, isWritable: true  }, // ata
      { pubkey: owner,           isSigner: false, isWritable: false }, // owner
      { pubkey: mint,            isSigner: false, isWritable: false }, // mint
      { pubkey: systemProgramId, isSigner: false, isWritable: false }, // system_program
      { pubkey: tokenProgramId,  isSigner: false, isWritable: false }, // token_program
    ],
    // 0x01 = create_idempotent (no-op if account exists)
    data: Buffer.from([1]),
  });
}

/**
 * Stake USDC as a researcher by calling the registry program's
 * `register_researcher` instruction.
 *
 * Instruction layout (Anchor):
 *   [8-byte discriminator] [u64 amount (little-endian)]
 *
 * Accounts (in order, matching RegisterResearcher context in registry IDL):
 *   0. registry          PDA [b"registry"]                    — not signer, not writable
 *   1. researcher        PDA [b"researcher", user]            — not signer, writable (init)
 *   2. user_usdc         user's USDC ATA                      — not signer, writable
 *   3. registry_usdc     registry's USDC token account        — not signer, writable
 *   4. user              wallet                               — signer, writable
 *   5. token_program     SPL Token program                    — not signer, not writable
 *   6. system_program    System program                       — not signer, not writable
 *
 * On localnet the user's USDC ATA and the registry vault may not yet exist.
 * This function prepends idempotent ATA-creation instructions for both so that
 * the stake call works in a fresh localnet environment without manual setup.
 *
 * @param wallet  - loaded wallet used for signing
 * @param amount  - stake amount in USDC base units (6 decimals)
 * @param cfg     - program IDs, mint, and optional overrides
 */
export async function stakeAsResearcher(
  wallet: Wallet,
  amount: number,
  cfg: StakeAsResearcherConfig = {},
): Promise<{ txId: string; shares: number }> {
  const { PublicKey, Transaction, TransactionInstruction } = await requireWeb3();

  const registryProgramIdStr =
    cfg.registryProgramId ?? process.env.REGISTRY_PROGRAM_ID ?? '8Acg5Y5zFtKygggztnmUFx7Hu5UinkvVxqwezpyAzAkV';
  const usdcMintStr =
    cfg.usdcMint ?? process.env.USDC_MINT;
  if (!usdcMintStr) throw new Error('stakeAsResearcher: usdcMint must be provided via cfg.usdcMint or USDC_MINT env var');

  const rpcEndpoint = cfg.rpcEndpoint ?? 'https://api.devnet.solana.com';
  const connection = await getConnection(rpcEndpoint);

  const walletPubkey = new PublicKey(wallet.publicKey);
  const registryProgramId = new PublicKey(registryProgramIdStr);
  const usdcMint = new PublicKey(usdcMintStr);
  const tokenProgramId = new PublicKey(TOKEN_PROGRAM_ID_BASE58);
  const systemProgramId = new PublicKey(SYSTEM_PROGRAM_ID_BASE58);

  // Derive registry PDA: seeds = [b"registry"]
  const [registryPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('registry')],
    registryProgramId,
  );

  // Derive researcher PDA: seeds = [b"researcher", user]
  const [researcherPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('researcher'), walletPubkey.toBuffer()],
    registryProgramId,
  );

  // User's USDC ATA
  const userUsdcAta = deriveAta(PublicKey, walletPubkey, usdcMint);

  // Registry's USDC token account.
  // Resolution order: cfg arg → REGISTRY_USDC env var → derived ATA of registry PDA.
  const registryUsdcStr =
    cfg.registryUsdcAccount ?? process.env.REGISTRY_USDC;
  const registryUsdcPubkey = registryUsdcStr
    ? new PublicKey(registryUsdcStr)
    : deriveAta(PublicKey, registryPda, usdcMint);

  logger.debug(
    { registryUsdc: registryUsdcPubkey.toBase58(), source: registryUsdcStr ? 'explicit' : 'derived-ata' },
    'stakeAsResearcher: resolved registry_usdc',
  );

  // Build data: 8-byte discriminator + u64 amount (little-endian)
  const disc = anchorDiscriminator('register_researcher');
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(BigInt(amount), 0);
  const data = Buffer.concat([disc, amountBuf]);

  // Idempotent ATA setup instructions — these are no-ops if the accounts already exist.
  // Required on localnet where neither the user's ATA nor the registry vault may exist yet.
  const createUserAtaIx = makeCreateAtaIdempotentInstruction(
    TransactionInstruction, PublicKey,
    walletPubkey,   // payer
    userUsdcAta,    // ata to create
    walletPubkey,   // owner
    usdcMint,
  );
  const createRegistryAtaIx = makeCreateAtaIdempotentInstruction(
    TransactionInstruction, PublicKey,
    walletPubkey,        // payer (wallet pays for vault creation on localnet)
    registryUsdcPubkey,  // ata to create
    registryPda,         // owner = registry PDA
    usdcMint,
  );

  // register_researcher instruction with accounts in IDL order
  const registerIx = new TransactionInstruction({
    programId: registryProgramId,
    keys: [
      { pubkey: registryPda,        isSigner: false, isWritable: false }, // 0. registry
      { pubkey: researcherPda,      isSigner: false, isWritable: true  }, // 1. researcher
      { pubkey: userUsdcAta,        isSigner: false, isWritable: true  }, // 2. user_usdc
      { pubkey: registryUsdcPubkey, isSigner: false, isWritable: true  }, // 3. registry_usdc
      { pubkey: walletPubkey,       isSigner: true,  isWritable: true  }, // 4. user
      { pubkey: tokenProgramId,     isSigner: false, isWritable: false }, // 5. token_program
      { pubkey: systemProgramId,    isSigner: false, isWritable: false }, // 6. system_program
    ],
    data,
  });

  const txId = await withRetry(async () => {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: walletPubkey });
    // Prepend ATA setup so the vault and user token account exist before the stake transfer.
    tx.add(createUserAtaIx, createRegistryAtaIx, registerIx);

    const msgBytes = tx.serializeMessage();
    const signatureBytes = await wallet.sign(msgBytes);
    tx.addSignature(walletPubkey, Buffer.from(signatureBytes));

    if (!tx.verifySignatures()) {
      throw new Error('Transaction signature verification failed');
    }

    const rawTx = tx.serialize();
    const sig = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });
    await connection.confirmTransaction(sig, 'confirmed');
    return sig;
  });

  return { txId, shares: amount };
}

/**
 * Stake USDC as a compute provider by calling the registry program's
 * `register_compute` instruction.
 *
 * Instruction layout (Anchor):
 *   [8-byte discriminator] [u64 amount (little-endian)]
 *
 * Accounts (in order, matching RegisterCompute context in registry IDL):
 *   0. registry          PDA [b"registry"]                    — not signer, not writable
 *   1. compute_node      PDA [b"compute", user]               — not signer, writable (init)
 *   2. user_usdc         user's USDC ATA                      — not signer, writable
 *   3. registry_usdc     registry's USDC token account        — not signer, writable
 *   4. user              wallet                               — signer, writable
 *   5. token_program     SPL Token program                    — not signer, not writable
 *   6. system_program    System program                       — not signer, not writable
 *
 * On localnet the user's USDC ATA and the registry vault may not yet exist.
 * This function prepends idempotent ATA-creation instructions for both so that
 * the stake call works in a fresh localnet environment without manual setup.
 *
 * @param wallet  - loaded wallet used for signing
 * @param amount  - stake amount in USDC base units (6 decimals)
 * @param cfg     - program IDs, mint, and optional overrides
 */
export async function stakeAsCompute(
  wallet: Wallet,
  amount: number,
  cfg: StakeAsComputeConfig = {},
): Promise<{ txId: string }> {
  const { PublicKey, Transaction, TransactionInstruction } = await requireWeb3();

  const registryProgramIdStr =
    cfg.registryProgramId ?? process.env.REGISTRY_PROGRAM_ID ?? '8Acg5Y5zFtKygggztnmUFx7Hu5UinkvVxqwezpyAzAkV';
  const usdcMintStr =
    cfg.usdcMint ?? process.env.USDC_MINT;
  if (!usdcMintStr) throw new Error('stakeAsCompute: usdcMint must be provided via cfg.usdcMint or USDC_MINT env var');

  const rpcEndpoint = cfg.rpcEndpoint ?? 'https://api.devnet.solana.com';
  const connection = await getConnection(rpcEndpoint);

  const walletPubkey = new PublicKey(wallet.publicKey);
  const registryProgramId = new PublicKey(registryProgramIdStr);
  const usdcMint = new PublicKey(usdcMintStr);
  const tokenProgramId = new PublicKey(TOKEN_PROGRAM_ID_BASE58);
  const systemProgramId = new PublicKey(SYSTEM_PROGRAM_ID_BASE58);

  // Derive registry PDA: seeds = [b"registry"]
  const [registryPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('registry')],
    registryProgramId,
  );

  // Derive compute_node PDA: seeds = [b"compute", user]
  const [computeNodePda] = PublicKey.findProgramAddressSync(
    [Buffer.from('compute'), walletPubkey.toBuffer()],
    registryProgramId,
  );

  // User's USDC ATA
  const userUsdcAta = deriveAta(PublicKey, walletPubkey, usdcMint);

  // Registry's USDC token account.
  // Resolution order: cfg arg → REGISTRY_USDC env var → derived ATA of registry PDA.
  const registryUsdcStr =
    cfg.registryUsdcAccount ?? process.env.REGISTRY_USDC;
  const registryUsdcPubkey = registryUsdcStr
    ? new PublicKey(registryUsdcStr)
    : deriveAta(PublicKey, registryPda, usdcMint);

  logger.debug(
    { registryUsdc: registryUsdcPubkey.toBase58(), source: registryUsdcStr ? 'explicit' : 'derived-ata' },
    'stakeAsCompute: resolved registry_usdc',
  );

  const disc = anchorDiscriminator('register_compute');
  const amountBuf = Buffer.alloc(8);
  amountBuf.writeBigUInt64LE(BigInt(amount), 0);
  const data = Buffer.concat([disc, amountBuf]);

  // Idempotent ATA setup instructions — no-ops if the accounts already exist.
  const createUserAtaIx = makeCreateAtaIdempotentInstruction(
    TransactionInstruction, PublicKey,
    walletPubkey,
    userUsdcAta,
    walletPubkey,
    usdcMint,
  );
  const createRegistryAtaIx = makeCreateAtaIdempotentInstruction(
    TransactionInstruction, PublicKey,
    walletPubkey,
    registryUsdcPubkey,
    registryPda,
    usdcMint,
  );

  // register_compute instruction with accounts in IDL order
  const registerIx = new TransactionInstruction({
    programId: registryProgramId,
    keys: [
      { pubkey: registryPda,        isSigner: false, isWritable: false }, // 0. registry
      { pubkey: computeNodePda,     isSigner: false, isWritable: true  }, // 1. compute_node
      { pubkey: userUsdcAta,        isSigner: false, isWritable: true  }, // 2. user_usdc
      { pubkey: registryUsdcPubkey, isSigner: false, isWritable: true  }, // 3. registry_usdc
      { pubkey: walletPubkey,       isSigner: true,  isWritable: true  }, // 4. user
      { pubkey: tokenProgramId,     isSigner: false, isWritable: false }, // 5. token_program
      { pubkey: systemProgramId,    isSigner: false, isWritable: false }, // 6. system_program
    ],
    data,
  });

  const txId = await withRetry(async () => {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: walletPubkey });
    tx.add(createUserAtaIx, createRegistryAtaIx, registerIx);

    const msgBytes = tx.serializeMessage();
    const signatureBytes = await wallet.sign(msgBytes);
    tx.addSignature(walletPubkey, Buffer.from(signatureBytes));

    if (!tx.verifySignatures()) {
      throw new Error('Transaction signature verification failed');
    }

    const rawTx = tx.serialize();
    const sig = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });
    await connection.confirmTransaction(sig, 'confirmed');
    return sig;
  });

  return { txId };
}

/**
 * Claim rewards from the reward distributor by calling the rewards program's
 * `claim` instruction.
 *
 * Instruction layout (Anchor):
 *   [8-byte discriminator] [u64 epoch (little-endian)]
 *
 * Accounts (in order, matching Claim context in rewards IDL):
 *   0. distributor   PDA [b"distributor"]                             — not signer, not writable
 *   1. epoch_data    PDA [b"epoch", epoch.to_le_bytes()]              — not signer, not writable
 *   2. user_claim    PDA [b"claim", user, epoch.to_le_bytes()]        — not signer, writable
 *   3. rewards_usdc  distributor's USDC vault token account           — not signer, writable
 *   4. user_usdc     user's USDC ATA                                  — not signer, writable
 *   5. user          wallet                                           — signer, not writable
 *   6. token_program SPL Token program                                — not signer, not writable
 *
 * Requires that `calculate_share` has already been called for this user + epoch.
 *
 * On localnet the user's USDC ATA may not yet exist.  This function prepends an
 * idempotent ATA-creation instruction so the claim succeeds in a fresh environment.
 *
 * @param wallet  - loaded wallet used for signing
 * @param cfg     - program IDs, mint, epoch number, and optional overrides
 */
export async function claimRewards(
  wallet: Wallet,
  cfg: ClaimRewardsConfig,
): Promise<{ txId: string; amount: number }> {
  const { PublicKey, Transaction, TransactionInstruction } = await requireWeb3();

  const rewardsProgramIdStr =
    cfg.rewardsProgramId ?? process.env.REWARDS_PROGRAM_ID ?? 'EigXcDduKJeZFN2FJYphKTCbZ1PkzgYxYaN8o1iNsqry';
  const usdcMintStr =
    cfg.usdcMint ?? process.env.USDC_MINT;
  if (!usdcMintStr) throw new Error('claimRewards: usdcMint must be provided via cfg.usdcMint or USDC_MINT env var');

  const rpcEndpoint = cfg.rpcEndpoint ?? 'https://api.devnet.solana.com';
  const connection = await getConnection(rpcEndpoint);

  const walletPubkey = new PublicKey(wallet.publicKey);
  const rewardsProgramId = new PublicKey(rewardsProgramIdStr);
  const usdcMint = new PublicKey(usdcMintStr);
  const tokenProgramId = new PublicKey(TOKEN_PROGRAM_ID_BASE58);

  const epoch = cfg.epoch;
  const epochBuf = Buffer.alloc(8);
  epochBuf.writeBigUInt64LE(BigInt(epoch), 0);

  // Derive distributor PDA: seeds = [b"distributor"]
  const [distributorPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('distributor')],
    rewardsProgramId,
  );

  // Derive epoch_data PDA: seeds = [b"epoch", epoch.to_le_bytes()]
  const [epochDataPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('epoch'), epochBuf],
    rewardsProgramId,
  );

  // Derive user_claim PDA: seeds = [b"claim", user, epoch.to_le_bytes()]
  const [userClaimPda] = PublicKey.findProgramAddressSync(
    [Buffer.from('claim'), walletPubkey.toBuffer(), epochBuf],
    rewardsProgramId,
  );

  // User's USDC ATA
  const userUsdcAta = deriveAta(PublicKey, walletPubkey, usdcMint);

  // Rewards distributor's USDC vault.
  // Resolution order: cfg arg → REWARDS_USDC env var → derived ATA of distributor PDA.
  const rewardsUsdcStr =
    cfg.rewardsUsdcAccount ?? process.env.REWARDS_USDC;
  const rewardsUsdcPubkey = rewardsUsdcStr
    ? new PublicKey(rewardsUsdcStr)
    : deriveAta(PublicKey, distributorPda, usdcMint);

  logger.debug(
    { rewardsUsdc: rewardsUsdcPubkey.toBase58(), source: rewardsUsdcStr ? 'explicit' : 'derived-ata' },
    'claimRewards: resolved rewards_usdc',
  );

  // Build data: 8-byte discriminator + u64 epoch (little-endian)
  const disc = anchorDiscriminator('claim');
  const data = Buffer.concat([disc, epochBuf]);

  // Ensure the user's USDC ATA exists before attempting the claim transfer.
  const createUserAtaIx = makeCreateAtaIdempotentInstruction(
    TransactionInstruction, PublicKey,
    walletPubkey,
    userUsdcAta,
    walletPubkey,
    usdcMint,
  );

  // claim instruction with accounts in IDL order
  const claimIx = new TransactionInstruction({
    programId: rewardsProgramId,
    keys: [
      { pubkey: distributorPda,    isSigner: false, isWritable: false }, // 0. distributor
      { pubkey: epochDataPda,      isSigner: false, isWritable: false }, // 1. epoch_data
      { pubkey: userClaimPda,      isSigner: false, isWritable: true  }, // 2. user_claim
      { pubkey: rewardsUsdcPubkey, isSigner: false, isWritable: true  }, // 3. rewards_usdc
      { pubkey: userUsdcAta,       isSigner: false, isWritable: true  }, // 4. user_usdc
      { pubkey: walletPubkey,      isSigner: true,  isWritable: false }, // 5. user
      { pubkey: tokenProgramId,    isSigner: false, isWritable: false }, // 6. token_program
    ],
    data,
  });

  const txId = await withRetry(async () => {
    const { blockhash } = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: walletPubkey });
    tx.add(createUserAtaIx, claimIx);

    const msgBytes = tx.serializeMessage();
    const signatureBytes = await wallet.sign(msgBytes);
    tx.addSignature(walletPubkey, Buffer.from(signatureBytes));

    if (!tx.verifySignatures()) {
      throw new Error('Transaction signature verification failed');
    }

    const rawTx = tx.serialize();
    const sig = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: 'confirmed',
    });
    await connection.confirmTransaction(sig, 'confirmed');
    return sig;
  });

  // Attempt to parse the credited amount from the on-chain transaction logs.
  let claimedAmount = 0;
  try {
    const txInfo = await connection.getTransaction(txId, { commitment: 'confirmed' });
    if (txInfo?.meta?.logMessages) {
      for (const line of txInfo.meta.logMessages) {
        const match = line.match(/claim_amount:(\d+)/);
        if (match) {
          claimedAmount = parseInt(match[1], 10);
          break;
        }
      }
    }
  } catch {
    // Non-fatal: return 0 if log parsing fails.
  }

  return { txId, amount: claimedAmount };
}
