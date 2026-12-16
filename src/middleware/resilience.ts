import { Middleware } from "../core/types";
import { ProblemDetail } from "../helpers";
import { MemoryStore, type Store } from "../store";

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

function randomHex(byteLen: number): string {
    const arr = new Uint8Array(byteLen);
    crypto.getRandomValues(arr);
    let out = "";
    for (let i = 0; i < arr.length; i++) {
        out += arr[i].toString(16).padStart(2, "0");
    }
    return out;
}

function isValidHex(s: string, len: number): boolean {
    return s.length === len && /^[0-9a-f]+$/.test(s) && !/^0+$/.test(s);
}

// ==================== 1. W3C Trace Context ====================

export const traceContext = (): Middleware => {
    return async (ctx, next) => {
        const incoming = (ctx.request.headers.get("traceparent") || "").trim();
        const parts = incoming.split("-");
        let traceId: string;
        let parentId = "";
        let flags = "01";

        if (parts.length === 4 && parts[0] === "00" && isValidHex(parts[1], 32) && isValidHex(parts[2], 16) && parts[3].length === 2) {
            traceId = parts[1];
            parentId = parts[2];
            flags = parts[3];
        } else {
            traceId = randomHex(16);
        }

        const spanId = randomHex(8);
        const outTp = `00-${traceId}-${spanId}-${flags}`;
        ctx.state.traceId = traceId;
        ctx.state.spanId = spanId;
        if (parentId) ctx.state.parentSpanId = parentId;
        ctx.state.traceparent = outTp;

        let res = await next();
        res = withHeader(res, "traceparent", outTp);
        const ts = ctx.request.headers.get("tracestate");
        if (ts) {
            ctx.state.tracestate = ts;
            res = withHeader(res, "tracestate", ts);
        }
        return res;
    };
};

// ==================== 2. Structured JSON Logger + Auto PII Redaction ====================

const DEFAULT_SENSITIVE = new Set([
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "password",
    "token",
    "secret",
]);

export interface StructuredLoggerOptions {
    sink?: (jsonLine: string) => void;
    sensitiveKeys?: string[];
}

export function redactPII(
    obj: Record<string, string>,
    extraKeys: string[] = []
): Record<string, string> {
    const extra = new Set(extraKeys.map((k) => k.toLowerCase()));
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
        const lk = k.toLowerCase();
        out[k] = DEFAULT_SENSITIVE.has(lk) || extra.has(lk) ? "[REDACTED]" : v;
    }
    return out;
}

export const structuredLogger = (options: StructuredLoggerOptions = {}): Middleware => {
    const sink = options.sink ?? ((line: string) => console.log(line));
    const extraKeys = options.sensitiveKeys ?? [];

    return async (ctx, next) => {
        const start = performance.now();
        const res = await next();
        const durationMs = Number((performance.now() - start).toFixed(2));
        const headersObj: Record<string, string> = {};
        ctx.request.headers.forEach((v, k) => {
            headersObj[k.toLowerCase()] = v;
        });

        const entry: Record<string, unknown> = {
            ts: new Date().toISOString(),
            level: res.status >= 500 ? "error" : "info",
            method: ctx.request.method,
            path: new URL(ctx.request.url).pathname,
            status: res.status,
            duration_ms: durationMs,
            headers: redactPII(headersObj, extraKeys),
        };
        if (ctx.state.traceId) entry.trace_id = ctx.state.traceId;
        if (ctx.state.spanId) entry.span_id = ctx.state.spanId;
        if (ctx.state.requestId) entry.request_id = ctx.state.requestId;

        sink(JSON.stringify(entry));
        return res;
    };
};

// ==================== 3. Idempotency-Key Middleware ====================

export interface IdempotencyOptions {
    ttlMs?: number;
    headerName?: string;
    store?: Store;
}

interface IdempotencyRecord {
    status: number;
    headers: [string, string][];
    body: ArrayBuffer | number[];
}

