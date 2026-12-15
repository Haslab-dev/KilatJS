# Changelog — KilatJS

## [0.2.0] - 2026-12-15

### Added
- **Full HonoJS v4 API Parity**:
  - App methods: `app.on()`, `app.basePath()`, `app.mount()`, `app.request()`, path-scoped `app.use("/api/*", mw)`.
  - Context facade: `c.req` (`param`, `query`, `queries`, `header`, `json`, `text`, `arrayBuffer`, `blob`, `parseBody`), `c.set/get/var`, `c.newResponse()`, `c.notFound()`, `c.cookie()`, `c.sse()`.
  - Built-in middlewares (`src/middleware/hono.ts` & `production.ts`): `basicAuth`, `bearerAuth`, `secureHeaders`, `csrf`, `etag` (native SHA-1), `prettyJSON`, `ipRestriction`, `cache`, `timing`, `recover`, `requestId`, `logger`, `rateLimit`, `timeout`, `compress` (native `Bun.gzipSync`), `serveStatic`.
  - Official helpers (`src/helpers/`): `HTTPException`, `getCookie`/`setCookie`/`deleteCookie`/`setSignedCookie`/`getSignedCookie`, `stream`/`streamText`/`streamSSE`, `html` tagged template + `raw`, `accepts`, `createFactory`.
- **Dependencies**: Upgraded to React 19.3, TypeScript 7.0, Tailwind CSS 4.3, and Bun 1.4 types.
- **Documentation Site**: GitHub Pages landing page, installation guide, API reference, tutorial, and examples.
