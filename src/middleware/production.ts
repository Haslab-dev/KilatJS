import { resolve, sep } from "path";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";
import { Middleware } from "../core/types";
import type { Store } from "../store";

/**
 * Helper to safely clone and mutate headers on immutable Responses
 */
function withHeader(res: Response, name: string, value: string): Response {
    try {
        res.headers.set(name, value);
        return res;
    } catch {
        const headers = new Headers(res.headers);
        headers.set(name, value);
        return new Response(res.body, {
            status: res.status,
            statusText: res.statusText,
            headers,
        });
    }
}

export interface RecoverOptions {
    logError?: boolean;
    onError?: (error: unknown) => void;
}

/**
 * Panic / Exception Recovery middleware
 */
export const recover = (options: RecoverOptions = {}): Middleware => {
    const logError = options.logError ?? true;
    return async (_ctx, next) => {
        try {
            return await next();
        } catch (err: any) {
            if (options.onError) {
                options.onError(err);
            } else if (logError) {
                console.error("[KilatJS Recover]", err);
            }
            return Response.json(
                { error: err?.message || "Internal Server Error" },
                { status: 500 }
            );
        }
    };
};

export interface RequestIdOptions {
    headerName?: string;
    generator?: () => string;
}

/**
 * Request ID middleware (propagates or generates X-Request-ID)
 */
export const requestId = (options: RequestIdOptions = {}): Middleware => {
    const headerName = options.headerName ?? "X-Request-ID";
    const generator = options.generator ?? (() => crypto.randomUUID());

    return async (ctx, next) => {
        const id = ctx.request.headers.get(headerName) || generator();
        ctx.state.requestId = id;
        const res = await next();
        return withHeader(res, headerName, id);
    };
};

export interface LoggerOptions {
    sink?: (line: string) => void;
}

/**
 * Structured HTTP Request Logger middleware
 */
export const logger = (options: LoggerOptions = {}): Middleware => {
    const sink = options.sink ?? ((line: string) => console.log(line));
    return async (ctx, next) => {
        const start = performance.now();
        const res = await next();
        const elapsed = (performance.now() - start).toFixed(2);
        const url = new URL(ctx.request.url);
        sink(`[KilatJS] ${ctx.request.method} ${url.pathname} ${res.status} ${elapsed}ms`);
        return res;
    };
};

export interface RateLimitOptions {
    max?: number;
    windowMs?: number;
    keyGenerator?: (req: Request) => string;
    store?: Store;
}

/**
 * Fixed-window Rate Limiter middleware (in-memory by default, or backed by a custom Store)
 */
export const rateLimit = (options: RateLimitOptions = {}): Middleware => {
    const max = options.max ?? 100;
    const windowMs = options.windowMs ?? 60_000;
    const keyGenerator =
        options.keyGenerator ??
        ((req: Request) =>
            req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
            req.headers.get("x-real-ip") ||
            "global");

    const memStore = new Map<string, { count: number; resetAt: number }>();

    return async (ctx, next) => {
        const key = keyGenerator(ctx.request);
        let count: number;
        let retryAfterSec: number;

        if (options.store) {
            count = await options.store.incr(`ratelimit:${key}`, windowMs);
            retryAfterSec = Math.ceil(windowMs / 1000);
        } else {
            const now = Date.now();
            let entry = memStore.get(key);
            if (!entry || now >= entry.resetAt) {
                entry = { count: 0, resetAt: now + windowMs };
                memStore.set(key, entry);
            }
            entry.count++;
            count = entry.count;
            retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
        }

        const remaining = Math.max(0, max - count);

        if (count > max) {
            return Response.json(
                { error: "Too Many Requests" },
                {
                    status: 429,
                    headers: {
                        "X-RateLimit-Limit": String(max),
                        "X-RateLimit-Remaining": "0",
                        "Retry-After": String(retryAfterSec),
                    },
                }
            );
        }

        const res = await next();
        return withHeader(
            withHeader(res, "X-RateLimit-Limit", String(max)),
            "X-RateLimit-Remaining",
            String(remaining)
        );
    };
};

export interface TimeoutOptions {
    ms?: number;
}

/**
 * Request Timeout middleware (returns 504 Gateway Timeout if handler exceeds ms)
 */
