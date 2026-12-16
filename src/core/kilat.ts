import { Middleware, RouteContext, ServerGlobalState } from "./types";

/**
 * Standard Schema V1 interface (compatible with Zod, Valibot, ArkType, TypeBox, etc.)
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
    readonly "~standard": {
        readonly version: 1;
        readonly vendor: string;
        readonly validate: (value: unknown) =>
            | { readonly value: Output; readonly issues?: undefined }
            | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<unknown> }> }
            | Promise<
                  | { readonly value: Output; readonly issues?: undefined }
                  | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<unknown> }> }
              >;
    };
}

/**
 * Infer path parameter keys from route path string (e.g. "/users/:id/posts/[postId]")
 */
export type ExtractParams<Path extends string> =
    Path extends `${string}:${infer Param}/${infer Rest}`
        ? { [K in Param | keyof ExtractParams<`/${Rest}`>]: string }
        : Path extends `${string}:${infer Param}`
            ? { [K in Param]: string }
            : Path extends `${string}[${infer Param}]/${infer Rest}`
                ? { [K in Param | keyof ExtractParams<`/${Rest}`>]: string }
                : Path extends `${string}[${infer Param}]`
                    ? { [K in Param]: string }
                    : Record<string, string>;

export type TypedContext<
    Path extends string = string,
    TBody = any
> = KilatContext<ExtractParams<Path>, TBody>;

export type Handler<
    TParams extends Record<string, string> = Record<string, string>,
    TBody = any,
    TResponse = any,
    TEnv = Record<string, any>
> = (ctx: KilatContext<TParams, TBody, TEnv>) => TResponse | Promise<TResponse>;

export type KilatMiddleware<TEnv = Record<string, any>> = (
    ctx: KilatContext<Record<string, string>, any, TEnv>,
    next: () => Promise<Response>
) => Response | Promise<Response>;

export type ErrorHandler<TEnv = Record<string, any>> = (
    error: unknown,
    ctx: KilatContext<Record<string, string>, any, TEnv>
) => Response | Promise<Response>;

export interface RouteOptions<TBody = any> {
    body?: StandardSchemaV1<unknown, TBody> | any;
    query?: StandardSchemaV1<unknown, any>;
    params?: StandardSchemaV1<unknown, any>;
    parseBody?: boolean;
    response?: any;
    summary?: string;
    description?: string;
    tags?: string[];
}

export interface WebSocketHandlers<T = any> {
    open?: (ws: any) => void | Promise<void>;
    message: (ws: any, message: string | Buffer) => void | Promise<void>;
    close?: (ws: any, code: number, reason: string) => void | Promise<void>;
    drain?: (ws: any) => void | Promise<void>;
}

interface CompiledRoute {
    method: string;
    path: string;
    normalizedPath: string;
    pattern: RegExp;
    paramNames: string[];
    handler: Handler<any, any, any>;
    middlewares: Middleware[];
    options?: RouteOptions;
    shouldParseBody: boolean;
    bodySchema: StandardSchemaV1 | null;
    querySchema: StandardSchemaV1 | null;
    paramsSchema: StandardSchemaV1 | null;
    zeroArg: boolean;
}

interface TrieNode {
    staticChildren: Map<string, TrieNode> | null;
    paramChild: TrieNode | null;
    paramName: string | null;
    wildcardChild: TrieNode | null;
    catchAllRoute: CompiledRoute | null;
    route: CompiledRoute | null;
}

function createTrieNode(): TrieNode {
    return {
        staticChildren: null,
        paramChild: null,
        paramName: null,
        wildcardChild: null,
        catchAllRoute: null,
        route: null,
    };
}

const EMPTY_PARAMS: Record<string, string> = {};

function isStandardSchema(val: unknown): val is StandardSchemaV1 {
    return val !== null && typeof val === "object" && "~standard" in val;
}

export interface KilatReq<TParams extends Record<string, string> = Record<string, string>> {
    readonly raw: Request;
    readonly url: string;
    readonly method: string;
    readonly path: string;
    param(): TParams;
    param(key: string): string | undefined;
    query(): Record<string, string>;
    query(key: string): string | undefined;
    queries(key: string): string[];
    header(): Record<string, string>;
    header(name: string): string | undefined;
    json<T = any>(): Promise<T>;
    text(): Promise<string>;
    arrayBuffer(): Promise<ArrayBuffer>;
    blob(): Promise<Blob>;
    formData(): Promise<FormData>;
    parseBody(): Promise<Record<string, string | File>>;
}

export interface SetCookieOptions {
    domain?: string;
    expires?: Date;
    httpOnly?: boolean;
    maxAge?: number;
    path?: string;
    sameSite?: "Strict" | "Lax" | "None";
    secure?: boolean;
}

export interface ExecutionContextLike {
    waitUntil(promise: Promise<any>): void;
    passThroughOnException?(): void;
}

export interface KilatEnv {
    Bindings?: Record<string, any>;
    Variables?: Record<string, any>;
}

/**
 * Lightweight RouteContext with lazy query, state, headers, edge env/executionCtx, and response helpers
 */
export class KilatContext<
    TParams extends Record<string, string> = Record<string, string>,
    TBody = any,
    TEnv = Record<string, any>
