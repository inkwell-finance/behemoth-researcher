#!/usr/bin/env bun
/**
 * CLI entry point for behemoth-researcher node.
 */

import { Command } from 'commander';
import { loadWallet, stakeAsResearcher, stakeAsCompute, claimRewards } from '../wallet/solana.js';
import { createProposalBuilder, ProposalBuilder } from '../researcher/proposal-builder.js';
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { generateKeyPairSync } from 'crypto';
import { spawn } from 'child_process';
import chalk from 'chalk';

const program = new Command();

program
  .name('behemoth')
  .description('Behemoth researcher/compute node CLI')
  .version('0.1.0');

// Helper to get config directory
function getConfigDir(): string {
  return join(homedir(), '.behemoth');
}

function getWalletPath(): string {
  return join(getConfigDir(), 'keypair.json');
}

// ============================================================================
// Wallet commands
// ============================================================================

const walletCmd = program
  .command('wallet')
  .description('Wallet management');

walletCmd
  .command('import <path>')
  .description('Import a wallet from a keypair file')
  .action(async (keypairPath: string) => {
    try {
      const configDir = getConfigDir();
      mkdirSync(configDir, { recursive: true });

      const wallet = await loadWallet({
        keypairPath,
        rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
      });

      console.log(chalk.green('✓ Wallet imported successfully'));
      console.log(chalk.gray(`Public key: ${wallet.publicKey}`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to import wallet: ${msg}`));
      process.exit(1);
    }
  });

walletCmd
  .command('generate')
  .description('Generate a new wallet and save as Solana keypair format')
  .option('--force', 'Overwrite existing keypair if present')
  .action(async (options: any) => {
    try {
      const walletPath = getWalletPath();

      if (existsSync(walletPath) && !options.force) {
        console.error(chalk.red(`✗ Keypair already exists at ${walletPath}. Use --force to overwrite.`));
        process.exit(1);
      }

      const { publicKey, privateKey } = generateKeyPairSync('ed25519');

      // Extract 32-byte seed from PKCS8 DER-encoded private key
      // PKCS8 Ed25519: 16-byte OID header + 32-byte seed
      const privkeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
      const seed = privkeyDer.slice(privkeyDer.length - 32);

      // Extract 32-byte raw public key from SubjectPublicKeyInfo DER
      const pubkeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const pubkeyBytes = pubkeyDer.slice(pubkeyDer.length - 32);

      // Solana keypair format: 64-byte JSON array [seed(32), pubkey(32)]
      const keypairBytes = [...seed, ...pubkeyBytes];

      mkdirSync(getConfigDir(), { recursive: true });
      writeFileSync(walletPath, JSON.stringify(keypairBytes));

      // Encode public key as base58 for display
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

      const pubkeyBase58 = encodeBase58(pubkeyBytes);

      console.log(chalk.green('✓ Generated new keypair'));
      console.log(chalk.gray(`Public key: ${pubkeyBase58}`));
      console.log(chalk.gray(`Saved to ${walletPath}`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to generate wallet: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Stake commands
// ============================================================================

program
  .command('stake <type>')
  .description('Stake USDC (researcher | compute)')
  .requiredOption('--amount <amount>', 'Amount to stake (in lamports)')
  .option('--keypair <path>', 'Path to keypair file')
  .action(async (type: string, options: any) => {
    try {
      if (type !== 'researcher' && type !== 'compute') {
        console.error(chalk.red(`✗ Invalid stake type: ${type}. Must be 'researcher' or 'compute'`));
        process.exit(1);
      }

      const keypairPath = options.keypair || getWalletPath();
      const amount = parseInt(options.amount, 10);

      if (isNaN(amount) || amount <= 0) {
        console.error(chalk.red('✗ Amount must be a positive number'));
        process.exit(1);
      }

      const wallet = await loadWallet({
        keypairPath,
        rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
      });

      if (type === 'researcher') {
        console.log(chalk.gray(`Staking ${amount} lamports as researcher...`));
        const result = await stakeAsResearcher(wallet, amount, {
          registryProgramId: process.env.REGISTRY_PROGRAM_ID,
          usdcMint: process.env.USDC_MINT,
          registryUsdcAccount: process.env.REGISTRY_USDC,
          rpcEndpoint: process.env.SOLANA_RPC_URL,
        });
        console.log(chalk.green('✓ Staked successfully as researcher'));
        console.log(chalk.gray(`Transaction ID: ${result.txId}`));
        console.log(chalk.gray(`Shares: ${result.shares}`));
      } else {
        console.log(chalk.gray(`Staking ${amount} lamports as compute provider...`));
        const result = await stakeAsCompute(wallet, amount, {
          registryProgramId: process.env.REGISTRY_PROGRAM_ID,
          usdcMint: process.env.USDC_MINT,
          registryUsdcAccount: process.env.REGISTRY_USDC,
          rpcEndpoint: process.env.SOLANA_RPC_URL,
        });
        console.log(chalk.green('✓ Staked successfully as compute provider'));
        console.log(chalk.gray(`Transaction ID: ${result.txId}`));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to stake: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Slots commands
// ============================================================================

const slotsCmd = program
  .command('slots')
  .description('View available slots');

slotsCmd
  .command('list')
  .description('List all available slots')
  .action(async () => {
    try {
      console.log(chalk.gray('Fetching slot schema from coordinator...'));
      const builder = await createProposalBuilder({
        coordinatorUrl: process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081',
      });

      // Access the schema through the builder's config
      const schema = (builder as any).config.slotSchema;

      console.log(chalk.green('\n✓ Available slots:\n'));

      for (const slot of schema.slots) {
        console.log(chalk.cyan(`  ${slot.slotId}`));
        console.log(chalk.gray(`    Description: ${slot.description}`));
        console.log(chalk.gray(`    Type: ${slot.valueType}`));
        console.log(chalk.gray(`    Range: [${slot.range.min}, ${slot.range.max}]`));
        console.log(chalk.gray(`    Category: ${slot.category}`));
        console.log('');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to list slots: ${msg}`));
      process.exit(1);
    }
  });