export const idempotency = (options: IdempotencyOptions = {}): Middleware => {
    const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
    const headerName = options.headerName ?? "Idempotency-Key";
    const store: Store = options.store ?? new MemoryStore();

    return async (ctx, next) => {
        const m = ctx.request.method;
        if (m !== "POST" && m !== "PUT" && m !== "PATCH") return next();
        const key = ctx.request.headers.get(headerName)?.trim();
        if (!key) return next();

        const path = new URL(ctx.request.url).pathname;
        const cacheKey = `${m}:${path}:${key}`;
        const hit = await store.get<IdempotencyRecord>(cacheKey);
        if (hit) {
            const headers = new Headers(hit.headers);
            headers.set("Idempotency-Replayed", "true");
            const body = hit.body instanceof ArrayBuffer ? hit.body : new Uint8Array(hit.body);
            return new Response(body, { status: hit.status, headers });
        }

        const res = await next();
        const body = await res.arrayBuffer();
        const hdrPairs: [string, string][] = [];
        res.headers.forEach((v, k) => hdrPairs.push([k, v]));
        const storedBody = options.store ? Array.from(new Uint8Array(body)) : body;
        await store.set<IdempotencyRecord>(cacheKey, { status: res.status, headers: hdrPairs, body: storedBody }, ttlMs);
        return new Response(body, { status: res.status, statusText: res.statusText, headers: new Headers(hdrPairs) });
    };
};

// ==================== 4. Concurrency Limiter (Load Shedding) ====================

export interface ConcurrencyLimiterOptions {
    maxInFlight: number;
    retryAfterSeconds?: number;
}

export const concurrencyLimiter = (options: ConcurrencyLimiterOptions): Middleware => {
    const max = Math.max(1, options.maxInFlight);
    const retryAfter = String(options.retryAfterSeconds ?? 1);
    let inFlight = 0;

    return async (_ctx, next) => {
        if (inFlight >= max) {
            const res = new ProblemDetail({
                status: 503,
                title: "Service Unavailable",
                detail: "Server concurrency limit reached; please retry",
            }).getResponse();
            return withHeader(res, "Retry-After", retryAfter);
        }
        inFlight++;
        try {
            return await next();
        } finally {
            inFlight--;
        }
    };
};

// ==================== 5. Circuit Breaker ====================

export class CircuitBreaker {
    private failures = 0;
    private openedAt: number | null = null;

    constructor(
        private readonly failureThreshold: number = 5,
        private readonly resetTimeoutMs: number = 30_000
    ) {}

    middleware(): Middleware {
        return async (_ctx, next) => {
            if (this.openedAt !== null) {
                if (Date.now() - this.openedAt < this.resetTimeoutMs) {
                    return new ProblemDetail({
                        status: 503,
                        title: "Service Unavailable",
                        detail: "Circuit breaker is open",
                    }).getResponse();
                }
            }

            try {
                const res = await next();
                if (res.status >= 500) {
                    this.recordFailure();
                } else {
                    this.reset();
                }
                return res;
            } catch (err) {
                this.recordFailure();
                throw err;
            }
        };
    }

    private recordFailure() {
        this.failures++;
        if (this.failures >= this.failureThreshold) {
            this.openedAt = Date.now();
        }
    }

    private reset() {
        this.failures = 0;
        this.openedAt = null;
    }
}

// ==================== 6. RFC 8594 Deprecation & Sunset Headers ====================

export interface DeprecationOptions {
    sunset: Date | string;
    successorLink?: string;
}

export const deprecation = (options: DeprecationOptions): Middleware => {
    const sunsetStr = options.sunset instanceof Date ? options.sunset.toUTCString() : options.sunset;
    const linkVal = options.successorLink ? `<${options.successorLink}>; rel="successor-version"` : null;

    return async (_ctx, next) => {
        let res = await next();
        res = withHeader(res, "Deprecation", "true");
        res = withHeader(res, "Sunset", sunsetStr);
        if (linkVal) res = withHeader(res, "Link", linkVal);
        return res;
    };
};
