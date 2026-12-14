import { Middleware, RouteContext, ServerGlobalState } from "./types";

/**
 * Handler function type for standalone API
 */
export type Handler<TBody = any, TResponse = any> = (ctx: RouteContext) => TResponse | Promise<TResponse>;

export interface RouteOptions {
    body?: any;
    response?: any;
    summary?: string;
    description?: string;
    tags?: string[];
}

interface CompiledRoute {
    method: string;
    path: string;
    normalizedPath: string;
    pattern: RegExp;
    paramNames: string[];
    handler: Handler;
    middlewares: Middleware[];
    options?: RouteOptions;
}

interface TrieNode {
    staticChildren: Map<string, TrieNode> | null;
    paramChild: TrieNode | null;
    paramName: string | null;
    route: CompiledRoute | null;
}

function createTrieNode(): TrieNode {
    return {
        staticChildren: null,
        paramChild: null,
        paramName: null,
        route: null,
    };
}

const EMPTY_PARAMS: Record<string, string> = {};

/**
 * Lightweight RouteContext with lazy query & state allocation
 */
class KilatContext implements RouteContext {
    request: Request;
    params: Record<string, string>;
    private _query: URLSearchParams | undefined;
    private _state: ServerGlobalState | undefined;

    constructor(request: Request, params: Record<string, string> = EMPTY_PARAMS) {
        this.request = request;
        this.params = params;
    }

    get query(): URLSearchParams {
        if (this._query !== undefined) return this._query;
        const url = this.request.url;
        const qIdx = url.indexOf('?');
        return (this._query = new URLSearchParams(qIdx === -1 ? "" : url.slice(qIdx + 1)));
    }

    get state(): ServerGlobalState {
        return this._state ?? (this._state = {});
    }

    set state(val: ServerGlobalState) {
        this._state = val;
    }
}

const JSON_INIT: ResponseInit = { headers: { "Content-Type": "application/json" } };
const NOT_FOUND_INIT: ResponseInit = { status: 404, headers: { "Content-Type": "application/json" } };
const ERROR_INIT: ResponseInit = { status: 500, headers: { "Content-Type": "application/json" } };

function toResponse(result: unknown): Response {
    if (result instanceof Response) return result;
    if (result === undefined) return new Response(undefined, JSON_INIT);
    return Response.json(result);
}

function toErrorResponse(error: any): Response {
    return Response.json(
        { error: error?.message || "Internal Server Error" },
        ERROR_INIT
    );
}

function toMiddlewareErrorResponse(error: any): Response {
    return Response.json(
        { error: error?.message || "Middleware Error" },
        ERROR_INIT
    );
}