> implements RouteContext<TParams, TBody> {
    request: Request;
    params: TParams;
    body: TBody;
    env: TEnv;
    executionCtx: ExecutionContextLike | undefined;
    private _query: URLSearchParams | undefined;
    private _state: ServerGlobalState | undefined;
    private _status: number | undefined;
    private _headers: Headers | undefined;

    constructor(
        request: Request,
        params: TParams = EMPTY_PARAMS as TParams,
        body: TBody = undefined as TBody,
        env: TEnv = {} as TEnv,
        executionCtx?: ExecutionContextLike
    ) {
        this.request = request;
        this.params = params;
        this.body = body;
        this.env = env;
        this.executionCtx = executionCtx;
    }

    get query(): URLSearchParams {
        if (this._query !== undefined) return this._query;
        const url = this.request.url;
        const qIdx = url.indexOf("?");
        return (this._query = new URLSearchParams(qIdx === -1 ? "" : url.slice(qIdx + 1)));
    }

    get state(): ServerGlobalState {
        return this._state ?? (this._state = {});
    }

    set state(val: ServerGlobalState) {
        this._state = val;
    }

    status(code: number): void {
        this._status = code;
    }

    header(name: string, value: string, options?: { append?: boolean }): void {
        if (this._headers === undefined) {
            this._headers = new Headers();
        }
        if (options?.append) {
            this._headers.append(name, value);
        } else {
            this._headers.set(name, value);
        }
    }

    appendHeader(name: string, value: string): void {
        if (this._headers === undefined) {
            this._headers = new Headers();
        }
        this._headers.append(name, value);
    }

    /** Hono-compatible context variable setter */
    set(key: string, value: any): void {
        this.state[key] = value;
    }

    /** Hono-compatible context variable getter */
    get(key: string): any {
        return this._state ? this._state[key] : undefined;
    }

    /** Hono-compatible `c.var` read-only view of context variables */
    get var(): ServerGlobalState {
        return this.state;
    }

    /** Hono-compatible `c.req` request helper facade (lazy, zero overhead if unused) */
    get req(): KilatReq<TParams> {
        const self = this;
        return {
            raw: self.request,
            url: self.request.url,
            method: self.request.method,
            get path(): string {
                const rawUrl = self.request.url;
                const protoIdx = rawUrl.indexOf("://");
                const pathStart = protoIdx === -1 ? 0 : rawUrl.indexOf("/", protoIdx + 3);
                if (pathStart === -1) return "/";
                const qIdx = rawUrl.indexOf("?", pathStart);
                return qIdx === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, qIdx);
            },
            param(key?: string): any {
                return key === undefined ? self.params : (self.params as Record<string, string>)[key];
            },
            query(key?: string): any {
                if (key === undefined) {
                    const out: Record<string, string> = {};
                    self.query.forEach((v, k) => {
                        out[k] = v;
                    });
                    return out;
                }
                return self.query.get(key) ?? undefined;
            },
            queries(key: string): string[] {
                return self.query.getAll(key);
            },
            header(name?: string): any {
                if (name === undefined) {
                    const out: Record<string, string> = {};
                    self.request.headers.forEach((v, k) => {
                        out[k] = v;
                    });
                    return out;
                }
                return self.request.headers.get(name) ?? undefined;
            },
            json: <T = any>() => self.request.json() as Promise<T>,
            text: () => self.request.text(),
            arrayBuffer: () => self.request.arrayBuffer(),
            blob: () => self.request.blob(),
            formData: () => self.request.formData(),
            async parseBody(): Promise<Record<string, string | File>> {
                const ct = self.request.headers.get("content-type") || "";
                const out: Record<string, string | File> = {};
                if (ct.includes("multipart/form-data")) {
                    const fd = await self.request.formData();
                    fd.forEach((v, k) => {
                        out[k] = v as string | File;
                    });
                } else if (ct.includes("application/x-www-form-urlencoded")) {
                    const txt = await self.request.text();
                    new URLSearchParams(txt).forEach((v, k) => {
                        out[k] = v;
                    });
                }
                return out;
            },
        };
    }

    /** Hono-compatible raw body / newResponse helper */
    newResponse(
        data: BodyInit | null,
        status?: number,
        headers?: Record<string, string>
    ): Response {
        const s = status ?? this._status ?? 200;
        const h = new Headers(this._headers);
        if (headers) {
            for (const [k, v] of Object.entries(headers)) {
                h.set(k, v);
            }
        }
        return new Response(data, { status: s, headers: h });
    }

    /** Hono-compatible 404 helper */
    notFound(): Response {
        return Response.json({ error: "Not Found" }, NOT_FOUND_INIT);
    }

    json(data: any, status?: number): Response {
        const s = status ?? this._status ?? 200;
        if (this._headers === undefined) {
            return s === 200 ? Response.json(data) : Response.json(data, { status: s });
        }
        const headers = new Headers(this._headers);
        if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json;charset=utf-8");
        return new Response(JSON.stringify(data), { status: s, headers });
    }

    text(data: string, status?: number): Response {
        const s = status ?? this._status ?? 200;
        if (this._headers === undefined) {
            return new Response(data, s === 200 ? TEXT_INIT : { status: s, headers: TEXT_HEADERS });
        }
        const headers = new Headers(this._headers);
        if (!headers.has("Content-Type")) headers.set("Content-Type", "text/plain;charset=utf-8");
        return new Response(data, { status: s, headers });
    }

    html(data: string, status?: number): Response {
        const s = status ?? this._status ?? 200;
        if (this._headers === undefined) {
            return new Response(data, s === 200 ? HTML_INIT : { status: s, headers: HTML_HEADERS });
        }
        const headers = new Headers(this._headers);
        if (!headers.has("Content-Type")) headers.set("Content-Type", "text/html;charset=utf-8");
        return new Response(data, { status: s, headers });
    }

    redirect(url: string, status: number = 302): Response {
        return Response.redirect(url, status);
    }

    cookie(name: string): string | undefined {
        const cookieHeader = this.request.headers.get("cookie");
        if (!cookieHeader) return undefined;
        for (const part of cookieHeader.split(";")) {
            const idx = part.indexOf("=");
            if (idx === -1) continue;
            const k = part.slice(0, idx).trim();
            if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
        }
        return undefined;
    }

    setCookie(name: string, value: string, opt: SetCookieOptions = {}): void {
        let str = `${name}=${encodeURIComponent(value)}`;
        if (opt.maxAge !== undefined) str += `; Max-Age=${Math.floor(opt.maxAge)}`;
        if (opt.domain) str += `; Domain=${opt.domain}`;
        if (opt.path) str += `; Path=${opt.path}`;
        if (opt.expires) str += `; Expires=${opt.expires.toUTCString()}`;
        if (opt.httpOnly) str += "; HttpOnly";
        if (opt.secure) str += "; Secure";
        if (opt.sameSite) str += `; SameSite=${opt.sameSite}`;
        this.appendHeader("Set-Cookie", str);
    }

    deleteCookie(name: string, opt: SetCookieOptions = {}): void {
        this.setCookie(name, "", { ...opt, maxAge: 0, expires: new Date(0) });
    }

    sse(stream: AsyncIterable<string | { event?: string; data: unknown; id?: string }>): Response {
        const encoder = new TextEncoder();
        const readable = new ReadableStream({
            async start(controller) {
                try {
                    for await (const item of stream) {
                        if (typeof item === "string") {
                            controller.enqueue(encoder.encode(`data: ${item}\n\n`));
                        } else {
                            let chunk = "";
                            if (item.id) chunk += `id: ${item.id}\n`;
                            if (item.event) chunk += `event: ${item.event}\n`;
                            const payload = typeof item.data === "string" ? item.data : JSON.stringify(item.data);
                            chunk += `data: ${payload}\n\n`;
                            controller.enqueue(encoder.encode(chunk));
                        }
                    }
                    controller.close();
                } catch (err) {
                    controller.error(err);
                }
            },
        });
        const headers = new Headers(this._headers);
        headers.set("Content-Type", "text/event-stream; charset=utf-8");
        headers.set("Cache-Control", "no-cache");
        headers.set("Connection", "keep-alive");
        return new Response(readable, { status: this._status ?? 200, headers });
    }

    /** Apply any ctx.status() / ctx.header() overrides to an implicit return value */
    _finalize(result: unknown): Response {
        if (result instanceof Response) {
            if (this._headers !== undefined || this._status !== undefined) {
                const headers = new Headers(result.headers);
                if (this._headers) {
                    const existingCookies = headers.getSetCookie();
                    for (const [k, v] of this._headers.entries()) {
                        if (k.toLowerCase() === "set-cookie") {
                            if (!existingCookies.includes(v)) headers.append(k, v);
                        } else {
                            headers.set(k, v);
                        }
                    }
                }
                return new Response(result.body, {
                    status: this._status ?? result.status,
                    statusText: result.statusText,
                    headers,
                });
            }
            return result;
        }
        if (result === undefined) {
            return new Response(undefined, {
                status: this._status ?? 200,
                headers: this._headers ?? JSON_HEADERS,
            });
        }
        return this.json(result);
    }
}

