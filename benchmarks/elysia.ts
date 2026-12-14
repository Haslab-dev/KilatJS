import { Elysia } from "elysia";

const app = new Elysia()
    .get("/", () => "Hi")
    .get("/json", () => ({ message: "Hello, World!" }))
    .get("/id/:id", ({ params: { id }, query: { name } }) => `${id} ${name || ""}`)
    .post("/json", ({ body }) => body);

for (let i = 0; i < 40; i++) {
    app.get(`/api/v1/resource-${i}/:id`, ({ params: { id } }) => ({ i, id }));
}
app.get("/api/v1/target/:id", ({ params: { id } }) => ({ target: id }));

const port = Number(process.env.PORT || 4002);
app.listen(port);
