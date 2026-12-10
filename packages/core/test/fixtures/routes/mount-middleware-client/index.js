// Calls the mount-middleware server at the full, mounted path, which is the
// path the server actually serves.
async function getUser(id) {
  const res = await fetch(`http://mount-middleware:3000/api/users/${id}`)
  return res.json()
}

async function listOrders() {
  const res = await fetch('http://mount-middleware:3000/v2/orders')
  return res.json()
}

module.exports = { getUser, listOrders }