const JSON_HEADERS = { "Content-Type": "application/json" };
const TEXT_HEADERS = { "Content-Type": "text/plain;charset=utf-8" };
const HTML_HEADERS = { "Content-Type": "text/html;charset=utf-8" };
const JSON_INIT: ResponseInit = { headers: JSON_HEADERS };
const TEXT_INIT: ResponseInit = { headers: TEXT_HEADERS };
const HTML_INIT: ResponseInit = { headers: HTML_HEADERS };
const NOT_FOUND_INIT: ResponseInit = { status: 404, headers: JSON_HEADERS };
const ERROR_INIT: ResponseInit = { status: 500, headers: JSON_HEADERS };
const BAD_REQUEST_INIT: ResponseInit = { status: 400, headers: JSON_HEADERS };

function toResponse(result: unknown): Response {
    if (result instanceof Response) return result;
    if (result === undefined) return new Response(undefined, JSON_INIT);
    return Response.json(result);
}

function toErrorResponse(error: any): Response {
    if (error && typeof error.getResponse === "function") {
        return error.getResponse();
    }
    return Response.json(
        { error: error?.message || "Internal Server Error" },
        ERROR_INIT
    );
}

function toMiddlewareErrorResponse(error: any): Response {
    if (error && typeof error.getResponse === "function") {
        return error.getResponse();
    }
    return Response.json(
        { error: error?.message || "Middleware Error" },
        ERROR_INIT
    );
}

function validationErrorResponse(issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<unknown> }>): Response {
    return Response.json({ error: "Validation failed", issues }, BAD_REQUEST_INIT);
}

function joinPaths(prefix: string, path: string): string {
    const cleanPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
    const cleanPath = path === "/" ? "" : (path.startsWith("/") ? path : `/${path}`);
    return cleanPrefix + cleanPath || "/";
}

function normalizePath(path: string): string {
    return path.replace(/\[([^\]]+)\]/g, ":$1");
}

function isDynamicPath(normalizedPath: string): boolean {
    return normalizedPath.includes(":") || normalizedPath.includes("*");
}

export class KilatJS<TEnv = Record<string, any>> {
    private routes: CompiledRoute[] = [];
    private globalMiddlewares: Array<Middleware | KilatMiddleware<any>> = [];
    private errorHandler: ErrorHandler<TEnv> | null = null;
    private notFoundHandler: Handler<Record<string, string>, any, any, TEnv> | null = null;
    private wsRoutes = new Map<string, WebSocketHandlers>();

    // Per-method O(1) static route maps
    private staticGet = new Map<string, CompiledRoute>();
    private staticPost = new Map<string, CompiledRoute>();
    private staticPut = new Map<string, CompiledRoute>();
    private staticDelete = new Map<string, CompiledRoute>();
    private staticPatch = new Map<string, CompiledRoute>();
    private staticAll = new Map<string, CompiledRoute>();
    private staticOther = new Map<string, Map<string, CompiledRoute>>();

    // Per-method segment radix/trie for dynamic routes
    private dynamicGet = createTrieNode();
    private dynamicPost = createTrieNode();
    private dynamicPut = createTrieNode();
    private dynamicDelete = createTrieNode();
    private dynamicPatch = createTrieNode();
    private dynamicAll = createTrieNode();
    private hasDynamic = false;
    private hasAll = false;

