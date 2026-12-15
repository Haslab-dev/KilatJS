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

// ==================== Basic Auth ====================

export interface BasicAuthOptions {
    username?: string;
    password?: string;
    realm?: string;
    verifyUser?: (username: string, password: string, ctx: RouteContext) => boolean | Promise<boolean>;
}

export const basicAuth = (options: BasicAuthOptions): Middleware => {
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
            } catch {
                // Invalid base64
            }
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": `Basic realm="${realm}"`,
            },
        });
    };
};

// ==================== Bearer Auth ====================

export interface BearerAuthOptions {
    token?: string | string[];
    prefix?: string;
    realm?: string;
    verifyToken?: (token: string, ctx: RouteContext) => boolean | Promise<boolean>;
}

export const bearerAuth = (options: BearerAuthOptions): Middleware => {
    const prefix = options.prefix ?? "Bearer";
    const realm = options.realm ?? "API";
    const allowed = Array.isArray(options.token)
        ? new Set(options.token)
        : options.token
            ? new Set([options.token])
            : null;

    return async (ctx, next) => {
        const auth = ctx.request.headers.get("authorization") || "";
        const matchPrefix = `${prefix} `;
        if (auth.startsWith(matchPrefix)) {
            const token = auth.slice(matchPrefix.length).trim();
            const ok = options.verifyToken
                ? await options.verifyToken(token, ctx)
                : Boolean(allowed && allowed.has(token));
            if (ok) {
                ctx.state.token = token;
                return next();
            }
        }
        return new Response(JSON.stringify({ error: "Unauthorized" }), {
            status: 401,
            headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": `${prefix} realm="${realm}"`,
            },
        });
    };
};

// ==================== Secure Headers ====================

export interface SecureHeadersOptions {
    xContentTypeOptions?: string | false;
    xFrameOptions?: string | false;
    referrerPolicy?: string | false;
    xXssProtection?: string | false;
    strictTransportSecurity?: string | false;
    contentSecurityPolicy?: string | false;
}

export const secureHeaders = (options: SecureHeadersOptions = {}): Middleware => {
    const pairs: [string, string][] = [];
    if (options.xContentTypeOptions !== false)
        pairs.push(["X-Content-Type-Options", options.xContentTypeOptions ?? "nosniff"]);
    if (options.xFrameOptions !== false)
        pairs.push(["X-Frame-Options", options.xFrameOptions ?? "SAMEORIGIN"]);
    if (options.referrerPolicy !== false)
        pairs.push(["Referrer-Policy", options.referrerPolicy ?? "no-referrer"]);
    if (options.xXssProtection !== false)
        pairs.push(["X-XSS-Protection", options.xXssProtection ?? "0"]);
    if (options.strictTransportSecurity !== false)
        pairs.push([
            "Strict-Transport-Security",
            options.strictTransportSecurity ?? "max-age=15552000; includeSubDomains",
        ]);
    if (options.contentSecurityPolicy)
        pairs.push(["Content-Security-Policy", options.contentSecurityPolicy]);

    return async (_ctx, next) => {
        let res = await next();
        for (const [k, v] of pairs) {
            res = withHeader(res, k, v);
        }
        return res;
    };
};

// ==================== CSRF ====================

