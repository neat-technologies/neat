// The lean start for the Next.js entry (neat#2687). It stands in for @opentelemetry/sdk-node and
// @opentelemetry/auto-instrumentations-node, with the same behaviour NEAT uses from them, and is built into one file
// (dist/lean.cjs) with the OpenTelemetry code it needs. Loading sdk-node and every instrumentation package took 781
// CommonJS modules (118 ms on a warm laptop); on a cold serverless function each is a file read.
//
// What stays outside the bundle, so it is shared with the app and NEAT's other entries: @opentelemetry/api (one API per
// process), import-in-the-middle and require-in-the-middle (the ESM loader hook's wrappers and the instrumentations must
// reach one registry), and the gRPC and Zipkin exporters, loaded from their packages only when configured.
//
// The instrumentation list below is generated from the @opentelemetry/auto-instrumentations-node this package depends
// on (scripts/gen-lean.mjs); test/lean.test.ts fails when the two differ.
import { context, diag, propagation, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
  getNumberFromEnv,
  getStringFromEnv,
  getStringListFromEnv,
} from '@opentelemetry/core'
import { registerInstrumentations, type Instrumentation } from '@opentelemetry/instrumentation'
import { B3InjectEncoding, B3Propagator } from '@opentelemetry/propagator-b3'
import { JaegerPropagator } from '@opentelemetry/propagator-jaeger'
import { defaultResource, detectResources, envDetector, hostDetector, processDetector } from '@opentelemetry/resources'
import * as sdkTrace from '@opentelemetry/sdk-trace'
import * as otlpHttp from '@opentelemetry/exporter-trace-otlp-http'
import * as otlpProto from '@opentelemetry/exporter-trace-otlp-proto'
import { AmqplibInstrumentation } from '@opentelemetry/instrumentation-amqplib'
import { AwsLambdaInstrumentation } from '@opentelemetry/instrumentation-aws-lambda'
import { AwsInstrumentation } from '@opentelemetry/instrumentation-aws-sdk'
import { BunyanInstrumentation } from '@opentelemetry/instrumentation-bunyan'
import { CassandraDriverInstrumentation } from '@opentelemetry/instrumentation-cassandra-driver'
import { ConnectInstrumentation } from '@opentelemetry/instrumentation-connect'
import { CucumberInstrumentation } from '@opentelemetry/instrumentation-cucumber'
import { DataloaderInstrumentation } from '@opentelemetry/instrumentation-dataloader'
import { DnsInstrumentation } from '@opentelemetry/instrumentation-dns'
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express'
import { FsInstrumentation } from '@opentelemetry/instrumentation-fs'
import { GenericPoolInstrumentation } from '@opentelemetry/instrumentation-generic-pool'
import { GraphQLInstrumentation } from '@opentelemetry/instrumentation-graphql'
import { GrpcInstrumentation } from '@opentelemetry/instrumentation-grpc'
import { HapiInstrumentation } from '@opentelemetry/instrumentation-hapi'
import { HostMetricsInstrumentation } from '@opentelemetry/instrumentation-host-metrics'
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http'
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis'
import { KafkaJsInstrumentation } from '@opentelemetry/instrumentation-kafkajs'
import { KnexInstrumentation } from '@opentelemetry/instrumentation-knex'
import { KoaInstrumentation } from '@opentelemetry/instrumentation-koa'
import { LruMemoizerInstrumentation } from '@opentelemetry/instrumentation-lru-memoizer'
import { MemcachedInstrumentation } from '@opentelemetry/instrumentation-memcached'
import { MongoDBInstrumentation } from '@opentelemetry/instrumentation-mongodb'
import { MongooseInstrumentation } from '@opentelemetry/instrumentation-mongoose'
import { MySQL2Instrumentation } from '@opentelemetry/instrumentation-mysql2'
import { MySQLInstrumentation } from '@opentelemetry/instrumentation-mysql'
import { NestInstrumentation } from '@opentelemetry/instrumentation-nestjs-core'
import { NetInstrumentation } from '@opentelemetry/instrumentation-net'
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai'
import { OracleInstrumentation } from '@opentelemetry/instrumentation-oracledb'
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg'
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino'
import { RedisInstrumentation } from '@opentelemetry/instrumentation-redis'
import { RestifyInstrumentation } from '@opentelemetry/instrumentation-restify'
import { RouterInstrumentation } from '@opentelemetry/instrumentation-router'
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node'
import { SocketIoInstrumentation } from '@opentelemetry/instrumentation-socket.io'
import { TediousInstrumentation } from '@opentelemetry/instrumentation-tedious'
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici'
import { WinstonInstrumentation } from '@opentelemetry/instrumentation-winston'

