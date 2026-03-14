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
import { P2P_TOPICS } from '@inkwell-finance/protocol';

export interface P2PNodeConfig {
  listenAddresses: string[];
  bootstrapPeers: string[];
  privateKey?: string;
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
 * Create and configure a P2P node using libp2p.
 */
export async function createP2PNode(config: P2PNodeConfig): Promise<P2PNode> {
  const subscriptions = new Map<string, MessageHandler[]>();

  // Create libp2p node with full stack
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const node: any = await createLibp2p({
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
        const data = JSON.parse(new TextDecoder().decode(evt.detail.data));
        const fromPeer = evt.detail.from?.toString() ?? 'unknown';
        for (const handler of handlers) {
          handler(data, fromPeer);
        }
      } catch (e) {
        console.error('Failed to parse pubsub message:', e);
      }
    }
  });

  const peerId = node.peerId.toString();

  return {
    peerId,

    async start(): Promise<void> {
      console.log(`[P2P] Starting node with peer ID: ${peerId}`);
      console.log(`[P2P] Listen addresses:`, config.listenAddresses);

      await node.start();

      // Log actual listening addresses
      const addrs = node.getMultiaddrs();
      console.log(`[P2P] Listening on:`, addrs.map((a: { toString(): string }) => a.toString()));

      // Connect to bootstrap peers
      if (config.bootstrapPeers.length > 0) {
        console.log(`[P2P] Connecting to bootstrap peers:`, config.bootstrapPeers);
        for (const peerAddr of config.bootstrapPeers) {
          try {
            const ma = multiaddr(peerAddr);
            await node.dial(ma);
            console.log(`[P2P] Connected to bootstrap peer: ${peerAddr}`);
          } catch (e) {
            console.warn(`[P2P] Failed to connect to bootstrap peer ${peerAddr}:`, e);
          }
        }
      }

      // Subscribe to default topics
      console.log(`[P2P] Subscribing to default topics...`);
      for (const topic of Object.values(P2P_TOPICS)) {
        pubsub.subscribe(topic);
        console.log(`[P2P] Subscribed to: ${topic}`);
      }
    },

    async stop(): Promise<void> {
      console.log(`[P2P] Stopping node...`);
      await node.stop();
      console.log(`[P2P] Node stopped`);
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
      // Note: We keep pubsub subscription for protocol reasons
    },

    async publish(topic: string, message: unknown): Promise<void> {
      const data = new TextEncoder().encode(JSON.stringify(message));
      await pubsub.publish(topic, data);
      console.log(`[P2P] Published to ${topic}`);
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

