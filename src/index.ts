/**
 * behemoth-researcher - Researcher CLI and Compute Node
 *
 * This is the open-source package for:
 * - Researchers to submit proposals and track results
 * - Compute nodes to run backtest jobs
 * - Both roles to participate in the P2P network
 */

// Export proposal building
export { ProposalBuilder, createProposalBuilder } from './researcher/proposal-builder';

// Export compute sandbox
export {
  runInSandbox,
  cleanupSandbox,
  verifySandboxIsolation,
  type SandboxConfig,
  type SandboxResult,
} from './compute/sandbox';

// Export job handler
export {
  JobHandler,
  type JobHandlerConfig,
} from './compute/job-handler';

// Export P2P node
export {
  createP2PNode,
  setupResearcherSubscriptions,
  type P2PNode,
  type P2PNodeConfig,
  type MessageHandler,
  type PeerInfo,
} from './node/p2p';

// Export wallet utilities
export {
  loadWallet,
  signMessage,
  verifySignature,
  stakeAsResearcher,
  stakeAsCompute,
  claimRewards,
  type Wallet,
  type WalletConfig,
} from './wallet/solana';

// Re-export types from protocol
export type {
  ResearchProposal,
  SlotSchema,
  SlotDefinition,
  SlotModification,
  BacktestJob,
  BacktestResult,
  ValidationResult,
  ProposalResult,
} from '@inkwell-finance/behemoth-protocol';

// ============================================================================
// Server Entrypoint - Only runs when executed directly (not imported)
// ============================================================================

import { createP2PNode, P2PNode } from './node/p2p';
import { P2P_TOPICS, BacktestJob } from '@inkwell-finance/behemoth-protocol';
import { JobHandler } from './compute/job-handler';
import { loadWallet, type Wallet } from './wallet/solana';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import logger from './shared/logger.js';

// Check if running as main module (Node.js doesn't have import.meta.main)
const isMainModule = process.argv[1]?.endsWith('index.js') || process.argv[1]?.endsWith('index.ts');