    /**
     * Use a global or path-scoped middleware (Hono `app.use(path?, ...mws)` parity).
     */
    use(mw: KilatMiddleware<TEnv>): this;
    use(path: string, ...mws: Array<KilatMiddleware<TEnv>>): this;
    use(
        pathOrMw: string | Middleware | KilatMiddleware<TEnv>,
        ...rest: Array<Middleware | KilatMiddleware<TEnv>>
    ): this;
    use(
        pathOrMw: string | Middleware | KilatMiddleware<TEnv>,
        ...rest: Array<Middleware | KilatMiddleware<TEnv>>
    ): this {
        if (typeof pathOrMw === "string") {
            const pattern = pathOrMw.endsWith("/*")
                ? pathOrMw.slice(0, -1)
                : pathOrMw === "*"
                    ? "/"
                    : pathOrMw;
            const exact = !pathOrMw.includes("*");
            for (const mw of rest) {
                this.globalMiddlewares.push(async (ctx: KilatContext<any, any, any>, next: () => Promise<Response>) => {
                    const rawUrl = ctx.request.url;
                    const protoIdx = rawUrl.indexOf("://");
                    const pathStart = protoIdx === -1 ? 0 : rawUrl.indexOf("/", protoIdx + 3);
                    const qIdx = pathStart === -1 ? -1 : rawUrl.indexOf("?", pathStart);
                    const reqPath =
                        pathStart === -1
                            ? "/"
                            : qIdx === -1
                                ? rawUrl.slice(pathStart)
                                : rawUrl.slice(pathStart, qIdx);
                    const matched = exact
                        ? reqPath === pattern
                        : pattern === "/" || reqPath.startsWith(pattern) || reqPath === pattern.slice(0, -1);
                    if (!matched) return next();
                    return mw(ctx, next);
                });
            }
        } else {
            this.globalMiddlewares.push(pathOrMw, ...rest);
        }
        return this;
    }

    /**
     * Hono `app.on(method, path, ...handlers)` parity for registering custom/multiple methods & paths.
     */
    on(methods: string | string[], paths: string | string[], handler: Handler): this;
    on(
        methods: string | string[],
        paths: string | string[],
        ...args: Array<Middleware | Handler<any, any, any> | RouteOptions>
    ): this;
    on(
        methods: string | string[],
        paths: string | string[],
        ...args: Array<Middleware | Handler<any, any, any> | RouteOptions>
    ): this {
        const methodList = Array.isArray(methods) ? methods : [methods];
        const pathList = Array.isArray(paths) ? paths : [paths];
        for (const m of methodList) {
            for (const p of pathList) {
                this.register(m.toUpperCase(), p, args);
            }
        }
        return this;
    }

    /**
     * Hono `app.basePath(prefix)` parity: returns a lightweight scoped view that registers routes under `prefix`.
     */
    basePath(prefix: string): KilatJS<TEnv> {
        const parent = this;
        const proxy = new Proxy(parent, {
            get(target, prop, receiver) {
                const methodNames = ["get", "post", "put", "delete", "patch", "options", "head", "all"];
                if (typeof prop === "string" && methodNames.includes(prop)) {
                    return (path: string, ...args: any[]) => {
                        (target as any)[prop](joinPaths(prefix, path), ...args);
                        return receiver;
                    };
                }
                if (prop === "basePath") {
                    return (sub: string) => target.basePath(joinPaths(prefix, sub));
                }
                if (prop === "route") {
                    return (sub: string, subApp: KilatJS) => {
                        target.route(joinPaths(prefix, sub), subApp);
                        return receiver;
                    };
                }
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
            },
        });
        return proxy;
    }

    /**
     * Hono `app.mount(path, fetchHandler)` parity: mount any Web Standard fetch handler under `path`.
     */
    mount(
        prefix: string,
        handler: (req: Request) => Response | Promise<Response>
    ): this {
        const cleanPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
        const mountHandler: Handler<Record<string, string>, any, any, TEnv> = async (ctx) => {
            const url = new URL(ctx.request.url);
            const stripped = cleanPrefix && url.pathname.startsWith(cleanPrefix)
                ? url.pathname.slice(cleanPrefix.length) || "/"
                : url.pathname;
            url.pathname = stripped;
            const forwarded = new Request(url.toString(), ctx.request);
            return handler(forwarded);
        };
        this.all(cleanPrefix || "/", mountHandler);
        this.all(`${cleanPrefix}/**`, mountHandler);
        return this;
    }

    /**
     * Hono `app.request(pathOrReq, init?, env?, executionCtx?)` parity: zero-server in-memory testing helper.
     */
    request(
        input: string | URL | Request,
        requestInit?: RequestInit,
        env?: any,
        executionCtx?: ExecutionContextLike
    ): Promise<Response> | Response {
        if (input instanceof Request) {
            return this.fetch(input, env, executionCtx);
        }
        const url =
            typeof input === "string" && !input.startsWith("http://") && !input.startsWith("https://")
                ? `http://localhost${input.startsWith("/") ? input : `/${input}`}`
                : input.toString();
        return this.fetch(new Request(url, requestInit), env, executionCtx);
    }

    /**
     * Register a global error handler
     */
    onError(handler: ErrorHandler<TEnv>): this {
        this.errorHandler = handler;
        return this;
    }

    /**
     * Register a custom 404 Not Found handler
     */
    notFound(handler: Handler<Record<string, string>, any, any, TEnv>): this {
        this.notFoundHandler = handler;
        return this;
    }

    /**
     * Group routes under a shared path prefix
     */
    group(prefix: string, callback: (app: KilatJS<TEnv>) => void): this {
        const sub = new KilatJS<TEnv>();
        callback(sub);
        return this.route(prefix, sub);
    }

    /**
     * Mount a sub-application under a prefix
     */
    route(prefix: string, subApp: KilatJS<any>): this {
        for (const r of subApp.routes) {
            const fullPath = joinPaths(prefix, r.path);
            const combinedMiddlewares = [...subApp.globalMiddlewares, ...r.middlewares];
            const args: Array<Middleware | KilatMiddleware<any> | Handler<any, any, any, any> | RouteOptions> = [...combinedMiddlewares];
            if (r.options) args.push(r.options);
            args.push(r.handler);
            this.register(r.method, fullPath, args as any);
        }
        for (const [wsPath, wsHandlers] of subApp.wsRoutes) {
            this.ws(joinPaths(prefix, wsPath), wsHandlers);
        }
        return this;
    }

