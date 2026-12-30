// Capture app for #2384: each route trips a Postgres error with a bound canary value.
const express = require('express')
const { Pool } = require('pg')
const postgres = require('postgres')
const DSN = 'postgres://postgres@127.0.0.1:55440/shop'
const CANARY = 'canary-7f3a@example.com'
const pool = new Pool({ connectionString: DSN })
const sql = postgres(DSN)
const app = express()
const run = {
  'postgresjs': () => sql`SELECT ${CANARY}::int`,
  'pg': () => pool.query('SELECT $1::int', [CANARY]),
  'pg-unique': async () => {
    await pool.query('INSERT INTO users (email) VALUES ($1) ON CONFLICT DO NOTHING', [CANARY])
    await pool.query('INSERT INTO users (email) VALUES ($1)', [CANARY])
  },
}
app.get('/caught/:drv', async (req, res) => {
  try { await run[req.params.drv](); res.json({ ok: true }) } catch (e) { res.json({ caught: e.code || e.name }) }
})
// The ordinary Express 4 pattern: hand the driver error to next(err).
app.get('/uncaught/:drv', async (req, res, next) => {
  try { await run[req.params.drv](); res.json({ ok: true }) } catch (e) { next(e) }
})
app.use('/mw', async (req, res, next) => { try { await run.postgresjs() } catch (e) { next(e) } })
app.listen(55443, '127.0.0.1', () => console.log('app on 55443'))
