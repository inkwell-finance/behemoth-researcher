/**
 * Tests for wallet utilities
 */

import { describe, it, expect } from 'vitest';
import {
  Wallet,
  signMessage,
  verifySignature,
  signResult,
} from '../src/wallet/solana';

describe('Wallet Utilities', () => {
  // Mock wallet for testing
  const mockWallet: Wallet = {
    publicKey: 'test-public-key-12345',
    async sign(message: Uint8Array): Promise<Uint8Array> {
      // Create a deterministic "signature" based on message length for testing
      return new Uint8Array([message.length % 256, 1, 2, 3]);
    },
    async getBalance(): Promise<number> {
      return 1000;
    },
  };

  describe('signMessage', () => {
    it('signs a message and returns base64', async () => {
      const signature = await signMessage(mockWallet, 'test message');
      expect(signature).toBeTruthy();
      expect(typeof signature).toBe('string');
      // Should be valid base64
      expect(() => Buffer.from(signature, 'base64')).not.toThrow();
    });

    it('produces different signatures for different messages', async () => {
      const sig1 = await signMessage(mockWallet, 'message 1');
      const sig2 = await signMessage(mockWallet, 'message 2 is longer');
      // Note: with our mock, different lengths = different signatures
      expect(sig1).not.toBe(sig2);
    });
  });

  describe('verifySignature', () => {
    it('returns boolean', () => {
      const result = verifySignature(
        'public-key',
        'test message',
        'c2lnbmF0dXJl' // 'signature' in base64
      );
      expect(typeof result).toBe('boolean');
    });
  });

  describe('signResult', () => {
    it('signs a backtest result', async () => {
      const result = {
        jobId: 'job-123',
        proposalId: 'prop-456',
        score: 0.05,
        sharpe: 1.5,
        maxDrawdown: 0.10,
        trades: 100,
        hash: 'abc123',
      };

      const signed = await signResult(mockWallet, result);

      expect(signed.result).toEqual(result);
      expect(signed.computeNode).toBe(mockWallet.publicKey);
      expect(signed.signature).toBeTruthy();
      expect(signed.submittedAt).toBeGreaterThan(0);
    });

    it('includes result data in signed output', async () => {
      const result = {
        jobId: 'job-789',
        proposalId: 'prop-abc',
        score: 0.10,
        sharpe: 2.0,
        maxDrawdown: 0.05,
        trades: 200,
        hash: 'def456',
      };

      const signed = await signResult(mockWallet, result);

      // All original fields preserved
      expect(signed.result.jobId).toBe('job-789');
      expect(signed.result.proposalId).toBe('prop-abc');
      expect(signed.result.score).toBe(0.10);
      expect(signed.result.sharpe).toBe(2.0);
    });

    it('sets submittedAt timestamp', async () => {
      const before = Date.now();
      
      const result = {
        jobId: 'job-time',
        proposalId: 'prop-time',
        score: 0,
        hash: 'hash',
      };

      const signed = await signResult(mockWallet, result);
      const after = Date.now();

      expect(signed.submittedAt).toBeGreaterThanOrEqual(before);
      expect(signed.submittedAt).toBeLessThanOrEqual(after);
    });
  });

  describe('Wallet interface', () => {
    it('wallet has required methods', () => {
      expect(typeof mockWallet.sign).toBe('function');
      expect(typeof mockWallet.getBalance).toBe('function');
      expect(typeof mockWallet.publicKey).toBe('string');
    });

    it('getBalance returns number', async () => {
      const balance = await mockWallet.getBalance();
      expect(typeof balance).toBe('number');
      expect(balance).toBeGreaterThanOrEqual(0);
    });
  });
});

