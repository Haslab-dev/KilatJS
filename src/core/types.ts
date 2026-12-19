// Core types for KilatJS framework

/**
 * Route rendering modes:
 * - "static": Pre-built at build time (SSG) - for known, unchanging paths
 * - "ssr": Server-rendered on each request - for dynamic content
 * - "api": Pure server handler, no HTML rendering - for API endpoints
 */
export type RenderMode = "static" | "ssr" | "api";
export type UIFramework = "react" | "htmx";

/**
 * Middleware function type
 */
export type Middleware = (ctx: RouteContext, next: () => Promise<Response>) => Promise<Response>;

/**
 * Middleware config for path matching
 */
export interface MiddlewareConfig {
    matcher?: string | string[];
}

/**
 * Middleware module structure (middleware.ts)
 */
export interface MiddlewareModule {
    middleware: Middleware;
    config?: MiddlewareConfig;
}

/**
 * Route type classification for build/runtime decisions:
 * - "static": Routes without dynamic segments, built at compile time
 * - "dynamic": Routes with [param] segments, rendered at runtime
 * - "api": Routes under /api/*, server-only handlers
 */
export type RouteType = "static" | "dynamic" | "api";

export interface RouteMeta {
    title?: string;
    description?: string;
    robots?: string;
    canonical?: string;
    ogTitle?: string;
    ogDescription?: string;
    ogImage?: string;
    twitterCard?: "summary" | "summary_large_image";
    [key: string]: any;
}

export interface RouteContext<
    TParams extends Record<string, string> = Record<string, string>,
    TBody = any
> {
    request: Request;
    params: TParams;
    query: URLSearchParams;
    state: ServerGlobalState;
    body?: TBody;
    json?: (data: any, status?: number) => Response;
    text?: (data: string, status?: number) => Response;
    html?: (data: string, status?: number) => Response;
    redirect?: (url: string, status?: number) => Response;
    header?: (name: string, value: string) => void;
    status?: (code: number) => void;
}

export interface ServerGlobalState {
    [key: string]: any;
}

export interface RouteExports {
    mode?: RenderMode;
    ui?: UIFramework;
    load?: (ctx: RouteContext) => Promise<any> | any;
    meta?: RouteMeta;
    getStaticPaths?: () => Promise<string[]> | string[];
    /** Client-side script function - auto-injected into page, runs in browser */
    clientScript?: () => void;
    /** Route-specific middlewares */
    middlewares?: Middleware[];
    POST?: (ctx: RouteContext) => Promise<Response> | Response;
    PUT?: (ctx: RouteContext) => Promise<Response> | Response;
    DELETE?: (ctx: RouteContext) => Promise<Response> | Response;
    PATCH?: (ctx: RouteContext) => Promise<Response> | Response;
    default: (props: PageProps) => any;
}

export interface PageProps {
    data: any;
    params: Record<string, string>;
    state: ServerGlobalState;
}

export interface RouteMatch {
    route: string;
    params: Record<string, string>;
    exports: RouteExports;
    routeType: RouteType;
}

export interface TailwindConfig {
    enabled: boolean;
    inputPath?: string;
    cssPath: string;
    configPath?: string;
}

export interface AOTConfig {
    /** Output path for the compiled executable (default: "<outDir>/server" or "<outDir>/server.aot") */
    outfile?: string;
    /** Extra files or directories to embed via --asset */
    assets?: string[];
    /** Remove unused Bun/Node.js APIs (--trim) */
    trim?: boolean;
    /** Emit only compiled code without bundling the Bun runtime (--no-compile-runtime) */
    noCompileRuntime?: boolean;
    /** Allow dynamic import()/require() to load modules from disk (--aot-allow-code-from-disk) */
    allowCodeFromDisk?: boolean;
    /** Target platform for cross-compilation (e.g., "bun-linux-x64", "bun-darwin-arm64") */
    target?: string;
    /** AOT slow-path analysis report (e.g., "json", "guards", "trim") */
    explain?: string;
    /** Memory safety hardening mode */
    harden?: "proof-checks" | "bounds-checks";
    /** Strip function names and source locations into <outfile>.map */
    obfuscate?: boolean;
    /** Enable production mode (default: true in Bun 1.5) */
    production?: boolean;
    /** Disable embedding function source text */
    noFunctionSource?: boolean;
    /** Record profile order file at runtime */
    recordOrder?: boolean;
    /** Profile order file(s) to optimize code/data layout */
    order?: string[];
}

export interface KilatConfig {
    /** App source directory (e.g., "./src"). Auto-detects routes/ or pages/ inside */
    appDir: string;
    outDir: string;
    port?: number;
    hostname?: string;
    dev?: boolean;
    publicDir?: string;
    tailwind?: TailwindConfig;
    /** Entry point for React client hydration (e.g., "index.tsx") */
    clientEntry?: string;
    /** Base route for the client app (e.g., "/" or "/client") */
    clientRoute?: string;
    /** Whether SSR index route should take precedence at root (default: true) */
    ssrRoot?: boolean;
    /** Global middlewares applied to all routes */
    middlewares?: Middleware[];
    /** Enable HTTP/2 in Bun.serve (Bun 1.5+) */
    http2?: boolean;
    /** Enable HTTP/3 (QUIC) in Bun.serve (requires tls) */
    http3?: boolean;
    /** Enable/disable HTTP/1.1 in Bun.serve (default: true) */
    http1?: boolean;
    /** TLS configuration for HTTPS / HTTP/2 ALPN / HTTP/3 */
    tls?: any;
    /** Connection idle timeout in seconds */
    idleTimeout?: number;
    /** Bun 1.5 Ahead-of-Time (AOT) compilation options */
    aot?: AOTConfig;
}

// Helper type for loader data
export type LoaderData<T extends (...args: any) => any> = Awaited<ReturnType<T>>;

/**
 * Pluggable View Engine interface for KilatJS
 */
export interface ViewEngine {
    render(name: string, data?: Record<string, any>): string | Promise<string>;
}

/**
 * Route inspection metadata returned by app.routes()
 */
export interface RouteInfo {
    method: string;
    path: string;
    name?: string;
    domain?: string;
    constraints?: Record<string, string>;
}