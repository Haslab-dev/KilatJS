import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import KilatJS, { signed, methodOverride } from "./core";
import { KilatDB, bindModel } from "./db";
import { KilatView } from "./view";

describe("KilatJS v0.7.0 Laravel-Style Routing & KilatView Suite", () => {
    describe("1. Named Routes, URL Generation, Constraints & Optional Params", () => {
        it("preserves app.get(...).post(...) chaining and generates named URLs", async () => {
            const app = new KilatJS();
            app.get("/users", () => ({ list: true }))
                .name("users.index")
                .post("/users", () => ({ created: true }))
                .name("users.store")
                .get("/users/:id/posts/:postId", (c) => ({
                    id: c.param("id"),
                    postId: c.param("postId"),
                }))
                .name("users.posts.show");

            expect(app.url("users.index")).toBe("/users");
            expect(app.url("users.posts.show", { id: 42, postId: "hello", tab: "comments" })).toBe(
                "/users/42/posts/hello?tab=comments"
            );
            expect(() => app.url("unknown.route")).toThrow();
            expect(() => app.url("users.posts.show", { id: 1 })).toThrow();

            expect((await app.request("/users")).status).toBe(200);
            expect((await app.request("/users", { method: "POST" })).status).toBe(200);
            const res = await app.request("/users/7/posts/99");
            expect(await res.json()).toEqual({ id: "7", postId: "99" });
        });

        it("enforces whereNumber, whereAlpha, whereUuid, whereIn, and where regex constraints with 404 on mismatch", async () => {
            const app = new KilatJS();
            app.get("/orders/:id", (c) => ({ id: c.param("id") })).whereNumber("id");
            app.get("/tags/:slug", (c) => ({ slug: c.param("slug") })).whereAlpha("slug");
            app.get("/entities/:uuid", (c) => ({ uuid: c.param("uuid") })).whereUuid("uuid");
            app.get("/status/:state", (c) => ({ state: c.param("state") })).whereIn("state", ["open", "closed"]);
            app.get("/codes/:code", (c) => ({ code: c.param("code") })).where("code", /^[A-Z]{3}$/);

            expect((await app.request("/orders/12345")).status).toBe(200);
            expect((await app.request("/orders/abc")).status).toBe(404);

            expect((await app.request("/tags/typescript")).status).toBe(200);
            expect((await app.request("/tags/ts-2")).status).toBe(404);

            expect((await app.request("/entities/550e8400-e29b-41d4-a716-446655440000")).status).toBe(200);
            expect((await app.request("/entities/not-a-uuid")).status).toBe(404);

            expect((await app.request("/status/open")).status).toBe(200);
            expect((await app.request("/status/pending")).status).toBe(404);

            expect((await app.request("/codes/ABC")).status).toBe(200);
            expect((await app.request("/codes/abc")).status).toBe(404);
        });

        it("expands optional params (/users/:id? and /archive/{year?}/{month?}) at boot-time", async () => {
            const app = new KilatJS();
            app.get("/users/:id?", (c) => ({ id: c.param("id") ?? "all" })).name("users.opt");
            app.get("/archive/{year?}/{month?}", (c) => ({
                year: c.param("year") ?? null,
                month: c.param("month") ?? null,
            })).name("archive");

            expect(await (await app.request("/users")).json()).toEqual({ id: "all" });
            expect(await (await app.request("/users/99")).json()).toEqual({ id: "99" });

            expect(await (await app.request("/archive")).json()).toEqual({ year: null, month: null });
            expect(await (await app.request("/archive/2026")).json()).toEqual({ year: "2026", month: null });
            expect(await (await app.request("/archive/2026/12")).json()).toEqual({ year: "2026", month: "12" });

            expect(app.url("users.opt")).toBe("/users");
            expect(app.url("users.opt", { id: 5 })).toBe("/users/5");
        });
    });

    describe("2. Signed URLs, Resource, Domain, MethodOverride, Redirect & Route Inspection", () => {
        it("generates and verifies HMAC-SHA256 signed URLs and returns RFC 7807 403 on invalid/expired", async () => {
            const secret = "super-secret-key-2026";
            const app = new KilatJS();
            app.get("/invoices/:id", signed(secret), (c) => ({ invoice: c.param("id") })).name("invoices.show");

            const validUrl = await app.signedUrl("invoices.show", { id: 42 }, { expiresIn: 60, secret });
            const okRes = await app.request(validUrl);
            expect(okRes.status).toBe(200);
            expect(await okRes.json()).toEqual({ invoice: "42" });

            // Tampered parameter
            const tampered = validUrl.replace("/invoices/42", "/invoices/43");
            const badRes = await app.request(tampered);
            expect(badRes.status).toBe(403);
            expect(badRes.headers.get("content-type")).toContain("application/problem+json");

            // Missing signature
            const missingRes = await app.request("/invoices/42");
            expect(missingRes.status).toBe(403);

            // Expired signature
            const expiredUrl = await app.signedUrl("invoices.show", { id: 42 }, { expiresIn: -10, secret });
            const expRes = await app.request(expiredUrl);
            expect(expRes.status).toBe(403);
        });

        it("registers 7-route resource() and 5-route apiResource() with auto-names and inspects via routes()", async () => {
            const app = new KilatJS();
            const ctrl = {
                index: () => "index",
                create: () => "create",
                store: () => "store",
                show: (c: any) => `show:${c.param("id")}`,
                edit: (c: any) => `edit:${c.param("id")}`,
                update: (c: any) => `update:${c.param("id")}`,
                destroy: (c: any) => `destroy:${c.param("id")}`,
            };

            app.resource("/posts", ctrl);
            expect(app.routes().length).toBe(7);
            expect(app.url("posts.index")).toBe("/posts");
            expect(app.url("posts.create")).toBe("/posts/create");
            expect(app.url("posts.show", { id: 10 })).toBe("/posts/10");
            expect(app.url("posts.edit", { id: 10 })).toBe("/posts/10/edit");

            const apiApp = new KilatJS();
            apiApp.apiResource("/items", ctrl);
            expect(apiApp.routes().length).toBe(5);
            expect(apiApp.url("items.show", { id: 3 })).toBe("/items/3");
            expect(() => apiApp.url("items.create")).toThrow();
        });

        it("matches domain('{tenant}.example.com') and extracts tenant param", async () => {
            const app = new KilatJS();
            app.domain("{tenant}.example.com", (sub) => {
                sub.get("/dashboard", (c) => ({
                    tenant: c.param("tenant"),
                    domainTenant: c.domainParam("tenant"),
                })).name("tenant.dash");
            });

            const res = await app.request("http://acme.example.com/dashboard");
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ tenant: "acme", domainTenant: "acme" });

            const miss = await app.request("http://other.test/dashboard");
            expect(miss.status).toBe(404);

            const info = app.routes().find((r) => r.name === "tenant.dash");
            expect(info?.domain).toBe("{tenant}.example.com");
        });

        it("supports methodOverride() via _method form field and X-HTTP-Method-Override header", async () => {
            const app = new KilatJS();
            app.use(methodOverride());
            app.put("/posts/:id", (c) => ({ method: "PUT", id: c.param("id") }));
            app.delete("/posts/:id", (c) => ({ method: "DELETE", id: c.param("id") }));
            app.patch("/posts/:id", (c) => ({ method: "PATCH", id: c.param("id") }));

            const formRes = await app.request("/posts/5", {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: "_method=PUT&title=Hello",
            });
            expect(formRes.status).toBe(200);
            expect(await formRes.json()).toEqual({ method: "PUT", id: "5" });

            const hdrRes = await app.request("/posts/5", {
                method: "POST",
                headers: { "X-HTTP-Method-Override": "PATCH" },
            });
            expect(hdrRes.status).toBe(200);
            expect(await hdrRes.json()).toEqual({ method: "PATCH", id: "5" });
        });

        it("supports app.redirect() and bindModel() with RFC 7807 404", async () => {
            const db = new KilatDB(":memory:");
            db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
            db.run("INSERT INTO users (id, name) VALUES (1, 'Alice')");

            const app = new KilatJS();
            app.redirect("/legacy", "/modern", 301);
            app.get("/users/:user", bindModel(db, "users", "user"), (c) => c.get("user"));

            const redir = await app.request("/legacy");
            expect(redir.status).toBe(301);
            expect(redir.headers.get("location")).toBe("/modern");

            const found = await app.request("/users/1");
            expect(found.status).toBe(200);
            expect(await found.json()).toEqual({ id: 1, name: "Alice" });

            const missing = await app.request("/users/999");
            expect(missing.status).toBe(404);
            expect(missing.headers.get("content-type")).toContain("application/problem+json");
        });
    });

    describe("3. KilatView Templating Engine", () => {
        it("renders templates with auto-XSS escaping, raw echo, dot-paths, and nullish fallback", async () => {
            const view = KilatView.fromMap({
                profile: `<h1>{{ user.name ?? "Guest" }}</h1><p>{{ bio }}</p><div>{!! badge !!}</div>`,
            });
            const app = new KilatJS().setViewEngine(view);
            app.get("/profile", (c) =>
                c.render(201, "profile", {
                    user: { name: "<script>alert(1)</script>" },
                    bio: `A & B "quoted" 'single'`,
                    badge: `<span class="ok">Verified</span>`,
                })
            );

            const res = await app.request("/profile");
            expect(res.status).toBe(201);
            expect(res.headers.get("content-type")).toContain("text/html;charset=utf-8");
            const html = await res.text();
            expect(html).toBe(
                `<h1>&lt;script&gt;alert(1)&lt;/script&gt;</h1><p>A &amp; B &quot;quoted&quot; &#39;single&#39;</p><div><span class="ok">Verified</span></div>`
            );

            const guestHtml = await view.render("profile", { user: {}, bio: "Hi", badge: "" });
            expect(guestHtml).toContain("<h1>Guest</h1>");
        });

        it("supports @if/@elseif/@else/@endif, @for/@empty/@endfor with loop vars, and comments", async () => {
            const view = KilatView.fromMap({
                list: [
                    `{{-- hidden comment --}}`,
                    `@if(role == "admin")Admin@elseif(role == "mod" && active)Mod@else\nGuest@endif|`,
                    `@for(item in items)[{{ loop.index }}:{{ loop.first }}:{{ loop.last }}={{ item }}]@empty\nEmpty@endfor`,
                ].join(""),
            });

            const res1 = await view.render("list", { role: "mod", active: true, items: ["a", "b"] });
            expect(res1).toBe("Mod|[0:true:false=a][1:false:true=b]");

            const res2 = await view.render("list", { role: "user", active: false, items: [] });
            expect(res2).toBe("Guest|Empty");
        });

        it("supports @extends, @section/@yield, @include, and built-in route/signed_route/csrf/method helpers", async () => {
            const view = KilatView.fromMap({
                "layouts/app": `<html><head><title>@yield("title")</title></head><body>@include("partials/nav")<main>@yield("content")</main></body></html>`,
                "partials/nav": `<nav><a href="{{ route('home') }}">Home</a></nav>`,
                "pages/edit": `@extends("layouts/app")
@section("title")Edit Post@endsection
@section("content")
<form method="POST" action="{{ route('posts.update', { id: postId }) }}">
{!! csrf_field() !!}
{!! method_field("PUT") !!}
<a href="{{ signed_route('posts.share', { id: postId }, { secret: secret, expiresIn: 60 }) }}">Share</a>
</form>
@endsection`,
            });

            const app = new KilatJS().setViewEngine(view);
            app.get("/", () => "home").name("home");
            app.put("/posts/:id", () => "ok").name("posts.update");
            app.get("/posts/:id/share", () => "shared").name("posts.share");
            app.view("/edit", "pages/edit", { postId: 7, _csrf: "tok123", secret: "s3cr3t" });

            const res = await app.request("/edit");
            expect(res.status).toBe(200);
            const html = await res.text();
            expect(html).toContain("<title>Edit Post</title>");
            expect(html).toContain(`<nav><a href="/">Home</a></nav>`);
            expect(html).toContain(`action="/posts/7"`);
            expect(html).toContain(`<input type="hidden" name="_token" value="tok123">`);
            expect(html).toContain(`<input type="hidden" name="_method" value="PUT">`);
            expect(html).toContain(`/posts/7/share?expires=`);
            expect(html).toContain(`&amp;signature=`);
        });

        it("blocks path traversal, detects circular @extends, and throws on unclosed tags", async () => {
            const view = KilatView.fromMap({
                a: `@extends("b")`,
                b: `@extends("a")`,
                badIf: `@if(true)oops`,
                badEcho: `{{ unclosed`,
            });

            await expect(view.render("../etc/passwd")).rejects.toThrow(/traversal/i);
            await expect(view.render("/etc/passwd")).rejects.toThrow(/traversal/i);
            await expect(view.render("a")).rejects.toThrow(/Circular @extends/i);
            await expect(view.render("badIf")).rejects.toThrow(/Unclosed @if/i);
            await expect(view.render("badEcho")).rejects.toThrow(/Unclosed echo/i);
        });

        it("caches templates in production and reloads on mtime change when reload: true", async () => {
            const dir = mkdtempSync(join(tmpdir(), "kilatview-"));
            try {
                const tplPath = join(dir, "hello.kilat.html");
                writeFileSync(tplPath, "v1:{{ name }}");

                const prodView = new KilatView(dir, { reload: false });
                expect(await prodView.render("hello", { name: "A" })).toBe("v1:A");

                const devView = new KilatView(dir, { reload: true });
                expect(await devView.render("hello", { name: "A" })).toBe("v1:A");

                // Update file with newer mtime
                writeFileSync(tplPath, "v2:{{ name }}");
                const future = new Date(Date.now() + 5000);
                utimesSync(tplPath, future, future);

                expect(await prodView.render("hello", { name: "A" })).toBe("v1:A"); // still cached
                expect(await devView.render("hello", { name: "A" })).toBe("v2:A"); // reloaded!
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });
    });
});
