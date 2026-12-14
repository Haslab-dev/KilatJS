import KilatJS from "../src/core/kilat";

const app = new KilatJS();

app.get("/", () => new Response("Hi"));

app.get("/json", () => ({ message: "Hello, World!" }));

app.get("/id/:id", (ctx) => {
    const id = ctx.params.id;
    const name = ctx.query.get("name") || "";
    return new Response(`${id} ${name}`);
});

app.post("/json", async (ctx) => {
    const body = await ctx.request.json();
    return body;
});

// Register 40 additional routes to test router scaling
for (let i = 0; i < 40; i++) {
    app.get(`/api/v1/resource-${i}/:id`, (ctx) => ({ i, id: ctx.params.id }));
}
app.get("/api/v1/target/:id", (ctx) => ({ target: ctx.params.id }));

const port = Number(process.env.PORT || 4001);
app.listen(port);
