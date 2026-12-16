/**
 * Pure Web Standard Model Context Protocol (MCP) Server for KilatJS v0.5.0.
 * Works on Bun, Node, and Cloudflare Workers with zero external dependencies.
 */

import type { KilatJS } from "../core/kilat";

export interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

export interface McpResourceDefinition {
    uri: string;
    name: string;
    mimeType: string;
    handler: (uri: string) => unknown | Promise<unknown>;
}

export interface McpPromptArgument {
    name: string;
    description?: string;
    required?: boolean;
}

export interface McpPromptDefinition {
    name: string;
    description: string;
    arguments?: McpPromptArgument[];
    handler: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}

interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
}

function jsonRpcOk(id: string | number | null | undefined, result: unknown): Response {
    return Response.json({
        jsonrpc: "2.0",
        id: id ?? null,
        result,
    });
}

function jsonRpcError(id: string | number | null | undefined, code: number, message: string, status = 200): Response {
    return Response.json(
        {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code, message },
        },
        { status }
    );
}

function uint8ToBase64(bytes: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
}

export class McpServer {
    private tools = new Map<string, McpToolDefinition>();
    private resources = new Map<string, McpResourceDefinition>();
    private prompts = new Map<string, McpPromptDefinition>();
    private sseClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
    private textEncoder = new TextEncoder();

    constructor(
        public readonly name: string,
        public readonly version: string = "1.0.0"
    ) {}

    tool(
        name: string,
        description: string,
        inputSchema: Record<string, unknown>,
        handler: (args: Record<string, unknown>) => unknown | Promise<unknown>
    ): this {
        this.tools.set(name, { name, description, inputSchema, handler });
        return this;
    }

    resource(
        uri: string,
        name: string,
        mimeType: string,
        handler: (uri: string) => unknown | Promise<unknown>
    ): this {
        this.resources.set(uri, { uri, name, mimeType, handler });
        return this;
    }

    prompt(
        name: string,
        description: string,
        handler: (args: Record<string, unknown>) => unknown | Promise<unknown>,
        args?: McpPromptArgument[]
    ): this {
        this.prompts.set(name, { name, description, arguments: args, handler });
        return this;
    }

