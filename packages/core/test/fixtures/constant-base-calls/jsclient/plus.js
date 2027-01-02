const BASE = 'http://users'
async function getUser(id) {
  return fetch(BASE + '/users/' + id)
}
module.exports = { getUser }
