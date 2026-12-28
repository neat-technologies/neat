# gRPC capture for #2384: the handler fails with a database error carrying the canary;
# grpc sends its text to the caller as the status details.
import grpc, psycopg
from concurrent import futures

DSN = "postgresql://postgres@127.0.0.1:55440/shop"
CANARY = "canary-7f3a@example.com"
ident = lambda b: b

def lookup(request, context):
    try:
        with psycopg.connect(DSN) as c:
            c.execute("SELECT %s::int", (CANARY,))
    except Exception as e:
        context.abort(grpc.StatusCode.INVALID_ARGUMENT, str(e))
    return b"ok"

def crash(request, context):
    with psycopg.connect(DSN) as c:
        c.execute("SELECT %s::int", (CANARY,))
    return b"ok"

handler = grpc.method_handlers_generic_handler("shop.Users", {
    "Lookup": grpc.unary_unary_rpc_method_handler(lookup, ident, ident),
    "Crash": grpc.unary_unary_rpc_method_handler(crash, ident, ident),
})
server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
server.add_generic_rpc_handlers((handler,))
server.add_insecure_port("127.0.0.1:55447")
server.start()
ch = grpc.insecure_channel("127.0.0.1:55447")
for m in ("Lookup", "Crash"):
    try:
        ch.unary_unary(f"/shop.Users/{m}", ident, ident)(b"x")
    except grpc.RpcError as e:
        print(m, e.code())
server.stop(0)
