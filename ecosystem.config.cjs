module.exports = {
  apps: [
    {
      name: 'docflo',
      script: 'node_modules/tsx/dist/cli.mjs',
      args: 'server.ts',
      exec_mode: 'fork',
      instances: 1, // MUST stay 1 in fork mode — Baileys single-owner process
      autorestart: true,
      watch: false,
      kill_timeout: 15000,
      max_memory_restart: '1G',
      log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        PORT: 5008,
      },
    },
  ],
};
