/**
 * Build and validate research proposals.
 */

import { ResearchProposal, SlotSchema, SlotModification } from '@inkwell-finance/behemoth-protocol';
import { z } from 'zod';
import { canonicalJson } from '../shared/canonical-json.js';

/**
 * Produce the canonical JSON string for a proposal's signable fields.
 *
 * Only the fields that identify the proposal's content are included; optional
 * metadata like `traceId`, `hypothesis`, `methodology`, and `signature` itself
 * are intentionally excluded so they cannot be tampered with after signing and
 * so that fields added in future versions don't silently invalidate existing
 * signatures.
 *
 * Keys are sorted alphabetically so the output is deterministic regardless of
 * insertion order.
 */
export function canonicalizeProposalPayload(fields: {
  modifications: SlotModification[];
  nonce: string;
  proposalId: string;
  researcher: string;
  timestamp: number;
}): string {
  // Sort modification entries by slotId for determinism.
  const sortedMods = [...fields.modifications].sort((a, b) =>
    a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0
  );

  // Build a plain object with keys in sorted order.
  const payload = {
    modifications: sortedMods,
    nonce: fields.nonce,
    proposalId: fields.proposalId,
    researcher: fields.researcher,
    timestamp: fields.timestamp,
  };

  return canonicalJson(payload);
}

export interface ProposalBuilderConfig {
  slotSchema: SlotSchema;
  coordinatorUrl?: string;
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
   *
   * The canonical signed payload is a JSON object with keys in sorted order,
   * covering: `proposalId`, `researcher`, `timestamp`, `modifications`, and
   * `nonce`.  This same canonicalization is reproduced verbatim by the
   * coordinator's signature verifier.
   */
  async build(researcherPubkey: string, signFn: (msg: Uint8Array) => Promise<Uint8Array>): Promise<ResearchProposal> {
    const validation = this.validate();
    if (!validation.valid) {
      throw new Error(`Invalid proposal: ${validation.errors.join(', ')}`);
    }

    const proposalId = `prop-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
    const timestamp = Date.now();
    const nonce = crypto.randomUUID();

    // Canonical payload — sorted keys, no `signature` or `traceId` fields.
    const canonical = canonicalizeProposalPayload({
      modifications: this.modifications,
      nonce,
      proposalId,
      researcher: researcherPubkey,
      timestamp,
    });

    const signatureBytes = await signFn(new TextEncoder().encode(canonical));

    const proposal: ResearchProposal = {
      proposalId,
      researcher: researcherPubkey,
      timestamp,
      modifications: this.modifications,
      hypothesis: this.hypothesis,
      methodology: this.methodology,
      nonce,
      signature: Buffer.from(signatureBytes).toString('base64'),
    };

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

// ---------------------------------------------------------------------------
// Schema fetching and caching
// ---------------------------------------------------------------------------

/**
 * Zod schema for validating the SlotSchema response from coordinator.
 */
const SlotRangeSchema = z.object({
  min: z.number(),
  max: z.number(),
  step: z.number().optional(),
  enumValues: z.array(z.string()).optional(),
});

const SlotDefinitionSchema = z.object({
  slotId: z.string(),
  description: z.string(),
  valueType: z.enum(['float', 'int', 'enum', 'boolean']),
  range: SlotRangeSchema,
  category: z.enum(['allocation', 'threshold', 'sizing', 'timing', 'risk', 'regime', 'execution']),
  currentValue: z.null(),
});

const FetchedSlotSchemaSchema = z.object({
  version: z.string(),
  lastUpdated: z.number(),
  slots: z.array(SlotDefinitionSchema),
});

/**
 * In-memory cache for slot schema with TTL.
 */
interface SchemaCache {
  schema: SlotSchema;
  timestamp: number;
  ttlMs: number;
}

let schemaCache: SchemaCache | null = null;

/**
 * Check if cached schema is still valid.
 */
function isCacheValid(): boolean {
  if (!schemaCache) return false;
  const age = Date.now() - schemaCache.timestamp;
  return age < schemaCache.ttlMs;
}

/**
 * Retry a function with exponential backoff.
 */
async function withRetry<T>(fn: () => Promise<T>, maxAttempts = 3, baseDelayMs = 200): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try { return await fn(); }
    catch (err) {
      if (attempt === maxAttempts) throw err;
      await new Promise(r => setTimeout(r, baseDelayMs * Math.pow(2, attempt - 1)));
    }
  }
  throw new Error('unreachable');
}

/**
 * Fetch slot schema from coordinator.
 * Validates response with zod and caches for 5 minutes.
 * Throws clear error if coordinator unreachable.
 * Retries up to 3 times with exponential backoff.
 */
async function fetchSlotSchema(coordinatorUrl: string): Promise<SlotSchema> {
  // Check cache first
  if (isCacheValid() && schemaCache) {
    return schemaCache.schema;
  }

  return withRetry(async () => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000); // 5 second timeout

    try {
      const response = await fetch(`${coordinatorUrl}/api/slots`, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          'Accept': 'application/json',
        },
      });

      if (!response.ok) {
        throw new Error(`Coordinator returned ${response.status}: ${response.statusText}`);
      }

      const data = await response.json();

      // Validate response against SlotSchema type
      const validated = FetchedSlotSchemaSchema.parse(data);

      // Cache the schema for 5 minutes
      schemaCache = {
        schema: validated,
        timestamp: Date.now(),
        ttlMs: 5 * 60 * 1000, // 5 minutes
      };

      return validated;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('abort')) {
        throw new Error(`Coordinator unavailable: fetch timeout (5s). URL: ${coordinatorUrl}`);
      }
      throw new Error(`Failed to fetch schema from coordinator (${coordinatorUrl}): ${message}`);
    } finally {
      clearTimeout(timeoutId);
    }
  });
}

/**
 * Create a proposal builder with the current schema.
 *
 * Fetches schema from coordinator via HTTP unless one is provided in config.
 * Reads COORDINATOR_HTTP_URL env var if coordinatorUrl not specified.
 */
export async function createProposalBuilder(config?: {
  coordinatorUrl?: string;
}): Promise<ProposalBuilder> {
  const coordinatorUrl = config?.coordinatorUrl ?? process.env.COORDINATOR_HTTP_URL ?? 'http://localhost:8081';

  let schema: SlotSchema;
  try {
    schema = await fetchSlotSchema(coordinatorUrl);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to create proposal builder: ${message}`);
  }

  return new ProposalBuilder({ slotSchema: schema, coordinatorUrl });
}

