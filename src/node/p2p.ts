/**
 * P2P node implementation using libp2p.
 */

import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@chainsafe/libp2p-noise';
import { yamux } from '@chainsafe/libp2p-yamux';
import { gossipsub } from '@chainsafe/libp2p-gossipsub';
import { kadDHT } from '@libp2p/kad-dht';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { multiaddr } from '@multiformats/multiaddr';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { P2P_TOPICS } from '@inkwell-finance/behemoth-protocol';
import { verifySignature, signMessage } from '../wallet/solana';
import type { Wallet } from '../wallet/solana';
import logger from '../shared/logger.js';
import { canonicalJson } from '../shared/canonical-json.js';

const MAX_MESSAGE_BYTES = 1_048_576; // 1 MB

export interface P2PNodeConfig {
  listenAddresses: string[];
  bootstrapPeers: string[];
  privateKey?: string;
  /**
   * Wallet used to sign outgoing messages and identify this node.
   * When provided, all published messages are wrapped in a signed envelope
   * and incoming messages without a valid signature are rejected.
   */
  wallet?: Wallet;
}

export interface P2PNode {
  peerId: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(topic: string, handler: MessageHandler): void;
  unsubscribe(topic: string): void;
  publish(topic: string, message: unknown): Promise<void>;
  getPeers(): PeerInfo[];
  getMultiaddrs(): string[];
}

export type MessageHandler = (message: unknown, peerId: string) => void;

export interface PeerInfo {
  peerId: string;
  addresses: string[];
  protocols: string[];
}

/**
 * Signed message envelope wrapping any outgoing P2P payload.
 */
interface SignedEnvelope {
  payload: unknown;
  senderPubkey: string;
  signature: string;
}

/**
 * Verify a received signed envelope and extract the inner payload.
 * Returns null if the message should be rejected.
 */
function verifyEnvelope(raw: unknown, fromPeer: string): unknown | null {
  const env = raw as Partial<SignedEnvelope>;
  if (
    typeof env.senderPubkey !== 'string' ||
    typeof env.signature !== 'string' ||
    env.payload === undefined
  ) {
    logger.warn({ fromPeer }, 'Rejected unsigned/malformed message');
    return null;
  }
  const payloadJson = canonicalJson(env.payload);
  if (!verifySignature(env.senderPubkey, payloadJson, env.signature)) {
    logger.warn({ fromPeer, senderPubkey: env.senderPubkey }, 'Rejected message with invalid signature');
    return null;
  }
  return env.payload;
}

/**
 * Create and configure a P2P node using libp2p.
 */
