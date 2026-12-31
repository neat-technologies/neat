import { useEffect, useState } from 'react'
import { useLocalSearchParams } from 'expo-router'
import { Total } from '../../components/Total'
import { fetchOrder } from '../../lib/api'

export function readTotal(order: { total?: { cents: number } }) {
  return order.total!.cents
}

export default function OrderScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const [order, setOrder] = useState<{ total?: { cents: number } } | null>(null)
  useEffect(() => {
    void fetchOrder(id).then(setOrder)
  }, [id])
  return order ? <Total cents={readTotal(order)} /> : null
}
