/** Where the browser-facing /api/* proxy forwards to (server-side only; never exposed to the client). */
const apiProxyTarget = (process.env.API_PROXY_TARGET || "http://localhost:4000").replace(/\/+$/, "");

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  typedRoutes: true,
  async rewrites() {
    // Same-origin proxy so session cookies are first-party (SameSite=Lax) and CORS is not involved.
    return [{ source: "/api/:path*", destination: `${apiProxyTarget}/:path*` }];
  }
};

module.exports = nextConfig;
