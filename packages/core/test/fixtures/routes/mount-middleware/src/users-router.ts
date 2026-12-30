import { Router } from 'express'

const router = Router()

router.get('/users/:id', (req, res) => res.json({}))
router.post('/users', (req, res) => res.status(201).end())

export default router
