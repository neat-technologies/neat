// The base only exists at runtime: no route is claimed.
async function health(base) {
  return fetch(base + '/users/health')
}
module.exports = { health }
