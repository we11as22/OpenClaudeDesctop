# Claude Desktop local web-search shim

```bash
node search.mjs   # listens on http://127.0.0.1:8099 (env: SEARCH_PORT, SEARCH_LOG, SEARCH_TIMEOUT_MS, SEARCH_MAX_RESULTS, KEENABLE_API_KEY optional)
```

`POST /search` with `{"q":"..."}` calls the Keenable search API (keyless; `KEENABLE_API_KEY` sends `X-API-Key` to the keyed endpoint) and returns `{"results":[{"title","url","text","snippet"}]}` (max 10). Timeouts/upstream errors return HTTP 200 with `{"results":[],"error":"..."}`; everything is logged to `search.log`.

Add to the managed config (`managedMcpServers`):

```json
{ "server": "websearch", "provider": "custom", "customUrl": "http://127.0.0.1:8099/search" }
```

Test: `curl -s -X POST http://127.0.0.1:8099/search -H 'content-type: application/json' -d '{"q":"claude desktop"}' | head -c 500`
