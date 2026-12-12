// The REST and OTLP ports a daemon tries first, 8080 and 4318. When something
// else holds them, the daemon steps to the next free pair (orchestrator.ts,
// allocatePorts). A leaf module, so a client such as the MCP server can read the
// pair through `@neat.is/core/project-resolve` without loading the orchestrator.
export const NEAT_PORTS = [8080, 4318] as const
