/**
 * Tests for JobHandler
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JobHandler, JobHandlerConfig } from '../src/compute/job-handler';
import { BacktestJob } from '@inkwell-finance/behemoth-protocol';

// Mock dependencies
vi.mock('../src/compute/sandbox', () => ({
  runInSandbox: vi.fn(),
}));

vi.mock('../src/node/p2p', () => ({
  P2PNode: vi.fn(),
}));

import { runInSandbox } from '../src/compute/sandbox';

describe('JobHandler', () => {
  const mockP2PNode = {
    publish: vi.fn().mockResolvedValue(undefined),
  };

  const mockWallet = {
    publicKey: 'compute-node-pubkey',
    sign: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    getBalance: vi.fn().mockResolvedValue(1000),
  };

  const config: JobHandlerConfig = {
    maxConcurrentJobs: 3,
    sandboxConfig: {
      timeoutMs: 30000,
      memoryLimitMb: 512,
    },
  };

  let handler: JobHandler;

  beforeEach(() => {
    vi.clearAllMocks();
    handler = new JobHandler(config, mockP2PNode as any, mockWallet);
  });

  const createJob = (id: string): BacktestJob => ({
    jobId: id,
    proposalId: `prop-${id}`,
    modifications: [{ slotId: 'test', value: 0.5 }],
    dataRange: { start: Date.now() - 86400000, end: Date.now() },
    assignedAt: Date.now(),
    timeoutAt: Date.now() + 60000,
  });

  describe('canAcceptJob', () => {
    it('returns true when under capacity', () => {
      expect(handler.canAcceptJob()).toBe(true);
    });

    it('returns false when at capacity', async () => {
      // Mock sandbox to return slowly
      const slowPromise = new Promise<any>(resolve => 
        setTimeout(() => resolve({ success: true, result: { jobId: 'x', proposalId: 'y', score: 0, sharpe: 0, maxDrawdown: 0, trades: 0, hash: 'h' } }), 1000)
      );
      (runInSandbox as any).mockReturnValue(slowPromise);

      // Start max jobs
      for (let i = 0; i < config.maxConcurrentJobs; i++) {
        handler.handleJob(createJob(`job-${i}`));
      }

      // Give a tick for the promises to start
      await new Promise(resolve => setTimeout(resolve, 10));

      expect(handler.canAcceptJob()).toBe(false);
    });
  });

  describe('getStatus', () => {
    it('returns initial status', () => {
      const status = handler.getStatus();
      expect(status.currentJobs).toBe(0);
      expect(status.completedJobs).toBe(0);
      expect(status.maxJobs).toBe(config.maxConcurrentJobs);
    });

    it('tracks completed jobs', async () => {
      const mockResult = {
        jobId: 'job-1',
        proposalId: 'prop-1',
        score: 0.05,
        sharpe: 1.5,
        maxDrawdown: 0.1,
        trades: 100,
        hash: 'hash123',
      };

      (runInSandbox as any).mockResolvedValue({
        success: true,
        result: mockResult,
      });

      await handler.handleJob(createJob('job-1'));

      const status = handler.getStatus();
      expect(status.completedJobs).toBe(1);
      expect(status.currentJobs).toBe(0);
    });
  });

  describe('handleJob', () => {
    it('executes job and publishes result', async () => {
      const mockResult = {
        jobId: 'job-1',
        proposalId: 'prop-1',
        score: 0.05,
        sharpe: 1.5,
        maxDrawdown: 0.1,
        trades: 100,
        hash: 'hash123',
      };

      (runInSandbox as any).mockResolvedValue({
        success: true,
        result: mockResult,
      });

      await handler.handleJob(createJob('job-1'));

      // Should have published result
      expect(mockP2PNode.publish).toHaveBeenCalledTimes(1);
      expect(mockP2PNode.publish).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          type: 'job_result',
        })
      );
    });

    it('handles job failure gracefully', async () => {
      (runInSandbox as any).mockResolvedValue({
        success: false,
        error: 'Sandbox timeout',
      });

      // Should not throw - just resolve without error
      await handler.handleJob(createJob('failing-job'));

      // Should not publish result on failure
      expect(mockP2PNode.publish).not.toHaveBeenCalled();
    });

    it('rejects job when at capacity', async () => {
      const slowPromise = new Promise<any>(resolve => 
        setTimeout(() => resolve({ success: true, result: { jobId: 'x', proposalId: 'y', score: 0, sharpe: 0, maxDrawdown: 0, trades: 0, hash: 'h' } }), 500)
      );
      (runInSandbox as any).mockReturnValue(slowPromise);

      // Fill up capacity
      for (let i = 0; i < config.maxConcurrentJobs; i++) {
        handler.handleJob(createJob(`job-${i}`));
      }

      await new Promise(resolve => setTimeout(resolve, 10));

      // Try to add one more - should be silently rejected
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
      await handler.handleJob(createJob('overflow-job'));

      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('Rejecting job'));
      consoleLog.mockRestore();
    });
  });
});

