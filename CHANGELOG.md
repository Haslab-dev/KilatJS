# Changelog — KilatJS

## [0.8.0] - 2026-12-19

### Added
- **Bun v1.5.0 Ahead-of-Time (AOT) Compilation (`kilat compile`, `kilatjs`)**:
  - New `kilat compile [entry]` CLI command wrapping `bun compile` with support for `--outfile`, `--target`, `--asset` (auto-attaches `publicDir`), `--trim`, `--no-compile-runtime` (slim shared-runtime `.aot` bundles), `--aot-allow-code-from-disk`, `--explain`, `--aot-harden`, `--obfuscate`, `--production`, and `--development`.
  - Programmatic API: `compileAOT()`, `buildCompileArgs()`, `resolveCompileEntry()`, `KilatServer.compileAOT()`, and `AOTConfig` in `KilatConfig`.
- **HTTP/2, HTTP/3 & TLS Server Options (`kilatjs/core`, `KilatServer`)**:
  - New `ListenOptions` (`hostname`, `http2`, `http3`, `http1`, `tls`, `idleTimeout`, `development`, `callback`) supported by `app.listen()`, `app.listenWithShutdown()`, and `KilatConfig`.
- **Brotli (`br`) Compression (`compress()`)**:
  - Added native `brotliCompressSync` support (configurable `brotliQuality`, default `4`) in `compress()`, negotiating `zstd` → `br` → `gzip` → `deflate`.

### Changed
- Upgraded `bun-types` to `^1.5.0` and `engines.bun` to `>=1.5.0`.
- Switched `typecheck` script to native `bun check` and added `check:aot`, `lint` (`bun lint`), `fmt` (`bun fmt --check`), `compile`, and `compile:slim`.

## [0.7.0] - 2026-12-16

### Added
- **Web & Resource Routing (`kilatjs/core`, `bindModel` in `kilatjs/db`)**:
  - Fluent `.name()`, `.whereNumber()`, `.whereAlpha()`, `.whereAlphaNumeric()`, `.whereUuid()`, `.whereIn()`, `.where()`, `app.url()`, `app.signedUrl()`, `signed()` middleware (`403` RFC 7807).
  - Boot-time optional params (`:id?` / `{id?}`), `app.resource()` (7 routes) / `app.apiResource()` (5 routes), `app.domain()`, `methodOverride()`, `app.redirect()`, `app.view()`, `app.routes()`, and `bindModel()`.
- **`KilatView` Templating Engine (`kilatjs/view`)**:
  - Pluggable `ViewEngine` + `app.setViewEngine()` + `c.render(status, name, data)`.
  - Zero-dep Lexer/AST/Renderer supporting `{{ expr }}` (auto-XSS + `??`), `{!! expr !!}`, `@if/@elseif/@else/@endif`, `@for/@empty/@endfor` (`loop.index`/`first`/`last`), `@extends/@section/@endsection/@yield/@include`, `{{-- --}}`, `route()`, `signed_route()`, `csrf_field()`, `method_field()`, circular `@extends` detection, path traversal guard, and dev reload.

## [0.6.0] - 2026-12-16

### Added
- **`KilatDB` (`kilatjs/db`)**: Native `bun:sqlite` `KilatDB` + multi-dialect `QueryBuilder` (`sqlite`, `postgres`, `mysql`, cursor pagination, soft delete), `tx()` auto-rollback + `savepoint()`, shared `Migrator` (`_kilat_migrations`), persistent `SqliteStore`, and slow-query hook.
- **Auth & Identity (`kilatjs/auth`)**: `OAuth2Client` + `generatePKCE()`, `JWKSVerifier` (`RS256`/`ES256` via `crypto.subtle` + `Store` cache), RBAC (`requireRole`, `requirePermission`), and `RefreshTokenManager` with reuse detection.
- **Unified Object Storage (`kilatjs/storage`)**: `ObjectStorage` (`LocalStorage` + `S3Storage` with Web Crypto AWS SigV4 signing & presigned URLs).
- **WebSocket Rooms (`kilatjs/rooms`)**: `RoomHub` (`join`, `leave`, `broadcast`, `presence`, `subscribe`).
- **Security Hardening**: Adversarial malformed-packet stress tests across CBOR, CoAP, MQTT, and WebSocket parsers.

## [0.5.0] - 2026-12-16

### Added
- **Unified `Store` Interface (`kilatjs/store`)**: `Store` (`get`, `set`, `delete`, `incr`) + `MemoryStore` with TTL expiration, wired into `idempotency`, `rateLimit`, and `ShadowStore`.
- **Background Jobs, Cron & Webhooks (`kilatjs/jobs`)**: `JobQueue` (concurrency, exponential backoff retry, DLQ, graceful shutdown), `CronScheduler` (`every` + 5-field `schedule`), and Web Crypto HMAC-SHA256 `signWebhook` / `verifyWebhook` (anti-replay) / `webhookVerifier` / `deliverWebhook`.
- **Model Context Protocol (`kilatjs/mcp`)**: Pure Web Standard `McpServer` (`.tool()`, `.resource()`, `.prompt()`, `.mount()`) serving JSON-RPC 2.0 `POST` + `GET` SSE.
- **IoT & Edge Security (`kilatjs/iot`)**: RFC 6455 MQTT over WebSockets (`broker.wsHandler()`) + mTLS (`broker.listenTLS()`, `mtlsAuth()`).
- **CBOR-RPC (`kilatjs/iot`)**: `CborRpcServer` & `CborRpcClient` over `POST application/cbor`.

## [0.4.0] - 2026-12-15

### Added
- **IoT Protocol Suite (`kilatjs/iot`)** — zero new dependencies:
  - **MQTT v3.1.1 Embedded Broker**: Wire codec + `Bun.listen` TCP server (`CONNECT`, `CONNACK`, `PUBLISH` QoS 0/1, `PUBACK`, `SUBSCRIBE`, `SUBACK`, `UNSUBSCRIBE`, `PINGREQ`, `DISCONNECT`), `+`/`#` topic wildcards, Retained Messages, Last Will & Testament (LWT), `onAuth`, `handle()` topic router, and `sseBridge()` using `c.sse()`.
  - **CoAP over UDP (RFC 7252)**: `CoapRouter` over `Bun.udpSocket` (`get`, `post`, `put`, `delete` with `:param` matching).
  - **CBOR Codec (RFC 8949)**: Pure TypeScript `encodeCBOR` / `decodeCBOR` supporting ints, `bigint`, floats, bytes, strings, arrays, and objects.
  - **IoT Gateway Helpers**: `ShadowStore` (desired/reported/delta with `$things/${id}/shadow/update/delta` MQTT sync) and `registerOTARoutes` (`/manifest.json` + Byte-Range `206` firmware downloads).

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
