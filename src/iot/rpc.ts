/**
 * Lightweight Binary Inter-Service CBOR-RPC Server & Client for KilatJS v0.5.0.
 * Uses RFC 8949 CBOR codec (`encodeCBOR` / `decodeCBOR`) over HTTP POST `application/cbor`.
 * Zero external dependencies.
 */

import type { KilatContext, KilatJS } from "../core/kilat";
import { decodeCBOR, encodeCBOR } from "./cbor";

export type CborRpcHandler<TParams = any, TResult = any> = (
    params: TParams,
    ctx?: KilatContext
) => TResult | Promise<TResult>;

export interface CborRpcRequestEnvelope {
    id?: string | number;
    method: string;
    params?: unknown;
}

export interface CborRpcResponseEnvelope<T = unknown> {
    id?: string | number;
    result?: T;
    error?: { code: number; message: string };
}

function cborResponse(payload: CborRpcResponseEnvelope, status = 200): Response {
    const bytes = encodeCBOR(payload);
    return new Response(new Uint8Array(bytes), {
        status,
        headers: { "Content-Type": "application/cbor" },
    });
}

export class CborRpcServer {
    private methods = new Map<string, CborRpcHandler>();

    register<TParams = any, TResult = any>(method: string, fn: CborRpcHandler<TParams, TResult>): this {
        this.methods.set(method, fn as CborRpcHandler);
        return this;
    }

    handler(): (ctx: KilatContext) => Promise<Response> {
        return (ctx: KilatContext) => this.handleRequest(ctx.request, ctx);
    }

    mount(app: KilatJS, path = "/rpc"): this {
        app.post(path, (ctx) => this.handleRequest(ctx.request, ctx));
        return this;
    }

    async handleRequest(req: Request, ctx?: KilatContext): Promise<Response> {
        if (req.method !== "POST") {
            return new Response("Method Not Allowed", { status: 405 });
        }

        let envelope: CborRpcRequestEnvelope;
        try {
            const buf = new Uint8Array(await req.arrayBuffer());
            const decoded = decodeCBOR(buf);
            if (!decoded || typeof decoded !== "object" || typeof (decoded as any).method !== "string") {
                return cborResponse({ error: { code: -32600, message: "Invalid CBOR-RPC request" } }, 400);
            }
            envelope = decoded as CborRpcRequestEnvelope;
        } catch {
            return cborResponse({ error: { code: -32700, message: "Malformed CBOR payload" } }, 400);
        }

        const handler = this.methods.get(envelope.method);
        if (!handler) {
            return cborResponse({
                id: envelope.id,
                error: { code: -32601, message: `Method not found: ${envelope.method}` },
            });
        }

        try {
            const result = await handler(envelope.params, ctx);
            return cborResponse({ id: envelope.id, result });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return cborResponse({ id: envelope.id, error: { code: -32000, message } });
        }
    }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface CborRpcClientOptions {
    headers?: Record<string, string>;
    fetchFn?: FetchLike;
}

export class CborRpcClient {
    private nextId = 1;
    private readonly fetchFn: FetchLike;
    private readonly defaultHeaders: Record<string, string>;

    constructor(
        private readonly endpoint: string,
        options: CborRpcClientOptions = {}
    ) {
        this.fetchFn = options.fetchFn ?? fetch;
        this.defaultHeaders = options.headers ?? {};
    }

    async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
        const id = this.nextId++;
        const body = encodeCBOR({ id, method, params });

        const headers = new Headers(this.defaultHeaders);
        headers.set("Content-Type", "application/cbor");
        headers.set("Accept", "application/cbor");

        const res = await this.fetchFn(this.endpoint, {
            method: "POST",
            headers,
            body: new Uint8Array(body),
        });

        const resBytes = new Uint8Array(await res.arrayBuffer());
        const decoded = decodeCBOR(resBytes) as CborRpcResponseEnvelope<TResult>;

        if (!res.ok && !decoded?.error) {
            throw new Error(`CBOR-RPC HTTP ${res.status}`);
        }
        if (decoded?.error) {
            const err = new Error(decoded.error.message);
            (err as Error & { code?: number }).code = decoded.error.code;
            throw err;
        }
        return decoded.result as TResult;
    }
}
