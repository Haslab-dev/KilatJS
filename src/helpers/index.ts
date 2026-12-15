import KilatJS, { KilatContext, Handler } from "../core/kilat";
import { Middleware, RouteContext } from "../core/types";

// ==================== HTTPException (Hono parity) ====================

export interface HTTPExceptionOptions {
    res?: Response;
    message?: string;
    cause?: unknown;
}

export class HTTPException extends Error {
    readonly status: number;
    readonly res?: Response;

    constructor(status: number = 500, options: HTTPExceptionOptions = {}) {
        super(options.message ?? `HTTP Error ${status}`);
        this.name = "HTTPException";
        this.status = status;
        this.res = options.res;
    }

    getResponse(): Response {
        if (this.res) return this.res;
        return Response.json({ error: this.message }, { status: this.status });
    }
}

// ==================== RFC 7807 Problem Details ====================

export interface ProblemDetailInit {
    type?: string;
    title?: string;
    status: number;
    detail?: string;
    instance?: string;
    extensions?: Record<string, unknown>;
}

export class ProblemDetail extends Error {
    readonly type: string;
    readonly title: string;
    readonly status: number;
    readonly detail?: string;
    readonly instance?: string;
    readonly extensions?: Record<string, unknown>;

    constructor(init: ProblemDetailInit) {
        super(init.detail ?? init.title ?? `HTTP Error ${init.status}`);
        this.name = "ProblemDetail";
        this.status = init.status;
        this.type = init.type ?? `https://httpstatuses.com/${init.status}`;
        this.title = init.title ?? `HTTP ${init.status}`;
        this.detail = init.detail;
        this.instance = init.instance;
        this.extensions = init.extensions;
    }

    getResponse(): Response {
        const payload: Record<string, unknown> = {
            type: this.type,
            title: this.title,
            status: this.status,
        };
        if (this.detail) payload.detail = this.detail;
        if (this.instance) payload.instance = this.instance;
        if (this.extensions) payload.extensions = this.extensions;
        return new Response(JSON.stringify(payload), {
            status: this.status,
            headers: { "Content-Type": "application/problem+json" },
        });
    }
}

// ==================== Cookie Helpers (hono/cookie parity) ====================

export interface CookieOptions {
    domain?: string;
    expires?: Date;
    httpOnly?: boolean;
    maxAge?: number;
    path?: string;
    sameSite?: "Strict" | "Lax" | "None";
    secure?: boolean;
}

export function getCookie(c: RouteContext): Record<string, string>;
export function getCookie(c: RouteContext, name: string): string | undefined;
export function getCookie(c: RouteContext, name?: string): any {
    const raw = c.request.headers.get("cookie") || "";
    const map: Record<string, string> = {};
    for (const part of raw.split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = decodeURIComponent(part.slice(idx + 1).trim());
        map[k] = v;
    }
    return name === undefined ? map : map[name];
}

function serializeCookie(name: string, value: string, opt: CookieOptions = {}): string {
    let str = `${name}=${encodeURIComponent(value)}`;
    if (opt.maxAge !== undefined) str += `; Max-Age=${Math.floor(opt.maxAge)}`;
    if (opt.domain) str += `; Domain=${opt.domain}`;
    if (opt.path) str += `; Path=${opt.path}`;
    if (opt.expires) str += `; Expires=${opt.expires.toUTCString()}`;
    if (opt.httpOnly) str += "; HttpOnly";
    if (opt.secure) str += "; Secure";
    if (opt.sameSite) str += `; SameSite=${opt.sameSite}`;
    return str;
}

export function setCookie(c: KilatContext, name: string, value: string, opt?: CookieOptions): void {
    c.appendHeader("Set-Cookie", serializeCookie(name, value, opt));
}

export function deleteCookie(c: KilatContext, name: string, opt: CookieOptions = {}): void {
    setCookie(c, name, "", { ...opt, maxAge: 0, expires: new Date(0) });
}

function bytesToBase64Url(bytes: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmacSign(value: string, secret: string): Promise<string> {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        enc.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(value));
    return bytesToBase64Url(new Uint8Array(sig));
}

export async function setSignedCookie(
    c: KilatContext,
    name: string,
    value: string,
    secret: string,
    opt?: CookieOptions
): Promise<void> {
    const sig = await hmacSign(value, secret);
    setCookie(c, name, `${value}.${sig}`, opt);
}

