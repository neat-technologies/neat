// TypeScript a JavaScript grammar can't read: the return type and the `as` cast
// sent its error recovery over the exported handler (neat#2368).
export async function GET(request: Request): Promise<Response> {
  const body = (await request.json()) as { invoiceId: string }
  return Response.json(body)
}
