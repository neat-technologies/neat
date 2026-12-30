export interface RegisterNeatOptions {
  /** The service's name in NEAT. Used only when OTEL_SERVICE_NAME is unset and OTEL_RESOURCE_ATTRIBUTES names no service.name. */
  serviceName?: string
  /** Instrumentations outside the auto bundle, as `<package>#<export>`. Used only when NEAT_OTEL_INSTRUMENTATIONS is unset. */
  instrumentations?: string[]
}

/** Starts NEAT's OpenTelemetry tracing in the Next.js Node.js server. Does nothing in the edge runtime. */
export declare function registerNeat(options?: RegisterNeatOptions): void
