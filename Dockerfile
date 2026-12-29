# Multi-stage build for efficient container size
# node:26-alpine multi-arch index pinned by digest, resolved from Docker Hub 2026-10-02 (Node 26.10.0). Re-resolve deliberately when bumping, so the base image never changes unnoticed.
FROM node:26.12.1-alpine@sha256:40cd011b55415bc894e45b02fdd5a5dfde056921b7d23a64c74f80497af48797 AS builder

# Build arguments
ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

# Set working directory
WORKDIR /app

# Copy package files and the vendored @wyre-* tarballs (npm ci resolves them
# from file:vendor/wyre/, so no registry or token is involved)
COPY package*.json .npmrc ./
COPY vendor ./vendor

# Install dependencies
RUN npm ci --ignore-scripts && \
    npm audit signatures --@wyre-ai:registry=https://registry.npmjs.org/

# Copy source code
COPY . .

# Build the application
RUN npm run build

# Prune dev dependencies in builder stage
RUN npm prune --omit=dev

# Production stage
FROM node:26.12.1-alpine@sha256:40cd011b55415bc894e45b02fdd5a5dfde056921b7d23a64c74f80497af48797 AS production
# Pick up Alpine security fixes published after the pinned base image was built.
RUN apk -U upgrade --no-cache

# Create a non-root user for security
RUN addgroup -g 1001 -S datto && \
    adduser -S datto -u 1001 -G datto

# Set working directory
WORKDIR /app

# Copy package files and built application from builder stage
COPY package*.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

# Clean npm cache
RUN npm cache clean --force

# Create logs directory
RUN mkdir -p /app/logs && chown -R datto:datto /app

# Switch to non-root user
USER datto

# Expose port for HTTP transport
EXPOSE 8080

# Health check against the actual HTTP endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

# Set environment variables
ENV NODE_ENV=production
ENV MCP_TRANSPORT=http
ENV MCP_HTTP_PORT=8080
ENV MCP_HTTP_HOST=0.0.0.0
# Default to env mode for backward compatibility; set to 'gateway' for hosted deployment
ENV AUTH_MODE=env

# Start the application
CMD ["node", "dist/index.js"]

# Build arguments for runtime
ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

# OCI labels for metadata
LABEL maintainer="engineering@wyre.ai"
LABEL version="${VERSION}"
LABEL description="Datto RMM MCP Server - Model Context Protocol server for Datto RMM"
LABEL org.opencontainers.image.title="datto-rmm-mcp"
LABEL org.opencontainers.image.description="Model Context Protocol server for Datto RMM integration"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.revision="${COMMIT_SHA}"
LABEL org.opencontainers.image.source="https://github.com/WYRE-AI/datto-rmm-mcp"
LABEL org.opencontainers.image.documentation="https://github.com/WYRE-AI/datto-rmm-mcp/blob/main/README.md"
LABEL org.opencontainers.image.url="https://github.com/WYRE-AI/datto-rmm-mcp/pkgs/container/datto-rmm-mcp"
LABEL org.opencontainers.image.vendor="Wyre Technology"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL io.modelcontextprotocol.server.name="io.github.WYRE-AI/datto-rmm-mcp"
