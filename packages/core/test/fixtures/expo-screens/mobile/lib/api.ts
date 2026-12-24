export async function fetchOrder(id: string) {
  const res = await fetch(`http://shop-api/orders/${id}`)
  return res.json()
}