// The instrumentations @opentelemetry/auto-instrumentations-node ships, by package name, and the ones it leaves off
// unless OTEL_NODE_ENABLED_INSTRUMENTATIONS names them.
export const INSTRUMENTATIONS: Record<string, new (config?: Record<string, unknown>) => Instrumentation> = {
  '@opentelemetry/instrumentation-amqplib': AmqplibInstrumentation,
  '@opentelemetry/instrumentation-aws-lambda': AwsLambdaInstrumentation,
  '@opentelemetry/instrumentation-aws-sdk': AwsInstrumentation,
  '@opentelemetry/instrumentation-bunyan': BunyanInstrumentation,
  '@opentelemetry/instrumentation-cassandra-driver': CassandraDriverInstrumentation,
  '@opentelemetry/instrumentation-connect': ConnectInstrumentation,
  '@opentelemetry/instrumentation-cucumber': CucumberInstrumentation,
  '@opentelemetry/instrumentation-dataloader': DataloaderInstrumentation,
  '@opentelemetry/instrumentation-dns': DnsInstrumentation,
  '@opentelemetry/instrumentation-express': ExpressInstrumentation,
  '@opentelemetry/instrumentation-fs': FsInstrumentation,
  '@opentelemetry/instrumentation-generic-pool': GenericPoolInstrumentation,
  '@opentelemetry/instrumentation-graphql': GraphQLInstrumentation,
  '@opentelemetry/instrumentation-grpc': GrpcInstrumentation,
  '@opentelemetry/instrumentation-hapi': HapiInstrumentation,
  '@opentelemetry/instrumentation-host-metrics': HostMetricsInstrumentation,
  '@opentelemetry/instrumentation-http': HttpInstrumentation,
  '@opentelemetry/instrumentation-ioredis': IORedisInstrumentation,
  '@opentelemetry/instrumentation-kafkajs': KafkaJsInstrumentation,
  '@opentelemetry/instrumentation-knex': KnexInstrumentation,
  '@opentelemetry/instrumentation-koa': KoaInstrumentation,
  '@opentelemetry/instrumentation-lru-memoizer': LruMemoizerInstrumentation,
  '@opentelemetry/instrumentation-memcached': MemcachedInstrumentation,
  '@opentelemetry/instrumentation-mongodb': MongoDBInstrumentation,
  '@opentelemetry/instrumentation-mongoose': MongooseInstrumentation,
  '@opentelemetry/instrumentation-mysql2': MySQL2Instrumentation,
  '@opentelemetry/instrumentation-mysql': MySQLInstrumentation,
  '@opentelemetry/instrumentation-nestjs-core': NestInstrumentation,
  '@opentelemetry/instrumentation-net': NetInstrumentation,
  '@opentelemetry/instrumentation-openai': OpenAIInstrumentation,
  '@opentelemetry/instrumentation-oracledb': OracleInstrumentation,
  '@opentelemetry/instrumentation-pg': PgInstrumentation,
  '@opentelemetry/instrumentation-pino': PinoInstrumentation,
  '@opentelemetry/instrumentation-redis': RedisInstrumentation,
  '@opentelemetry/instrumentation-restify': RestifyInstrumentation,
  '@opentelemetry/instrumentation-router': RouterInstrumentation,
  '@opentelemetry/instrumentation-runtime-node': RuntimeNodeInstrumentation,
  '@opentelemetry/instrumentation-socket.io': SocketIoInstrumentation,
  '@opentelemetry/instrumentation-tedious': TediousInstrumentation,
  '@opentelemetry/instrumentation-undici': UndiciInstrumentation,
  '@opentelemetry/instrumentation-winston': WinstonInstrumentation,
}
export const DEFAULT_EXCLUDED: readonly string[] = ['@opentelemetry/instrumentation-fs', '@opentelemetry/instrumentation-host-metrics']

function fromEnv(name: string): string[] {
  const v = process.env[name]
  if (v == null) return []
  return v.split(',').map((s) => `@opentelemetry/instrumentation-${s.trim()}`)
}

/** The instrumentations getNodeAutoInstrumentations() gives with no config: every one, less the env's choices and the default exclusions. */
export function leanInstrumentations(): Instrumentation[] {
  const enabled = fromEnv('OTEL_NODE_ENABLED_INSTRUMENTATIONS')
  const disabled = fromEnv('OTEL_NODE_DISABLED_INSTRUMENTATIONS')
  const enabledSet = !!process.env.OTEL_NODE_ENABLED_INSTRUMENTATIONS
  const out: Instrumentation[] = []
  for (const [name, Ctor] of Object.entries(INSTRUMENTATIONS)) {
    if (disabled.includes(name)) continue
    if (enabledSet && !enabled.includes(name)) continue
    if (!enabledSet && DEFAULT_EXCLUDED.includes(name)) continue
    try {
      out.push(new Ctor({}))
    } catch (e) {
      diag.error(String(e))
    }
  }
  return out
}

