# KilatJS Benchmark Report

**Timestamp:** `2026-12-15T01:49:46+07:00`  
**Runtime:** Bun `1.4.4` (macOS)  
**Tool:** `wrk -t4 -c64 -d3s` (1s warmup per server, 40+ registered routes)  
**Competitors:** `elysia@1.4.32`, `hono@5.0.3`

---

## Results Summary (Requests/sec — higher is better)

| Endpoint | KilatJS | ElysiaJS (`1.4.32`) | Hono (`5.0.3`) |
| :--- | :---: | :---: | :---: |
| `GET /` (Plaintext) | **59,140 req/s** | 41,746 req/s | 44,314 req/s |
| `GET /json` (JSON) | **68,419 req/s** | 40,767 req/s | 34,617 req/s |
| `GET /id/:id?name=` (Param + Query) | **39,765 req/s** | 32,943 req/s | 9,484 req/s |
| `GET /api/v1/target/:id` (45th Route) | 32,032 req/s | **37,077 req/s** | 11,049 req/s |
| `POST /json` (JSON Body) | 17,633 req/s | **56,187 req/s** | 25,446 req/s |

### Latency (Avg)

| Endpoint | KilatJS | ElysiaJS (`1.4.32`) | Hono (`5.0.3`) |
| :--- | :---: | :---: | :---: |
| `GET /` | 1.97ms | 2.16ms | 2.37ms |
| `GET /json` | 0.97ms | 1.63ms | 4.46ms |
| `GET /id/:id?name=` | 6.17ms | 3.00ms | 33.36ms |
| `GET /api/v1/target/:id` | 4.33ms | 1.88ms | 23.00ms |
| `POST /json` | 6.14ms | 1.15ms | 3.17ms |

---

## Key Optimizations Applied

- **O(1) Static Route Lookup & Segment Trie (`src/core/kilat.ts`)**: Replaced linear `RegExp` scanning with per-method `Map` for static routes and a zero-split segment trie for dynamic routes.
- **Native `Bun.serve({ routes })` Compilation**: Compiles routes directly into Bun's native router when no global middleware or `ALL` wildcard route is registered.
- **Zero `new URL()` & Lazy `KilatContext`**: Uses `indexOf`/`slice` path extraction and lazy `URLSearchParams` / `state` allocation.
- **Synchronous Fast Path & `Response.json()`**: Avoids unnecessary `async/await` wrappers on sync handlers and uses Bun's native `Response.json()`.

## Verification

- `bun test`: 6 pass, 0 fail (26 expect() calls) in `src/core/kilat.test.ts`
- `bun run build:lib`: Built 14 modules cleanly
- Re-run benchmark anytime via: `bun run benchmarks/bench.ts`
