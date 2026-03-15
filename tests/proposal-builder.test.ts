/**
 * Tests for ProposalBuilder
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ProposalBuilder, ProposalBuilderConfig } from '../src/researcher/proposal-builder';
import { SlotSchema } from '@inkwell-finance/behemoth-protocol';

describe('ProposalBuilder', () => {
  let builder: ProposalBuilder;

  const testSchema: SlotSchema = {
    version: '1.0.0',
    lastUpdated: Date.now(),
    slots: [
      {
        slotId: 'allocation_momentum',
        description: 'Momentum allocation weight',
        valueType: 'float',
        range: { min: 0, max: 1, step: 0.05 },
        category: 'allocation',
        currentValue: null,
      },
      {
        slotId: 'allocation_reversion',
        description: 'Mean reversion allocation weight',
        valueType: 'float',
        range: { min: 0, max: 1, step: 0.05 },
        category: 'allocation',
        currentValue: null,
      },
      {
        slotId: 'risk_multiplier',
        description: 'Risk multiplier',
        valueType: 'int',
        range: { min: 1, max: 10 },
        category: 'risk',
        currentValue: null,
      },
      {
        slotId: 'regime_type',
        description: 'Regime detection type',
        valueType: 'enum',
        range: { min: 0, max: 0, enumValues: ['low_vol', 'high_vol', 'trending'] },
        category: 'regime',
        currentValue: null,
      },
    ],
  };

  const config: ProposalBuilderConfig = {
    slotSchema: testSchema,
  };

  beforeEach(() => {
    builder = new ProposalBuilder(config);
  });

  describe('addModification', () => {
    it('adds valid float modification', () => {
      builder.addModification('allocation_momentum', 0.35);
      const validation = builder.validate();
      // Still invalid - needs hypothesis
      expect(validation.errors).not.toContain('At least one modification required');
    });

    it('chains multiple modifications', () => {
      builder
        .addModification('allocation_momentum', 0.35)
        .addModification('allocation_reversion', 0.25);
      
      // Set hypothesis to make it valid
      builder.setHypothesis('Adjusting allocations to improve returns in trending markets.');
      
      const validation = builder.validate();
      expect(validation.valid).toBe(true);
    });

    it('rejects unknown slot', () => {
      expect(() => builder.addModification('unknown_slot', 0.5))
        .toThrow('Unknown slot: unknown_slot');
    });

    it('rejects value below range', () => {
      expect(() => builder.addModification('allocation_momentum', -0.5))
        .toThrow('outside range');
    });

    it('rejects value above range', () => {
      expect(() => builder.addModification('allocation_momentum', 1.5))
        .toThrow('outside range');
    });

    it('rejects non-numeric value for float slot', () => {
      expect(() => builder.addModification('allocation_momentum', 'not_a_number' as any))
        .toThrow('requires numeric value');
    });

    it('rejects duplicate slot modification', () => {
      builder.addModification('allocation_momentum', 0.35);
      expect(() => builder.addModification('allocation_momentum', 0.40))
        .toThrow('Duplicate modification');
    });

    it('accepts valid enum value', () => {
      builder.addModification('regime_type', 'high_vol');
      // Should not throw
    });

    it('rejects invalid enum value', () => {
      expect(() => builder.addModification('regime_type', 'invalid_regime'))
        .toThrow('must be one of');
    });
  });

  describe('setHypothesis', () => {
    it('accepts valid hypothesis', () => {
      builder.setHypothesis('This is a valid hypothesis that is at least 20 characters.');
      // Should not throw
    });

    it('rejects hypothesis too short', () => {
      expect(() => builder.setHypothesis('Too short'))
        .toThrow('at least 20 characters');
    });

    it('rejects hypothesis too long', () => {
      const longHypothesis = 'x'.repeat(501);
      expect(() => builder.setHypothesis(longHypothesis))
        .toThrow('at most 500 characters');
    });
  });

  describe('validate', () => {
    it('fails with no modifications', () => {
      builder.setHypothesis('Valid hypothesis that is long enough for the test.');
      const result = builder.validate();
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('At least one modification required');
    });

    it('fails with no hypothesis', () => {
      builder.addModification('allocation_momentum', 0.35);
      const result = builder.validate();
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Hypothesis required');
    });

    it('passes with modification and hypothesis', () => {
      builder
        .addModification('allocation_momentum', 0.35)
        .setHypothesis('Valid hypothesis that is long enough for the test.');
      const result = builder.validate();
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('build', () => {
    const mockSignFn = async (msg: Uint8Array): Promise<Uint8Array> => {
      return new Uint8Array([1, 2, 3, 4]);
    };

    it('builds valid proposal with signature', async () => {
      builder
        .addModification('allocation_momentum', 0.35)
        .setHypothesis('Valid hypothesis that is long enough for the test.')
        .setMethodology('Using historical backtesting data.');

      const proposal = await builder.build('researcher-pubkey', mockSignFn);

      expect(proposal.proposalId).toMatch(/^prop-\d+-[a-z0-9]+$/);
      expect(proposal.researcher).toBe('researcher-pubkey');
      expect(proposal.modifications).toHaveLength(1);
      expect(proposal.hypothesis).toBe('Valid hypothesis that is long enough for the test.');
      expect(proposal.methodology).toBe('Using historical backtesting data.');
      expect(proposal.signature).toBeTruthy();
    });

    it('throws when proposal is invalid', async () => {
      await expect(builder.build('researcher-pubkey', mockSignFn))
        .rejects.toThrow('Invalid proposal');
    });
  });

  describe('reset', () => {
    it('clears all fields', () => {
      builder
        .addModification('allocation_momentum', 0.35)
        .setHypothesis('Valid hypothesis that is long enough for the test.');

      builder.reset();

      const result = builder.validate();
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('At least one modification required');
      expect(result.errors).toContain('Hypothesis required');
    });
  });
});

