# behemoth-researcher

> **🔓 OPEN SOURCE** - Full node implementation for researchers and compute providers.

## Overview

Run a Behemoth network node to:
- **Research**: Submit weight proposals and earn research impact rewards
- **Compute**: Run backtests for other proposals and earn compute rewards
- **Both**: Do both and maximize your contribution score

## Installation

```bash
# Clone the repo
git clone https://github.com/behemoth/behemoth-researcher.git
cd behemoth-researcher

# Install dependencies
bun install

# Initialize your node
bun run cli init
```

## Quick Start

### 1. Setup Wallet

```bash
# Import existing Solana wallet
bun run cli wallet import --keypair ~/.config/solana/id.json

# Or generate new wallet
bun run cli wallet generate
```

### 2. Stake USDC

```bash
# Stake as researcher (100 USDC minimum)
bun run cli stake researcher --amount 100

# Or stake as compute provider (50 USDC minimum)
bun run cli stake compute --amount 50

# Or both
bun run cli stake both --researcher 100 --compute 50
```

### 3. Start Node

```bash
# Run as compute node (processes backtest jobs)
bun run cli run --mode compute

# Run as researcher (submit proposals)
bun run cli run --mode researcher

# Run both
bun run cli run --mode full
```

## Submitting Proposals

### View Available Slots

```bash
# List all tunable slots
bun run cli slots list

# Get details for a slot
bun run cli slots info allocation_momentum_class
```

### Submit a Proposal

```bash
# Interactive mode
bun run cli propose

# Direct mode
bun run cli propose \
  --slot allocation_momentum_class=0.35 \
  --slot allocation_mean_reversion_class=0.25 \
  --hypothesis "Increasing momentum weight should improve trending markets"
```

### Check Results

```bash
# List your proposals
bun run cli proposals list

# Get result for a proposal
bun run cli proposals status prop-2025-03-001
```

## Compute Node

### Running Jobs

Jobs are automatically assigned when running in compute mode:

```bash
bun run cli run --mode compute

# With resource limits
bun run cli run --mode compute --max-jobs 5 --max-memory 8G
```

### Checking Earnings

```bash
# View compute contributions
bun run cli earnings compute

# View research impact
bun run cli earnings research

# View total
bun run cli earnings total
```

## Configuration

```yaml
# ~/.behemoth/config.yaml
node:
  mode: full  # compute | researcher | full
  max_concurrent_jobs: 5

p2p:
  listen_addresses:
    - /ip4/0.0.0.0/tcp/4001
  bootstrap_nodes:
    - /dns4/boot1.behemoth.network/tcp/4001/p2p/12D3KooW...

wallet:
  keypair_path: ~/.config/solana/id.json
```

## Security

- All backtest jobs run in **isolated Deno sandboxes**
- No network access during job execution
- Memory and CPU limits enforced
- Results are cryptographically signed

