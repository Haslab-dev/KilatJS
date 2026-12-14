import { describe, expect, it } from "bun:test";
import KilatJS from "./kilat";

describe("KilatJS Core", () => {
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

    it("handles dynamic params (:param and [param]) and query strings", async () => {
        const app = new KilatJS();
        app.get("/users/:id/posts/:postId", (ctx) => ({
            id: ctx.params.id,
            postId: ctx.params.postId,
            filter: ctx.query.get("filter"),
        }));
        app.get("/items/[slug]", (ctx) => ({ slug: ctx.params.slug }));

        const res1 = await app.fetch(new Request("http://localhost/users/42/posts/99?filter=active"));
        expect(res1.status).toBe(200);
        expect(await res1.json()).toEqual({ id: "42", postId: "99", filter: "active" });

        const res2 = await app.fetch(new Request("http://localhost/items/hello-world"));
        expect(res2.status).toBe(200);
        expect(await res2.json()).toEqual({ slug: "hello-world" });
    });

    it("handles POST, PUT, DELETE, PATCH, and ALL methods", async () => {
        const app = new KilatJS();
        app.post("/echo", async (ctx) => await ctx.request.json());
        app.put("/item", () => ({ method: "PUT" }));
        app.delete("/item", () => ({ method: "DELETE" }));
        app.patch("/item", () => ({ method: "PATCH" }));
        app.all("/any", (ctx) => ({ method: ctx.request.method }));

        const postRes = await app.fetch(
            new Request("http://localhost/echo", {
                method: "POST",
                body: JSON.stringify({ hello: "world" }),
                headers: { "Content-Type": "application/json" },
            })
        );
        expect(await postRes.json()).toEqual({ hello: "world" });

        for (const method of ["PUT", "DELETE", "PATCH"] as const) {
            const res = await app.fetch(new Request("http://localhost/item", { method }));
            expect(await res.json()).toEqual({ method });
        }

        const anyRes = await app.fetch(new Request("http://localhost/any", { method: "OPTIONS" }));
        expect(await anyRes.json()).toEqual({ method: "OPTIONS" });
    });

    it("executes global and route-specific middlewares with state", async () => {
        const app = new KilatJS();
        app.use(async (ctx, next) => {
            ctx.state.trace = ["global"];
            const res = await next();
            res.headers.set("X-Global", "1");
            return res;
        });

        const routeMw = async (ctx: any, next: any) => {
            ctx.state.trace.push("route");
            return next();
        };

        app.get("/protected", routeMw, { summary: "Protected" }, (ctx) => ({
            trace: ctx.state.trace,
        }));

        const res = await app.fetch(new Request("http://localhost/protected"));
        expect(res.status).toBe(200);
        expect(res.headers.get("X-Global")).toBe("1");
        expect(await res.json()).toEqual({ trace: ["global", "route"] });
        expect(app.getRoutes().length).toBe(1);
        expect(app.getRoutes()[0].options?.summary).toBe("Protected");
    });

    it("returns 404 for unmatched routes and 500 on errors", async () => {
        const app = new KilatJS();
        app.get("/boom", () => {
            throw new Error("kaboom");
        });
        app.get("/async-boom", async () => {
            throw new Error("async kaboom");
        });

        const notFound = await app.fetch(new Request("http://localhost/missing"));
        expect(notFound.status).toBe(404);

        const boom = await app.fetch(new Request("http://localhost/boom"));
        expect(boom.status).toBe(500);
        expect(await boom.json()).toEqual({ error: "kaboom" });

        const asyncBoom = await app.fetch(new Request("http://localhost/async-boom"));
        expect(asyncBoom.status).toBe(500);
        expect(await asyncBoom.json()).toEqual({ error: "async kaboom" });
    });

    it("works end-to-end via listen() with native routes", async () => {
        const app = new KilatJS();
        app.get("/ping", () => new Response("pong"));
        app.get("/users/:id", (ctx) => ({ id: ctx.params.id, q: ctx.query.get("q") }));

        const server = app.listen(0);
        try {
            const base = `http://127.0.0.1:${server.port}`;
            const r1 = await fetch(`${base}/ping`);
            expect(await r1.text()).toBe("pong");

            const r2 = await fetch(`${base}/users/7?q=test`);
            expect(await r2.json()).toEqual({ id: "7", q: "test" });

            const r3 = await fetch(`${base}/unknown`);
            expect(r3.status).toBe(404);
        } finally {
            server.stop(true);
        }
    });
});
