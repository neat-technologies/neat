// A real grpc-js server whose handler fails with app-written details carrying a
// canary, and a client that calls it, under the preload (#2387 on the SDK 2.x
// line, instrumentation-grpc 0.223). THROW=1 throws from the handler; otherwise
// the handler calls back with { code: UNKNOWN, details }. Either way grpc-js
// hands the caller "2 UNKNOWN: <details>", which instrumentation-grpc puts in
// the client span's grpc.error_message.
const grpc = require('@grpc/grpc-js')
const CANARY = 'user@example.com-CANARY-7731'
const id = (b) => b
const def = {
  Charge: {
    path: '/payments.v1.PaymentService/Charge',
    requestStream: false,
    responseStream: false,
    requestSerialize: id,
    requestDeserialize: id,
    responseSerialize: id,
    responseDeserialize: id,
  },
}
const handler =
  process.env.THROW === '1'
    ? () => {
        throw new Error(`card declined for ${CANARY}`)
      }
    : (call, cb) => cb({ code: grpc.status.UNKNOWN, details: `card declined for ${CANARY}` })
const server = new grpc.Server()
server.addService(def, { Charge: handler })
server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, port) => {
  const Client = grpc.makeGenericClientConstructor(def, 'PaymentService')
  const client = new Client(`127.0.0.1:${port}`, grpc.credentials.createInsecure())
  client.Charge(Buffer.from('x'), () => {
    setTimeout(() => {
      client.close()
      server.forceShutdown()
    }, 200)
  })
})
