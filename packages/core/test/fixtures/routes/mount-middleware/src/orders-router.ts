import { Router } from 'express'

const router = Router()

router.get('/orders', (req, res) => res.json([]))

export default router
