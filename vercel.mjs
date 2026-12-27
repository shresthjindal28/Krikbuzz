const workerEnabled = process.env.KRIKBUZZ_ENABLE_DAEMON === '1'

export const config = {
  framework: null,
  outputDirectory: 'public',
  fluid: true,
  regions: ['iad1'],
  rewrites: [
    { source: '/ws', destination: '/api/entry' },
    { source: '/api/:path*', destination: '/api/entry?__krikbuzz_route=:path*' },
  ],
  headers: [{
    source: '/:path*',
    headers: [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'Content-Security-Policy', value: "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" },
    ],
  }],
  ...(workerEnabled && {
    daemons: {
      simulator: {
        root: '.',
        entrypoint: 'Dockerfile.krikbuzz',
        instances: { iad1: 1 },
        command: ['node', 'worker.mjs'],
      },
    },
  }),
}