    /**
     * Register a WebSocket endpoint (uses Bun's native WebSocket engine)
     */
    ws(path: string, handlers: WebSocketHandlers): this {
        this.wsRoutes.set(normalizePath(path), handlers);
        return this;
    }

    private getStaticMap(method: string): Map<string, CompiledRoute> {
        switch (method) {
            case "GET": return this.staticGet;
            case "POST": return this.staticPost;
            case "PUT": return this.staticPut;
            case "DELETE": return this.staticDelete;
            case "PATCH": return this.staticPatch;
            case "ALL": return this.staticAll;
            default: {
                let m = this.staticOther.get(method);
                if (!m) {
                    m = new Map();
                    this.staticOther.set(method, m);
                }
                return m;
            }
        }
    }

    private getDynamicTrie(method: string): TrieNode | null {
        switch (method) {
            case "GET": return this.dynamicGet;
            case "POST": return this.dynamicPost;
            case "PUT": return this.dynamicPut;
            case "DELETE": return this.dynamicDelete;
            case "PATCH": return this.dynamicPatch;
            case "ALL": return this.dynamicAll;
            default: return null;
        }
    }

    private insertTrie(root: TrieNode, normalizedPath: string, route: CompiledRoute) {
        let cur = root;
        let start = 1;
        const len = normalizedPath.length;

        while (start <= len) {
            if (start === len && len === 1) break;
            const slash = normalizedPath.indexOf("/", start);
            const end = slash === -1 ? len : slash;
            const seg = normalizedPath.slice(start, end);

            if (seg === "**") {
                cur.catchAllRoute = route;
                return;
            } else if (seg === "*") {
                if (cur.wildcardChild === null) {
                    cur.wildcardChild = createTrieNode();
                }
                cur = cur.wildcardChild;
            } else if (seg.charCodeAt(0) === 58) { // ':'
                const paramName = seg.slice(1);
                if (cur.paramChild === null) {
                    cur.paramChild = createTrieNode();
                    cur.paramName = paramName;
                }
                cur = cur.paramChild;
            } else {
                if (cur.staticChildren === null) {
                    cur.staticChildren = new Map();
                }
                let next = cur.staticChildren.get(seg);
                if (!next) {
                    next = createTrieNode();
                    cur.staticChildren.set(seg, next);
                }
                cur = next;
            }

            if (slash === -1) break;
            start = slash + 1;
        }

        cur.route = route;
    }

    private matchTrie(
        node: TrieNode,
        path: string,
        start: number,
        params: Record<string, string> | undefined
    ): { route: CompiledRoute; params: Record<string, string> | undefined } | null {
        const len = path.length;
        if (start > len || (start === len && len === 1)) {
            if (node.route !== null) return { route: node.route, params };
            if (node.catchAllRoute !== null) return { route: node.catchAllRoute, params };
            return null;
        }

        const slash = path.indexOf("/", start);
        const end = slash === -1 ? len : slash;
        const seg = path.slice(start, end);
        const nextStart = slash === -1 ? len + 1 : slash + 1;

        // 1. Try static child
        if (node.staticChildren !== null) {
            const nextStatic = node.staticChildren.get(seg);
            if (nextStatic !== undefined) {
                const res = this.matchTrie(nextStatic, path, nextStart, params);
                if (res !== null) return res;
            }
        }

        // 2. Try param child
        if (node.paramChild !== null) {
            const nextParams = params ?? {};
            nextParams[node.paramName!] = seg;
            const res = this.matchTrie(node.paramChild, path, nextStart, nextParams);
            if (res !== null) return res;
        }

        // 3. Try single-segment wildcard
        if (node.wildcardChild !== null) {
            const res = this.matchTrie(node.wildcardChild, path, nextStart, params);
            if (res !== null) return res;
        }

        // 4. Try catch-all **
        if (node.catchAllRoute !== null) {
            return { route: node.catchAllRoute, params };
        }

        return null;
    }

