// Only the value export is a route: a type-only export is erased at build (neat#2368).
type GET = never
async function receive(request: Request): Promise<Response> {
  return new Response(null, { status: request.ok ? 204 : 400 })
}

export { receive as POST, type GET }
export type { HEAD } from './shapes'
