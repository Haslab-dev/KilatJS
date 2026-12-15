import { describe, expect, it } from "bun:test";
import KilatJS from "./kilat";
import {
    basicAuth,
    bearerAuth,
    cache,
    csrf,
    etag,
    ipRestriction,
    prettyJSON,
    secureHeaders,
    timing,
} from "../middleware/hono";
import {
    HTTPException,
    accepts,
    createFactory,
    deleteCookie,
    getCookie,
    getSignedCookie,
    html,
    raw,
    setCookie,
    setSignedCookie,
    streamSSE,
    streamText,
} from "../helpers";

describe("KilatJS Full HonoJS v4 Parity", () => {
    it("supports app.basePath, app.on, app.mount, app.request, c.req, c.set/get/var, and HTTPException", async () => {
        const app = new KilatJS();

        // Path-scoped middleware
        app.use("/api/*", async (c, next) => {
            c.state.scoped = true;
            return next();
        });

        const api = app.basePath("/api/v1");
        api.get("/users/:id", (c) => {
            c.set("role", "member");
            return c.json({
                id: c.req.param("id"),
                tag: c.req.query("tag"),
                tags: c.req.queries("tag"),
                hdr: c.req.header("x-test"),
                role: c.get("role"),
                scoped: c.var.scoped,
            });
        });

        app.on(["GET", "POST"], ["/multi-a", "/multi-b"], (c) =>
            c.json({ method: c.req.method, path: c.req.path })
        );

        app.post("/form", async (c) => {
            const body = await c.req.parseBody();
            return c.json(body);
        });

        app.get("/throw", () => {
            throw new HTTPException(418, { message: "I am a teapot" });
        });

        app.mount("/external", (req) => new Response(`mounted:${new URL(req.url).pathname}`));

        const r1 = await app.request("/api/v1/users/77?tag=a&tag=b", {
            headers: { "X-Test": "ok" },
        });
        expect(r1.status).toBe(200);
        expect(await r1.json()).toEqual({
            id: "77",
            tag: "a",
            tags: ["a", "b"],
            hdr: "ok",
            role: "member",
            scoped: true,
        });

        const r2 = await app.request("/multi-b", { method: "POST" });
        expect(await r2.json()).toEqual({ method: "POST", path: "/multi-b" });

        const rForm = await app.request("/form", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: "name=kilat&lang=ts",
        });
        expect(await rForm.json()).toEqual({ name: "kilat", lang: "ts" });

        const rErr = await app.request("/throw");
        expect(rErr.status).toBe(418);
        expect(await rErr.json()).toEqual({ error: "I am a teapot" });

        const rMount = await app.request("/external/hello/world");
        expect(await rMount.text()).toBe("mounted:/hello/world");
    });

    it("supports Hono built-in middlewares (basicAuth, bearerAuth, secureHeaders, csrf, etag, prettyJSON, ipRestriction, cache, timing)", async () => {
        const app = new KilatJS();
        app.use(secureHeaders());
        app.use(timing());
        app.use(prettyJSON());

        app.get("/basic", basicAuth({ username: "admin", password: "pw" }), (c) => ({
            user: c.get("username"),
        }));
        app.get("/bearer", bearerAuth({ token: "tok123" }), (c) => ({
            token: c.get("token"),
        }));
        app.post("/csrf-post", csrf({ origin: "https://trusted.test" }), () => ({ ok: true }));
        app.get("/etag", etag({ weak: true }), (c) => c.text("etag-body"));
        app.get("/ip", ipRestriction({ allowList: ["10.0.0.1"] }), () => ({ ok: true }));

        let hits = 0;
        app.get("/cached", cache({ ttlMs: 5000 }), () => ({ hits: ++hits }));

        // BasicAuth
        expect((await app.request("/basic")).status).toBe(401);
        const rBasic = await app.request("/basic", {
            headers: { Authorization: `Basic ${btoa("admin:pw")}` },
        });
        expect(rBasic.status).toBe(200);
        expect(rBasic.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
        expect(rBasic.headers.get("Server-Timing")).toContain("total;dur=");

        // BearerAuth + PrettyJSON
        expect((await app.request("/bearer")).status).toBe(401);
        const rBearer = await app.request("/bearer?pretty", {
            headers: { Authorization: "Bearer tok123" },
        });
        expect(rBearer.status).toBe(200);
        const prettyTxt = await rBearer.text();
        expect(prettyTxt).toContain("\n  \"token\": \"tok123\"");

        // CSRF
        expect(
            (await app.request("/csrf-post", { method: "POST", headers: { Origin: "https://evil.test" } })).status
        ).toBe(403);
        expect(
            (await app.request("/csrf-post", { method: "POST", headers: { Origin: "https://trusted.test" } })).status
        ).toBe(200);

        // ETag 200 -> 304
        const rE1 = await app.request("/etag");
        const tag = rE1.headers.get("ETag")!;
        expect(tag.startsWith('W/"')).toBe(true);
        const rE2 = await app.request("/etag", { headers: { "If-None-Match": tag } });
        expect(rE2.status).toBe(304);

        // IP Restriction
        expect((await app.request("/ip", { headers: { "x-real-ip": "1.2.3.4" } })).status).toBe(403);
        expect((await app.request("/ip", { headers: { "x-real-ip": "10.0.0.1" } })).status).toBe(200);

        // Cache
        const c1 = await app.request("/cached");
        const c2 = await app.request("/cached");
        expect(c1.headers.get("X-Cache")).toBe("MISS");
        expect(c2.headers.get("X-Cache")).toBe("HIT");
        expect(hits).toBe(1);
    });

    it("supports Hono official helpers (cookie/signedCookie, streaming, html, accepts, createFactory)", async () => {
        const factory = createFactory();
        const app = factory.createApp();
        const secret = "cookie-secret";

        app.get("/set-cookie", async (c) => {
            setCookie(c, "plain", "hello", { path: "/", httpOnly: true });
            await setSignedCookie(c, "signed", "val42", secret, { path: "/" });
            return c.text("ok");
        });

        app.get("/read-cookie", async (c) => {
            const plain = getCookie(c, "plain");
            const signed = await getSignedCookie(c, secret, "signed");
            deleteCookie(c, "plain", { path: "/" });
            return c.json({ plain, signed });
        });

        app.get("/stream-text", (c) =>
            streamText(c, async (s) => {
                await s.write("hello ");
                await s.writeln("kilat");
            })
        );

        app.get("/stream-sse", (c) =>
            streamSSE(c, async (s) => {
                await s.writeSSE({ event: "tick", data: "1", id: "id-1" });
            })
        );

        app.get("/html", (c) => {
            const user = "<script>alert(1)</script>";
            return c.html(html`<h1>${user}</h1>${raw("<p>safe</p>")}`);
        });

        app.get("/accept", (c) =>
            c.text(
                accepts(c, {
                    header: "Accept",
                    supports: ["application/json", "text/html"],
                    default: "text/plain",
                })
            )
        );

        // Cookies & Signed Cookies
        const rSet = await app.request("/set-cookie");
        const setCookies = rSet.headers.getSetCookie();
        expect(setCookies.length).toBe(2);
        const cookieHeader = setCookies.map((sc) => sc.split(";")[0]).join("; ");

        const rRead = await app.request("/read-cookie", {
            headers: { Cookie: cookieHeader },
        });
        expect(await rRead.json()).toEqual({ plain: "hello", signed: "val42" });

        // Streaming
        expect(await (await app.request("/stream-text")).text()).toBe("hello kilat\n");
        const rSse = await app.request("/stream-sse");
        expect(rSse.headers.get("Content-Type")).toContain("text/event-stream");
        expect(await rSse.text()).toContain("event: tick\ndata: 1\n\n");

        // HTML escaping + raw
        const rHtml = await app.request("/html");
        expect(await rHtml.text()).toBe("<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1><p>safe</p>");

        // Accepts
        const rAcc = await app.request("/accept", { headers: { Accept: "text/html" } });
        expect(await rAcc.text()).toBe("text/html");
    });
});