    private register(method: string, path: string, handlers: Array<Middleware | Handler<any, any, any> | RouteOptions>) {
        let options: RouteOptions | undefined;
        const middleAndHandler: Array<Middleware | Handler<any, any, any>> = [];

        for (const h of handlers) {
            if (
                typeof h === "object" &&
                h !== null &&
                !Array.isArray(h) &&
                !("fetch" in h) &&
                Object.keys(h).some((k) =>
                    ["body", "query", "params", "parseBody", "response", "summary", "description", "tags"].includes(k)
                )
            ) {
                options = h as RouteOptions;
            } else {
                middleAndHandler.push(h as any);
            }
        }

        const handler = middleAndHandler.pop() as Handler<any, any, any>;
        const middlewares = middleAndHandler as Middleware[];

        const paramNames: string[] = [];
        const normalizedPath = normalizePath(path);

        const regexStr = normalizedPath
            .replace(/\*\*/g, ".*")
            .replace(/\*/g, "[^/]+")
            .replace(/:([^\/]+)/g, (_, name) => {
                paramNames.push(name);
                return "([^/]+)";
            })
            .replace(/\//g, "\\/");

        const pattern = new RegExp(`^${regexStr}$`);
        const bodySchema = isStandardSchema(options?.body) ? options!.body : null;
        const querySchema = isStandardSchema(options?.query) ? options!.query : null;
        const paramsSchema = isStandardSchema(options?.params) ? options!.params : null;

        let shouldParseBody = Boolean(options?.parseBody || bodySchema);
        if (!shouldParseBody && (method === "POST" || method === "PUT" || method === "PATCH")) {
            const src = handler.toString();
            if (src.includes(".body") || /\(\s*\{\s*[^}]*\bbody\b/.test(src)) {
                shouldParseBody = true;
            }
        }

        const compiled: CompiledRoute = {
            method,
            path,
            normalizedPath,
            pattern,
            paramNames,
            handler,
            middlewares,
            options,
            shouldParseBody,
            bodySchema,
            querySchema,
            paramsSchema,
            zeroArg: handler.length === 0 && !shouldParseBody && !bodySchema && !querySchema && !paramsSchema,
        };
        this.routes.push(compiled);

        if (method === "ALL") {
            this.hasAll = true;
        }

        if (!isDynamicPath(normalizedPath)) {
            this.getStaticMap(method).set(normalizedPath, compiled);
        } else {
            this.hasDynamic = true;
            const trie = this.getDynamicTrie(method);
            if (trie !== null) {
                this.insertTrie(trie, normalizedPath, compiled);
            }
        }

        return this;
    }

    get<Path extends string>(path: Path, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    get<Path extends string>(path: Path, options: RouteOptions, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    get<Path extends string>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    get<Path extends string>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, options: RouteOptions, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    get(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    get(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("GET", path, handlers as any); }

    post<Path extends string, TBody = any>(path: Path, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    post<Path extends string, TBody = any>(path: Path, options: RouteOptions<TBody>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    post<Path extends string, TBody = any>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    post<Path extends string, TBody = any>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, options: RouteOptions<TBody>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    post(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    post(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("POST", path, handlers as any); }

    put<Path extends string, TBody = any>(path: Path, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    put<Path extends string, TBody = any>(path: Path, options: RouteOptions<TBody>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    put<Path extends string, TBody = any>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    put(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    put(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("PUT", path, handlers as any); }

    delete<Path extends string>(path: Path, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    delete<Path extends string>(path: Path, options: RouteOptions, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    delete<Path extends string>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    delete(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    delete(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("DELETE", path, handlers as any); }

    patch<Path extends string, TBody = any>(path: Path, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    patch<Path extends string, TBody = any>(path: Path, options: RouteOptions<TBody>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    patch<Path extends string, TBody = any>(path: Path, m1: Middleware | KilatMiddleware<TEnv>, handler: Handler<ExtractParams<Path>, TBody, any, TEnv>): this;
    patch(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    patch(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("PATCH", path, handlers as any); }

    all<Path extends string>(path: Path, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    all<Path extends string>(path: Path, options: RouteOptions, handler: Handler<ExtractParams<Path>, any, any, TEnv>): this;
    all(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>): this;
    all(path: string, ...handlers: Array<Middleware | KilatMiddleware<TEnv> | Handler<any, any, any, TEnv> | RouteOptions>) { return this.register("ALL", path, handlers as any); }

    /**
     * Get registered routes with documentation
     */
    getRoutes() {
        return this.routes;
    }

    /**
     * Enable Swagger UI + OpenAPI JSON at /docs and /openapi.json
     * (parity with KilatGo App.Swagger / KilatRS App::swagger).
     */
    swagger(title = "KilatJS API Documentation", version = "1.0.0", description?: string): this {
        this.globalMiddlewares.push(async (ctx: RouteContext, next: () => Promise<Response>) => {
            const url = new URL(ctx.request.url);
            const pathname = url.pathname;
            if (pathname !== "/docs" && pathname !== "/openapi.json" && pathname !== "/docs/json") {
                return next();
            }
            const paths: Record<string, any> = {};
            for (const route of this.routes) {
                if (route.path.startsWith("/docs") || route.path.startsWith("/openapi")) continue;
                const path = route.path.replace(/:([^/]+)/g, "{$1}");
                if (!paths[path]) paths[path] = {};
                const method = route.method.toLowerCase();
                const opts = route.options || {};
                paths[path][method === "all" ? "get" : method] = {
                    summary: opts.summary || `${route.method} ${route.path}`,
                    description: opts.description || "",
                    tags: opts.tags || [],
                    parameters: route.paramNames.map((name) => ({
                        name,
                        in: "path",
                        required: true,
                        schema: { type: "string" },
                    })),
                    responses: {
                        "200": {
                            description: "Successful response",
                            content: { "application/json": { schema: { type: "object" } } },
                        },
                    },
                };
            }
            if (pathname === "/openapi.json" || pathname === "/docs/json") {
                return new Response(
                    JSON.stringify({
                        openapi: "3.0.0",
                        info: { title, version, ...(description ? { description } : {}) },
                        paths,
                    }),
                    { headers: { "Content-Type": "application/json" } }
                );
            }
            const html = `<!DOCTYPE html>
<html>
<head>
    <meta charset="UTF-8">
    <title>${title}</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
    window.onload = function() {
        SwaggerUIBundle({
            url: "/openapi.json",
            dom_id: '#swagger-ui',
            presets: [SwaggerUIBundle.presets.apis],
            layout: "BaseLayout"
        });
    };
    </script>
</body>
</html>`;
            return new Response(html, { headers: { "Content-Type": "text/html" } });
        });
        return this;
    }

    private matchRoute(method: string, path: string, ctx: KilatContext): CompiledRoute | null {
        // 1. O(1) static route lookup
        let route: CompiledRoute | undefined;
        switch (method) {
            case "GET": route = this.staticGet.get(path); break;
            case "POST": route = this.staticPost.get(path); break;
            case "PUT": route = this.staticPut.get(path); break;
            case "DELETE": route = this.staticDelete.get(path); break;
            case "PATCH": route = this.staticPatch.get(path); break;
            default: route = this.staticOther.get(method)?.get(path); break;
        }
        if (route !== undefined) return route;

        if (this.hasAll && this.staticAll.size > 0) {
            route = this.staticAll.get(path);
            if (route !== undefined) return route;
        }

        // 2. Dynamic radix/trie lookup
        if (this.hasDynamic) {
            const trie = this.getDynamicTrie(method);
            if (trie !== null) {
                const matched = this.matchTrie(trie, path, 1, undefined);
                if (matched !== null) {
                    if (matched.params !== undefined) ctx.params = matched.params;
                    return matched.route;
                }
            }
            if (this.hasAll) {
                const allMatched = this.matchTrie(this.dynamicAll, path, 1, undefined);
                if (allMatched !== null) {
                    if (allMatched.params !== undefined) ctx.params = allMatched.params;
                    return allMatched.route;
                }
            }
        }

        return null;
    }

    private handleErr(error: unknown, ctx: KilatContext<any, any, any>): Response | Promise<Response> {
        if (this.errorHandler !== null) {
            try {
                return this.errorHandler(error, ctx as KilatContext<Record<string, string>, any, TEnv>);
            } catch (e) {
                return toErrorResponse(e);
            }
        }
        return toErrorResponse(error);
    }

    private async runValidatedHandler(route: CompiledRoute, ctx: KilatContext): Promise<Response> {
        try {
            if (route.paramsSchema !== null) {
                const r = await route.paramsSchema["~standard"].validate(ctx.params);
                if (r.issues) return validationErrorResponse(r.issues);
                ctx.params = r.value as any;
            }
            if (route.querySchema !== null) {
                const qObj: Record<string, string> = {};
                ctx.query.forEach((v, k) => { qObj[k] = v; });
                const r = await route.querySchema["~standard"].validate(qObj);
                if (r.issues) return validationErrorResponse(r.issues);
            }
            if (route.shouldParseBody) {
                let rawBody: unknown = undefined;
                const ct = ctx.request.headers.get("content-type") || "";
                if (ct.includes("application/json")) {
                    rawBody = await ctx.request.json();
                } else if (ct.includes("text/")) {
                    rawBody = await ctx.request.text();
                } else if (ct.includes("multipart/form-data") || ct.includes("application/x-www-form-urlencoded")) {
                    rawBody = await ctx.request.formData();
                } else {
                    try { rawBody = await ctx.request.json(); } catch { rawBody = undefined; }
                }
                if (route.bodySchema !== null) {
                    const r = await route.bodySchema["~standard"].validate(rawBody);
                    if (r.issues) return validationErrorResponse(r.issues);
                    ctx.body = r.value;
                } else {
                    ctx.body = rawBody;
                }
            }

            const result = await route.handler(ctx);
            return ctx._finalize(result);
        } catch (error) {
            return this.handleErr(error, ctx);
        }
    }

    private runHandler(route: CompiledRoute, ctx: KilatContext): Response | Promise<Response> {
        if (route.bodySchema !== null || route.querySchema !== null || route.paramsSchema !== null) {
            return this.runValidatedHandler(route, ctx);
        }

        if (route.shouldParseBody) {
            return ctx.request.json().then(
                (body) => {
                    ctx.body = body;
                    try {
                        const result = route.handler(ctx);
                        if (result instanceof Response) return ctx._finalize(result);
                        if (result !== null && typeof result === "object" && typeof (result as any).then === "function") {
                            return (result as Promise<unknown>).then((r) => ctx._finalize(r), (e) => this.handleErr(e, ctx));
                        }
                        return ctx._finalize(result);
                    } catch (error) {
                        return this.handleErr(error, ctx);
                    }
                },
                (err) => this.handleErr(err, ctx)
            );
        }

        try {
            const result = route.handler(ctx);
            if (result instanceof Response) return ctx._finalize(result);
            if (result !== null && typeof result === "object" && typeof (result as any).then === "function") {
                return (result as Promise<unknown>).then((r) => ctx._finalize(r), (e) => this.handleErr(e, ctx));
            }
            return ctx._finalize(result);
        } catch (error) {
            return this.handleErr(error, ctx);
        }
    }

    private handleNotFound(ctx: KilatContext<any, any, any>): Response | Promise<Response> {
        if (this.notFoundHandler !== null) {
            try {
                const res = this.notFoundHandler(ctx as KilatContext<Record<string, string>, any, TEnv>);
                if (res instanceof Response) return res;
                if (res !== null && typeof res === "object" && typeof (res as any).then === "function") {
                    return (res as Promise<unknown>).then(toResponse, (e) => this.handleErr(e, ctx));
                }
                return new Response(JSON.stringify(res), NOT_FOUND_INIT);
            } catch (e) {
                return this.handleErr(e, ctx);
            }
        }
        return new Response('{"error":"Not Found"}', NOT_FOUND_INIT);
    }

    /**
     * Main fetch handler for Bun.serve, Cloudflare Workers (`fetch(req, env, ctx)`), Deno, and Web Standards.
     */
    fetch(req: Request, envOrServer?: any, executionCtx?: ExecutionContextLike): Response | Promise<Response> {
        const rawUrl = req.url;
        let pathStart = 0;
        if (rawUrl.charCodeAt(0) !== 47) {
            const idx = rawUrl.indexOf("/", 8);
            pathStart = idx === -1 ? rawUrl.length : idx;
        }
        const qIdx = rawUrl.indexOf("?", pathStart);
        let path: string;
        if (qIdx === -1) {
            path = pathStart === 0 ? rawUrl : (pathStart >= rawUrl.length ? "/" : rawUrl.slice(pathStart));
        } else {
            path = pathStart >= qIdx ? "/" : rawUrl.slice(pathStart, qIdx);
        }

        const isBunServer = Boolean(envOrServer && typeof envOrServer.upgrade === "function");
        if (isBunServer && this.wsRoutes.size > 0 && req.headers.get("upgrade") === "websocket") {
            const wsHandlers = this.wsRoutes.get(path);
            if (wsHandlers) {
                if (envOrServer.upgrade(req, { data: { path } })) {
                    return undefined as unknown as Response;
                }
                return new Response("WebSocket upgrade failed", { status: 400 });
            }
        }

        const env = isBunServer ? {} : (envOrServer ?? {});
        const ctx = new KilatContext(req, EMPTY_PARAMS, undefined, env, executionCtx);
        const method = req.method;

        if (this.globalMiddlewares.length === 0) {
            const route = this.matchRoute(method, path, ctx);
            if (route === null) {
                return this.handleNotFound(ctx);
            }
            if (route.middlewares.length === 0) {
                return this.runHandler(route, ctx);
            }
            return this.executeMiddlewares(route.middlewares, ctx, () => Promise.resolve(this.runHandler(route, ctx)));
        }

        return this.executeMiddlewares(this.globalMiddlewares, ctx, async () => {
            const route = this.matchRoute(method, path, ctx);
            if (route === null) {
                return this.handleNotFound(ctx);
            }
            if (route.middlewares.length === 0) {
                return this.runHandler(route, ctx);
            }
            return this.executeMiddlewares(route.middlewares, ctx, () => Promise.resolve(this.runHandler(route, ctx)));
        });
    }

    private executeMiddlewares(
        middlewares: Array<Middleware | KilatMiddleware<any>>,
        ctx: KilatContext<any, any, any>,
        handler: () => Promise<Response>
    ): Promise<Response> {
        let index = -1;
        const dispatch = (i: number): Promise<Response> => {
            if (i <= index) return Promise.reject(new Error("next() called multiple times"));
            index = i;
            if (i < middlewares.length) {
                try {
                    return Promise.resolve(middlewares[i](ctx, () => dispatch(i + 1))).catch(toMiddlewareErrorResponse);
                } catch (error) {
                    return Promise.resolve(toMiddlewareErrorResponse(error));
                }
            }
            return handler();
        };
        return dispatch(0);
    }

    /**
     * AOT compile a single route handler for Bun.serve native routes table
     */
    private compileNativeHandler(route: CompiledRoute): (req: any) => Response | Promise<Response> {
        const hasParams = route.paramNames.length > 0;
        const combinedMiddlewares =
            this.globalMiddlewares.length > 0 || route.middlewares.length > 0
                ? [...this.globalMiddlewares, ...route.middlewares]
                : null;
        const handler = route.handler;

        if (combinedMiddlewares !== null) {
            return (req: any) => {
                const ctx = new KilatContext(req, hasParams ? (req.params ?? EMPTY_PARAMS) : EMPTY_PARAMS);
                return this.executeMiddlewares(combinedMiddlewares, ctx, () =>
                    Promise.resolve(this.runHandler(route, ctx))
                );
            };
        }

        // Fast path: 0-arg handler (no ctx needed!)
        if (route.zeroArg) {
            return () => {
                try {
                    const result = (handler as () => unknown)();
                    if (result instanceof Response) return result;
                    if (result !== null && typeof result === "object" && typeof (result as any).then === "function") {
                        return (result as Promise<unknown>).then(toResponse, toErrorResponse);
                    }
                    if (result === undefined) return new Response(undefined, JSON_INIT);
                    return Response.json(result);
                } catch (error) {
                    return toErrorResponse(error);
                }
            };
        }

        // Fast path: body-consuming mutation without schema (single .then chain)
        if (route.shouldParseBody && !route.bodySchema && !route.querySchema && !route.paramsSchema) {
            return (req: any) => {
                const params = hasParams ? (req.params ?? EMPTY_PARAMS) : EMPTY_PARAMS;
                return req.json().then(
                    (body: unknown) => {
                        const ctx = new KilatContext(req, params, body);
                        try {
                            const result = handler(ctx);
                            if (result instanceof Response) return ctx._finalize(result);
                            if (result !== null && typeof result === "object" && typeof (result as any).then === "function") {
                                return (result as Promise<unknown>).then((r) => ctx._finalize(r), (e) => this.handleErr(e, ctx));
                            }
                            return ctx._finalize(result);
                        } catch (error) {
                            return this.handleErr(error, ctx);
                        }
                    },
                    (err: unknown) => this.handleErr(err, new KilatContext(req, params))
                );
            };
        }

        // General fast path
        return (req: any) => {
            const ctx = new KilatContext(req, hasParams ? (req.params ?? EMPTY_PARAMS) : EMPTY_PARAMS);
            return this.runHandler(route, ctx);
        };
    }

    /**
     * Build native Bun.serve routes table (supports both middleware-free and middleware-enabled routes)
     */
    private buildNativeRoutes(): Record<string, Record<string, (req: any) => Response | Promise<Response>>> | undefined {
        if (this.hasAll || this.routes.length === 0) {
            return undefined;
        }

        const nativeRoutes: Record<string, Record<string, (req: any) => Response | Promise<Response>>> = {};

        for (const route of this.routes) {
            // Skip wildcard/catch-all routes as Bun.serve routes use :param syntax
            if (route.normalizedPath.includes("*")) {
                return undefined;
            }
            const path = route.normalizedPath;
            if (!nativeRoutes[path]) {
                nativeRoutes[path] = {};
            }
            nativeRoutes[path][route.method] = this.compileNativeHandler(route);
        }

        return nativeRoutes;
    }

    /**
     * Start the standalone server
     */
    listen(port: number = 3000, callback?: (server: any) => void) {
        const nativeRoutes = this.buildNativeRoutes();
        const wsRoutes = this.wsRoutes;

        const websocketConfig =
            wsRoutes.size > 0
                ? {
                      open(ws: any) {
                          wsRoutes.get(ws.data?.path)?.open?.(ws);
                      },
                      message(ws: any, msg: string | Buffer) {
                          wsRoutes.get(ws.data?.path)?.message(ws, msg);
                      },
                      close(ws: any, code: number, reason: string) {
                          wsRoutes.get(ws.data?.path)?.close?.(ws, code, reason);
                      },
                      drain(ws: any) {
                          wsRoutes.get(ws.data?.path)?.drain?.(ws);
                      },
                  }
                : undefined;

        const serveOpts: any = {
            port,
            fetch: (req: Request, srv: any) => this.fetch(req, srv),
        };
        if (nativeRoutes) serveOpts.routes = nativeRoutes;
        if (websocketConfig) serveOpts.websocket = websocketConfig;

        const server = Bun.serve(serveOpts);

        if (callback) callback(server);
        return server;
    }

    /**
     * Start the server with automatic graceful shutdown on SIGINT / SIGTERM.
     */
    listenWithShutdown(port: number = 3000, callback?: (server: any) => void) {
        const server = this.listen(port, callback);
        const shutdown = () => {
            try {
                server.stop();
            } catch {}
            if (typeof process !== "undefined") process.exit(0);
        };
        if (typeof process !== "undefined" && typeof process.on === "function") {
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
        }
        return server;
    }
}

// Default export
export default KilatJS;
