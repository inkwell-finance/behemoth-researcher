#!/usr/bin/env bun
/**
 * CLI entry point for behemoth-researcher node.
 */

import { Command } from 'commander';
import { loadWallet, stakeAsResearcher, stakeAsCompute, claimRewards } from '../wallet/solana.js';
import { createProposalBuilder, ProposalBuilder } from '../researcher/proposal-builder.js';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { generateKeyPairSync } from 'crypto';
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
  .description('Generate a new wallet')
  .action(async () => {
    try {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');

      // Extract public key bytes and convert to base58
      const pubkeyDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const pubkeyBytes = pubkeyDer.slice(pubkeyDer.length - 32);

      // For now, just print the public key since we need a proper keypair file format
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
      console.log(chalk.yellow('Note: To use this keypair, export it from Solana CLI or provide a valid keypair file'));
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

      const vaultProgramId = process.env.VAULT_PROGRAM_ID || 'HjRYqhwXQkQhqEEe3V21Kp2d81FZhNHhxVjdQv7xbMgg';

      if (type === 'researcher') {
        console.log(chalk.gray(`Staking ${amount} lamports as researcher...`));
        const result = await stakeAsResearcher(wallet, amount, vaultProgramId);
        console.log(chalk.green('✓ Staked successfully as researcher'));
        console.log(chalk.gray(`Transaction ID: ${result.txId}`));
        console.log(chalk.gray(`Shares: ${result.shares}`));
      } else {
        console.log(chalk.gray(`Staking ${amount} lamports as compute provider...`));
        const result = await stakeAsCompute(wallet, amount, vaultProgramId);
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
      console.log(chalk.yellow('Not yet available: requires interactive proposal builder and P2P submission infrastructure'));
      process.exit(1);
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
  .action(async () => {
    try {
      console.log(chalk.yellow('Not yet available: requires proposal storage and history infrastructure'));
      process.exit(1);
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
      console.log(chalk.yellow('Not yet available: requires proposal status query infrastructure'));
      process.exit(1);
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
      console.log(chalk.yellow(`Not yet available: requires P2P node, event loop, and job handling infrastructure`));
      process.exit(1);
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
  .action(async (options: any) => {
    try {
      const keypairPath = options.keypair || getWalletPath();
      const rewardsProgramId = process.env.REWARDS_PROGRAM_ID || '11111111111111111111111111111111';

      const wallet = await loadWallet({
        keypairPath,
        rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
      });

      console.log(chalk.gray('Claiming rewards...'));
      const result = await claimRewards(wallet, rewardsProgramId);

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
  .action(async () => {
    try {
      console.log(chalk.yellow('Not yet available: requires configuration schema and interactive setup'));
      process.exit(1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(chalk.red(`✗ Failed to initialize: ${msg}`));
      process.exit(1);
    }
  });

program.parse();

