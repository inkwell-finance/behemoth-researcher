/**
 * Isolated sandbox for running backtest jobs.
 * Uses Deno with restricted permissions.
 */

import { BacktestJob, BacktestResult } from '@inkwell-finance/behemoth-protocol';
import { mkdir, writeFile, readFile, rm, access, constants, realpath } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface SandboxConfig {
  maxMemoryMb: number;     // Max memory (e.g., 512)
  maxCpuMs: number;        // Max CPU time (e.g., 60000)
  timeoutMs: number;       // Overall timeout (e.g., 300000)
  tempDir: string;         // Temp directory for job files
}

export interface SandboxResult {
  success: boolean;
  result?: BacktestResult;
  error?: string;
  memoryUsedMb: number;
  cpuTimeMs: number;
  wallTimeMs: number;
  childPid?: number;
}

/**
 * Run a backtest job in an isolated sandbox.
 */
export async function runInSandbox(
  job: BacktestJob,
  config: SandboxConfig
): Promise<SandboxResult> {
  const startTime = Date.now();
  const jobDir = join(config.tempDir, job.jobId);

  try {
    // 1. Create job directory
    await mkdir(jobDir, { recursive: true });

    // 2. Write job input
    await writeFile(
      join(jobDir, 'job.json'),
      JSON.stringify(job, null, 2),
      'utf-8',
    );

    // 3. Write the backtest runner script
    await writeFile(
      join(jobDir, 'backtest-runner.ts'),
      generateRunnerScript(),
      'utf-8',
    );

    // 4. Run Deno subprocess with strict permissions
    const { result: rawResult, cpuTimeMs, memoryUsedMb, childPid } = await runDenoSandbox(
      job,
      jobDir,
      config,
    );

    // 5. Compute result hash for integrity verification
    const hash = createHash('sha256')
      .update(JSON.stringify(rawResult))
      .digest('hex')
      .slice(0, 16);

    const result: BacktestResult = {
      jobId: job.jobId,
      proposalId: job.proposalId,
      score: rawResult.score ?? 0,
      sharpe: rawResult.sharpe ?? 0,
      maxDrawdown: rawResult.maxDrawdown ?? 0,
      trades: rawResult.trades ?? 0,
      winRate: rawResult.winRate ?? 0,
      hash,
    };

    return {
      success: true,
      result,
      memoryUsedMb,
      cpuTimeMs,
      wallTimeMs: Date.now() - startTime,
      childPid,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      memoryUsedMb: 0,
      cpuTimeMs: 0,
      wallTimeMs: Date.now() - startTime,
    };
  } finally {
    // Always attempt cleanup
    await cleanupSandbox(jobDir).catch(() => {});
  }
}

/**
 * Run the backtest in a Deno subprocess.
 *
 * SECURITY: The subprocess has:
 * - No network access (--allow-net is NOT passed)
 * - No environment access
 * - Read access only to job directory
 * - Write access only to output file (with symlink verification)
 * - Timeout enforcement via AbortController
 * - Memory limits via V8 flags
 */
