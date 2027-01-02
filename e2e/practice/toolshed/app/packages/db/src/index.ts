import pg from 'pg'
import type { LoanRequest } from './request'

export { parseLoanRequest, type LoanRequest } from './request'

let pool: pg.Pool | undefined
const db = (): pg.Pool => (pool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL }))

export interface Loan {
  id: number
  tool: string
  borrower: string
  due_at: Date | null
}

export async function listLoans(): Promise<Loan[]> {
  const { rows } = await db().query<Loan>(
    'SELECT loans.id, tools.name AS tool, loans.borrower, loans.due_at FROM loans JOIN tools ON tools.id = loans.tool_id ORDER BY loans.id',
  )
  return rows
}

export async function createLoan(loan: LoanRequest): Promise<number> {
  const { rows } = await db().query<{ id: number }>(
    `INSERT INTO loans (tool_id, borrower) VALUES ($1, $2) RETURNING id`,
    [loan.toolId, loan.borrower],
  )
  return rows[0]!.id
}
