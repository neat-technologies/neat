// #2383: a real grpc-js server and client in one process, under the preload.
// The server handler fails with a database error carrying a canary, shaped as
// captured from pg 8.23.1 (DatabaseError, code '22P02', the server's message),
// or with a Mongo-style numeric code (GRPC_FIXTURE_CODE=5). grpc-js sends the
// handler's message to the caller as the status details.
const grpc = require('@grpc/grpc-js')
const CANARY = 'user@example.com-CANARY-5521'
const numeric = process.env.GRPC_FIXTURE_CODE
function dbError() {
  const err = new Error(`invalid input syntax for type integer: "${CANARY}"`)
  err.name = numeric ? 'MongoServerError' : 'DatabaseError'
  err.code = numeric ? Number(numeric) : '22P02'
  return err
}
const id = (x) => x
const service = {
  get: { path: '/orders.Orders/Get', requestStream: false, responseStream: false, requestSerialize: (v) => Buffer.from(JSON.stringify(v)), requestDeserialize: (b) => JSON.parse(String(b)), responseSerialize: (v) => Buffer.from(JSON.stringify(v)), responseDeserialize: (b) => JSON.parse(String(b)) },
}
void id
const server = new grpc.Server()
server.addService(service, { get: (call, cb) => cb(dbError()) })
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, port) => {
  if (e) throw e
  const Client = grpc.makeGenericClientConstructor(service, 'Orders')
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure())
  client.get({ id: 1 }, (err) => {
    console.log('client got code', err && err.code)
    client.close()
    server.tryShutdown(() => setTimeout(() => process.exit(0), 300))
  })
})
