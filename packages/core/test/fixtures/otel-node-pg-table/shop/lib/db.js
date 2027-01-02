const { Pool } = require('pg')
const pool = new Pool({ connectionString: process.env.DATABASE_URL })
exports.listOrders = () => pool.query('SELECT id FROM orders')
exports.close = () => pool.end()
