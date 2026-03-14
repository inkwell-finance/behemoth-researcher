/**
 * Handles incoming backtest jobs.
 */

import { BacktestJob, BacktestResult, P2P_TOPICS } from '@inkwell-finance/protocol';
import { runInSandbox, SandboxConfig } from './sandbox';
import { P2PNode } from '../node/p2p';
import { signResult, type Wallet } from '../wallet/solana';

export interface JobHandlerConfig {
  maxConcurrentJobs: number;
  sandboxConfig: SandboxConfig;
}

export class JobHandler {
  private currentJobs: Map<string, Promise<BacktestResult>> = new Map();
  private completedJobs: Map<string, BacktestResult> = new Map();

  constructor(
    private config: JobHandlerConfig,
    private p2pNode: P2PNode,
    private wallet: Wallet
  ) {}

  /**
   * Check if we can accept a new job.
   */
  canAcceptJob(): boolean {
    return this.currentJobs.size < this.config.maxConcurrentJobs;
  }

  /**
   * Handle an incoming job assignment.
   */
  async handleJob(job: BacktestJob): Promise<void> {
    if (!this.canAcceptJob()) {
      console.log(`Rejecting job ${job.jobId}: at capacity`);
      return;
    }

    console.log(`Accepting job ${job.jobId} for proposal ${job.proposalId}`);

    // Start job execution
    const jobPromise = this.executeJob(job);
    this.currentJobs.set(job.jobId, jobPromise);

    // Handle completion
    try {
      const result = await jobPromise;
      this.completedJobs.set(job.jobId, result);
      
      // Submit result to network
      await this.submitResult(result);
    } catch (error) {
      console.error(`Job ${job.jobId} failed:`, error);
    } finally {
      this.currentJobs.delete(job.jobId);
    }
  }

  /**
   * Execute a job in the sandbox.
   */
  private async executeJob(job: BacktestJob): Promise<BacktestResult> {
    const sandboxResult = await runInSandbox(job, this.config.sandboxConfig);

    if (!sandboxResult.success || !sandboxResult.result) {
      throw new Error(sandboxResult.error || 'Job failed');
    }

    return sandboxResult.result;
  }

  /**
   * Submit result to the P2P network.
   */
  private async submitResult(result: BacktestResult): Promise<void> {
    // Sign the result using the wallet
    const signedResult = await signResult(this.wallet, result);

    // Publish to results topic
    await this.p2pNode.publish(P2P_TOPICS.RESULTS, {
      type: 'job_result',
      result: signedResult,
    });

    console.log(`Submitted result for job ${result.jobId}`);
  }

  /**
   * Get current job status.
   */
  getStatus(): {
    currentJobs: number;
    completedJobs: number;
    maxJobs: number;
  } {
    return {
      currentJobs: this.currentJobs.size,
      completedJobs: this.completedJobs.size,
      maxJobs: this.config.maxConcurrentJobs,
    };
  }
}

