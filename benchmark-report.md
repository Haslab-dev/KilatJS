# KilatJS Benchmark Report

**Timestamp:** `2026-12-15T02:00:30+07:00`  
**Runtime:** Bun `1.4.4` (macOS)  
**Tool:** `wrk -t4 -c64 -d3s` (1s warmup per server, 40+ registered routes)  
**Competitors:** `elysia@1.4.32`, `hono@5.0.3`

---

## Results Summary (Requests/sec — higher is better)

| Endpoint | KilatJS | ElysiaJS (`1.4.32`) | Hono (`5.0.3`) |
| :--- | :---: | :---: | :---: |
| `GET /` (Plaintext) | **127,037 req/s** | 106,602 req/s | 118,385 req/s |
| `GET /json` (JSON) | **126,018 req/s** | 98,426 req/s | 74,778 req/s |
| `GET /id/:id?name=` (Param + Query) | **113,060 req/s** | 68,708 req/s | 95,066 req/s |
| `GET /api/v1/target/:id` (45th Route) | **115,193 req/s** | 115,065 req/s | 65,699 req/s |
| `POST /json` (JSON Body) | 94,050 req/s | **96,637 req/s** | 81,452 req/s |

### Latency (Avg)

| Endpoint | KilatJS | ElysiaJS (`1.4.32`) | Hono (`5.0.3`) |
| :--- | :---: | :---: | :---: |
| `GET /` | **500.86us** | 752.41us | 551.56us |
| `GET /json` | **505.00us** | 649.98us | 1.04ms |
| `GET /id/:id?name=` | **560.65us** | 1.27ms | 670.69us |
| `GET /api/v1/target/:id` | 555.43us | **554.92us** | 1.05ms |
| `POST /json` | 679.62us | **661.14us** | 785.32us |

---

## Key Optimizations Applied

- **AOT Route & Middleware Compilation (`src/core/kilat.ts`)**: Compiles zero-arg handlers (skipping `KilatContext` allocation), pre-parsed `POST`/`PUT`/`PATCH` body handlers (single `.then()` chain), and middleware-enabled routes directly into `Bun.serve({ routes })`.
- **O(1) Static Route Lookup & Segment Trie (`src/core/kilat.ts`)**: Per-method `Map` for static routes and zero-split segment trie with backtracking, `*` wildcard, and `**` catch-all support.
- **Full API Parity & Type Safety**: `ExtractParams<Path>`, `StandardSchemaV1` validation, `app.group()`, `app.route()`, `app.onError()`, `app.notFound()`, `app.ws()`, and `ctx.json()`/`text()`/`html()`/`redirect()`/`status()`/`header()`.
- **Production Hardening**: Web Crypto HMAC verification in `jwt.ts`, pre-computed & immutable-safe `cors.ts`, cached OpenAPI spec in `swagger.ts`, bounded `routeCache` in `router.ts`, and `fs.existsSync` in `server.ts`.

## Verification

- `bun test`: 7 pass, 0 fail (36 expect() calls) in `src/core/kilat.test.ts`
- `bun run build:lib`: Built 14 modules cleanly
- Re-run benchmark anytime via: `bun run benchmarks/bench.ts`
