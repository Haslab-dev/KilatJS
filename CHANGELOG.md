# Changelog — KilatJS

## [0.3.0] - 2026-12-15

### Added
- **Polyglot Observability**: `traceContext()` (W3C `traceparent`/`tracestate`) and `structuredLogger()` with automatic PII redaction (`redactPII`), exported in both `kilatjs/core` and `kilatjs/edge`.
- **Production Resilience**: `idempotency()`, `concurrencyLimiter()` (RFC 7807 `503` + `Retry-After`), and `CircuitBreaker`.
- **Modern HTTP**: Native **Zstd** (`Bun.zstdCompressSync`), Gzip, and Deflate compression in `compress()`, RFC 8594 `deprecation()`, and RFC 9110 Byte-Range (`206 Partial Content`) in `serveStatic()`.

## [0.2.3] - 2026-12-15

### Added
- **RFC 7807 Problem Details**: `ProblemDetail` class returning `application/problem+json` (throwable in handlers/middlewares).
- **Observability Middlewares**: `healthcheck()` (`/livez`, `/readyz`) and Prometheus `metrics()` (`/metrics`) exported from both `kilatjs/core` and `kilatjs/edge`.
- **Graceful Shutdown**: `app.listenWithShutdown(port, callback?)` handling `SIGINT`/`SIGTERM`.

## [0.2.2] - 2026-12-15

### Added
- **Generic `KilatJS<TEnv>` & `KilatMiddleware<TEnv>`**: Full automatic type inference for `c.env` and `c.req` across all routes and middlewares without needing manual casts or wrappers.
- **Strict `KilatReq` Types & `c.req.formData()`**: Added `c.req.formData()` and strict overloaded return types (`string | undefined`) for `c.req.param(key)`, `c.req.query(key)`, and `c.req.header(name)`.
- **Built-in `c.setCookie()` & `c.deleteCookie()`** directly on `KilatContext`.

### Fixed
- **Pure Web Standard `helpers/index.ts`**: Replaced Node `Buffer.from` in `hmacSign` with pure Web Standard `btoa` base64url encoding so `.d.ts` and edge bundles require zero Node globals.

## [0.2.1] - 2026-12-15

### Added
- **Cloudflare Workers / Edge Runtime (`kilatjs/edge`)**: Pure Web Standard entrypoint (`src/edge/index.ts`) with zero `node:*` imports and zero `Bun.*` APIs (uses Web Crypto `crypto.subtle` for ETag and `CompressionStream("gzip")` for compression).
- **Typed Edge Bindings**: Added `c.env` and `c.executionCtx` (`waitUntil`) support to `KilatContext`, `app.fetch(req, env, executionCtx)`, and `app.request(path, init, env, executionCtx)`.
- **Zero-Dependency JSX Runtime (`kilatjs/jsx`)**: Fast HTML-string JSX runtime (`jsx`, `jsxs`, `Fragment`, `raw`) with automatic XSS escaping for Cloudflare Workers & Bun (`"jsxImportSource": "kilatjs/jsx"`).

### Fixed
- **GitHub Install Resolution**: Added `"prepare": "bun run build:lib"` to `package.json` so installing via `github:Haslab-dev/KilatJS#v0.2.1` builds `dist/` automatically.

## [0.2.0] - 2026-12-15

### Added
- **Full HonoJS v4 API Parity**:
  - App methods: `app.on()`, `app.basePath()`, `app.mount()`, `app.request()`, path-scoped `app.use("/api/*", mw)`.
  - Context facade: `c.req` (`param`, `query`, `queries`, `header`, `json`, `text`, `arrayBuffer`, `blob`, `parseBody`), `c.set/get/var`, `c.newResponse()`, `c.notFound()`, `c.cookie()`, `c.sse()`.
  - Built-in middlewares (`src/middleware/hono.ts` & `production.ts`): `basicAuth`, `bearerAuth`, `secureHeaders`, `csrf`, `etag` (native SHA-1), `prettyJSON`, `ipRestriction`, `cache`, `timing`, `recover`, `requestId`, `logger`, `rateLimit`, `timeout`, `compress` (native `Bun.gzipSync`), `serveStatic`.
  - Official helpers (`src/helpers/`): `HTTPException`, `getCookie`/`setCookie`/`deleteCookie`/`setSignedCookie`/`getSignedCookie`, `stream`/`streamText`/`streamSSE`, `html` tagged template + `raw`, `accepts`, `createFactory`.
- **Dependencies**: Upgraded to React 19.3, TypeScript 7.0, Tailwind CSS 4.3, and Bun 1.4 types.
- **Documentation Site**: GitHub Pages landing page, installation guide, API reference, tutorial, and examples.