export class KilatJS {
    private routes: CompiledRoute[] = [];
    private globalMiddlewares: Middleware[] = [];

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
     * Use a global middleware
     */
    use(middleware: Middleware) {
        this.globalMiddlewares.push(middleware);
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
        let start = 1; // skip leading '/'
        const len = normalizedPath.length;

        while (start <= len) {
            if (start === len && len === 1) break;
            const slash = normalizedPath.indexOf('/', start);
            const end = slash === -1 ? len : slash;
            const seg = normalizedPath.slice(start, end);

            if (seg.charCodeAt(0) === 58) { // ':'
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

    private matchTrie(root: TrieNode, path: string, ctx: KilatContext): CompiledRoute | null {
        let cur = root;
        let params: Record<string, string> | undefined;
        let start = 1; // skip leading '/'
        const len = path.length;

        while (start <= len) {
            if (start === len && len === 1) break;
            const slash = path.indexOf('/', start);
            const end = slash === -1 ? len : slash;
            const seg = path.slice(start, end);

            const nextStatic = cur.staticChildren !== null ? cur.staticChildren.get(seg) : undefined;
            if (nextStatic !== undefined) {
                cur = nextStatic;
            } else if (cur.paramChild !== null) {
                if (params === undefined) params = {};
                params[cur.paramName!] = seg;
                cur = cur.paramChild;
            } else {
                return null;
            }

            if (slash === -1) break;
            start = slash + 1;
        }

        if (cur.route !== null) {
            if (params !== undefined) {
                ctx.params = params;
            }
            return cur.route;
        }
        return null;
    }

    private register(method: string, path: string, handlers: Array<Middleware | Handler | RouteOptions>) {
        let options: RouteOptions | undefined;
        const middleAndHandler: Array<Middleware | Handler> = [];

        for (const h of handlers) {
            if (typeof h === 'object' && h !== null && !Array.isArray(h) && !('fetch' in h) && Object.keys(h).some(k => ['body', 'response', 'summary', 'description', 'tags'].includes(k))) {
                options = h as RouteOptions;
            } else {
                middleAndHandler.push(h as any);
            }
        }

        const handler = middleAndHandler.pop() as Handler;
        const middlewares = middleAndHandler as Middleware[];

        const paramNames: string[] = [];
        // Support both :param and [param]
        const normalizedPath = path.replace(/\[([^\]]+)\]/g, ':$1');

        const regexStr = normalizedPath
            .replace(/:([^\/]+)/g, (_, name) => {
                paramNames.push(name);
                return '([^/]+)';
            })
            .replace(/\//g, '\\/');

        const pattern = new RegExp(`^${regexStr}$`);
        const compiled: CompiledRoute = { method, path, normalizedPath, pattern, paramNames, handler, middlewares, options };
        this.routes.push(compiled);

        if (method === "ALL") {
            this.hasAll = true;
        }

        if (paramNames.length === 0) {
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

    get(path: string, handler: Handler): this;
    get(path: string, options: RouteOptions, handler: Handler): this;
    get(path: string, m1: Middleware, handler: Handler): this;
    get(path: string, m1: Middleware, options: RouteOptions, handler: Handler): this;
    get(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    get(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('GET', path, handlers); }

    post(path: string, handler: Handler): this;
    post(path: string, options: RouteOptions, handler: Handler): this;
    post(path: string, m1: Middleware, handler: Handler): this;
    post(path: string, m1: Middleware, options: RouteOptions, handler: Handler): this;
    post(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    post(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('POST', path, handlers); }

    put(path: string, handler: Handler): this;
    put(path: string, options: RouteOptions, handler: Handler): this;
    put(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    put(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('PUT', path, handlers); }

    delete(path: string, handler: Handler): this;
    delete(path: string, options: RouteOptions, handler: Handler): this;
    delete(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    delete(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('DELETE', path, handlers); }

    patch(path: string, handler: Handler): this;
    patch(path: string, options: RouteOptions, handler: Handler): this;
    patch(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    patch(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('PATCH', path, handlers); }

    all(path: string, handler: Handler): this;
    all(path: string, options: RouteOptions, handler: Handler): this;
    all(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>): this;
    all(path: string, ...handlers: Array<Middleware | Handler | RouteOptions>) { return this.register('ALL', path, handlers); }

    /**
     * Get registered routes with documentation
     */
    getRoutes() {
        return this.routes;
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
                const matched = this.matchTrie(trie, path, ctx);
                if (matched !== null) return matched;
            }
            if (this.hasAll) {
                const allMatched = this.matchTrie(this.dynamicAll, path, ctx);
                if (allMatched !== null) return allMatched;
            }
        }

        return null;
    }

    private runHandler(route: CompiledRoute, ctx: KilatContext): Response | Promise<Response> {
        try {
            const result = route.handler(ctx);
            if (result instanceof Response) return result;
            if (result !== null && typeof result === "object" && typeof (result as any).then === "function") {
                return (result as Promise<unknown>).then(toResponse, toErrorResponse);
            }
            if (result === undefined) return new Response(undefined, JSON_INIT);
            return Response.json(result);
        } catch (error) {
            return toErrorResponse(error);
        }
    }

    /**
     * Main fetch handler for Bun.serve
     */
    fetch(req: Request): Response | Promise<Response> {
        const rawUrl = req.url;
        let pathStart = 0;
        if (rawUrl.charCodeAt(0) !== 47) {
            const idx = rawUrl.indexOf('/', 8);
            pathStart = idx === -1 ? rawUrl.length : idx;
        }
        const qIdx = rawUrl.indexOf('?', pathStart);
        let path: string;
        if (qIdx === -1) {
            path = pathStart === 0 ? rawUrl : (pathStart >= rawUrl.length ? "/" : rawUrl.slice(pathStart));
        } else {
            path = pathStart >= qIdx ? "/" : rawUrl.slice(pathStart, qIdx);
        }

        const ctx = new KilatContext(req);
        const method = req.method;

        if (this.globalMiddlewares.length === 0) {
            const route = this.matchRoute(method, path, ctx);
            if (route === null) {
                return new Response('{"error":"Not Found"}', NOT_FOUND_INIT);
            }
            if (route.middlewares.length === 0) {
                return this.runHandler(route, ctx);
            }
            return this.executeMiddlewares(route.middlewares, ctx, () => Promise.resolve(this.runHandler(route, ctx)));
        }

        return this.executeMiddlewares(this.globalMiddlewares, ctx, async () => {
            const route = this.matchRoute(method, path, ctx);
            if (route === null) {
                return new Response('{"error":"Not Found"}', NOT_FOUND_INIT);
            }
            if (route.middlewares.length === 0) {
                return this.runHandler(route, ctx);
            }
            return this.executeMiddlewares(route.middlewares, ctx, () => Promise.resolve(this.runHandler(route, ctx)));
        });
    }

    private executeMiddlewares(
        middlewares: Middleware[],
        ctx: RouteContext,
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
     * Build native Bun.serve routes table when no global middlewares are registered
     */
    private buildNativeRoutes(): Record<string, Record<string, (req: any) => Response | Promise<Response>>> | undefined {
        if (this.globalMiddlewares.length > 0 || this.hasAll || this.routes.length === 0) {
            return undefined;
        }

        const nativeRoutes: Record<string, Record<string, (req: any) => Response | Promise<Response>>> = {};

        for (const route of this.routes) {
            const path = route.normalizedPath;
            if (!nativeRoutes[path]) {
                nativeRoutes[path] = {};
            }

            const hasParams = route.paramNames.length > 0;
            const hasMiddlewares = route.middlewares.length > 0;
            const handler = route.handler;

            nativeRoutes[path][route.method] = (req: any) => {
                const ctx = new KilatContext(
                    req,
                    hasParams ? (req.params ?? EMPTY_PARAMS) : EMPTY_PARAMS
                );

                if (hasMiddlewares) {
                    return this.executeMiddlewares(route.middlewares, ctx, () =>
                        Promise.resolve(this.runHandler(route, ctx))
                    );
                }

                try {
                    const result = handler(ctx);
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

        return nativeRoutes;
    }

    /**
     * Start the standalone server
     */
    listen(port: number = 3000, callback?: (server: any) => void) {
        const nativeRoutes = this.buildNativeRoutes();
        const server = Bun.serve({
            port,
            ...(nativeRoutes ? { routes: nativeRoutes } : {}),
            fetch: (req) => this.fetch(req),
        });

        if (callback) callback(server);
        return server;
    }
}

// Default export
export default KilatJS;
