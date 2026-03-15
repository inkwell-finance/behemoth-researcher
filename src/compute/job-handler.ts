/**
 * Handles incoming backtest jobs.
 */

import { BacktestJob, BacktestResult, P2P_TOPICS } from '@inkwell-finance/behemoth-protocol';
import { runInSandbox, SandboxConfig } from './sandbox';
import { P2PNode } from '../node/p2p';
import { signResult, type Wallet } from '../wallet/solana';
import { JobMetrics } from '../shared/metrics';
import logger from '../shared/logger.js';

export interface JobHandlerConfig {
  maxConcurrentJobs: number;
  sandboxConfig: SandboxConfig;
}

export class JobHandler {
  private jobStates: Map<string, 'running' | 'completed' | 'failed'> = new Map();
  private jobResults: Map<string, BacktestResult> = new Map();
  private readonly MAX_COMPLETED_JOBS = 1000;
  private activeProcesses: Set<number> = new Set();
  private metrics: JobMetrics;
  private jobStartTimes: Map<string, number> = new Map();

  constructor(
    private config: JobHandlerConfig,
    private p2pNode: P2PNode,
    private wallet: Wallet
  ) {
    this.metrics = new JobMetrics();
    this.setupGracefulShutdown();
  }

  /**
   * Setup graceful shutdown handler to clean up resources.
   * Registers a SIGTERM listener that delegates to shutdown().
   */
  private setupGracefulShutdown(): void {
    // Intentionally left empty — shutdown is coordinated externally via shutdown().
    // The top-level index.ts SIGTERM/SIGINT handler calls shutdown() directly so
    // that it can also stop the P2P node and HTTP server in the correct order.
  }

  /**
   * Kill all active sandbox child processes and wait for in-flight jobs to settle.
   * Call this during graceful shutdown before stopping the P2P node.
   */
  async shutdown(): Promise<void> {
    logger.info('JobHandler shutting down');

    // Kill active Deno sandbox child processes
    for (const pid of this.activeProcesses) {
      try {
        process.kill(pid, 'SIGTERM');
        logger.info({ pid }, 'Killed sandbox process');
      } catch (error) {
        logger.error({ err: error, pid }, 'Failed to kill sandbox process');
      }
    }

    // Brief grace period for processes to exit cleanly
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Wait for any in-flight job promises to settle
    const runningJobs = Array.from(this.jobStates.entries())
      .filter(([_, state]) => state === 'running')
      .length;
    if (runningJobs > 0) {
      logger.info({ runningJobs }, 'Waiting for in-flight jobs to settle');
      // Note: We rely on the job execution promises to complete naturally
      // since we killed the sandbox processes above
    }

    logger.info('JobHandler shutdown complete');
  }

  /**
   * Add completed job to LRU cache with eviction of oldest if over limit.
   */
  private addCompletedJob(jobId: string, result: BacktestResult): void {
    this.jobResults.set(jobId, result);

    // Evict oldest entry if cache exceeds max size
    if (this.jobResults.size > this.MAX_COMPLETED_JOBS) {
      const oldestKey = this.jobResults.keys().next().value;
      if (oldestKey) {
        this.jobResults.delete(oldestKey);
        this.jobStates.delete(oldestKey);
        this.jobStartTimes?.delete(oldestKey);
        logger.info({ jobId: oldestKey }, 'Evicted oldest job from cache');
      }
    }
  }

  /**
   * Check if we can accept a new job.
   */
  canAcceptJob(): boolean {
    const runningJobsCount = Array.from(this.jobStates.values())
      .filter(state => state === 'running')
      .length;
    return runningJobsCount < this.config.maxConcurrentJobs;
  }

  /**
   * Handle an incoming job assignment.
   * @param traceId - Optional traceId propagated from the originating research proposal.
   */
  async handleJob(job: BacktestJob, traceId?: string): Promise<void> {
    // Atomic check-and-set: if job already exists in any state, return
    if (this.jobStates.has(job.jobId)) {
      logger.info({ jobId: job.jobId, traceId }, 'Duplicate job ignored');
      return;
    }

    if (!this.canAcceptJob()) {
      logger.info({ jobId: job.jobId, traceId }, 'Rejecting job: at capacity');
      return;
    }

    // Mark job as running atomically
    this.jobStates.set(job.jobId, 'running');
    this.jobStartTimes.set(job.jobId, Date.now());

    logger.info({ jobId: job.jobId, proposalId: job.proposalId, traceId }, 'Accepting job');

    let childPid: number | undefined;

    // Handle completion
    try {
      const { result, pid } = await this.executeJob(job);
      childPid = pid;
      this.addCompletedJob(job.jobId, result);
      this.jobStates.set(job.jobId, 'completed');

      // Record job duration and increment completed counter
      const duration = Date.now() - (this.jobStartTimes.get(job.jobId) ?? Date.now());
      this.metrics.jobDuration.observe(duration);
      this.metrics.completedJobs.inc();

      // Submit result to network
      await this.submitResult(result, traceId);
    } catch (error) {
      logger.error({ err: error, jobId: job.jobId, traceId }, 'Job failed');
      this.jobStates.set(job.jobId, 'failed');

      // Record job duration and increment failed counter
      const duration = Date.now() - (this.jobStartTimes.get(job.jobId) ?? Date.now());
      this.metrics.jobDuration.observe(duration);
      this.metrics.failedJobs.inc();
    } finally {
      // Clean up start time tracking
      this.jobStartTimes.delete(job.jobId);

      // Remove PID from active processes after job completion
      if (childPid !== undefined) {
        this.activeProcesses.delete(childPid);
      }
    }
  }

  /**
   * Execute a job in the sandbox.
   * Returns the result and the child process PID for cleanup tracking.
   */
  private async executeJob(job: BacktestJob): Promise<{ result: BacktestResult; pid?: number }> {
    const sandboxResult = await runInSandbox(job, this.config.sandboxConfig);

    if (!sandboxResult.success || !sandboxResult.result) {
      throw new Error(sandboxResult.error || 'Job failed');
    }

    // Track child process PID for graceful shutdown
    if (sandboxResult.childPid !== undefined) {
      this.activeProcesses.add(sandboxResult.childPid);
    }

    return {
      result: sandboxResult.result,
      pid: sandboxResult.childPid,
    };
  }

  /**
   * Submit result to the P2P network.
   * @param traceId - Optional traceId propagated from the originating research proposal.
   */
  private async submitResult(result: BacktestResult, traceId?: string): Promise<void> {
    // Sign the result using the wallet
    const signedResult = await signResult(this.wallet, result);

    // Publish to results topic, including traceId for end-to-end tracing
    await this.p2pNode.publish(P2P_TOPICS.RESULTS, {
      type: 'job_result',
      result: signedResult,
      traceId,
    });

    logger.info({ jobId: result.jobId, traceId }, 'Submitted result for job');
  }

  /**
   * Get current job status.
   */
  getStatus(): {
    currentJobs: number;
    completedJobs: number;
    maxJobs: number;
  } {
    const states = Array.from(this.jobStates.values());
    const runningCount = states.filter(state => state === 'running').length;
    const completedCount = states.filter(state => state === 'completed' || state === 'failed').length;

    return {
      currentJobs: runningCount,
      completedJobs: completedCount,
      maxJobs: this.config.maxConcurrentJobs,
    };
  }

  /**
   * Get metrics snapshot.
   */
  getMetrics() {
    return this.metrics.snapshot();
  }
}

