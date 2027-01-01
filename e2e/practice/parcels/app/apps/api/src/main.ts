import path from 'node:path'
import { enqueue, pool, transaction } from '@parcels/queue'
import express from 'express'
import { parseStatus } from './status'

const WEB = path.resolve(import.meta.dirname, '../../client/dist')
const app = express()
app.use(express.json())

app.get('/api/health', (_req, res) => {
  res.json({ ok: true })
})

app.get('/api/parcels', async (_req, res) => {
  const { rows } = await pool.query('SELECT id, code, status FROM parcels ORDER BY id')
  res.json(rows)
})

app.post('/api/parcels/:id/status', async (req, res) => {
  const status = parseStatus(req.body)
  if (!status) {
    res.status(400).json({ error: 'status is not one a parcel can have' })
    return
  }
  const parcelId = Number(req.params.id)
  const moved = await transaction(async (db) => {
    const { rowCount } = await db.query('UPDATE parcels SET status = $2 WHERE id = $1', [parcelId, status])
    if (rowCount === 0) return false
    await enqueue(db, 'parcel.moved', { parcelId })
    return true
  })
  res.status(moved ? 202 : 404).json({ moved })
})

app.get('/', (_req, res) => {
  res.sendFile(path.join(WEB, 'index.html'))
})
app.use(express.static(WEB))

app.listen(Number(process.env.PORT ?? 3000))
