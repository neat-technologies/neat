import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { bearerMatches, previousTokenBuffer, type PreviousToken } from './auth.js'
import * as grpc from '@grpc/grpc-js'
import * as protoLoader from '@grpc/proto-loader'
import { parseOtlpRequest, type ParsedSpan, type SpanHandler } from './otel.js'
import { refusedMessage } from './otlp-limits.js'
import { reshapeGrpcRequest, type GrpcExportRequest } from './otlp-wire.js'

export { reshapeGrpcRequest } from './otlp-wire.js'

// OTLP/gRPC receiver. Sits next to buildOtelReceiver (HTTP/JSON) in otel.ts;
// shares the same parseOtlpRequest decoder so a span looks identical to the
// downstream onSpan handler whether it came in over JSON or protobuf.
//
// Default OFF — opts.enabled (typically NEAT_OTLP_GRPC=true) decides whether
// server.ts wires this up. We keep gRPC behind a flag so existing HTTP-only
// deployments don't get a surprise port binding on upgrade.

export interface BuildOtelGrpcReceiverOptions {
  onSpan: SpanHandler
  // ADR-073 §4 — bearer required in the gRPC call's `authorization` metadata
  // when set. Same precedence as the HTTP receiver: NEAT_OTEL_TOKEN ?? NEAT_AUTH_TOKEN.
  authToken?: string
  // The ingest token being rotated out, accepted until its expiry (neat-infra#457).
  previousAuthToken?: PreviousToken
  // The clock that expiry is read against. Tests set it.
  now?: () => number
  // Skip the request-side check when an upstream proxy already authenticated.
  trustProxy?: boolean
}


// Find the bundled .proto tree at packages/core/proto/. The dev server runs
// from the source tree (tsx); the built bundles run from dist/. tsup keeps
// source layout, so __dirname-relative resolution works for both — we look two
// levels up from this file.
function resolveProtoRoot(): string {
  // Built output (CJS) sets __dirname natively; ESM build is bundled by tsup
  // and keeps a dirname injection. import.meta.url is the safe bet.
  const here = path.dirname(fileURLToPath(import.meta.url))
  // src/ → packages/core/proto/, dist/ → packages/core/proto/.
  return path.resolve(here, '..', 'proto')
}

function loadTraceService(): grpc.ServiceDefinition {
  const protoRoot = resolveProtoRoot()
  const def = protoLoader.loadSync(
    'opentelemetry/proto/collector/trace/v1/trace_service.proto',
    {
      keepCase: true,
      longs: String,
      enums: Number,
      defaults: true,
      oneofs: true,
      includeDirs: [protoRoot],
    },
  )
  const pkg = grpc.loadPackageDefinition(def) as unknown as {
    opentelemetry: {
      proto: {
        collector: {
          trace: {
            v1: {
              TraceService: { service: grpc.ServiceDefinition }
            }
          }
        }
      }
    }
  }
  return pkg.opentelemetry.proto.collector.trace.v1.TraceService.service
}

export interface OtelGrpcReceiver {
  // Bound address (host:port) once .start() has resolved. Useful for tests.
  address: string
  // Stop accepting new requests, shut down the server.
  stop: () => Promise<void>
}

export async function startOtelGrpcReceiver(
  opts: BuildOtelGrpcReceiverOptions & { host?: string; port?: number },
): Promise<OtelGrpcReceiver> {
  const service = loadTraceService()

  const requiresAuth = !opts.trustProxy && !!opts.authToken && opts.authToken.length > 0
  const expectedHeader = Buffer.from(requiresAuth ? `Bearer ${opts.authToken}` : '', 'utf8')
  const prev = requiresAuth ? previousTokenBuffer(opts.previousAuthToken, opts.authToken!) : undefined
  const previousHeader = prev ? { token: Buffer.from(`Bearer ${prev.token.toString('utf8')}`, 'utf8'), until: prev.until } : undefined
  const now = opts.now ?? Date.now

  // ADR-073 §4 — same bearer shape as the HTTP receiver, carried in the
  // `authorization` gRPC metadata header. Constant-time comparison. Checked on
  // the metadata, before grpc-js reads, unzips or decodes the message: the
  // handler asks for the message only once this passes the metadata on.
  const checkBearer: grpc.ServerInterceptor = (_method, call) =>
    new grpc.ServerInterceptingCall(call, {
      start: (next) =>
        next({
          onReceiveMetadata: (metadata, pass) => {
            const got = String(metadata.get('authorization')[0] ?? '')
            if (bearerMatches(Buffer.from(got, 'utf8'), expectedHeader, previousHeader, now())) pass(metadata)
            else call.sendStatus({ code: grpc.status.UNAUTHENTICATED, details: 'unauthorized' })
          },
        }),
    })
  const server = new grpc.Server(requiresAuth ? { interceptors: [checkBearer] } : {})

  server.addService(service, {
    Export: (
      call: grpc.ServerUnaryCall<GrpcExportRequest, unknown>,
      callback: grpc.sendUnaryData<{ partial_success: object }>,
    ) => {
      void (async () => {
        try {
          let refused = 0
          const reshaped = reshapeGrpcRequest(call.request ?? {})
          const spans: ParsedSpan[] = parseOtlpRequest(reshaped, { onRefused: (n) => (refused = n) })
          for (const span of spans) {
            await opts.onSpan(span)
          }
          callback(null, { partial_success: refused > 0 ? { rejected_spans: refused, error_message: refusedMessage(refused) } : {} })
        } catch (err) {
          callback({
            code: grpc.status.INTERNAL,
            message: err instanceof Error ? err.message : String(err),
          })
        }
      })()
    },
  })

  const host = opts.host ?? '0.0.0.0'
  const port = opts.port ?? 4317

  const boundPort = await new Promise<number>((resolve, reject) => {
    server.bindAsync(`${host}:${port}`, grpc.ServerCredentials.createInsecure(), (err, p) => {
      if (err) return reject(err)
      resolve(p)
    })
  })

  return {
    address: `${host}:${boundPort}`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve())
      }),
  }
}
