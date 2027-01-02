export interface LoanRequest {
  toolId: number
  borrower: string
}

/** The loan a request body asks for, or null when it doesn't ask for one. */
export function parseLoanRequest(body: unknown): LoanRequest | null {
  const { toolId, borrower } = (body ?? {}) as Record<string, unknown>
  if (!Number.isInteger(toolId) || typeof borrower !== 'string' || borrower.trim() === '') return null
  return { toolId: toolId as number, borrower: borrower.trim() }
}