export interface CsrfOptions {
    origin?: string | string[] | ((origin: string, ctx: RouteContext) => boolean);
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const csrf = (options: CsrfOptions = {}): Middleware => {
    return async (ctx, next) => {
        if (SAFE_METHODS.has(ctx.request.method)) {
            return next();
        }
        const origin = ctx.request.headers.get("origin");
        const secFetchSite = ctx.request.headers.get("sec-fetch-site");
        const reqOrigin = new URL(ctx.request.url).origin;

        let allowed = false;
        if (origin) {
            if (typeof options.origin === "string") {
                allowed = origin === options.origin;
            } else if (Array.isArray(options.origin)) {
                allowed = options.origin.includes(origin);
            } else if (typeof options.origin === "function") {
                allowed = options.origin(origin, ctx);
            } else {
                allowed = origin === reqOrigin;
            }
        } else if (secFetchSite === "same-origin" || secFetchSite === "none") {
            allowed = true;
        }

        if (!allowed) {
            return Response.json({ error: "CSRF validation failed" }, { status: 403 });
        }
        return next();
    };
};

// ==================== ETag ====================

export interface EtagOptions {
    weak?: boolean;
}

export const etag = (options: EtagOptions = {}): Middleware => {
    const weak = options.weak ?? false;
    return async (ctx, next) => {
        const res = await next();
        if (ctx.request.method !== "GET" && ctx.request.method !== "HEAD") {
            return res;
        }
        const raw = new Uint8Array(await res.arrayBuffer());
        const hasher = new Bun.CryptoHasher("sha1");
        hasher.update(raw);
        const hash = hasher.digest("hex");
        const tag = weak ? `W/"${hash}"` : `"${hash}"`;

        const headers = new Headers(res.headers);
        headers.set("ETag", tag);

        if (ctx.request.headers.get("if-none-match") === tag) {
            return new Response(null, { status: 304, headers });
        }
        return new Response(raw, {
            status: res.status,
            statusText: res.statusText,
            headers,
        });
    };
};

// ==================== Pretty JSON ====================

export interface PrettyJSONOptions {
    space?: number;
    query?: string;
}

export const prettyJSON = (options: PrettyJSONOptions = {}): Middleware => {
    const space = options.space ?? 2;
    const queryKey = options.query ?? "pretty";
    return async (ctx, next) => {
        const res = await next();
        const ct = res.headers.get("content-type") || "";
        if (!ct.includes("application/json")) return res;
        if (ctx.query.get(queryKey) === null) return res;

        try {
            const data = await res.json();
            const headers = new Headers(res.headers);
            headers.delete("content-length");
            return new Response(JSON.stringify(data, null, space), {
                status: res.status,
                statusText: res.statusText,
                headers,
            });
        } catch {
            return res;
        }
    };
};

// ==================== IP Restriction ====================

export interface IpRestrictionOptions {
    allowList?: string[];
    denyList?: string[];
    getIp?: (req: Request) => string;
}

export const ipRestriction = (options: IpRestrictionOptions = {}): Middleware => {
    const allowSet = options.allowList ? new Set(options.allowList) : null;
    const denySet = options.denyList ? new Set(options.denyList) : null;
    const getIp =
        options.getIp ??
        ((req: Request) =>
            req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
            req.headers.get("x-real-ip") ||
            "127.0.0.1");

    return async (ctx, next) => {
        const ip = getIp(ctx.request);
        if (denySet && denySet.has(ip)) {
            return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        if (allowSet && !allowSet.has(ip)) {
            return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        return next();
    };
};

// ==================== Server-Timing ====================

export const timing = (): Middleware => {
    return async (_ctx, next) => {
        const start = performance.now();
        const res = await next();
        const dur = (performance.now() - start).toFixed(2);
        return withHeader(res, "Server-Timing", `total;dur=${dur}`);
    };
};

// ==================== In-Memory Response Cache ====================

export interface CacheOptions {
    ttlMs?: number;
}

export const cache = (options: CacheOptions = {}): Middleware => {
    const ttlMs = options.ttlMs ?? 60_000;
    const store = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer; expiresAt: number }>();

    return async (ctx, next) => {
        if (ctx.request.method !== "GET") return next();
        const key = ctx.request.url;
        const now = Date.now();
        const hit = store.get(key);
        if (hit && now < hit.expiresAt) {
            const headers = new Headers(hit.headers);
            headers.set("X-Cache", "HIT");
            return new Response(hit.body, { status: hit.status, headers });
        }

        const res = await next();
        const body = await res.arrayBuffer();
        const hdrPairs: [string, string][] = [];
        res.headers.forEach((v, k) => hdrPairs.push([k, v]));
        if (res.status === 200) {
            store.set(key, { status: res.status, headers: hdrPairs, body, expiresAt: now + ttlMs });
        }
        const headers = new Headers(hdrPairs);
        headers.set("X-Cache", "MISS");
        return new Response(body, { status: res.status, statusText: res.statusText, headers });
    };
};