    /**
     * Broadcast an SSE event to all connected GET /mcp listeners.
     */
    broadcast(event: string, data: unknown): void {
        const payload = `event: ${event}\ndata: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
        const bytes = this.textEncoder.encode(payload);
        for (const controller of this.sseClients) {
            try {
                controller.enqueue(bytes);
            } catch {
                this.sseClients.delete(controller);
            }
        }
    }

    /**
     * Pure Web Standard Request -> Response handler for MCP Streamable HTTP & SSE.
     */
    handler(): (req: Request) => Promise<Response> {
        return (req: Request) => this.handleRequest(req);
    }

    /**
     * Mount this MCP server onto a KilatJS app at `path` (default `"/mcp"`).
     */
    mount(app: KilatJS, path = "/mcp"): this {
        app.post(path, (ctx) => this.handleRequest(ctx.request));
        app.get(path, (ctx) => this.handleRequest(ctx.request));
        return this;
    }

    async handleRequest(req: Request): Promise<Response> {
        if (req.method === "GET") {
            return this.handleSse(req);
        }
        if (req.method !== "POST") {
            return new Response("Method Not Allowed", { status: 405 });
        }

        let rpc: JsonRpcRequest;
        try {
            rpc = (await req.json()) as JsonRpcRequest;
        } catch {
            return jsonRpcError(null, -32700, "Parse error", 400);
        }

        if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
            return jsonRpcError(rpc?.id, -32600, "Invalid Request", 400);
        }

        const { id, method, params = {} } = rpc;

        // JSON-RPC notifications (no id) or notifications/initialized
        if (method === "notifications/initialized" || (id === undefined && method.startsWith("notifications/"))) {
            return new Response(null, { status: 202 });
        }

        switch (method) {
            case "initialize": {
                return jsonRpcOk(id, {
                    protocolVersion: "2024-11-05",
                    capabilities: {
                        tools: {},
                        resources: {},
                        prompts: {},
                    },
                    serverInfo: {
                        name: this.name,
                        version: this.version,
                    },
                });
            }

            case "ping": {
                return jsonRpcOk(id, {});
            }

            case "tools/list": {
                const tools = Array.from(this.tools.values()).map((t) => ({
                    name: t.name,
                    description: t.description,
                    inputSchema: t.inputSchema,
                }));
                return jsonRpcOk(id, { tools });
            }

            case "tools/call": {
                const toolName = typeof params.name === "string" ? params.name : "";
                const tool = this.tools.get(toolName);
                if (!tool) {
                    return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
                }
                const args = (params.arguments && typeof params.arguments === "object"
                    ? params.arguments
                    : {}) as Record<string, unknown>;
                try {
                    const out = await tool.handler(args);
                    if (out && typeof out === "object" && "content" in out && Array.isArray((out as any).content)) {
                        return jsonRpcOk(id, out);
                    }
                    const text = typeof out === "string" ? out : JSON.stringify(out);
                    return jsonRpcOk(id, {
                        content: [{ type: "text", text }],
                    });
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    return jsonRpcOk(id, {
                        content: [{ type: "text", text: msg }],
                        isError: true,
                    });
                }
            }

            case "resources/list": {
                const resources = Array.from(this.resources.values()).map((r) => ({
                    uri: r.uri,
                    name: r.name,
                    mimeType: r.mimeType,
                }));
                return jsonRpcOk(id, { resources });
            }

            case "resources/read": {
                const uri = typeof params.uri === "string" ? params.uri : "";
                const resource = this.resources.get(uri);
                if (!resource) {
                    return jsonRpcError(id, -32602, `Unknown resource: ${uri}`);
                }
                const out = await resource.handler(uri);
                if (out && typeof out === "object" && "contents" in out && Array.isArray((out as any).contents)) {
                    return jsonRpcOk(id, out);
                }
                if (out instanceof Uint8Array) {
                    return jsonRpcOk(id, {
                        contents: [{ uri: resource.uri, mimeType: resource.mimeType, blob: uint8ToBase64(out) }],
                    });
                }
                const text = typeof out === "string" ? out : JSON.stringify(out);
                return jsonRpcOk(id, {
                    contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }],
                });
            }

            case "prompts/list": {
                const prompts = Array.from(this.prompts.values()).map((p) => ({
                    name: p.name,
                    description: p.description,
                    ...(p.arguments ? { arguments: p.arguments } : {}),
                }));
                return jsonRpcOk(id, { prompts });
            }

            case "prompts/get": {
                const promptName = typeof params.name === "string" ? params.name : "";
                const prompt = this.prompts.get(promptName);
                if (!prompt) {
                    return jsonRpcError(id, -32602, `Unknown prompt: ${promptName}`);
                }
                const args = (params.arguments && typeof params.arguments === "object"
                    ? params.arguments
                    : {}) as Record<string, unknown>;
                const out = await prompt.handler(args);
                if (out && typeof out === "object" && "messages" in out && Array.isArray((out as any).messages)) {
                    return jsonRpcOk(id, out);
                }
                const text = typeof out === "string" ? out : JSON.stringify(out);
                return jsonRpcOk(id, {
                    description: prompt.description,
                    messages: [
                        {
                            role: "user",
                            content: { type: "text", text },
                        },
                    ],
                });
            }

            default:
                return jsonRpcError(id, -32601, `Method not found: ${method}`);
        }
    }

    private handleSse(req: Request): Response {
        const url = new URL(req.url);
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
        const clients = this.sseClients;
        const encoder = this.textEncoder;

        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controllerRef = controller;
                clients.add(controller);
                controller.enqueue(encoder.encode(`event: endpoint\ndata: ${url.pathname}\n\n`));

                req.signal?.addEventListener(
                    "abort",
                    () => {
                        clients.delete(controller);
                        try {
                            controller.close();
                        } catch {
                            // already closed
                        }
                    },
                    { once: true }
                );
            },
            cancel() {
                if (controllerRef) clients.delete(controllerRef);
            },
        });

        return new Response(stream, {
            status: 200,
            headers: {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            },
        });
    }
}