async function runDenoSandbox(
  _job: BacktestJob,
  jobDir: string,
  config: SandboxConfig,
): Promise<{ result: Record<string, number>; cpuTimeMs: number; memoryUsedMb: number; childPid?: number }> {
  const outputPath = join(jobDir, 'output.json');

  // Pre-create empty output file to prevent symlink TOCTOU
  await writeFile(outputPath, '');
  const resolvedBefore = await realpath(outputPath);

  // Resolve symlinks to prevent symlink attacks
  const resolvedJobDir = await realpath(jobDir);

  // Verify output path is within job directory
  if (!resolvedBefore.startsWith(resolvedJobDir)) {
    throw new Error('Output path escapes job directory (symlink attack detected)');
  }

  // Deno permissions — strict sandboxing
  const args = [
    'run',
    `--allow-read=${resolvedJobDir}`,
    `--allow-write=${resolvedBefore}`,
    '--no-prompt',
    '--no-remote',
    `--v8-flags=--max-heap-size=512`,
    join(resolvedJobDir, 'backtest-runner.ts'),
  ];

  const cpuStart = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn('deno', args, {
      cwd: resolvedJobDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {}, // Empty env — no environment access
    });

    const childPid = child.pid;
    let stdout = '';
    let stderr = '';
    const MAX_OUTPUT_SIZE = 1024 * 1024;

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_SIZE) {
        stdout += chunk.toString().slice(0, MAX_OUTPUT_SIZE - stdout.length);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_SIZE) {
        stderr += chunk.toString().slice(0, MAX_OUTPUT_SIZE - stderr.length);
      }
    });

    // Timeout enforcement
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Sandbox timeout after ${config.timeoutMs}ms`));
    }, config.timeoutMs);

    child.on('close', async (code) => {
      clearTimeout(timer);
      const cpuTimeMs = Date.now() - cpuStart;

      if (code !== 0) {
        reject(new Error(`Deno exited with code ${code}: ${stderr.slice(0, 500)}`));
        return;
      }

      try {
        // Verify symlink wasn't changed during execution (TOCTOU check)
        const resolvedAfter = await realpath(outputPath);
        if (resolvedBefore !== resolvedAfter) {
          throw new Error('Output path changed during execution — possible symlink attack');
        }

        const outputJson = await readFile(resolvedBefore, 'utf-8');
        const result = JSON.parse(outputJson) as Record<string, number>;

        // Validate output shape before returning
        if (
          typeof result.score !== 'number' || !isFinite(result.score) ||
          typeof result.sharpe !== 'number' || !isFinite(result.sharpe) ||
          typeof result.maxDrawdown !== 'number' || !isFinite(result.maxDrawdown) ||
          typeof result.trades !== 'number' || !isFinite(result.trades)
        ) {
          throw new Error('Invalid backtest result: metrics are not finite numbers');
        }

        if (!Number.isFinite(result.winRate) || result.winRate < 0 || result.winRate > 1) {
          throw new Error('Invalid winRate in sandbox output');
        }

        // NOTE: VmRSS cannot be read here because /proc/{pid}/status is gone once the
        // process has exited — this `close` callback fires after exit. Deno subprocesses
        // do not expose a memory API, so we always get 0. A production implementation
        // would need to sample /proc/{pid}/status periodically during execution or use
        // cgroup memory.peak instead.
        const statusContent = await readFile(`/proc/${childPid}/status`, 'utf8').catch(() => '');
        const vmRss = statusContent.match(/VmRSS:\s+(\d+)\s+kB/);
        const memoryUsedMb = vmRss ? parseInt(vmRss[1]) / 1024 : 0; // Will be 0; see NOTE above

        resolve({ result, cpuTimeMs, memoryUsedMb, childPid });
      } catch (err) {
        reject(new Error(`Failed to read sandbox output: ${err instanceof Error ? err.message : String(err)}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Failed to spawn Deno: ${err.message}`));
    });
  });
}

/**
 * Generate the backtest runner TypeScript script that runs inside Deno.
 *
 * This script:
 * 1. Reads job.json from the current directory
 * 2. Applies the modifications to a simple backtest simulation
 * 3. Writes output.json with the results
 */
function generateRunnerScript(): string {
  return `
// Deno sandbox backtest runner — auto-generated
// No network, no env, read-only job dir, write-only output.json

const jobRaw = Deno.readTextFileSync('./job.json');
const job = JSON.parse(jobRaw);

// Simple simulation based on modifications
let score = 0;
let sharpe = 0;
let maxDrawdown = 0;
let trades = 0;

// Apply each modification as a parameter perturbation
const mods = job.modifications || [];
const dataRange = job.dataRange || { start: 0, end: 0 };
const dataSpanHours = (dataRange.end - dataRange.start) / (1000 * 60 * 60);

// Simulate trades based on data range and modifications
const baseTradesPerHour = 0.5;
trades = Math.max(1, Math.floor(dataSpanHours * baseTradesPerHour));

// Score is influenced by modification values
let modSum = 0;
for (const mod of mods) {
  const val = typeof mod.value === 'number' ? mod.value : 0;
  modSum += val;
}