slotsCmd
  .command('info <slotId>')
  .description('Get info about a specific slot')
  .action(async (slotId: string) => {
    try {
      const builder = await createProposalBuilder({
        coordinatorUrl: process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081',
      });

      const schema = (builder as any).config.slotSchema;
      const slot = schema.slots.find((s: any) => s.slotId === slotId);

      if (!slot) {
        console.error(chalk.red(`✗ Slot not found: ${slotId}`));
        process.exit(1);
      }

      console.log(chalk.green(`\n✓ Slot: ${slot.slotId}\n`));
      console.log(chalk.gray(`Description: ${slot.description}`));
      console.log(chalk.gray(`Type: ${slot.valueType}`));
      console.log(chalk.gray(`Range: [${slot.range.min}, ${slot.range.max}]`));
      console.log(chalk.gray(`Category: ${slot.category}`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to get slot info: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Propose command
// ============================================================================

program
  .command('propose')
  .description('Submit a research proposal')
  .option('--slot <modifications...>', 'Slot modifications (format: slotId=value)')
  .option('--hypothesis <text>', 'Your hypothesis')
  .option('--methodology <text>', 'Your methodology')
  .option('--keypair <path>', 'Path to keypair file')
  .action(async (options: any) => {
    try {
      const keypairPath = options.keypair || getWalletPath();
      const coordinatorUrl = process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081';
      const rpcEndpoint = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';

      if (!options.hypothesis) {
        console.error(chalk.red('✗ --hypothesis is required'));
        process.exit(1);
      }

      console.log(chalk.gray('Loading wallet...'));
      const wallet = await loadWallet({ keypairPath, rpcEndpoint });

      console.log(chalk.gray('Fetching slot schema from coordinator...'));
      const builder = await createProposalBuilder({ coordinatorUrl });

      // Parse slot modifications from --slot args (format: slotId=value)
      for (const mod of options.slot || []) {
        const eqIdx = mod.indexOf('=');
        if (eqIdx === -1) {
          console.error(chalk.red(`✗ Invalid slot modification format: "${mod}". Expected slotId=value`));
          process.exit(1);
        }
        const slotId = mod.slice(0, eqIdx);
        const rawValue = mod.slice(eqIdx + 1);
        const value = parseFloat(rawValue);
        if (isNaN(value)) {
          console.error(chalk.red(`✗ Non-numeric value for slot ${slotId}: "${rawValue}"`));
          process.exit(1);
        }
        builder.addModification(slotId, value);
      }

      builder.setHypothesis(options.hypothesis);
      if (options.methodology) {
        builder.setMethodology(options.methodology);
      }

      console.log(chalk.gray('Building and signing proposal...'));
      const proposal = await builder.build(wallet.publicKey, (msg) => wallet.sign(msg));

      console.log(chalk.gray(`Submitting proposal to ${coordinatorUrl}...`));
      const res = await fetch(`${coordinatorUrl}/api/proposals/validate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proposal),
      });

      if (!res.ok) {
        const text = await res.text();
        console.error(chalk.red(`✗ Coordinator returned ${res.status}: ${text}`));
        process.exit(1);
      }

      const result = await res.json() as { valid: boolean; errors?: string[] };
      if (result.valid) {
        console.log(chalk.green('✓ Proposal accepted'));
        console.log(chalk.gray(`Proposal ID: ${proposal.proposalId}`));
      } else {
        console.error(chalk.red(`✗ Proposal rejected: ${result.errors?.join(', ')}`));
        process.exit(1);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to submit proposal: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Proposals commands
// ============================================================================

const proposalsCmd = program
  .command('proposals')
  .description('Manage proposals');

proposalsCmd
  .command('list')
  .description('List your proposals')
  .option('--keypair <path>', 'Path to keypair file')
  .action(async (options: any) => {
    try {
      const keypairPath = options.keypair || getWalletPath();
      const coordinatorUrl = process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081';
      const rpcEndpoint = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';

      const wallet = await loadWallet({ keypairPath, rpcEndpoint });

      console.log(chalk.gray(`Fetching proposals for ${wallet.publicKey}...`));

      // Endpoint: GET /api/proposals?researcher=<pubkey>
      const res = await fetch(`${coordinatorUrl}/api/proposals?researcher=${encodeURIComponent(wallet.publicKey)}`);

      if (res.status === 404) {
        console.log(chalk.yellow('Note: The coordinator does not yet implement GET /api/proposals. This endpoint is needed to list proposals.'));
        process.exit(1);
      }

      if (!res.ok) {
        const text = await res.text();
        console.error(chalk.red(`✗ Coordinator returned ${res.status}: ${text}`));
        process.exit(1);
      }

      const proposals = await res.json() as any[];

      if (!proposals || proposals.length === 0) {
        console.log(chalk.gray('No proposals found.'));
        return;
      }

      console.log(chalk.green(`\n✓ Found ${proposals.length} proposal(s):\n`));
      for (const p of proposals) {
        console.log(chalk.cyan(`  ${p.proposalId}`));
        console.log(chalk.gray(`    Status: ${p.status ?? 'unknown'}`));
        console.log(chalk.gray(`    Submitted: ${p.timestamp ? new Date(p.timestamp).toISOString() : 'unknown'}`));
        console.log('');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to list proposals: ${msg}`));
      process.exit(1);
    }
  });

proposalsCmd
  .command('status <proposalId>')
  .description('Get proposal status')
  .action(async (proposalId: string) => {
    try {
      const coordinatorUrl = process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081';

      console.log(chalk.gray(`Fetching status for proposal ${proposalId}...`));

      // Endpoint: GET /api/proposals/:proposalId
      const res = await fetch(`${coordinatorUrl}/api/proposals/${encodeURIComponent(proposalId)}`);

      if (res.status === 404) {
        // Could be missing endpoint or missing proposal — check body
        const text = await res.text();
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { parsed = null; }

        if (!parsed || !parsed.proposalId) {
          console.log(chalk.yellow('Note: The coordinator does not yet implement GET /api/proposals/:id. This endpoint is needed to query proposal status.'));
          process.exit(1);
        }

        console.error(chalk.red(`✗ Proposal not found: ${proposalId}`));
        process.exit(1);
      }

      if (!res.ok) {
        const text = await res.text();
        console.error(chalk.red(`✗ Coordinator returned ${res.status}: ${text}`));
        process.exit(1);
      }

      const proposal = await res.json() as any;

      console.log(chalk.green(`\n✓ Proposal: ${proposal.proposalId}\n`));
      console.log(chalk.gray(`  Status: ${proposal.status ?? 'unknown'}`));
      console.log(chalk.gray(`  Researcher: ${proposal.researcher}`));
      console.log(chalk.gray(`  Submitted: ${proposal.timestamp ? new Date(proposal.timestamp).toISOString() : 'unknown'}`));
      if (proposal.modifications?.length) {
        console.log(chalk.gray(`  Modifications: ${proposal.modifications.map((m: any) => `${m.slotId}=${m.proposedValue}`).join(', ')}`));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to get proposal status: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Run command
// ============================================================================

program
  .command('run')
  .description('Run the node')
  .option('--mode <mode>', 'Node mode (compute | researcher | full)', 'full')
  .option('--max-jobs <n>', 'Max concurrent jobs', '5')
  .option('--max-memory <size>', 'Max memory per job', '512M')
  .action(async (options: any) => {
    try {
      // Resolve path to src/index.ts (or compiled index.js) relative to this file
      const cliDir = new URL('.', import.meta.url).pathname;
      const indexPath = join(cliDir, '..', 'index.js');

      // Set env vars from options before spawning
      const env = {
        ...process.env,
        NODE_MODE: options.mode,
        MAX_CONCURRENT_JOBS: options.maxJobs,
      };

      console.log(chalk.green(`Starting behemoth researcher node (mode: ${options.mode}, maxJobs: ${options.maxJobs})...`));

      // Spawn the main index as a child process so its top-level isMainModule check fires
      const child = spawn(process.execPath, [indexPath], {
        stdio: 'inherit',
        env,
      });

      child.on('error', (err) => {
        console.error(chalk.red(`✗ Failed to start node: ${err.message}`));
        process.exit(1);
      });

      child.on('exit', (code, signal) => {
        if (signal) {
          process.kill(process.pid, signal);
        } else {
          process.exit(code ?? 0);
        }
      });

      // Forward signals to child
      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.on(sig, () => child.kill(sig));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to start node: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Earnings command
// ============================================================================

const earningsCmd = program
  .command('earnings')
  .description('View earnings');

earningsCmd
  .command('total')
  .description('View total earnings')
  .option('--keypair <path>', 'Path to keypair file')
  .option('--epoch <epoch>', 'Epoch number to claim rewards for (default: 0)', '0')
  .action(async (options: any) => {
    try {
      const keypairPath = options.keypair || getWalletPath();
      const epoch = parseInt(options.epoch, 10) || 0;

      const wallet = await loadWallet({
        keypairPath,
        rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
      });

      console.log(chalk.gray('Claiming rewards...'));
      const result = await claimRewards(wallet, {
        rewardsProgramId: process.env.REWARDS_PROGRAM_ID,
        usdcMint: process.env.USDC_MINT,
        rewardsUsdcAccount: process.env.REWARDS_USDC,
        rpcEndpoint: process.env.SOLANA_RPC_URL,
        epoch,
      });

      console.log(chalk.green('✓ Rewards claimed successfully'));
      console.log(chalk.gray(`Transaction ID: ${result.txId}`));
      console.log(chalk.gray(`Amount claimed: ${result.amount} lamports`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to claim rewards: ${msg}`));
      process.exit(1);
    }
  });

// ============================================================================
// Init command
// ============================================================================

program
  .command('init')
  .description('Initialize node configuration')
  .option('--force', 'Overwrite existing configuration')
  .action(async (options: any) => {
    try {
      const configDir = getConfigDir();
      const walletPath = getWalletPath();
      const configPath = join(configDir, 'config.json');

      mkdirSync(configDir, { recursive: true });

      // Generate keypair if not already present (or if --force)
      if (existsSync(walletPath) && !options.force) {
        console.log(chalk.gray(`Keypair already exists at ${walletPath} (use --force to overwrite)`));
      } else {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');

        const privkeyDer = privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
        const seed = privkeyDer.slice(privkeyDer.length - 32);

        const pubkeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
        const pubkeyBytes = pubkeyDer.slice(pubkeyDer.length - 32);

        // Solana keypair format: 64-byte JSON array [seed(32), pubkey(32)]
        const keypairBytes = [...seed, ...pubkeyBytes];
        writeFileSync(walletPath, JSON.stringify(keypairBytes));
        console.log(chalk.green(`✓ Generated new keypair`));
        console.log(chalk.gray(`  Saved to ${walletPath}`));
      }

      // Write config with defaults if not present (or if --force)
      if (existsSync(configPath) && !options.force) {
        console.log(chalk.gray(`Config already exists at ${configPath} (use --force to overwrite)`));
      } else {
        const config = {
          coordinatorUrl: process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081',
          rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
          mode: 'full',
          maxConcurrentJobs: 5,
        };
        writeFileSync(configPath, JSON.stringify(config, null, 2));
        console.log(chalk.green(`✓ Created config`));
        console.log(chalk.gray(`  Saved to ${configPath}`));
      }

      console.log(chalk.green('\n✓ Initialization complete'));
      console.log(chalk.gray(`  Config dir: ${configDir}`));
      console.log(chalk.gray(`  Run 'behemoth run' to start the node`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to initialize: ${msg}`));
      process.exit(1);
    }
  });

program.parse();

