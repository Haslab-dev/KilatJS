import { describe, expect, it } from "bun:test";
import { KilatJS, etag, secureHeaders, timing, recover, requestId } from "./index";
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
});
