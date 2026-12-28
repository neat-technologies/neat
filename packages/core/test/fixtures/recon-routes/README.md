Spans `@neat.is/otel-node` sent for `app/`, one OTLP body per line, for `recon-errors` by route
(recon-oracles.md section 3, neat#2543). Each run asked for `/old`, then `/orders/<id>`.

- `old.otlp.ndjson`: `FAIL=old`, order 41
- `both.otlp.ndjson`: `FAIL=old,orders`, order 97
- `orders.otlp.ndjson`: `FAIL=orders`, order 97

`__APP__` stands for the app's directory. The host, process and user attributes are left out.
