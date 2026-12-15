import { describe, expect, it } from "bun:test";
import {
    KilatJS,
    etag,
    secureHeaders,
    timing,
    recover,
    requestId,
    healthcheck,
    metrics,
    ProblemDetail,
    traceContext,
    structuredLogger,
    idempotency,
    concurrencyLimiter,
    CircuitBreaker,
    deprecation,
} from "./index";
import { jsx, Fragment, raw } from "../jsx/jsx-runtime";

describe("KilatJS Edge Runtime & JSX Runtime", () => {
    it("passes Cloudflare Workers env bindings and executionCtx.waitUntil into handlers", async () => {
        interface WorkerEnv {
            DB_NAME: string;
        }
        const app = new KilatJS<WorkerEnv>();
        app.use(recover({ logError: false }));
        app.use(requestId());
        app.use(secureHeaders());
        app.use(timing());
        app.use(etag({ weak: true }));

        let backgroundRan = false;
        app.get("/posts/:slug", (c) => {
            c.executionCtx?.waitUntil(
                Promise.resolve().then(() => {
                    backgroundRan = true;
                })
            );
            c.setCookie("edge_sid", "e42", { path: "/", httpOnly: true });
            const q: string | undefined = c.req.query("ref");
            return c.json({
                slug: c.req.param("slug"),
                dbName: c.env.DB_NAME,
                ref: q ?? null,
            });
        });

        const tasks: Promise<any>[] = [];
        const res = await app.fetch(
            new Request("https://worker.example/posts/hello-edge?ref=cf"),
            { DB_NAME: "d1-wordpress" },
            { waitUntil: (p) => tasks.push(p) }
        );
        await Promise.all(tasks);

        expect(res.status).toBe(200);
        expect(res.headers.get("X-Request-ID")).toBeTruthy();
        expect(res.headers.get("ETag")?.startsWith('W/"')).toBe(true);
        expect(res.headers.get("Server-Timing")).toContain("total;dur=");
        expect(res.headers.get("Set-Cookie")).toContain("edge_sid=e42");
        expect(backgroundRan).toBe(true);
        expect(await res.json()).toEqual({
            slug: "hello-edge",
            dbName: "d1-wordpress",
            ref: "cf",
        });

        // 304 Not Modified via Web Crypto SHA-1 ETag
        const tag = res.headers.get("ETag")!;
        const res304 = await app.fetch(
            new Request("https://worker.example/posts/hello-edge?ref=cf", {
                headers: { "If-None-Match": tag },
            }),
            { DB_NAME: "d1-wordpress" }
        );
        expect(res304.status).toBe(304);
    });

    it("renders zero-dependency JSX HTML safely with automatic XSS escaping", () => {
        const Card = (props: { title: string; children?: any }) =>
            jsx("article", {
                className: "card",
                children: [
                    jsx("h1", { children: props.title }),
                    jsx("hr", {}),
                    props.children,
                ],
            });

        const rendered = jsx(Fragment, {
            children: [
                jsx(Card, {
                    title: "<script>alert(1)</script>",
                    children: raw("<p>trusted</p>"),
                }),
            ],
        }).toString();

        expect(rendered).toBe(
            '<article class="card"><h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1><hr /><p>trusted</p></article>'
        );
    });

    it("supports RFC 7807 ProblemDetail, healthcheck, and Prometheus /metrics", async () => {
        const app = new KilatJS();
        app.use(healthcheck());
        app.use(metrics());
        app.get("/ok", (c) => c.json({ ok: true }));
        app.get("/problem", () => {
            throw new ProblemDetail({ status: 422, title: "Validation Error", detail: "email required" });
        });

        expect((await app.request("/livez")).status).toBe(200);
        expect((await app.request("/readyz")).status).toBe(200);

        const rp = await app.request("/problem");
        expect(rp.status).toBe(422);
        expect(rp.headers.get("Content-Type")).toContain("application/problem+json");
        expect(await rp.json()).toMatchObject({ status: 422, detail: "email required" });

        await app.request("/ok");
        const rm = await app.request("/metrics");
        expect(rm.status).toBe(200);
        expect(await rm.text()).toContain("kilat_http_requests_total");
    });

    it("supports W3C traceContext, PII-redacted structuredLogger, idempotency, CircuitBreaker, concurrencyLimiter, and RFC 8594 deprecation", async () => {
        const logs: string[] = [];
        const cb = new CircuitBreaker(2, 40);
        const app = new KilatJS();
        app.use(traceContext());
        app.use(structuredLogger({ sink: (line) => logs.push(line) }));
        app.use(concurrencyLimiter({ maxInFlight: 10, retryAfterSeconds: 2 }));

        let orderHits = 0;
        app.post("/orders", idempotency(), (c) => c.json({ order: ++orderHits }, 201));

        app.get(
            "/v1/old",
            deprecation({ sunset: "Fri, 01 Jan 2027 00:00:00 GMT", successorLink: "/v2/new" }),
            (c) => c.json({ trace: c.state.traceId })
        );

        let fail = true;
        app.get("/upstream", cb.middleware(), (c) =>
            fail ? new ProblemDetail({ status: 502, title: "Bad Gateway" }).getResponse() : c.text("up")
        );

        // 1. W3C Trace Context + PII-redacted JSON log + RFC 8594
        const r1 = await app.request("/v1/old", {
            headers: {
                traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                Authorization: "Bearer super-secret-key",
            },
        });
        expect(r1.headers.get("traceparent")).toStartWith("00-4bf92f3577b34da6a3ce929d0e0e4736-");
        expect(r1.headers.get("Deprecation")).toBe("true");
        expect(r1.headers.get("Sunset")).toContain("2027");
        expect(logs[0]).not.toContain("super-secret-key");
        expect(logs[0]).toContain("[REDACTED]");

        // 2. Idempotency replay
        const ro1 = await app.request("/orders", { method: "POST", headers: { "Idempotency-Key": "k-1" } });
        expect(ro1.status).toBe(201);
        const ro2 = await app.request("/orders", { method: "POST", headers: { "Idempotency-Key": "k-1" } });
        expect(ro2.headers.get("Idempotency-Replayed")).toBe("true");
        expect(orderHits).toBe(1);

        // 3. Circuit Breaker
        await app.request("/upstream");
        await app.request("/upstream");
        expect((await app.request("/upstream")).status).toBe(503);
        await Bun.sleep(50);
        fail = false;
        expect((await app.request("/upstream")).status).toBe(200);
    });
});
