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
} from '@inkwell-finance/protocol';

// ============================================================================
// Server Entrypoint - Only runs when executed directly (not imported)
// ============================================================================

import { createP2PNode, P2PNode } from './node/p2p';
import { P2P_TOPICS, BacktestJob } from '@inkwell-finance/protocol';
import { JobHandler } from './compute/job-handler';
import { loadWallet, type Wallet } from './wallet/solana';

// Check if running as main module (Node.js doesn't have import.meta.main)
const isMainModule = process.argv[1]?.endsWith('index.js') || process.argv[1]?.endsWith('index.ts');

if (isMainModule) {
  const httpPort = parseInt(process.env.HTTP_PORT || '8082', 10);
  const coordinatorUrl = process.env.COORDINATOR_HTTP_URL || 'http://localhost:8081';
  const p2pEnabled = process.env.P2P_ENABLED !== 'false';
  const coordinatorMultiaddr = process.env.COORDINATOR_MULTIADDR || '/dns4/coordinator/tcp/4001';
  const libp2pAddresses = process.env.LIBP2P_LISTEN_ADDRESSES || '/ip4/0.0.0.0/tcp/4002';

  console.log(`[Researcher] Starting behemoth-researcher...`);
  console.log(`[Researcher] HTTP port: ${httpPort}`);
  console.log(`[Researcher] Coordinator URL: ${coordinatorUrl}`);
  console.log(`[Researcher] P2P enabled: ${p2pEnabled}`);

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
      const response = await fetch(`${coordinatorUrl}/api/p2p/status`);
      if (!response.ok) {
        console.warn(`[Researcher] Failed to fetch coordinator P2P status: ${response.status}`);
        return null;
      }
      const data = await response.json() as { peerId?: string };
      if (data.peerId) {
        // Append the peer ID to the multiaddr
        return `${coordinatorMultiaddr}/p2p/${data.peerId}`;
      }
      console.warn(`[Researcher] Coordinator P2P status has no peerId`);
      return null;
    } catch (e) {
      console.warn(`[Researcher] Failed to fetch coordinator P2P status:`, e);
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
          console.log(`[Researcher] Coordinator multiaddr with peer ID: ${fullMultiaddr}`);
        } else {
          console.warn(`[Researcher] Could not get coordinator peer ID, P2P will start without bootstrap`);
        }

        p2pNode = await createP2PNode({
          listenAddresses: libp2pAddresses.split(','),
          bootstrapPeers,
        });
        await p2pNode.start();
        console.log(`[Researcher] P2P node started with peer ID: ${p2pNode.peerId}`);

        // Initialize wallet for signing results
        wallet = await loadWallet({
          rpcEndpoint: process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com',
        });
        console.log(`[Researcher] Wallet loaded: ${wallet.publicKey}`);

        // Initialize job handler
        jobHandler = new JobHandler(
          {
            maxConcurrentJobs: parseInt(process.env.MAX_CONCURRENT_JOBS || '3', 10),
            sandboxConfig: {
              maxMemoryMb: 512,
              maxCpuMs: 60000,
              timeoutMs: 300000,
              tempDir: process.env.SANDBOX_TEMP_DIR || '/tmp/behemoth-sandbox',
            },
          },
          p2pNode,
          wallet,
        );
        console.log(`[Researcher] Job handler initialized`);

        // Subscribe to job assignments
        p2pNode.subscribe(P2P_TOPICS.JOBS, async (msg, peerId) => {
          console.log(`[Researcher] Received message on JOBS topic from ${peerId}`);
          try {
            const message = msg as { type: string; job?: BacktestJob; assignments?: unknown[] };

            if (message.type === 'backtest_job' && message.job) {
              console.log(`[Researcher] Received backtest job ${message.job.jobId}`);
              if (jobHandler && jobHandler.canAcceptJob()) {
                await jobHandler.handleJob(message.job);
              } else {
                console.log(`[Researcher] Cannot accept job - at capacity or handler not ready`);
              }
            } else if (message.type === 'job_assignments') {
              console.log(`[Researcher] Received job assignments: ${JSON.stringify(message.assignments)}`);
              // Job assignments are informational - the actual job details come separately
            }
          } catch (e) {
            console.error(`[Researcher] Error handling job message:`, e);
          }
        });
        console.log(`[Researcher] Subscribed to ${P2P_TOPICS.JOBS} topic`);

        // Subscribe to announcements
        p2pNode.subscribe(P2P_TOPICS.ANNOUNCEMENTS, (msg, peerId) => {
          console.log(`[Researcher] Received announcement from ${peerId}:`, msg);
        });
        console.log(`[Researcher] Subscribed to ${P2P_TOPICS.ANNOUNCEMENTS} topic`);

      } catch (e) {
        console.warn(`[Researcher] P2P failed to start (non-fatal):`, e);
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
    console.log(`[Researcher] HTTP server listening on port ${httpPort}`);
    console.log(`[Researcher] Ready to accept connections`);
  });
}

