'use strict'
// The Next.js entry in a plain process (neat#2687): registerNeat, then an outgoing call. Prints what loaded.
const path = require('node:path')
process.env.NEXT_RUNTIME = 'nodejs'
require(path.join(__dirname, '..', '..', 'next.cjs')).registerNeat({ serviceName: 'lean-app' })
const http = require('node:http')
const loaded = Object.keys(require.cache)
http.get(process.env.FIXTURE_TARGET, (res) => {
  res.resume()
  res.on('end', () => {
    process.stdout.write(
      JSON.stringify({
        sdkNode: loaded.some((f) => f.includes('/@opentelemetry/sdk-node/')),
        autoInstrumentations: loaded.some((f) => f.includes('/@opentelemetry/auto-instrumentations-node/')),
        lean: loaded.some((f) => f.endsWith('/dist/lean.cjs')),
        modules: loaded.length,
      }) + '\n',
    )
  })
})