function samplerFromEnv(): sdkTrace.Sampler | undefined {
  const name = getStringFromEnv('OTEL_TRACES_SAMPLER')
  if (name === undefined) return undefined
  const ratio = (): number => {
    const r = getNumberFromEnv('OTEL_TRACES_SAMPLER_ARG')
    return r === undefined || r < 0 || r > 1 ? 1 : r
  }
  switch (name) {
    case 'always_on':
      return new sdkTrace.AlwaysOnSampler()
    case 'always_off':
      return new sdkTrace.AlwaysOffSampler()
    case 'parentbased_always_on':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.AlwaysOnSampler() })
    case 'parentbased_always_off':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.AlwaysOffSampler() })
    case 'traceidratio':
      return new sdkTrace.TraceIdRatioBasedSampler(ratio())
    case 'parentbased_traceidratio':
      return new sdkTrace.ParentBasedSampler({ root: new sdkTrace.TraceIdRatioBasedSampler(ratio()) })
    default:
      diag.error(`unknown OTEL_TRACES_SAMPLER value "${name}", using default`)
      return undefined
  }
}

function spanLimitsFromEnv(): sdkTrace.SpanLimits {
  return {
    attributeCountLimit: getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT') ?? getNumberFromEnv('OTEL_ATTRIBUTE_COUNT_LIMIT'),
    attributeValueLengthLimit:
      getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT') ?? getNumberFromEnv('OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT'),
    eventCountLimit: getNumberFromEnv('OTEL_SPAN_EVENT_COUNT_LIMIT'),
    linkCountLimit: getNumberFromEnv('OTEL_SPAN_LINK_COUNT_LIMIT'),
    attributePerEventCountLimit: getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT'),
    attributePerLinkCountLimit: getNumberFromEnv('OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT'),
  }
}

type Propagator = Parameters<typeof propagation.setGlobalPropagator>[0]

// OTEL_PROPAGATORS as sdk-node reads it: unset is the W3C default, `none` is none, unknown names are skipped.
function propagatorFromEnv(): Propagator | null | undefined {
  const names = getStringListFromEnv('OTEL_PROPAGATORS')
  if (names == null) return undefined
  if (names.includes('none')) return null
  const make: Record<string, () => Propagator> = {
    tracecontext: () => new W3CTraceContextPropagator(),
    baggage: () => new W3CBaggagePropagator(),
    b3: () => new B3Propagator(),
    b3multi: () => new B3Propagator({ injectEncoding: B3InjectEncoding.MULTI_HEADER }),
    jaeger: () => new JaegerPropagator(),
  }
  const unique = [...new Set(names)]
  const valid = unique.flatMap((n) => {
    const p = make[n]?.()
    if (!p) diag.warn(`Propagator "${n}" requested through environment variable is unavailable.`)
    return p ? [p] : []
  })
  if (valid.length === 0) return null
  return unique.length === 1 ? valid[0] : new CompositePropagator({ propagators: valid })
}

/**
 * NodeSDK's start as NEAT uses it, traces only (NEAT sets OTEL_METRICS_EXPORTER and OTEL_LOGS_EXPORTER to none): the
 * instrumentations registered, the async context manager, the env's propagators, the env, process and host resource
 * detectors over the default resource, and a tracer provider with the env's sampler and span limits.
 */
export class LeanSDK {
  private provider: sdkTrace.TracerProvider | undefined
  constructor(private readonly config: { instrumentations: unknown[]; spanProcessors: unknown[] }) {}

  start(): void {
    registerInstrumentations({ instrumentations: this.config.instrumentations as Instrumentation[] })
    const manager = new AsyncLocalStorageContextManager()
    manager.enable()
    context.setGlobalContextManager(manager)
    const propagator = propagatorFromEnv()
    if (propagator !== null) {
      propagation.setGlobalPropagator(
        propagator ?? new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
      )
    }
    const resource = defaultResource().merge(detectResources({ detectors: [envDetector, processDetector, hostDetector] }))
    const processors = this.config.spanProcessors as sdkTrace.SpanProcessor[]
    if (processors.length === 0) return
    const sampler = samplerFromEnv()
    this.provider = new sdkTrace.TracerProvider({
      ...(sampler ? { sampler } : {}),
      spanLimits: spanLimitsFromEnv(),
      resource,
      spanProcessors: processors,
    })
    trace.setGlobalTracerProvider(this.provider)
  }

  async shutdown(): Promise<void> {
    await this.provider?.shutdown()
  }
}

// The packages NEAT's exporter factory asks for by name (exporter.ts), served from this bundle; anything else loads
// from its package as before (the gRPC and Zipkin exporters, @fastify/otel).
const BUNDLED: Record<string, unknown> = {
  '@opentelemetry/sdk-trace': sdkTrace,
  '@opentelemetry/exporter-trace-otlp-http': otlpHttp,
  '@opentelemetry/exporter-trace-otlp-proto': otlpProto,
}

export function leanRequire(fallback: (id: string) => unknown): (id: string) => unknown {
  return (id) => (id in BUNDLED ? BUNDLED[id] : fallback(id))
}

export { trace }
