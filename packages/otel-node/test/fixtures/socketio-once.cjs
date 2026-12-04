// A socket.io app whose server registers a `once` handler, and whose client
// emits that event twice. Attached under the full preload, the one-shot must
// still fire exactly once: the facade's once wrap carries a fired guard so a
// listener the instrumentation's on-wrap kept attached does not run every emit.
const { Server } = require('socket.io')
const { io: connect } = require('socket.io-client')
const http = require('node:http')
const srv = http.createServer()
const io = new Server(srv)
let calls = 0
io.on('connection', (socket) => {
  socket.once('ping', () => {
    calls++
  })
})
srv.listen(0, '127.0.0.1', () => {
  const client = connect('http://127.0.0.1:' + srv.address().port, { transports: ['websocket'] })
  client.emit('ping', {})
  client.emit('ping', {})
  setTimeout(() => {
    console.log('NEAT_ONCE_CALLS=' + calls)
    client.close()
    io.close()
    setTimeout(() => process.exit(0), 100)
  }, 300)
})
