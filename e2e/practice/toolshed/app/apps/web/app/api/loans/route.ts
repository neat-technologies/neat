import { createLoan, parseLoanRequest } from '@toolshed/db'

export async function POST(request: Request) {
  const loan = parseLoanRequest(await request.json().catch(() => null))
  if (!loan) return Response.json({ error: 'toolId and borrower are required' }, { status: 400 })
  return Response.json({ id: await createLoan(loan) }, { status: 201 })
}
