import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // 'standalone' is required for the Docker/Azure deployment but is
  // incompatible with Vercel's own build output tracing.
  output: process.env.VERCEL ? undefined : 'standalone',
  // Next.js 16.5 auto-generates AGENTS.md; this project uses CLAUDE.md instead.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
};

export default nextConfig;