export const timeout = (options: TimeoutOptions = {}): Middleware => {
    const ms = options.ms ?? 5000;
    return async (_ctx, next) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                next(),
                new Promise<Response>((resolveRes) => {
                    timer = setTimeout(() => {
                        resolveRes(
                            Response.json({ error: "Gateway Timeout" }, { status: 504 })
                        );
                    }, ms);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    };
};

export interface CompressOptions {
    minBytes?: number;
    /** Brotli compression quality (0-11, default: 4 for fast streaming responses) */
    brotliQuality?: number;
}

/**
 * Multi-encoding Compression middleware using Bun 1.5's native Zstd, Brotli (30x faster), Gzip, and Deflate.
 */
export const compress = (options: CompressOptions = {}): Middleware => {
    const minBytes = options.minBytes ?? 256;
    const brotliQuality = options.brotliQuality ?? 4;
    return async (ctx, next) => {
        const res = await next();
        const acceptEncoding = ctx.request.headers.get("accept-encoding") || "";
        if (res.headers.has("content-encoding")) {
            return res;
        }

        const wantsZstd = acceptEncoding.includes("zstd") && typeof (Bun as any).zstdCompressSync === "function";
        const wantsBrotli = acceptEncoding.includes("br");
        const wantsGzip = acceptEncoding.includes("gzip");
        const wantsDeflate = acceptEncoding.includes("deflate");
        if (!wantsZstd && !wantsBrotli && !wantsGzip && !wantsDeflate) {
            return res;
        }

        const raw = new Uint8Array(await res.arrayBuffer());
        if (raw.byteLength < minBytes) {
            return new Response(raw, {
                status: res.status,
                statusText: res.statusText,
                headers: res.headers,
            });
        }

        let compressed: Uint8Array;
        let encoding: string;
        if (wantsZstd) {
            compressed = (Bun as any).zstdCompressSync(raw);
            encoding = "zstd";
        } else if (wantsBrotli) {
            compressed = brotliCompressSync(raw, {
                params: {
                    [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality,
                },
            });
            encoding = "br";
        } else if (wantsGzip) {
            compressed = Bun.gzipSync(raw);
            encoding = "gzip";
        } else {
            compressed = Bun.deflateSync(raw);
            encoding = "deflate";
        }

        const headers = new Headers(res.headers);
        headers.set("Content-Encoding", encoding);
        headers.set("Vary", "Accept-Encoding");
        headers.delete("Content-Length");

        return new Response(compressed as any, {
            status: res.status,
            statusText: res.statusText,
            headers,
        });
    };
};

export interface ServeStaticOptions {
    root: string;
    prefix?: string;
    index?: string;
}

/**
 * Static File Serving middleware with strict path-traversal protection
 */
export const serveStatic = (options: ServeStaticOptions): Middleware => {
    const rootDir = resolve(options.root);
    const prefix = options.prefix ? options.prefix.replace(/\/+$/, "") : "";
    const indexFile = options.index ?? "index.html";

    return async (ctx, next) => {
        if (ctx.request.method !== "GET" && ctx.request.method !== "HEAD") {
            return next();
        }

        const pathname = new URL(ctx.request.url).pathname;
        if (prefix && !pathname.startsWith(prefix)) {
            return next();
        }

        let relPath = prefix ? pathname.slice(prefix.length) : pathname;
        try {
            relPath = decodeURIComponent(relPath);
        } catch {
            return Response.json({ error: "Bad Request" }, { status: 400 });
        }

        if (relPath.includes("\0") || relPath.includes("..")) {
            return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const trimmed = relPath.replace(/^\/+/, "") || indexFile;
        const target = resolve(rootDir, trimmed);

        if (target !== rootDir && !target.startsWith(rootDir + sep)) {
            return Response.json({ error: "Forbidden" }, { status: 403 });
        }

        const file = Bun.file(target);
        if (await file.exists()) {
            const total = file.size;
            const range = ctx.request.headers.get("range");
            if (range && range.startsWith("bytes=")) {
                const [sStr, eStr] = range.slice(6).split("-");
                const start = parseInt(sStr, 10);
                const end = eStr ? Math.min(parseInt(eStr, 10), total - 1) : total - 1;
                if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || end < start) {
                    return new Response(null, {
                        status: 416,
                        headers: { "Content-Range": `bytes */${total}` },
                    });
                }
                return new Response(file.slice(start, end + 1), {
                    status: 206,
                    headers: {
                        "Accept-Ranges": "bytes",
                        "Content-Range": `bytes ${start}-${end}/${total}`,
                        "Content-Type": file.type || "application/octet-stream",
                    },
                });
            }
            return new Response(file, {
                headers: {
                    "Accept-Ranges": "bytes",
                    "Content-Type": file.type || "application/octet-stream",
                },
            });
        }

        return next();
    };
};
