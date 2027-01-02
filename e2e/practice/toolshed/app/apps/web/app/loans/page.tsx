import { listLoans } from '@toolshed/db'

export const dynamic = 'force-dynamic'

export default async function Loans() {
  const loans = await listLoans()
  return (
    <main>
      <h1>Loans</h1>
      <ul>
        {loans.map((loan) => (
          <li key={loan.id}>
            {loan.tool}, lent to {loan.borrower}
            {loan.due_at ? `, due ${loan.due_at.toISOString().slice(0, 10)}` : ''}
          </li>
        ))}
      </ul>
    </main>
  )
}
