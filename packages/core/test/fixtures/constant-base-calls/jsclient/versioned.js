const BASE = 'http://users'
const API = BASE + '/v1'
async function items() {
  return fetch(API + '/items')
}
module.exports = { items }