export async function getSignedCookie(
    c: RouteContext,
    secret: string,
    name: string
): Promise<string | false | undefined> {
    const raw = getCookie(c, name);
    if (raw === undefined) return undefined;
    const dot = raw.lastIndexOf(".");
    if (dot === -1) return false;
    const val = raw.slice(0, dot);
    const sig = raw.slice(dot + 1);
    const expected = await hmacSign(val, secret);
    return sig === expected ? val : false;
}

// ==================== Streaming Helpers (hono/streaming parity) ====================

export interface StreamWriter {
    write: (chunk: string | Uint8Array) => Promise<void>;
    writeln: (line: string) => Promise<void>;
    sleep: (ms: number) => Promise<void>;
    close: () => void;
}

export interface SSEMessage {
    data: string;
    event?: string;
    id?: string;
    retry?: number;
}

export interface SSEWriter extends StreamWriter {
    writeSSE: (msg: SSEMessage) => Promise<void>;
}

export function stream(
    c: KilatContext,
    cb: (s: StreamWriter) => Promise<void>,
    contentType: string = "application/octet-stream"
): Response {
    const encoder = new TextEncoder();
    const readable = new ReadableStream<Uint8Array>({
        async start(controller) {
            let closed = false;
            const writer: StreamWriter = {
                async write(chunk) {
                    if (closed) return;
                    controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
                },
                async writeln(line) {
                    if (closed) return;
                    controller.enqueue(encoder.encode(line + "\n"));
                },
                sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
                close() {
                    if (!closed) {
                        closed = true;
                        controller.close();
                    }
                },
            };
            try {
                await cb(writer);
            } finally {
                writer.close();
            }
        },
    });
    return c.newResponse(readable, 200, { "Content-Type": contentType });
}

export function streamText(c: KilatContext, cb: (s: StreamWriter) => Promise<void>): Response {
    return stream(c, cb, "text/plain; charset=utf-8");
}

export function streamSSE(c: KilatContext, cb: (s: SSEWriter) => Promise<void>): Response {
    const encoder = new TextEncoder();
    const readable = new ReadableStream<Uint8Array>({
        async start(controller) {
            let closed = false;
            const writer: SSEWriter = {
                async write(chunk) {
                    if (closed) return;
                    controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
                },
                async writeln(line) {
                    if (closed) return;
                    controller.enqueue(encoder.encode(line + "\n"));
                },
                async writeSSE(msg) {
                    if (closed) return;
                    let out = "";
                    if (msg.id) out += `id: ${msg.id}\n`;
                    if (msg.event) out += `event: ${msg.event}\n`;
                    if (msg.retry !== undefined) out += `retry: ${msg.retry}\n`;
                    for (const line of msg.data.split("\n")) {
                        out += `data: ${line}\n`;
                    }
                    out += "\n";
                    controller.enqueue(encoder.encode(out));
                },
                sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
                close() {
                    if (!closed) {
                        closed = true;
                        controller.close();
                    }
                },
            };
            try {
                await cb(writer);
            } finally {
                writer.close();
            }
        },
    });
    return c.newResponse(readable, 200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
}

// ==================== HTML Tagged Template (hono/html parity) ====================

class RawHtml {
    constructor(public readonly value: string) {}
    toString() {
        return this.value;
    }
}

export function raw(value: string): RawHtml {
    return new RawHtml(value);
}

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): string {
    let out = "";
    for (let i = 0; i < strings.length; i++) {
        out += strings[i];
        if (i < values.length) {
            const v = values[i];
            if (v instanceof RawHtml) {
                out += v.value;
            } else if (v !== null && v !== undefined) {
                out += escapeHtml(String(v));
            }
        }
    }
    return out;
}

// ==================== Accepts (hono/accepts parity) ====================

export interface AcceptsOptions {
    header: string;
    supports: string[];
    default: string;
}

export function accepts(c: RouteContext, options: AcceptsOptions): string {
    const rawHeader = c.request.headers.get(options.header);
    if (!rawHeader || rawHeader.includes("*/*") || rawHeader === "*") {
        return options.default;
    }
    const lower = rawHeader.toLowerCase();
    for (const candidate of options.supports) {
        if (lower.includes(candidate.toLowerCase())) {
            return candidate;
        }
    }
    return options.default;
}

// ==================== Factory (hono/factory parity) ====================

export function createFactory() {
    return {
        createApp: () => new KilatJS(),
        createMiddleware: (mw: Middleware): Middleware => mw,
        createHandlers: (...handlers: Handler[]): Handler[] => handlers,
    };
}
