# Multi-stage build for Behemoth Researcher CLI (public)
# Build context should be repos/ directory
# Using Node.js 22 for runtime due to libp2p requirements:
#   - Bun lacks full X25519/TLS crypto support
#   - libp2p deps (it-queue) require Promise.withResolvers (Node 22+)
FROM node:22-slim AS builder

WORKDIR /app

# Copy shared protocol package first
COPY behemoth-protocol/ ./behemoth-protocol/

# Copy researcher package
COPY behemoth-researcher/package.json behemoth-researcher/package-lock.json* ./behemoth-researcher/

# Install dependencies from researcher directory
WORKDIR /app/behemoth-researcher
RUN npm install

COPY behemoth-researcher/tsconfig.json ./
COPY behemoth-researcher/src/ ./src/

# Production runner - using Node.js 22 with tsx for TypeScript execution
FROM node:22-slim AS runner

RUN addgroup --system researcher && adduser --system --ingroup researcher researcher

WORKDIR /app

# Install tsx globally for TypeScript execution
RUN npm install -g tsx

# Copy protocol (needed at runtime for types and values like P2P_TOPICS)
COPY --from=builder --chown=researcher:researcher /app/behemoth-protocol ./behemoth-protocol
COPY --from=builder --chown=researcher:researcher /app/behemoth-researcher/node_modules ./node_modules
COPY --from=builder --chown=researcher:researcher /app/behemoth-researcher/src ./src
COPY --from=builder --chown=researcher:researcher /app/behemoth-researcher/package.json ./
COPY --from=builder --chown=researcher:researcher /app/behemoth-researcher/tsconfig.json ./

# Fix local package symlink - npm creates a relative symlink that doesn't work
# after copying files to a different directory structure
RUN rm -f node_modules/@behemoth/protocol && \
    mkdir -p node_modules/@behemoth && \
    ln -s /app/behemoth-protocol node_modules/@behemoth/protocol

USER researcher

# P2P libp2p port
EXPOSE 4001

# CLI entrypoint
ENTRYPOINT ["tsx", "src/index.ts"]
CMD ["--help"]