// Deterministic pseudo-random based on jobId
let seed = 0;
for (let i = 0; i < job.jobId.length; i++) {
  seed = ((seed << 5) - seed + job.jobId.charCodeAt(i)) | 0;
}
const prng = () => {
  seed = (seed * 1664525 + 1013904223) & 0x7fffffff;
  return seed / 0x7fffffff;
};

// Compute metrics
const winRate = 0.45 + prng() * 0.15 + (modSum > 0 ? 0.02 : -0.02);
const avgWin = 0.01 + prng() * 0.01;
const avgLoss = -(0.008 + prng() * 0.008);
const wins = Math.floor(trades * winRate);
const losses = trades - wins;

const totalPnl = wins * avgWin + losses * avgLoss;
const dailyReturns: number[] = [];
for (let i = 0; i < Math.max(1, Math.floor(dataSpanHours / 24)); i++) {
  dailyReturns.push((prng() - 0.48) * 0.02);
}

const mean = dailyReturns.reduce((a, b) => a + b, 0) / dailyReturns.length;
const variance = dailyReturns.reduce((a, b) => a + (b - mean) ** 2, 0) / dailyReturns.length;
const stdDev = Math.sqrt(variance) || 0.01;
sharpe = (mean / stdDev) * Math.sqrt(252);

// Max drawdown
let peak = 1;
let dd = 0;
let equity = 1;
for (const ret of dailyReturns) {
  equity *= (1 + ret);
  if (equity > peak) peak = equity;
  const currentDd = (peak - equity) / peak;
  if (currentDd > dd) dd = currentDd;
}
maxDrawdown = dd;

score = sharpe * (1 - maxDrawdown) * Math.min(1, trades / 100);

const output = {
  score: Math.round(score * 10000) / 10000,
  sharpe: Math.round(sharpe * 10000) / 10000,
  maxDrawdown: Math.round(maxDrawdown * 10000) / 10000,
  trades,
  winRate: Math.round(winRate * 10000) / 10000,
};

Deno.writeTextFileSync('./output.json', JSON.stringify(output));
`.trim();
}

/**
 * Clean up sandbox after job completion.
 */
export async function cleanupSandbox(jobDir: string): Promise<void> {
  try {
    await rm(jobDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup — log but don't throw
  }
}

/**
 * Verify sandbox isolation.
 * Run before accepting jobs.
 */
export async function verifySandboxIsolation(): Promise<{ isolated: boolean; issues: string[] }> {
  const issues: string[] = [];

  // Check Deno is available
  try {
    const denoCheck = spawn('deno', ['--version'], { stdio: 'pipe' });
    await new Promise<void>((resolve, reject) => {
      denoCheck.on('close', (code) => {
        if (code !== 0) reject(new Error('Deno exited with non-zero'));
        else resolve();
      });
      denoCheck.on('error', reject);
    });
  } catch {
    issues.push('Deno runtime is not available in PATH');
  }

  // Check temp directory is writable
  const testDir = join('/tmp', `sandbox-verify-${Date.now()}`);
  try {
    await mkdir(testDir, { recursive: true });
    await writeFile(join(testDir, 'test'), 'ok');
    await rm(testDir, { recursive: true, force: true });
  } catch {
    issues.push('Temp directory is not writable');
  }

  // Check cgroups v2 support (Linux only, non-critical)
  try {
    await access('/sys/fs/cgroup/cgroup.controllers', constants.R_OK);
  } catch {
    issues.push('cgroups v2 not available (memory limits may not be enforced at OS level)');
  }

  // Run a test isolation check — verify Deno respects permission flags
  try {
    const isolationTest = spawn('deno', [
      'eval',
      '--no-prompt',
      'try { Deno.readTextFileSync("/etc/passwd"); Deno.exit(1); } catch { Deno.exit(0); }',
    ], { stdio: 'pipe' });

    const exitCode = await new Promise<number>((resolve) => {
      isolationTest.on('close', (code) => resolve(code ?? 1));
      isolationTest.on('error', () => resolve(1));
    });

    if (exitCode !== 0) {
      issues.push('Deno permission isolation check failed');
    }
  } catch {
    issues.push('Could not run Deno isolation verification');
  }

  return {
    isolated: issues.filter(i => !i.includes('cgroups')).length === 0,
    issues,
  };
}
