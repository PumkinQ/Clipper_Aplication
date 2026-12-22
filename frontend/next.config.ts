import path from "node:path";
import type { NextConfig } from "next";

const BACKEND_URL = process.env.BACKEND_URL || "http://127.0.0.1:8000";
// Electron builds the frontend as a standalone Node server, while the browser
// workflow keeps using `next start`.
const STANDALONE = process.env.CLIPPER_STANDALONE === "1";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: STANDALONE ? "standalone" : undefined,
  // Pin the workspace root to the frontend folder (a stray lockfile lives above it).
  outputFileTracingRoot: path.join(__dirname),
  eslint: {
    ignoreDuringBuilds: true,
  },
  experimental: {
    // Next's rewrite proxy defaults to a 30s timeout. yt-dlp metadata lookups
    // for long livestream VODs frequently need longer; the backend enforces its
    // own timeout and returns a JSON error well before this limit.
    proxyTimeout: 180_000,
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${BACKEND_URL}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
