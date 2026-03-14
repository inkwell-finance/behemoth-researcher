/**
 * Build and validate research proposals.
 */

import { ResearchProposal, SlotSchema, SlotModification } from '@inkwell-finance/protocol';
import { signMessage } from '../wallet/solana';

export interface ProposalBuilderConfig {
  slotSchema: SlotSchema;
}

export class ProposalBuilder {
  private modifications: SlotModification[] = [];
  private hypothesis: string = '';
  private methodology: string = '';

  constructor(private config: ProposalBuilderConfig) {}

  /**
   * Add a slot modification.
   */
  addModification(slotId: string, value: number | string): this {
    // Validate slot exists
    const slot = this.config.slotSchema.slots.find(s => s.slotId === slotId);
    if (!slot) {
      throw new Error(`Unknown slot: ${slotId}`);
    }

    // Validate value type
    if (slot.valueType === 'float' || slot.valueType === 'int') {
      if (typeof value !== 'number') {
        throw new Error(`Slot ${slotId} requires numeric value`);
      }
      if (value < slot.range.min || value > slot.range.max) {
        throw new Error(`Value ${value} outside range [${slot.range.min}, ${slot.range.max}]`);
      }
    }

    if (slot.valueType === 'enum') {
      if (!slot.range.enumValues?.includes(String(value))) {
        throw new Error(`Value must be one of: ${slot.range.enumValues?.join(', ')}`);
      }
    }

    // Check for duplicates
    if (this.modifications.some(m => m.slotId === slotId)) {
      throw new Error(`Duplicate modification for slot: ${slotId}`);
    }

    this.modifications.push({ slotId, proposedValue: value });
    return this;
  }

  /**
   * Set the hypothesis.
   */
  setHypothesis(hypothesis: string): this {
    if (hypothesis.length < 20) {
      throw new Error('Hypothesis must be at least 20 characters');
    }
    if (hypothesis.length > 500) {
      throw new Error('Hypothesis must be at most 500 characters');
    }
    this.hypothesis = hypothesis;
    return this;
  }

  /**
   * Set the methodology.
   */
  setMethodology(methodology: string): this {
    this.methodology = methodology;
    return this;
  }

  /**
   * Validate the proposal before building.
   */
  validate(): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (this.modifications.length === 0) {
      errors.push('At least one modification required');
    }

    if (!this.hypothesis) {
      errors.push('Hypothesis required');
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Build and sign the proposal.
   */
  async build(researcherPubkey: string, signFn: (msg: Uint8Array) => Promise<Uint8Array>): Promise<ResearchProposal> {
    const validation = this.validate();
    if (!validation.valid) {
      throw new Error(`Invalid proposal: ${validation.errors.join(', ')}`);
    }

    const proposalId = `prop-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const timestamp = Date.now();

    const proposal: ResearchProposal = {
      proposalId,
      researcher: researcherPubkey,
      timestamp,
      modifications: this.modifications,
      hypothesis: this.hypothesis,
      methodology: this.methodology,
    };

    // Sign the proposal
    const message = JSON.stringify({
      proposalId,
      researcher: researcherPubkey,
      timestamp,
      modifications: this.modifications,
    });
    const signature = await signFn(new TextEncoder().encode(message));
    proposal.signature = Buffer.from(signature).toString('base64');

    return proposal;
  }

  /**
   * Reset the builder.
   */
  reset(): void {
    this.modifications = [];
    this.hypothesis = '';
    this.methodology = '';
  }
}

/**
 * Create a proposal builder with the current schema.
 */
export async function createProposalBuilder(): Promise<ProposalBuilder> {
  // Fetch schema from coordinator or use cached
  const schema: SlotSchema = {
    version: '1.0.0',
    lastUpdated: Date.now(),
    slots: [], // Would be fetched
  };
  
  return new ProposalBuilder({ slotSchema: schema });
}

