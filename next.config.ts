import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingExcludes: {
    '*': [
      './auth_info/**',
      './auth_info/**/*',
      'auth_info/**',
      'auth_info/**/*',
      './auth_info_quarantine/**',
      './auth_info_quarantine/**/*',
      './.next/cache/**',
    ],
  },
  serverExternalPackages: [
    '@whiskeysockets/baileys',
    'pg',
    'jimp',
    'qrcode',
    'ws',
    'bufferutil',
    'utf-8-validate',
    'pino',
  ],
  experimental: {
    serverMinification: false,
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-XSS-Protection',
            value: '1; mode=block',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains; preload',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(self)',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
