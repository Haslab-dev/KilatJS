# KilatJS

**A Bun-native, HTML-first framework that renders real pages, treats UI frameworks as renderers, and makes SEO the default—not a feature.**

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun-F9F1E1?style=flat-square&logo=bun" alt="Bun Runtime">
  <img src="https://img.shields.io/badge/rendering-SSR%20Only-10B981?style=flat-square" alt="SSR Only">
  <img src="https://img.shields.io/badge/SEO-Guaranteed-8B5CF6?style=flat-square" alt="SEO Guaranteed">
</p>

---

## 🎯 What is KilatJS?

KilatJS is a server-first web framework inspired by the simplicity of PHP and the power of modern component libraries. It rejects the complexity of SPAs, hydration, and client-side routing in favor of **real HTML rendered on the server**.

### One-Line Positioning

> **"Request → Load → Render HTML → Response. That's it."**

📖 **Documentation:** [https://haslab-dev.github.io/KilatJS/](https://haslab-dev.github.io/KilatJS/)

---

## 🚀 v0.8.0 Full-Stack, Edge, Resilience, AI & IoT Suite

KilatJS v0.8.0 upgrades to **Bun v1.5.0**, adds **Ahead-of-Time (AOT) compilation** (`kilat compile` / `compileAOT()`), **HTTP/2 & HTTP/3** `ListenOptions`, **Brotli (`br`)** compression, and expands beyond SSR & core APIs with zero-dependency subpaths:

### v0.8.0 Bun 1.5 & AOT Compilation

- **AOT Compilation (`kilat compile`)**: Compile TypeScript/JavaScript apps into standalone native executables (`kilat compile ./server.ts --outfile ./dist/server`) or slim shared-runtime binaries (`--no-compile-runtime`, run via `bun --aot-program-file`). Programmatic API: `compileAOT()`, `buildCompileArgs()`, `resolveCompileEntry()`, and `KilatServer.compileAOT()`.
- **HTTP/2, HTTP/3 & TLS (`ListenOptions`)**: Pass `{ hostname, http2, http3, http1, tls, idleTimeout }` to `app.listen()` / `app.listenWithShutdown()` or `KilatConfig`.
- **Brotli (`br`) Compression**: `compress()` now supports `brotliCompressSync` (`brotliQuality`, default `4`), negotiating `zstd` → `br` → `gzip` → `deflate`.
- **Bun 1.5 Built-in Toolchain**: `bun run typecheck` (`bun check`), `bun run check:aot`, `bun run lint` (`bun lint`), `bun run fmt` (`bun fmt --check`), and `bun run compile`.

- **`kilatjs/edge`**: Web-standard edge adapter + observability/resilience middlewares (`ProblemDetail`, `metrics()`, `healthcheck()`, `traceContext()`, `structuredLogger()`, `idempotency()`, `concurrencyLimiter()`, `CircuitBreaker`, `compress()` with Zstd/Gzip/Deflate).
- **`kilatjs/jsx`**: Zero-overhead automatic JSX runtime (`jsx`, `jsxs`, `Fragment`).
- **`kilatjs/iot`**: Embedded MQTT v3.1.1 broker (`MqttBroker`), CoAP over UDP (`CoapRouter`), RFC 8949 CBOR (`encodeCBOR` / `decodeCBOR`), `ShadowStore`, and `registerOTARoutes` (`206 Partial Content`).

```ts
import { KilatJS } from "kilatjs/core";
import { MqttBroker, registerOTARoutes } from "kilatjs/iot";

const app = new KilatJS();
const broker = new MqttBroker();

broker.handle("telemetry/#", ({ topic, text }) => {
  console.log(`[MQTT] ${topic}: ${text}`);
});

app.get("/events", broker.sseBridge("telemetry/#"));
registerOTARoutes(app, "/ota", {
  manifest: { version: "1.0.1" },
  firmwareDir: "./firmware",
});

broker.listen(1883);
app.listen(3000);
```

### v0.5.0 Production, AI & Edge Security (`kilatjs/store`, `kilatjs/jobs`, `kilatjs/mcp`, MQTT-WS/mTLS, CBOR-RPC)

- **`kilatjs/store`**: Unified `Store` interface and `MemoryStore` (TTL expiration, atomic `incr`, shared by `rateLimit`, `idempotency`, and `ShadowStore`).
- **`kilatjs/jobs`**: Background `JobQueue` (concurrency, exponential backoff retries, dead-letter tracking), `CronScheduler`, and HMAC-SHA256 `webhookVerifier` middleware.
- **`kilatjs/mcp`**: `McpServer` for exposing typed tools & resources over MCP JSON-RPC (`mcp.mount(app, "/mcp")`).
- **MQTT-WS & Edge Security (`kilatjs/iot`)**: Two-way MQTT over WebSocket (`app.ws("/mqtt", broker.wsHandler())`), TLS broker (`broker.listenTLS(...)`), and `mtlsAuth({ allowedCNs })` middleware.
- **CBOR-RPC (`kilatjs/iot`)**: Lightweight binary RPC via `CborRpcServer` (`register`, `mount`) and `CborRpcClient` (`call`).

### v0.6.0 Full-Stack Suite (KilatDB, OAuth2/RBAC, Storage, Rooms)

- **`kilatjs/db`**: Native `bun:sqlite` `KilatDB` wrapper with `QueryBuilder` (SQLite/Postgres/MySQL dialect compilation, transactions, slow-query hooks), file-based `Migrator`, and persistent `SqliteStore`.
- **`kilatjs/auth`**: `OAuth2Client` with `generatePKCE()` (GitHub/Google/Discord presets), `JWKSVerifier` with JWKS caching, `requireRole()` / `requirePermission()` RBAC middlewares, and `RefreshTokenManager` with rotation & reuse detection.
- **`kilatjs/storage`**: Unified `ObjectStorage` interface with `LocalStorage` (atomic writes, path-traversal guard, HMAC presigned URLs) and zero-dependency AWS SigV4 `S3Storage` (R2/MinIO/S3).
- **`kilatjs/rooms`**: Stateful WebSocket `RoomHub` with room join/leave/broadcast, presence tracking, and pub/sub hooks.

### v0.7.0 Web Routing & KilatView

- **Named, Signed & Constrained Routes (`kilatjs/core`)**: Chain `.name("users.show")`, generate URLs via `app.url()`, create/verify HMAC-SHA256 signed URLs with `app.signedUrl()` + `signed(secret)`, enforce constraints (`.whereNumber()`, `.whereAlpha()`, `.whereUuid()`, `.whereIn()`, `.where()`), and use optional params (`/users/:id?`, `/archive/{year?}/{month?}`).
- **Resources, Subdomains & Model Binding**: Register 7-route CRUD (`app.resource()`) or 5-route API (`app.apiResource()`), isolate subdomain tenants (`app.domain("{tenant}.example.com", ...)` + `c.domainParam()`), override HTML form methods (`methodOverride()`), and auto-bind DB rows with RFC 7807 404s (`bindModel(db, "users", "user")` from `kilatjs/db`).
- **`kilatjs/view` (`KilatView`)**: Zero-dependency Blade-style SSR templating with auto-XSS `{{ }}`, raw `{!! !!}`, `@if/@elseif/@else/@endif`, `@for/@empty/@endfor`, `@extends`/`@section`/`@yield`, `@include`, `route()`, `signed_route()`, `csrf_field()`, `method_field()`, and `app.setViewEngine(view)` + `c.render()`.

---

## ⚡ Quick Start

### Create a New Project

The easiest way to start is using the KilatJS CLI:

```bash
# Create a new project in my-app folder
bunx kilat create my-app
cd my-app
bun install
bun run dev
```

Visit [http://localhost:3000](http://localhost:3000) 🎉

---

## 📖 CLI Commands

| Command              | Description                                     |
| -------------------- | ----------------------------------------------- |
| `kilat create [dir]` | Create a new project from template              |
| `kilat dev`          | Start development server with HMR + Live Reload |
| `kilat compile [entry]` | Compile to native executable via Bun 1.5 AOT |
| `kilat build`        | Build for production                            |
| `kilat serve`        | Run production server (`bun dist/server.js`)    |
| `kilat preview`      | Preview build output                            |

### Development Output

```
⚡ KilatJS Dev Server
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ➜ http://localhost:3000
  ➜ HMR + Live Reload enabled
  ➜ Edit files and see changes instantly
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

---

## 📁 Project Structure

KilatJS uses a simplified, root-level structure:

```
my-app/
├── public/                # Static assets & index.html
├── routes/                # SSR routes (index.tsx, about.tsx)
├── components/            # React/Kilat components
├── kilat.config.ts        # Configuration
├── input.css              # Tailwind input
├── index.client.tsx       # (Optional) React client entry
├── App.tsx                # (Optional) Client-side app
└── dist/                  # Production build
```

---

## ⚛️ React Client Support (Opt-in)

While KilatJS is HTML-first, you can easily add a full React client-side application for complex interactive features.

1. **Auto-detection**: If `index.client.tsx` exists in your root, KilatJS will automatically bundle it.
2. **Setup**: Create a `public/index.html` with a mount point:

```html
<div id="root"></div>
<script type="module" src="/client/index.client.js"></script>
```

3. **Route**: Define `clientRoute: "/client"` in `kilat.config.ts` to host your SPA.

---

## 📄 Route Contract

Each route file can export:

```tsx
// SEO meta tags
export const meta = {
  title: "Page Title",
  description: "Page description",
  robots: "index,follow",
  ogTitle: "Open Graph Title",
  ogDescription: "OG description",
  ogImage: "https://example.com/image.jpg",
};

// Server-side data loading
export async function load(ctx) {
  const data = await fetchData();
  return { items: data };
}

// HTTP method handlers (POST, PUT, DELETE, etc.)
export async function POST(ctx) {
  const formData = await ctx.request.formData();
  // Process form...
  return Response.redirect("/success", 302);
}

// Page component (receives data from load())
export default function Page({ data, params, state }) {
  return (
    <div>
      {data.items.map((item) => (
        <p>{item.name}</p>
      ))}
    </div>
  );
}
```

---

## 🔧 Tutorial: Building a Blog

### Step 1: Create Layout Component

**`src/components/Layout.tsx`:**

```tsx
interface LayoutProps {
  children: React.ReactNode;
  title?: string;
}

export function Layout({ children, title = "My Blog" }: LayoutProps) {
  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-white shadow">
        <nav className="max-w-4xl mx-auto px-4 py-4">
          <a href="/" className="text-xl font-bold">
            My Blog
          </a>
          <div className="float-right space-x-4">
            <a href="/" className="text-gray-600 hover:text-gray-900">
              Home
            </a>
            <a href="/blog" className="text-gray-600 hover:text-gray-900">
              Blog
            </a>
            <a href="/about" className="text-gray-600 hover:text-gray-900">
              About
            </a>
          </div>
        </nav>
      </header>
      <main className="max-w-4xl mx-auto px-4 py-8">{children}</main>
    </div>
  );
}
```

### Step 2: Create Blog List Page

**`src/routes/blog/index.tsx`:**

```tsx
import { Layout } from "../../components/Layout";

export const meta = {
  title: "Blog - My Site",
  description: "Read our latest articles",
};

export async function load() {
  // In real app, fetch from database
  const posts = [
    {
      id: 1,
      slug: "hello-world",
      title: "Hello World",
      excerpt: "My first post...",
    },
    {
      id: 2,
      slug: "getting-started",
      title: "Getting Started",
      excerpt: "Learn how to...",
    },
  ];
  return { posts };
}

export default function BlogPage({ data }) {
  return (
    <Layout>
      <h1 className="text-3xl font-bold mb-8">Blog</h1>
      <div className="space-y-6">
        {data.posts.map((post) => (
          <article key={post.id} className="bg-white p-6 rounded-lg shadow">
            <h2 className="text-xl font-semibold">
              <a href={`/blog/${post.slug}`} className="hover:text-blue-600">
                {post.title}
              </a>
            </h2>
            <p className="text-gray-600 mt-2">{post.excerpt}</p>
          </article>
        ))}
      </div>
    </Layout>
  );
}
```

### Step 3: Create Dynamic Blog Post Page

**`src/routes/blog/[slug].tsx`:**

```tsx
import { Layout } from "../../components/Layout";

export const meta = {
  title: "Blog Post",
  description: "Read this article",
};

export async function load({ params }) {
  // params.slug contains the URL parameter
  const post = await getPostBySlug(params.slug);

  if (!post) {
    throw new Response("Not Found", { status: 404 });
  }

  return { post };
}

async function getPostBySlug(slug: string) {
  // In real app, fetch from database
  const posts = {
    "hello-world": { title: "Hello World", content: "This is my first post!" },
    "getting-started": {
      title: "Getting Started",
      content: "Let me show you how...",
    },
  };
  return posts[slug] || null;
}

export default function BlogPostPage({ data, params }) {
  return (
    <Layout>
      <article>
        <h1 className="text-4xl font-bold mb-4">{data.post.title}</h1>
        <div className="prose max-w-none">{data.post.content}</div>
      </article>
      <a href="/blog" className="text-blue-600 mt-8 inline-block">
        ← Back to Blog
      </a>
    </Layout>
  );
}
```

### Step 4: Create API Route

**`src/routes/api/posts.ts`:**

```ts
import { RouteContext } from "kilatjs";

const posts = [
  { id: 1, title: "Hello World", slug: "hello-world" },
  { id: 2, title: "Getting Started", slug: "getting-started" },
];

// GET /api/posts
export async function GET(ctx: RouteContext) {
  const search = ctx.query.get("search")?.toLowerCase();

  let results = posts;
  if (search) {
    results = posts.filter((p) => p.title.toLowerCase().includes(search));
  }

  return new Response(JSON.stringify({ data: results }), {
    headers: { "Content-Type": "application/json" },
  });
}

// POST /api/posts
export async function POST(ctx: RouteContext) {
  const body = await ctx.request.json();

  const newPost = {
    id: posts.length + 1,
    title: body.title,
    slug: body.title.toLowerCase().replace(/\s+/g, "-"),
  };

  posts.push(newPost);

  return new Response(JSON.stringify({ data: newPost }), {
    status: 201,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * NEW: Standalone API Mode with Swagger Documentation
 * KilatJS provides a dedicated core for building pure APIs.
 */

// example/server.ts
import KilatJS, { swagger, RouteContext } from "kilatjs/core";

const app = new KilatJS();

// Register Swagger documentation
app.use(
  swagger(app, {
    path: "/docs",
    title: "KilatJS API",
    description: "Automatic API documentation",
  })
);

// Route with metadata for Swagger
app.post(
  "/api/echo",
  {
    summary: "Echo request",
    body: { text: "string" }, // Optional: for documentation
    response: { echo: {}, receivedAt: "string" }, // Optional: for documentation
  },
  async (ctx: RouteContext) => {
    const body = await ctx.request.json();
    return { echo: body, receivedAt: new Date() };
  }
);

app.listen(4000);
```

### Step 5: Create Contact Form with PRG Pattern

**`src/routes/contact.tsx`:**

```tsx
import { Layout } from "../components/Layout";

export const meta = {
  title: "Contact Us",
  description: "Get in touch with us",
};

// Handle form submission
export async function POST({ request }) {
  const formData = await request.formData();
  const name = formData.get("name");
  const email = formData.get("email");
  const message = formData.get("message");

  // Save to database, send email, etc.
  console.log("Contact form:", { name, email, message });

  // PRG: Post-Redirect-Get pattern
  return Response.redirect("/contact/success", 302);
}

export default function ContactPage() {
  return (
    <Layout>
      <h1 className="text-3xl font-bold mb-8">Contact Us</h1>
      <form method="POST" className="max-w-md space-y-4">
        <div>
          <label className="block text-sm font-medium mb-1">Name</label>
          <input
            type="text"
            name="name"
            required
            className="w-full px-3 py-2 border rounded-lg"
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">Email</label>
          <input
            type="email"
            name="email"
            required
            className="w-full px-3 py-2 border rounded-lg"
          />
        </div>
        <div>
          <label className="block text-sm font-medium mb-1">Message</label>
          <textarea
            name="message"
            rows={4}
            required
            className="w-full px-3 py-2 border rounded-lg"
          />
        </div>
        <button
          type="submit"
          className="bg-blue-600 text-white px-6 py-2 rounded-lg hover:bg-blue-700"
        >
          Send Message
        </button>
      </form>
    </Layout>
  );
}
```

**`src/routes/contact/success.tsx`:**

```tsx
import { Layout } from "../../components/Layout";

export const meta = {
  title: "Message Sent",
};

export default function ContactSuccessPage() {
  return (
    <Layout>
      <div className="text-center py-12">
        <h1 className="text-3xl font-bold text-green-600 mb-4">
          ✓ Message Sent!
        </h1>
        <p className="text-gray-600 mb-8">
          Thank you for contacting us. We'll get back to you soon.
        </p>
        <a href="/" className="text-blue-600 hover:underline">
          ← Back to Home
        </a>
      </div>
    </Layout>
  );
}
```

---

## 🔐 Authentication Example

```tsx
// src/routes/dashboard.tsx
export async function load({ request }) {
  const cookie = request.headers.get("cookie");
  const session = await getSession(cookie);

  if (!session) {
    // Redirect to login if not authenticated
    throw Response.redirect("/login", 302);
  }

  return { user: session.user };
}

export default function DashboardPage({ data }) {
  return (
    <div>
      <h1>Welcome, {data.user.name}!</h1>
      <form method="POST" action="/logout">
        <button type="submit">Logout</button>
      </form>
    </div>
  );
}
```

---

## 🛠️ Configuration Reference

```ts
// kilat.config.ts
import { defineConfig } from "kilatjs";

export default defineConfig({
  appDir: "./src", // Source directory (auto-detects routes/ or pages/)
  outDir: "./dist", // Production build output
  port: 3000, // Server port
  hostname: "localhost", // Server hostname
  publicDir: "./public", // Static assets directory
  tailwind: {
    enabled: true, // Enable Tailwind CSS
    inputPath: "./input.css",
    cssPath: "./styles.css",
  },
});
```

---

## 🔥 Why Bun Native?

KilatJS leverages Bun's runtime directly:

- ⚡ **Bun.FileSystemRouter** - Zero-config file-based routing
- 🚀 **Bun.serve()** - HTTP server with WebSocket support
- 📦 **Bun.build()** - Native TypeScript/JSX bundling
- 💾 **Bun.file()** - Streaming file operations
- 🔍 **Bun.Glob** - Pattern matching for routes

**Performance:**

- 3x faster cold starts vs Node.js
- Native TypeScript - no transpilation
- Zero-copy streaming for static files

---

## ✅ Core Principles

1. **HTML is the protocol** — Every response is complete, semantic HTML
2. **Server owns all truth** — No client-side state management
3. **Every change = HTTP request** — Forms, mutations, navigation
4. **UI frameworks render only** — React for templating, not orchestration
5. **JavaScript is optional** — Sites work without JS

---

## ⚡ Client-Side Interactivity

KilatJS is server-first, but you can add client-side interactivity using these patterns:

### 1. `clientScript` Export (Recommended)

Export a function that runs in the browser. TypeScript/LSP fully supports it!

```tsx
// src/routes/counter.tsx

// Client-side script - auto-injected, LSP checks the code!
export function clientScript() {
  let count = 0;
  const countEl = document.getElementById("count")!;

  document.getElementById("decrement")!.onclick = () => {
    countEl.textContent = String(--count);
  };
  document.getElementById("increment")!.onclick = () => {
    countEl.textContent = String(++count);
  };
}

export default function CounterPage() {
  return (
    <div>
      <button id="decrement">-</button>
      <span id="count">0</span>
      <button id="increment">+</button>
    </div>
  );
}
```

The framework automatically injects the script - no manual `<script>` tags needed!

### 2. Alpine.js

Lightweight reactivity with declarative HTML attributes:

```tsx
export default function AlpinePage() {
  return (
    <div x-data="{ count: 0 }">
      <button x-on:click="count--">-</button>
      <span x-text="count">0</span>
      <button x-on:click="count++">+</button>
    </div>
  );
}
```

### 3. HTMX

Server-driven UI updates without JavaScript:

```html
<!-- Can use .html files directly in routes/ -->
<button hx-get="/api/greeting" hx-target="#result" hx-swap="innerHTML">
  Load
</button>
<div id="result"></div>
```

KilatJS supports `.html` files as routes - perfect for HTMX pages!

### 4. Native HTML Forms

Best for mutations - no JS required:

```tsx
<form method="POST" action="/contact">
  <input name="email" type="email" />
  <button type="submit">Submit</button>
</form>
```

## 🛠️ Configuration Reference

```ts
// kilat.config.ts
import { defineConfig } from "kilatjs";

export default defineConfig({
  appDir: ".", // Root directory for routes/ and components/
  outDir: "./dist", // Production build output
  port: 3000, // Server port
  publicDir: "./public", // Static assets directory (auto-detects index.html)
  clientRoute: "/client", // (Optional) Path for React client SPA
  tailwind: {
    enabled: true, // Enable Tailwind CSS
    inputPath: "./input.css",
    cssPath: "./public/styles.css",
  },
});
```

---

## ⚡ Hybrid Approach

KilatJS uniquely allows you to mix **HTML-First SSR** with **Full React CSR**:

- **Use SSR** for public pages, SEO, blogs, and landing pages.
- **Use CSR** for complex dashboards, interactive editors, or apps requiring shared state.

> **Note**: KilatJS keeps these worlds separate. SSR pages are pure HTML (no React runtime), while CSR pages are full React apps. This gives you the speed of a static site with the power of a modern app.

---

## ⚡ Standalone API & Documentation

KilatJS provides a dedicated core for building pure JSON APIs with automatic documentation.

### Features

1. **Automatic Swagger Documentation**: Use the `swagger` middleware to generate interactive documentation.
2. **Typed Routes**: Use `RouteOptions` to provide metadata, request bodies, and response structures.
3. **Core API**: Use the lightweight `KilatJS` core for JSON-first services.

### Example

```ts
import KilatJS, { swagger, RouteContext } from "kilatjs/core";

const app = new KilatJS();

app.use(
  swagger(app, {
    path: "/docs",
    title: "My API Documentation",
  })
);

app.get(
  "/api/users",
  {
    summary: "List users",
    response: { users: [] },
  },
  (ctx) => {
    return { users: ["Alice", "Bob"] };
  }
);

app.listen(4000);
```

---

## 📝 License

MIT

---

<p align="center">
  <strong>Built with 💜 for the real web using Bun.</strong>
</p>