if (isMainModule) {
  const httpPort = parseInt(process.env.HTTP_PORT || '8082', 10);
  const coordinatorUrl = process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081';
  const p2pEnabled = process.env.P2P_ENABLED !== 'false';
  const coordinatorMultiaddr = process.env.COORDINATOR_MULTIADDR || '/dns4/coordinator/tcp/4001';
  const libp2pAddresses = process.env.LIBP2P_LISTEN_ADDRESSES || '/ip4/0.0.0.0/tcp/4002';

  logger.info({ httpPort, coordinatorUrl, p2pEnabled }, 'Starting behemoth-researcher');

  // P2P node (may be null if disabled or failed to init)
  let p2pNode: P2PNode | null = null;
  let jobHandler: JobHandler | null = null;
  let wallet: Wallet | null = null;

  /**
   * Fetch the coordinator's peer ID via HTTP.
   * Returns the full multiaddr with peer ID appended.
   */
  async function getCoordinatorMultiaddrWithPeerId(): Promise<string | null> {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5_000);
      try {
        const response = await fetch(`${coordinatorUrl}/api/p2p/status`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          logger.warn({ status: response.status }, 'Failed to fetch coordinator P2P status');
          return null;
        }
        const data = await response.json() as { peerId?: string };
        if (data.peerId) {
          // Append the peer ID to the multiaddr
          return `${coordinatorMultiaddr}/p2p/${data.peerId}`;
        }
        logger.warn('Coordinator P2P status has no peerId');
        return null;
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (e) {
      logger.warn({ err: e }, 'Failed to fetch coordinator P2P status');
      return null;
    }
  }

  // Start P2P if enabled
  if (p2pEnabled) {
    (async () => {
      try {
        // Fetch coordinator's peer ID for proper bootstrap
        const fullMultiaddr = await getCoordinatorMultiaddrWithPeerId();
        const bootstrapPeers = fullMultiaddr ? [fullMultiaddr] : [];

        if (fullMultiaddr) {
          logger.info({ fullMultiaddr }, 'Coordinator multiaddr with peer ID');
        } else {
          logger.warn('Could not get coordinator peer ID, P2P will start without bootstrap');
        }

        // Initialize wallet before P2P so it can be used for message signing
        wallet = await loadWallet({
          rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
        });
        logger.info({ publicKey: wallet.publicKey }, 'Wallet loaded');

        p2pNode = await createP2PNode({
          listenAddresses: libp2pAddresses.split(','),
          bootstrapPeers,
          wallet,
        });
        await p2pNode.start();
        logger.info({ peerId: p2pNode.peerId }, 'P2P node started');

        // Initialize job handler
        // Use randomUUID for temp directory to prevent symlink attacks
        const sandboxTempDir = process.env.SANDBOX_TEMP_DIR || join('/tmp', `behemoth-sandbox-${randomUUID()}`);
        jobHandler = new JobHandler(
          {
            maxConcurrentJobs: parseInt(process.env.MAX_CONCURRENT_JOBS || '3', 10),
            sandboxConfig: {
              maxMemoryMb: 512,
              maxCpuMs: 60000,
              timeoutMs: 300000,
              tempDir: sandboxTempDir,
            },
          },
          p2pNode,
          wallet,
        );
        logger.info('Job handler initialized');

        // Subscribe to job assignments
        p2pNode.subscribe(P2P_TOPICS.JOBS, async (msg, peerId) => {
          logger.info({ peerId }, 'Received message on JOBS topic');
          try {
            const message = msg as { type: string; job?: BacktestJob; assignments?: unknown[]; traceId?: string };

            if (message.type === 'backtest_job' && message.job) {
              const traceId = message.traceId ?? randomUUID();
              logger.info({ jobId: message.job.jobId, traceId }, 'Received backtest job');
              if (jobHandler && jobHandler.canAcceptJob()) {
                await jobHandler.handleJob(message.job, traceId);
              } else {
                logger.info('Cannot accept job - at capacity or handler not ready');
              }
            } else if (message.type === 'job_assignments') {
              logger.info({ assignments: message.assignments }, 'Received job assignments');
              // Job assignments are informational - the actual job details come separately
            }
          } catch (e) {
            logger.error({ err: e }, 'Error handling job message');
          }
        });
        logger.info({ topic: P2P_TOPICS.JOBS }, 'Subscribed to topic');

        // Subscribe to announcements
        p2pNode.subscribe(P2P_TOPICS.ANNOUNCEMENTS, (msg, peerId) => {
          logger.info({ peerId, msg }, 'Received announcement');
        });
        logger.info({ topic: P2P_TOPICS.ANNOUNCEMENTS }, 'Subscribed to topic');

      } catch (e) {
        logger.warn({ err: e }, 'P2P failed to start (non-fatal)');
      }
    })();
  }

  // Start HTTP server for health checks using Node.js http module
  const http = await import('http');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://localhost:${httpPort}`);

    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === '/health') {
      return json({ status: 'healthy', service: 'researcher' });
    }

    if (url.pathname === '/status') {
      return json({
        service: 'behemoth-researcher',
        version: '1.0.0',
        uptime: process.uptime(),
        coordinatorUrl,
        p2pEnabled,
        p2pPeerId: p2pNode?.peerId ?? null,
      });
    }

    // P2P node status
    if (url.pathname === '/api/p2p/status') {
      const peers = p2pNode?.getPeers() ?? [];
      return json({
        p2pEnabled,
        peerId: p2pNode?.peerId ?? null,
        coordinatorMultiaddr,
        listenAddresses: p2pNode?.getMultiaddrs() ?? libp2pAddresses.split(','),
        connectedPeers: peers.length,
        peers: peers.map(p => p.peerId),
        connectedToCoordinator: peers.length > 0,
        topics: Object.values(P2P_TOPICS),
      });
    }

    // Job handler status
    if (url.pathname === '/api/jobs/status') {
      const status = jobHandler?.getStatus() ?? {
        currentJobs: 0,
        completedJobs: 0,
        maxJobs: 0,
      };
      return json({
        jobHandlerReady: jobHandler !== null,
        ...status,
      });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  });

  server.listen(httpPort, () => {
    logger.info({ httpPort }, 'HTTP server listening, ready to accept connections');
  });

  // ============================================================================
  // Graceful Shutdown
  // ============================================================================
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Received signal, shutting down gracefully');

    // Step 1: Kill active Deno sandbox child processes and wait for in-flight jobs
    if (jobHandler) {
      await jobHandler.shutdown();
    }

    // Step 2: Stop P2P node
    if (p2pNode) {
      try {
        await p2pNode.stop();
        logger.info('P2P node stopped');
      } catch (err) {
        logger.error({ err }, 'Error stopping P2P node');
      }
    }

    // Step 3: Close HTTP server
    await new Promise<void>((resolve) => {
      server.close((err) => {
        if (err) {
          logger.error({ err }, 'Error closing HTTP server');
        } else {
          logger.info('HTTP server closed');
        }
        resolve();
      });
    });

    logger.info('Shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

