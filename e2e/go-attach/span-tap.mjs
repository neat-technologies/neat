// A pass-through OTLP/HTTP tap: forwards every trace export to the daemon unchanged and
// writes one line per span to stdout (service, kind, name, status, parent, and the
// attributes NEAT reads), so the run can show what the eBPF instrumenter actually sent.
// The protobuf schema is the one the installed @neat.is/core ships.
//
//   node span-tap.mjs <core-package-dir> <listen-port> <daemon-otlp-base-url>
import { createRequire } from 'node:module'
import http from 'node:http'
import path from 'node:path'

const [coreDir, port, upstream] = process.argv.slice(2)
const require = createRequire(path.join(coreDir, 'package.json'))
const protobuf = require('protobufjs')
const root = new protobuf.Root()
root.resolvePath = (_o, t) => path.resolve(coreDir, 'proto', t)
root.loadSync('opentelemetry/proto/collector/trace/v1/trace_service.proto', { keepCase: true })
const Req = root.lookupType('opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest')
const KIND = ['UNSPECIFIED', 'INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER']
const hex = (b) => (b && b.length ? Buffer.from(b).toString('hex') : '-')
const val = (v) => (v && v.value ? String(v[v.value]) : '')

http
  .createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      try {
        const msg = Req.toObject(Req.decode(body), { longs: String, bytes: Array, oneofs: true })
        for (const rs of msg.resource_spans ?? []) {
          const svc = (rs.resource?.attributes ?? []).find((a) => a.key === 'service.name')
          for (const ss of rs.scope_spans ?? []) {
            for (const s of ss.spans ?? []) {
              const attrs = (s.attributes ?? []).map((a) => `${a.key}=${val(a.value)}`).join(' ')
              console.log(
                `SPAN ${val(svc?.value)} ${KIND[s.kind] ?? s.kind} "${s.name}" status=${s.status?.code ?? 0} trace=${hex(s.trace_id).slice(0, 8)} span=${hex(s.span_id).slice(0, 8)} parent=${hex(s.parent_span_id).slice(0, 8)} ${attrs}`,
              )
            }
          }
        }
      } catch (e) {
        console.log(`TAP could not decode a ${body.length} byte body: ${e.message}`)
      }
      const up = http.request(new URL(req.url, upstream), { method: 'POST', headers: { ...req.headers, host: new URL(upstream).host } }, (ur) => {
        const out = []
        ur.on('data', (c) => out.push(c))
        ur.on('end', () => {
          res.writeHead(ur.statusCode ?? 502, ur.headers)
          res.end(Buffer.concat(out))
        })
      })
      up.on('error', () => {
        res.writeHead(502)
        res.end()
      })
      up.end(body)
    })
  })
  .listen(Number(port), '127.0.0.1')
