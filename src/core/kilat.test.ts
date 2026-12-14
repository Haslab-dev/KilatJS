import { describe, expect, it } from "bun:test";
import KilatJS, { StandardSchemaV1 } from "./kilat";
import { jwt, signJwt } from "../middleware/jwt";
import { cors } from "../middleware/cors";
import { recover, requestId, logger, rateLimit, timeout, compress, serveStatic } from "../middleware/production";

describe("KilatJS Core & Parity", () => {
    it("handles static GET and JSON responses", async () => {
        const app = new KilatJS();
        app.get("/", () => new Response("Hi"));
        app.get("/json", () => ({ ok: true }));

        const res1 = await app.fetch(new Request("http://localhost/"));
        expect(res1.status).toBe(200);
        expect(await res1.text()).toBe("Hi");

        const res2 = await app.fetch(new Request("http://localhost/json"));
        expect(res2.status).toBe(200);
        expect(await res2.json()).toEqual({ ok: true });
    });

    it("handles dynamic params (:param and [param]), wildcards (*, **), and query strings", async () => {
        const app = new KilatJS();
        app.get("/users/:id/posts/:postId", (ctx) => ({
            id: ctx.params.id,
            postId: ctx.params.postId,
            filter: ctx.query.get("filter"),
        }));
        app.get("/items/[slug]", (ctx) => ({ slug: ctx.params.slug }));
        app.get("/files/*/download", () => ({ ok: "wildcard" }));
        app.get("/static/**", () => ({ ok: "catchall" }));

        const res1 = await app.fetch(new Request("http://localhost/users/42/posts/99?filter=active"));
        expect(await res1.json()).toEqual({ id: "42", postId: "99", filter: "active" });

        const res2 = await app.fetch(new Request("http://localhost/items/hello-world"));
        expect(await res2.json()).toEqual({ slug: "hello-world" });

        const res3 = await app.fetch(new Request("http://localhost/files/report.pdf/download"));
        expect(await res3.json()).toEqual({ ok: "wildcard" });

        const res4 = await app.fetch(new Request("http://localhost/static/a/b/c.js"));
        expect(await res4.json()).toEqual({ ok: "catchall" });
    });

    it("supports context helpers (json, text, html, redirect, status, header) and pre-parsed body", async () => {
        const app = new KilatJS();
        app.get("/text", (ctx) => {
            ctx.status(201);
            ctx.header("X-Custom", "kilat");
            return ctx.text("created");
        });
        app.get("/html", (ctx) => ctx.html("<h1>Hi</h1>"));
        app.get("/redir", (ctx) => ctx.redirect("https://example.com/", 301));
        app.post("/body", ({ body }) => ({ received: body }));

        const r1 = await app.fetch(new Request("http://localhost/text"));
        expect(r1.status).toBe(201);
        expect(r1.headers.get("X-Custom")).toBe("kilat");
        expect(await r1.text()).toBe("created");

        const r2 = await app.fetch(new Request("http://localhost/html"));
        expect(r2.headers.get("Content-Type")).toContain("text/html");
        expect(await r2.text()).toBe("<h1>Hi</h1>");

        const r3 = await app.fetch(new Request("http://localhost/redir"));
        expect(r3.status).toBe(301);
        expect(r3.headers.get("Location")).toBe("https://example.com/");

        const r4 = await app.fetch(
            new Request("http://localhost/body", {
                method: "POST",
                body: JSON.stringify({ name: "Kilat" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(await r4.json()).toEqual({ received: { name: "Kilat" } });
    });

    it("validates request body with StandardSchemaV1", async () => {
        const userSchema: StandardSchemaV1<unknown, { name: string }> = {
            "~standard": {
                version: 1,
                vendor: "test",
                validate(val: any) {
                    if (val && typeof val.name === "string" && val.name.length >= 2) {
                        return { value: { name: val.name } };
                    }
                    return { issues: [{ message: "name must be >= 2 chars", path: ["name"] }] };
                },
            },
        };

        const app = new KilatJS();
        app.post("/users", { body: userSchema }, (ctx) => ({ created: ctx.body.name }));

        const bad = await app.fetch(
            new Request("http://localhost/users", {
                method: "POST",
                body: JSON.stringify({ name: "a" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(bad.status).toBe(400);
        const badJson: any = await bad.json();
        expect(badJson.error).toBe("Validation failed");

        const good = await app.fetch(
            new Request("http://localhost/users", {
                method: "POST",
                body: JSON.stringify({ name: "Alice" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(good.status).toBe(200);
        expect(await good.json()).toEqual({ created: "Alice" });
    });

    it("supports group(), route(), onError(), and notFound()", async () => {
        const app = new KilatJS();
        app.onError((err: any, ctx) => ctx.json({ customError: err.message }, 500));
        app.notFound((ctx) => ctx.json({ custom404: true }, 404));

        app.group("/api/v1", (v1) => {
            v1.get("/ping", () => ({ pong: true }));
            v1.get("/fail", () => {
                throw new Error("boom");
            });
        });

        const sub = new KilatJS();
        sub.get("/status", () => ({ up: true }));
        app.route("/health", sub);

        expect(await (await app.fetch(new Request("http://localhost/api/v1/ping"))).json()).toEqual({ pong: true });
        expect(await (await app.fetch(new Request("http://localhost/health/status"))).json()).toEqual({ up: true });

        const errRes = await app.fetch(new Request("http://localhost/api/v1/fail"));
        expect(errRes.status).toBe(500);
        expect(await errRes.json()).toEqual({ customError: "boom" });

        const nfRes = await app.fetch(new Request("http://localhost/nope"));
        expect(nfRes.status).toBe(404);
        expect(await nfRes.json()).toEqual({ custom404: true });
    });

    it("verifies JWT signatures and handles CORS safely on immutable responses", async () => {
        const secret = "super-secret-key";
        const app = new KilatJS();
        app.use(cors({ origin: ["https://allowed.test"], credentials: true }));

        app.get("/redirect", (ctx) => ctx.redirect("https://example.com/", 302));
        app.get("/me", jwt({ secret }), (ctx) => ({ user: ctx.state.user }));

        // CORS on immutable Response.redirect
        const redir = await app.fetch(
            new Request("http://localhost/redirect", { headers: { Origin: "https://allowed.test" } })
        );
        expect(redir.status).toBe(302);
        expect(redir.headers.get("Access-Control-Allow-Origin")).toBe("https://allowed.test");

        // Missing token -> 401
        const noAuth = await app.fetch(new Request("http://localhost/me"));
        expect(noAuth.status).toBe(401);

        // Tampered token -> 401
        const validToken = await signJwt({ sub: "u1", role: "admin" }, secret, { expiresInSeconds: 60 });
        const tampered = validToken.slice(0, -4) + "xxxx";
        const badAuth = await app.fetch(
            new Request("http://localhost/me", { headers: { Authorization: `Bearer ${tampered}` } })
        );
        expect(badAuth.status).toBe(401);

        // Valid token -> 200
        const okAuth = await app.fetch(
            new Request("http://localhost/me", { headers: { Authorization: `Bearer ${validToken}` } })
        );
        expect(okAuth.status).toBe(200);
        const meJson: any = await okAuth.json();
        expect(meJson.user.sub).toBe("u1");
    });

    it("works end-to-end via listen() with native routes, middlewares, and WebSocket", async () => {
        const app = new KilatJS();
        app.use(cors());
        app.get("/ping", () => new Response("pong"));
        app.post("/echo", ({ body }) => ({ body }));
        app.ws("/ws", {
            message(ws, msg) {
                ws.send(`echo:${msg}`);
            },
        });

        const server = app.listen(0);
        try {
            const base = `http://127.0.0.1:${server.port}`;
            const r1 = await fetch(`${base}/ping`);
            expect(await r1.text()).toBe("pong");
            expect(r1.headers.get("Access-Control-Allow-Origin")).toBe("*");

            const r2 = await fetch(`${base}/echo`, {
                method: "POST",
                body: JSON.stringify({ x: 1 }),
                headers: { "Content-Type": "application/json" },
            });
            expect(await r2.json()).toEqual({ body: { x: 1 } });

            const wsMsg = await new Promise<string>((resolve, reject) => {
                const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
                ws.onopen = () => ws.send("hello");
                ws.onmessage = (e) => {
                    resolve(String(e.data));
                    ws.close();
                };
                ws.onerror = (e) => reject(e);
            });
            expect(wsMsg).toBe("echo:hello");
        } finally {
            server.stop(true);
        }
    });

    it("supports production middlewares (recover, requestId, logger, rateLimit, timeout, compress, serveStatic) and SSE/cookie", async () => {
        const logs: string[] = [];
        const app = new KilatJS();
        app.use(recover({ logError: false }));
        app.use(requestId());
        app.use(logger({ sink: (line) => logs.push(line) }));
        app.use(rateLimit({ max: 2, windowMs: 10_000 }));
        app.use(compress({ minBytes: 10 }));
        app.use(serveStatic({ root: import.meta.dir, prefix: "/static" }));

        app.get("/big", () => ({ message: "hello world ".repeat(20) }));
        app.get("/cookie", (ctx) => ({ token: ctx.cookie("session") }));
        app.get("/sse", (ctx) =>
            ctx.sse(
                (async function* () {
                    yield { event: "ping", data: { ok: true } };
                    yield "done";
                })()
            )
        );
        app.get("/slow", timeout({ ms: 20 }), async () => {
            await Bun.sleep(60);
            return { slow: true };
        });

        // Request 1: compress + requestId + logger
        const r1 = await app.fetch(
            new Request("http://localhost/big", { headers: { "Accept-Encoding": "gzip" } })
        );
        expect(r1.status).toBe(200);
        expect(r1.headers.get("X-Request-ID")).toBeTruthy();
        expect(r1.headers.get("Content-Encoding")).toBe("gzip");
        expect(r1.headers.get("X-RateLimit-Remaining")).toBe("1");
        expect(logs.length).toBeGreaterThanOrEqual(1);

        // Request 2: cookie
        const r2 = await app.fetch(
            new Request("http://localhost/cookie", { headers: { Cookie: "session=abc123; theme=dark" } })
        );
        expect(await r2.json()).toEqual({ token: "abc123" });

        // Request 3: rate limited -> 429
        const r3 = await app.fetch(new Request("http://localhost/cookie"));
        expect(r3.status).toBe(429);

        // Timeout & SSE on separate app
        const app2 = new KilatJS();
        app2.get("/slow", timeout({ ms: 20 }), async () => {
            await Bun.sleep(60);
            return { ok: true };
        });
        app2.get("/sse", (ctx) =>
            ctx.sse(
                (async function* () {
                    yield { event: "token", data: "hi" };
                })()
            )
        );
        app2.use(serveStatic({ root: import.meta.dir, prefix: "/static" }));

        const slowRes = await app2.fetch(new Request("http://localhost/slow"));
        expect(slowRes.status).toBe(504);

        const sseRes = await app2.fetch(new Request("http://localhost/sse"));
        expect(sseRes.headers.get("Content-Type")).toContain("text/event-stream");
        expect(await sseRes.text()).toContain("event: token\ndata: hi\n\n");

        // Path traversal blocked
        const traversal = await app2.fetch(new Request("http://localhost/static/sub/..%2f..%2fpackage.json"));
        expect(traversal.status).toBe(403);

        // Valid static file served
        const staticFile = await app2.fetch(new Request("http://localhost/static/index.ts"));
        expect(staticFile.status).toBe(200);
        expect(await staticFile.text()).toContain("KilatJS");
    });
});