export async function createP2PNode(config: P2PNodeConfig): Promise<P2PNode> {
  const subscriptions = new Map<string, MessageHandler[]>();

  if (!config.wallet) {
    if (process.env.NODE_ENV !== 'development') {
      throw new Error('Wallet required for P2P authentication in non-dev mode');
    }
    logger.warn('INSECURE: no wallet provided — outgoing messages will not be signed and incoming signature verification is disabled (dev mode)');
  }

  // Derive the libp2p Ed25519 identity from the Solana wallet seed so that
  // the peerId is deterministically bound to the on-chain Solana public key.
  let libp2pPrivateKey: Awaited<ReturnType<typeof generateKeyPairFromSeed>> | undefined;
  if (config.wallet) {
    const seed = config.wallet.getSeed();
    libp2pPrivateKey = await generateKeyPairFromSeed('Ed25519', seed);
    logger.info({ solanaPublicKey: config.wallet.publicKey }, 'Derived libp2p identity from Solana wallet seed');
  }

  // Create libp2p node with full stack
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const node: any = await createLibp2p({
    privateKey: libp2pPrivateKey,
    addresses: {
      listen: config.listenAddresses,
    },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: {
      identify: identify(),
      ping: ping(),
      // Cast to any to avoid version mismatch between libp2p and @libp2p/interface
      pubsub: gossipsub({
        allowPublishToZeroTopicPeers: true, // Allow publishing even without peers (for testing)
        emitSelf: false, // Don't receive own messages
        fallbackToFloodsub: true,
      }) as any,
      dht: kadDHT({
        clientMode: false, // Full DHT participation
      }),
    },
  });

  // Get pubsub service
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pubsub: any = node.services.pubsub;

  // Set up message handler for pubsub
  pubsub.addEventListener('message', (evt: { detail: { topic: string; data: Uint8Array; from?: { toString(): string } } }) => {
    const topic = evt.detail.topic;
    const handlers = subscriptions.get(topic);
    if (handlers && handlers.length > 0) {
      try {
        const rawBytes = evt.detail.data;

        // Size limit check
        if (rawBytes.length > MAX_MESSAGE_BYTES) {
          logger.warn({ topic, bytes: rawBytes.length }, 'Rejected oversized pubsub message');
          return;
        }

        const fromPeer = evt.detail.from?.toString() ?? 'unknown';
        const raw = JSON.parse(new TextDecoder().decode(rawBytes));

        // Signature verification (only when wallet is configured)
        let payload: unknown;
        if (config.wallet) {
          payload = verifyEnvelope(raw, fromPeer);
          if (payload === null) return;
        } else {
          payload = raw;
        }

        for (const handler of handlers) {
          handler(payload, fromPeer);
        }
      } catch (e) {
        logger.error({ err: e }, 'Failed to parse pubsub message');
      }
    }
  });

  const peerId = node.peerId.toString();

  return {
    peerId,

    async start(): Promise<void> {
      logger.info({ peerId, listenAddresses: config.listenAddresses }, 'P2P node starting');

      await node.start();

      // Log actual listening addresses
      const addrs = node.getMultiaddrs();
      logger.info({ addrs: addrs.map((a: { toString(): string }) => a.toString()) }, 'P2P listening on addresses');

      // Connect to bootstrap peers with retry logic
      if (config.bootstrapPeers.length > 0) {
        logger.info({ bootstrapPeers: config.bootstrapPeers }, 'Connecting to bootstrap peers');
        for (const peerAddr of config.bootstrapPeers) {
          const maxRetries = 3;
          const backoffs = [500, 1000, 2000]; // exponential backoff in ms
          let lastError: Error | null = null;

          for (let attempt = 0; attempt < maxRetries; attempt++) {
            try {
              const ma = multiaddr(peerAddr);
              await node.dial(ma);
              logger.info({ peerAddr }, 'Connected to bootstrap peer');
              lastError = null;
              break;
            } catch (e) {
              lastError = e as Error;
              logger.warn({ err: e, peerAddr, attempt: attempt + 1, maxRetries }, 'Failed to connect to bootstrap peer');
              if (attempt < maxRetries - 1) {
                await new Promise((resolve) => setTimeout(resolve, backoffs[attempt]));
              }
            }
          }

          if (lastError) {
            logger.warn({ peerAddr }, 'Failed to connect to bootstrap peer after all retries');
          }
        }
      }

      // Subscribe to default topics
      logger.info('Subscribing to default topics');
      for (const topic of Object.values(P2P_TOPICS)) {
        pubsub.subscribe(topic);
        logger.info({ topic }, 'Subscribed to topic');
      }
    },

    async stop(): Promise<void> {
      logger.info('P2P node stopping');
      await node.stop();
      logger.info('P2P node stopped');
    },

    subscribe(topic: string, handler: MessageHandler): void {
      const handlers = subscriptions.get(topic) || [];
      handlers.push(handler);
      subscriptions.set(topic, handlers);

      // Ensure we're subscribed at the pubsub level
      if (!pubsub.getTopics().includes(topic)) {
        pubsub.subscribe(topic);
      }
    },

    unsubscribe(topic: string): void {
      subscriptions.delete(topic);
      pubsub.unsubscribe(topic);
    },

    async publish(topic: string, message: unknown): Promise<void> {
      let wireMessage: unknown;

      if (config.wallet) {
        // Use canonicalJson (sorted keys) so the signature matches what verifyEnvelope
        // reconstructs — both sides must produce byte-for-byte identical JSON.
        const payloadJson = canonicalJson(message);
        const signature = await signMessage(config.wallet, payloadJson);
        const envelope: SignedEnvelope = {
          payload: message,
          senderPubkey: config.wallet.publicKey,
          signature,
        };
        wireMessage = envelope;
      } else {
        wireMessage = message;
      }

      const data = new TextEncoder().encode(JSON.stringify(wireMessage));
      await pubsub.publish(topic, data);
      logger.info({ topic }, 'Published to topic');
    },

    getPeers(): PeerInfo[] {
      const connections = node.getConnections();
      return connections.map((conn: { remotePeer: { toString(): string }; remoteAddr: { toString(): string }; streams: Array<{ protocol?: string }> }) => ({
        peerId: conn.remotePeer.toString(),
        addresses: [conn.remoteAddr.toString()],
        protocols: conn.streams.map(s => s.protocol || 'unknown'),
      }));
    },

    getMultiaddrs(): string[] {
      return node.getMultiaddrs().map((ma: { toString(): string }) => ma.toString());
    },
  };
}

/**
 * Standard topic subscriptions for a researcher node.
 */
export function setupResearcherSubscriptions(
  node: P2PNode,
  handlers: {
    onJobAssigned: (job: unknown) => void;
    onProposalResult: (result: unknown) => void;
    onAnnouncement: (announcement: unknown) => void;
  }
): void {
  node.subscribe(P2P_TOPICS.JOBS, (msg, _peerId) => {
    const data = msg as { type: string; assignment?: unknown };
    if (data.type === 'job_assigned') {
      handlers.onJobAssigned(data.assignment);
    }
  });

  node.subscribe(P2P_TOPICS.RESULTS, (msg, _peerId) => {
    const data = msg as { type: string; result?: unknown };
    if (data.type === 'proposal_result') {
      handlers.onProposalResult(data.result);
    }
  });

  node.subscribe(P2P_TOPICS.ANNOUNCEMENTS, (msg, _peerId) => {
    const data = msg as { type: string; announcement?: unknown };
    if (data.type === 'announcement') {
      handlers.onAnnouncement(data.announcement);
    }
  });
}
