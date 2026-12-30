import { Router } from 'express'

const router = Router()

router.get('/stats', (req, res) => res.json({}))

export default router
