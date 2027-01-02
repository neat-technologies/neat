// The base only exists at runtime: no route is claimed.
async function health(base) {
  return fetch(base + '/users/health')
}
module.exports = { health }

const BASE = 'http://users'
// A parameter named like the file's constant is the caller's value, not the constant.
async function byParam(BASE) {
  return fetch(BASE + '/users/health')
}
module.exports.byParam = byParam
