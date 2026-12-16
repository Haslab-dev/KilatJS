import { describe, expect, it } from "bun:test";
import { KilatJS } from "./core";
import { swagger } from "./middleware/swagger";

describe("KilatJS Swagger / OpenAPI", () => {
    it("app.swagger() serves OpenAPI 3.0.0 at /openapi.json and UI at /docs", async () => {
        const app = new KilatJS();
        app.get("/users/:id", (c: any) => c.json({ id: c.params.id }), {
            summary: "Fetch a user",
            tags: ["users"],
        });
        app.swagger("Test API", "1.2.3", "Test description");

        const specRes = await app.request("/openapi.json");
        expect(specRes.status).toBe(200);
        expect(specRes.headers.get("content-type")).toContain("application/json");
        const spec = await specRes.json();
        expect(spec.openapi).toBe("3.0.0");
        expect(spec.info).toEqual({
            title: "Test API",
            version: "1.2.3",
            description: "Test description",
        });
        expect(spec.paths["/users/{id}"].get.summary).toBe("Fetch a user");
        expect(spec.paths["/users/{id}"].get.tags).toEqual(["users"]);
        expect(spec.paths["/users/{id}"].get.parameters[0]).toEqual({
            name: "id",
            in: "path",
            required: true,
            schema: { type: "string" },
        });

        const docsRes = await app.request("/docs");
        expect(docsRes.status).toBe(200);
        expect(docsRes.headers.get("content-type")).toContain("text/html");
        const html = await docsRes.text();
        expect(html).toContain("swagger-ui");
        expect(html).toContain("/openapi.json");
        expect(html).toContain("Test API");
    });

    it("swagger middleware exposes /docs/json and /openapi.json", async () => {
        const app = new KilatJS();
        app.use(swagger(app, { title: "MW API", version: "2.0.0" }));
        app.get("/ping", (c: any) => c.json({ pong: true }));

        const jsonRes = await app.request("/docs/json");
        expect(jsonRes.status).toBe(200);
        const spec = await jsonRes.json();
        expect(spec.info.title).toBe("MW API");
        expect(spec.paths["/ping"].get).toBeDefined();

        const aliasRes = await app.request("/openapi.json");
        expect(aliasRes.status).toBe(200);
        expect((await aliasRes.json()).openapi).toBe("3.0.0");
    });
});
