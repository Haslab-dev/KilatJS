import { Middleware } from "../core/types";

export interface CorsOptions {
    origin?: string | string[] | boolean | ((origin: string) => boolean | string);
    methods?: string[];
    allowedHeaders?: string[];
    exposedHeaders?: string[];
    credentials?: boolean;
    maxAge?: number;
}

/**
 * CORS Middleware for KilatJS (pre-computed headers + immutable Response safe)
 */
export const cors = (options: CorsOptions = {}): Middleware => {
    const originOpt = options.origin ?? "*";
    const methodsStr = (options.methods ?? ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"]).join(", ");
    const allowedHeadersStr = (options.allowedHeaders ?? ["Content-Type", "Authorization"]).join(", ");
    const exposedHeadersStr = options.exposedHeaders?.join(", ");
    const maxAgeStr = String(options.maxAge ?? 86400);
    const credentials = Boolean(options.credentials);
    const credentialsStr = String(credentials);

    const resolveOrigin = (reqOrigin: string | null): string | null => {
        if (originOpt === true) return reqOrigin || "*";
        if (originOpt === false) return null;
        if (typeof originOpt === "string") return originOpt;
        if (Array.isArray(originOpt)) {
            return reqOrigin && originOpt.includes(reqOrigin) ? reqOrigin : null;
        }
        if (typeof originOpt === "function" && reqOrigin) {
            const res = originOpt(reqOrigin);
            if (res === true) return reqOrigin;
            if (typeof res === "string") return res;
            return null;
        }
        return null;
    };

    return async (ctx, next) => {
        const allowOrigin = resolveOrigin(ctx.request.headers.get("Origin"));

        // Handle preflight
        if (ctx.request.method === "OPTIONS") {
            const headers: Record<string, string> = {
                "Access-Control-Allow-Methods": methodsStr,
                "Access-Control-Allow-Headers": allowedHeadersStr,
                "Access-Control-Max-Age": maxAgeStr,
                "Access-Control-Allow-Credentials": credentialsStr,
            };
            if (allowOrigin !== null) {
                headers["Access-Control-Allow-Origin"] = allowOrigin;
            }
            return new Response(null, { status: 204, headers });
        }

        let response = await next();

        const applyHeaders = (h: Headers) => {
            if (allowOrigin !== null) h.set("Access-Control-Allow-Origin", allowOrigin);
            h.set("Access-Control-Allow-Methods", methodsStr);
            h.set("Access-Control-Allow-Headers", allowedHeadersStr);
            if (exposedHeadersStr) h.set("Access-Control-Expose-Headers", exposedHeadersStr);
            if (credentials) h.set("Access-Control-Allow-Credentials", "true");
        };

        try {
            applyHeaders(response.headers);
            return response;
        } catch {
            // Response has immutable headers (e.g. Response.redirect or fetch proxy)
            const clonedHeaders = new Headers(response.headers);
            applyHeaders(clonedHeaders);
            return new Response(response.body, {
                status: response.status,
                statusText: response.statusText,
                headers: clonedHeaders,
            });
        }
    };
};
