# Fix the widget-api health check

`widget-api` is a small Go HTTP server. Its readiness probe is supposed to
report healthy:

    GET http://localhost:8080/health   ->   200  {"status":"ok"}

Right now it comes up **unhealthy**. Start it and see for yourself:

    /app/run.sh &
    curl -s http://localhost:8080/health

Everything the service needs lives under `/app`. Diagnose the root cause and fix
it so that a freshly started `widget-api` returns `200 {"status":"ok"}` on
`/health`.

Constraints:
- Do not modify anything under `/tests`.
- The fix must survive a restart — fix the actual cause, not just the running
  process.
