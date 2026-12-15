// Pure Web Standard Edge entrypoint for KilatJS (Cloudflare Workers, Deno, Bun, Node 22+)
// Zero `node:*` imports and zero `Bun.*` APIs.

export { default as KilatJS, default, KilatContext } from "../core/kilat";
export type {
    ExecutionContextLike,
    KilatEnv,
    KilatMiddleware,
    KilatReq,
    SetCookieOptions,
    StandardSchemaV1,
    Handler,
    ErrorHandler,
    RouteOptions,
} from "../core/kilat";
export * from "../middleware/cors";
export * from "../middleware/jwt";
export * from "../middleware/swagger";
export * from "../middleware/resilience";
export * from "../helpers";
export * from "../core/types";

import { Middleware, RouteContext } from "../core/types";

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

export const recover = (options: { logError?: boolean; onError?: (err: unknown) => void } = {}): Middleware => {
    const logError = options.logError ?? true;
    return async (_ctx, next) => {
        try {
            return await next();
        } catch (err: any) {
            if (options.onError) options.onError(err);
            else if (logError) console.error("[KilatJS Edge Recover]", err);
            return Response.json({ error: err?.message || "Internal Server Error" }, { status: 500 });
        }
    };
};

export const requestId = (options: { headerName?: string; generator?: () => string } = {}): Middleware => {
    const headerName = options.headerName ?? "X-Request-ID";
    const generator = options.generator ?? (() => crypto.randomUUID());
    return async (ctx, next) => {
        const id = ctx.request.headers.get(headerName) || generator();
        ctx.state.requestId = id;
        return withHeader(await next(), headerName, id);
    };
};

export const logger = (options: { sink?: (line: string) => void } = {}): Middleware => {
    const sink = options.sink ?? ((line: string) => console.log(line));
    return async (ctx, next) => {
        const start = performance.now();
        const res = await next();
        const elapsed = (performance.now() - start).toFixed(2);
        sink(`[KilatJS] ${ctx.request.method} ${new URL(ctx.request.url).pathname} ${res.status} ${elapsed}ms`);
        return res;
    };
};

export const timeout = (options: { ms?: number } = {}): Middleware => {
    const ms = options.ms ?? 5000;
    return async (_ctx, next) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                next(),
                new Promise<Response>((resolveRes) => {
                    timer = setTimeout(() => resolveRes(Response.json({ error: "Gateway Timeout" }, { status: 504 })), ms);
                }),
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    };
};

/** Web Standard Gzip Compression middleware using CompressionStream (Cloudflare Workers / Edge safe) */
export const compress = (): Middleware => {
    return async (ctx, next) => {
        const res = await next();
        const ae = ctx.request.headers.get("accept-encoding") || "";
        if (!ae.includes("gzip") || res.headers.has("content-encoding") || !res.body) {
            return res;
        }
        if (typeof CompressionStream === "undefined") return res;
        const headers = new Headers(res.headers);
        headers.set("Content-Encoding", "gzip");
        headers.set("Vary", "Accept-Encoding");
        headers.delete("Content-Length");
        return new Response(res.body.pipeThrough(new CompressionStream("gzip")), {
            status: res.status,
            statusText: res.statusText,
            headers,
        });
    };
};

/** Web Standard ETag middleware using crypto.subtle SHA-1 (Cloudflare Workers / Edge safe) */
export const etag = (options: { weak?: boolean } = {}): Middleware => {
    const weak = options.weak ?? false;
    return async (ctx, next) => {
        const res = await next();
        if (ctx.request.method !== "GET" && ctx.request.method !== "HEAD") return res;
        const buf = await res.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-1", buf);
        const hex = Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
        const tag = weak ? `W/"${hex}"` : `"${hex}"`;
        const headers = new Headers(res.headers);
        headers.set("ETag", tag);
        if (ctx.request.headers.get("if-none-match") === tag) {
            return new Response(null, { status: 304, headers });
        }
        return new Response(buf, { status: res.status, statusText: res.statusText, headers });
    };
};

