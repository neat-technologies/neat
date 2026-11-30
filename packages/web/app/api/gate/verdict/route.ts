import { proxyProfile } from '../../../../lib/proxy'
import { FIXTURE_GATE } from '../../../../lib/fixtures'

// ADR-101: the latest gate verdict is served by the selected profile's daemon
// at the ROOT (`/gate/verdict`, no `/projects/:name` prefix). Read-only. The
// daemon answers 404 when no gate has run, and that status rides through so the
// page can say so instead of drawing an empty verdict.
export async function GET(request: Request): Promise<Response> {
  return proxyProfile(request, '/gate/verdict', () => Response.json(FIXTURE_GATE))
}
