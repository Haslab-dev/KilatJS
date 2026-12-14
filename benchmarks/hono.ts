import { Hono } from "hono";

const app = new Hono()
    .get("/", (c) => c.text("Hi"))
    .get("/json", (c) => c.json({ message: "Hello, World!" }))
    .get("/id/:id", (c) => {
        const id = c.req.param("id");
        const name = c.req.query("name") || "";
        return c.text(`${id} ${name}`);
    })
    .post("/json", async (c) => {
        const body = await c.req.json();
        return c.json(body);
    });

for (let i = 0; i < 40; i++) {
    app.get(`/api/v1/resource-${i}/:id`, (c) => c.json({ i, id: c.req.param("id") }));
}
app.get("/api/v1/target/:id", (c) => c.json({ target: c.req.param("id") }));

const port = Number(process.env.PORT || 4003);
export default {
    port,
    fetch: app.fetch,
};