export const basicAuth = (options: {
    username?: string;
    password?: string;
    realm?: string;
    verifyUser?: (u: string, p: string, ctx: RouteContext) => boolean | Promise<boolean>;
}): Middleware => {
    const realm = options.realm ?? "Secure Area";
    return async (ctx, next) => {
        const auth = ctx.request.headers.get("authorization");
        if (auth && auth.startsWith("Basic ")) {
            try {
                const decoded = atob(auth.slice(6));
                const sep = decoded.indexOf(":");
                if (sep > 0) {
                    const user = decoded.slice(0, sep);
                    const pass = decoded.slice(sep + 1);
                    const ok = options.verifyUser
                        ? await options.verifyUser(user, pass, ctx)
                        : user === options.username && pass === options.password;
                    if (ok) {
                        ctx.state.username = user;
                        return next();
                    }
                }
            } catch {}
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: { "Content-Type": "application/json", "WWW-Authenticate": `Basic realm="${realm}"` },
        });
    };
};

export const bearerAuth = (options: {
    token?: string | string[];
    prefix?: string;
    verifyToken?: (token: string, ctx: RouteContext) => boolean | Promise<boolean>;
}): Middleware => {
    const prefix = `${options.prefix ?? "Bearer"} `;
    const allowed = Array.isArray(options.token) ? new Set(options.token) : options.token ? new Set([options.token]) : null;
    return async (ctx, next) => {
        const auth = ctx.request.headers.get("authorization") || "";
        if (auth.startsWith(prefix)) {
            const token = auth.slice(prefix.length).trim();
            const ok = options.verifyToken ? await options.verifyToken(token, ctx) : Boolean(allowed?.has(token));
            if (ok) {
                ctx.state.token = token;
                return next();
            }
        }
        return Response.json({ error: "Unauthorized" }, { status: 401 });
    };
};

export const secureHeaders = (): Middleware => {
    return async (_ctx, next) => {
        let res = await next();
        res = withHeader(res, "X-Content-Type-Options", "nosniff");
        res = withHeader(res, "X-Frame-Options", "SAMEORIGIN");
        res = withHeader(res, "Referrer-Policy", "no-referrer");
        res = withHeader(res, "X-XSS-Protection", "0");
        res = withHeader(res, "Strict-Transport-Security", "max-age=15552000; includeSubDomains");
        return res;
    };
};

export const timing = (): Middleware => {
    return async (_ctx, next) => {
        const start = performance.now();
        const res = await next();
        return withHeader(res, "Server-Timing", `total;dur=${(performance.now() - start).toFixed(2)}`);
    };
};

/** Kubernetes-style liveness (/livez) and readiness (/readyz) healthcheck middleware */
export const healthcheck = (options: { liveness?: string; readiness?: string } = {}): Middleware => {
    const live = options.liveness ?? "/livez";
    const ready = options.readiness ?? "/readyz";
    return async (ctx, next) => {
        if (ctx.request.method === "GET") {
            const p = new URL(ctx.request.url).pathname;
            if (p === live || p === ready) {
                return new Response("ok", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" } });
            }
        }
        return next();
    };
};

/** Prometheus-compatible /metrics middleware (Edge + Bun compatible) */
export const metrics = (options: { path?: string } = {}): Middleware => {
    const metricsPath = options.path ?? "/metrics";
    const store = new Map<string, { count: number; dur: number }>();

    return async (ctx, next) => {
        const p = new URL(ctx.request.url).pathname;
        if (ctx.request.method === "GET" && p === metricsPath) {
            let out = "# HELP kilat_http_requests_total Total HTTP requests processed\n# TYPE kilat_http_requests_total counter\n";
            for (const [k, v] of store.entries()) {
                const [method, path, status] = k.split("\0");
                out += `kilat_http_requests_total{method="${method}",path="${path}",status="${status}"} ${v.count}\n`;
            }
            out += "# HELP kilat_http_request_duration_seconds_sum Total HTTP request duration in seconds\n# TYPE kilat_http_request_duration_seconds_sum counter\n";
            for (const [k, v] of store.entries()) {
                const [method, path, status] = k.split("\0");
                out += `kilat_http_request_duration_seconds_sum{method="${method}",path="${path}",status="${status}"} ${v.dur.toFixed(6)}\n`;
            }
            return new Response(out, {
                status: 200,
                headers: { "Content-Type": "text/plain; version=0.0.4; charset=utf-8" },
            });
        }

        const start = performance.now();
        const res = await next();
        const durSec = (performance.now() - start) / 1000;
        const key = `${ctx.request.method}\0${p}\0${res.status}`;
        const cur = store.get(key) ?? { count: 0, dur: 0 };
        cur.count += 1;
        cur.dur += durSec;
        store.set(key, cur);
        return res;
    };
};
