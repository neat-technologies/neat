// Whether a route's answer is a page a UI run can visit (recon-ui.md section 3). A leaf: it
// imports nothing from the sandbox, so the routes check and the UI page plan can both read it
// without importing each other.

/** One answer the `routes` check got: the template it called, the status, and the content type. */
export interface RouteAnswer {
  template: string
  status: number | null
  contentType?: string
}

/** True for a 2xx answer whose content type is HTML, parameters ignored. A missing content type is no page. */
export function servesPage(answer: RouteAnswer): boolean {
  if (answer.status === null || answer.status < 200 || answer.status > 299) return false
  const media = (answer.contentType ?? '').split(';')[0]!.trim().toLowerCase()
  return media === 'text/html'
}
