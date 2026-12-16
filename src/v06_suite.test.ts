import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { KilatDB, Migrator, QueryBuilder, SqliteStore } from "./db";
import {
    JWKSVerifier,
    OAuth2Client,
    RefreshTokenManager,
    generatePKCE,
    requirePermission,
    requireRole,
} from "./auth";
import { LocalStorage, S3Storage } from "./storage";
import { RoomHub } from "./rooms";
import { MemoryStore } from "./store";
import { decodeCBOR } from "./iot/cbor";
import { decodeCoapPacket } from "./iot/coap";
import { decodeMqttPacket } from "./iot/mqtt";
import { decodeWsFrame } from "./iot/mqtt_ws";
import type { RouteContext } from "./core/types";

function makeCtx(user?: Record<string, any>): RouteContext {
    return {
        request: new Request("http://localhost/test"),
        params: {},
        query: new URLSearchParams(),
        state: user ? { user } : {},
    };
}

describe("KilatJS v0.6.0 Full-Stack Production Suite", () => {
    // ========================================================================
    // 1. KilatDB, QueryBuilder, Migrator, Transactions & SqliteStore
    // ========================================================================
    describe("1. KilatDB & SqliteStore", () => {
        test("supports bun:sqlite :memory:, ping(), slow-query hook, and QueryBuilder CRUD", () => {
            const slowLogs: Array<{ sql: string; durationMs: number }> = [];
            const db = new KilatDB(":memory:", {
                slowQueryMs: 0,
                onSlowQuery: (info) => slowLogs.push({ sql: info.sql, durationMs: info.durationMs }),
            });

            expect(db.ping()).toBe(true);

            db.exec(`
                CREATE TABLE users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    email TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'user',
                    deleted_at TEXT
                );
                CREATE TABLE posts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id INTEGER NOT NULL,
                    title TEXT NOT NULL
                );
            `);

            // Insert & Upsert
            db.insert("users", { email: "alice@kilat.dev", name: "Alice", role: "admin" }).run();
            db.insert("users", { email: "bob@kilat.dev", name: "Bob", role: "user" }).run();
            db.upsert(
                "users",
                { email: "bob@kilat.dev", name: "Bob Updated", role: "editor" },
                "email",
                ["name", "role"]
            ).run();

            const bob = db.select().from("users").where({ email: "bob@kilat.dev" }).get<any>();
            expect(bob?.name).toBe("Bob Updated");
            expect(bob?.role).toBe("editor");

            // Join + OrderBy + Limit + Cursor pagination
            db.insert("posts", { user_id: 1, title: "Hello Kilat" }).run();
            const joined = db
                .select("posts.title", "users.name")
                .from("posts")
                .join("users", "users.id = posts.user_id", "INNER")
                .all<any>();
            expect(joined).toEqual([{ title: "Hello Kilat", name: "Alice" }]);

            const page2 = db
                .select("id", "email")
                .from("users")
                .cursorAfter("id", 1, "ASC")
                .limit(5)
                .all<any>();
            expect(page2.length).toBe(1);
            expect(page2[0].email).toBe("bob@kilat.dev");

            // Update, SoftDelete, Delete
            db.update("users", { name: "Alice V2" }).where({ id: 1 }).run();
            expect(db.select("name").from("users").where({ id: 1 }).get<any>()?.name).toBe("Alice V2");

            db.softDelete("users", "deleted_at", "2026-01-01T00:00:00Z").where({ id: 2 }).run();
            expect(db.select("deleted_at").from("users").where({ id: 2 }).get<any>()?.deleted_at).toBe(
                "2026-01-01T00:00:00Z"
            );

            db.delete("users").where({ id: 2 }).run();
            expect(db.select().from("users").all().length).toBe(1);

            expect(slowLogs.length).toBeGreaterThan(0);
            db.close();
        });

        test("compiles SQL across sqlite, postgres, and mysql dialects", () => {
            const pg = new QueryBuilder("postgres")
                .select("id", "email")
                .from("users")
                .where({ role: "admin" })
                .cursorAfter("id", 10, "ASC")
                .limit(20)
                .toSQL();
            expect(pg.sql).toBe(
                'SELECT "id", "email" FROM "users" WHERE ("role" = $1) AND ("id" > $2) ORDER BY "id" ASC LIMIT 20'
            );
            expect(pg.params).toEqual(["admin", 10]);

            const myUpsert = new QueryBuilder("mysql")
                .upsert("users", { email: "a@b.c", name: "A" }, "email", ["name"])
                .toSQL();
            expect(myUpsert.sql).toBe(
                "INSERT INTO `users` (`email`, `name`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `name` = VALUES(`name`)"
            );
            expect(myUpsert.params).toEqual(["a@b.c", "A"]);
        });

        test("tx() auto-rolls back on throw and supports savepoints", () => {
            const db = new KilatDB(":memory:");
            db.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)");

            expect(() => {
                db.tx((txDb) => {
                    txDb.insert("kv", { k: "a", v: "1" }).run();
                    throw new Error("boom");
                });
            }).toThrow("boom");

            expect(db.select().from("kv").all().length).toBe(0);

            db.tx((txDb) => {
                txDb.insert("kv", { k: "keep", v: "yes" }).run();
                expect(() => {
                    txDb.savepoint("inner_sp", (spDb) => {
                        spDb.insert("kv", { k: "discard", v: "no" }).run();
                        throw new Error("sp fail");
                    });
                }).toThrow("sp fail");
            });

            expect(db.select().from("kv").all()).toEqual([{ k: "keep", v: "yes" }]);
            db.close();
        });

        test("Migrator runs up/down migrations from directory and in-memory map", async () => {
            const dir = mkdtempSync(join(tmpdir(), "kilat-mig-"));
            try {
                writeFileSync(
                    join(dir, "0001_create_items.up.sql"),
                    "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT);"
                );
                writeFileSync(join(dir, "0001_create_items.down.sql"), "DROP TABLE items;");
                writeFileSync(
                    join(dir, "0002_add_qty.up.sql"),
                    "ALTER TABLE items ADD COLUMN qty INTEGER DEFAULT 1;"
                );
                writeFileSync(
                    join(dir, "0002_add_qty.down.sql"),
                    "ALTER TABLE items DROP COLUMN qty;"
                );

                const db = new KilatDB(":memory:");
                const migrator = new Migrator(db, dir);
                expect(migrator.status()).toEqual({
                    applied: [],
                    pending: ["0001_create_items", "0002_add_qty"],
                });

                const applied = await migrator.up();
                expect(applied).toEqual(["0001_create_items", "0002_add_qty"]);
                expect(migrator.status().applied).toEqual(["0001_create_items", "0002_add_qty"]);

                db.insert("items", { id: 1, title: "Widget", qty: 5 }).run();
                expect(db.select().from("items").get<any>()?.qty).toBe(5);

                const reverted = await migrator.down(1);
                expect(reverted).toEqual(["0002_add_qty"]);
                expect(migrator.status()).toEqual({
                    applied: ["0001_create_items"],
                    pending: ["0002_add_qty"],
                });
                db.close();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        test("SqliteStore implements Store with TTL expiration and atomic incr", async () => {
            const store = new SqliteStore(":memory:");
            store.set("greeting", { hello: "world" });
            expect(store.get<{ hello: string }>("greeting")).toEqual({ hello: "world" });

            store.set("ephemeral", "soon-gone", 30);
            expect(store.get("ephemeral")).toBe("soon-gone");
            await Bun.sleep(50);
            expect(store.get("ephemeral")).toBeNull();

            expect(store.incr("counter", 1000, 2)).toBe(2);
            expect(store.incr("counter", 1000, 3)).toBe(5);
            expect(store.delete("counter")).toBe(true);
            expect(store.get("counter")).toBeNull();
            store.destroy();
        });
    });

    // ========================================================================
    // 2. Auth & Identity Suite (OAuth2 + PKCE, JWKS RS256, RBAC, Refresh Tokens)
    // ========================================================================
    describe("2. Auth & Identity Suite", () => {
        test("OAuth2Client generates PKCE S256, builds authUrl, presets, and exchanges code", async () => {
            const pkce = await generatePKCE();
            expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
            expect(pkce.codeChallengeMethod).toBe("S256");

            const google = OAuth2Client.google({
                clientId: "g-id",
                clientSecret: "g-sec",
                redirectUri: "https://app.test/cb",
            });
            const url = new URL(
                google.authUrl({ state: "xyz", codeChallenge: pkce.codeChallenge })
            );
            expect(url.origin).toBe("https://accounts.google.com");
            expect(url.searchParams.get("code_challenge")).toBe(pkce.codeChallenge);
            expect(url.searchParams.get("code_challenge_method")).toBe("S256");
            expect(url.searchParams.get("state")).toBe("xyz");

            expect(
                OAuth2Client.github({ clientId: "gh", redirectUri: "https://app.test/cb" }).authUrl()
            ).toContain("github.com/login/oauth/authorize");
            expect(
                OAuth2Client.microsoft({
                    clientId: "ms",
                    redirectUri: "https://app.test/cb",
                    tenant: "contoso",
                }).authUrl()
            ).toContain("login.microsoftonline.com/contoso/oauth2/v2.0/authorize");
            expect(
                OAuth2Client.keycloak({
                    clientId: "kc",
                    redirectUri: "https://app.test/cb",
                    baseUrl: "https://sso.example.com",
                    realm: "prod",
                }).authUrl()
            ).toContain("https://sso.example.com/realms/prod/protocol/openid-connect/auth");

            const tokens = await google.exchangeCode({
                code: "auth-code-123",
                codeVerifier: pkce.codeVerifier,
                fetchFn: (async () =>
                    new Response(
                        JSON.stringify({ access_token: "at_123", token_type: "Bearer" }),
                        { status: 200 }
                    )) as unknown as typeof fetch,
            });
            expect(tokens.access_token).toBe("at_123");
        });

        test("JWKSVerifier verifies real RS256 crypto.subtle JWTs and caches JWKS", async () => {
            const kp = await crypto.subtle.generateKey(
                {
                    name: "RSASSA-PKCS1-v1_5",
                    modulusLength: 2048,
                    publicExponent: new Uint8Array([1, 0, 1]),
                    hash: "SHA-256",
                },
                true,
                ["sign", "verify"]
            );
            const publicJwk = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey & {
                kid?: string;
                alg?: string;
                use?: string;
            };
            publicJwk.kid = "key-1";
            publicJwk.alg = "RS256";
            publicJwk.use = "sig";

            const b64u = (bytes: Uint8Array) =>
                btoa(String.fromCharCode(...bytes))
                    .replace(/\+/g, "-")
                    .replace(/\//g, "_")
                    .replace(/=+$/, "");

            const signRs256 = async (payload: Record<string, any>) => {
                const enc = new TextEncoder();
                const headerB64 = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "key-1" })));
                const payloadB64 = b64u(enc.encode(JSON.stringify(payload)));
                const input = `${headerB64}.${payloadB64}`;
                const sig = await crypto.subtle.sign(
                    { name: "RSASSA-PKCS1-v1_5" },
                    kp.privateKey,
                    enc.encode(input)
                );
                return `${input}.${b64u(new Uint8Array(sig))}`;
            };

            let fetchCount = 0;
            const verifier = new JWKSVerifier({
                jwksUri: "https://auth.example.com/.well-known/jwks.json",
                store: new MemoryStore(),
                issuer: "https://auth.example.com",
                audience: "kilat-api",
                fetchFn: (async () => {
                    fetchCount++;
                    return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
                }) as unknown as typeof fetch,
            });

            const now = Math.floor(Date.now() / 1000);
            const validToken = await signRs256({
                sub: "user_42",
                iss: "https://auth.example.com",
                aud: "kilat-api",
                exp: now + 300,
            });

            const decoded = await verifier.verify(validToken);
            expect(decoded.sub).toBe("user_42");
            expect(fetchCount).toBe(1);

            // Second verify hits Store cache
            await verifier.verify(validToken);
            expect(fetchCount).toBe(1);

            // Expired token rejected
            const expiredToken = await signRs256({
                sub: "user_42",
                iss: "https://auth.example.com",
                aud: "kilat-api",
                exp: now - 10,
            });
            await expect(verifier.verify(expiredToken)).rejects.toThrow("expired");

            // Tampered token rejected
            const parts = validToken.split(".");
            const tampered = `${parts[0]}.${parts[1]}x.${parts[2]}`;
            await expect(verifier.verify(tampered)).rejects.toThrow();
        });

        test("RBAC requireRole & requirePermission enforce 401, 403, and allow valid users", async () => {
            const adminMw = requireRole("admin", "superadmin");
            const permMw = requirePermission("users:read", "users:write");
            const okNext = async () => new Response("OK", { status: 200 });

            expect((await adminMw(makeCtx(), okNext)).status).toBe(401);
            expect((await adminMw(makeCtx({ roles: ["viewer"] }), okNext)).status).toBe(403);
            expect((await adminMw(makeCtx({ roles: ["admin"] }), okNext)).status).toBe(200);

            expect(
                (await permMw(makeCtx({ permissions: ["users:read"] }), okNext)).status
            ).toBe(403);
            expect(
                (await permMw(makeCtx({ permissions: ["users:read", "users:write"] }), okNext)).status
            ).toBe(200);
        });

        test("RefreshTokenManager rotates tokens and revokes entire family on reuse", async () => {
            const mgr = new RefreshTokenManager({ store: new MemoryStore() });
            const issued = await mgr.issue("user_99", { device: "mac" });

            const rot1 = await mgr.rotate(issued.refreshToken);
            expect(rot1.userId).toBe("user_99");
            expect(rot1.refreshToken).not.toBe(issued.refreshToken);

            // Replay old token -> reuse detection revokes entire family
            await expect(mgr.rotate(issued.refreshToken)).rejects.toThrow("reuse detected");

            // Even the newer legitimate token in that family is now revoked!
            await expect(mgr.rotate(rot1.refreshToken)).rejects.toThrow("revoked");
        });
    });

    // ========================================================================
    // 3. Unified Object Storage (LocalStorage & S3Storage SigV4)
    // ========================================================================
    describe("3. Unified Object Storage", () => {
        test("LocalStorage supports put, get, head, delete, presignUrl, and blocks traversal", async () => {
            const dir = mkdtempSync(join(tmpdir(), "kilat-storage-"));
            try {
                const storage = new LocalStorage({ rootDir: dir, baseUrl: "https://cdn.test/files" });
                const meta = await storage.put("avatars/u1.txt", "hello-kilat", {
                    contentType: "text/plain",
                });
                expect(meta.size).toBe(11);

                const data = await storage.get("avatars/u1.txt");
                expect(new TextDecoder().decode(data!)).toBe("hello-kilat");

                const head = await storage.head("avatars/u1.txt");
                expect(head?.size).toBe(11);

                const url = await storage.presignUrl("avatars/u1.txt", { expiresInSeconds: 60 });
                expect(url).toContain("https://cdn.test/files/avatars/u1.txt?method=GET");
                expect(url).toContain("&sig=");

                await expect(storage.get("../../etc/passwd")).rejects.toThrow("path traversal");

                expect(await storage.delete("avatars/u1.txt")).toBe(true);
                expect(await storage.get("avatars/u1.txt")).toBeNull();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        test("S3Storage signs requests with AWS SigV4 and generates SigV4 presigned URLs", async () => {
            const captured: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
            const s3 = new S3Storage({
                endpoint: "https://s3.us-east-1.amazonaws.com",
                bucket: "kilat-bucket",
                region: "us-east-1",
                accessKeyId: "AKIAIOSFODNN7EXAMPLE",
                secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
                    captured.push({
                        url: String(input),
                        method: init?.method ?? "GET",
                        headers: (init?.headers ?? {}) as Record<string, string>,
                    });
                    return new Response("payload-bytes", {
                        status: 200,
                        headers: { etag: '"abc123"', "content-length": "13" },
                    });
                }) as unknown as typeof fetch,
            });

            await s3.put("docs/readme.txt", "payload-bytes", { contentType: "text/plain" });
            expect(captured[0].url).toBe("https://s3.us-east-1.amazonaws.com/kilat-bucket/docs/readme.txt");
            expect(captured[0].headers["authorization"]).toMatch(
                /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=.*, Signature=[0-9a-f]{64}$/
            );
            expect(captured[0].headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);

            const presigned = await s3.presignUrl("docs/readme.txt", {
                method: "GET",
                expiresInSeconds: 300,
            });
            const u = new URL(presigned);
            expect(u.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
            expect(u.searchParams.get("X-Amz-Expires")).toBe("300");
            expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
        });
    });

    // ========================================================================
    // 4. WebSocket Rooms, Pub/Sub & Presence
    // ========================================================================
    describe("4. RoomHub", () => {
        test("tracks presence, broadcasts with exclusion, and notifies pub/sub listeners", () => {
            const hub = new RoomHub<{ name: string }>();
            const c1Msgs: any[] = [];
            const c2Msgs: any[] = [];
            const events: string[] = [];

            const unsub = hub.subscribe("chat:1", (ev) => events.push(`${ev.type}:${ev.clientId}`));

            hub.join("chat:1", "c1", { name: "Alice" }, (d) => c1Msgs.push(d));
            hub.join("chat:1", "c2", { name: "Bob" }, (d) => c2Msgs.push(d));

            expect(hub.presence("chat:1").map((p) => p.clientId)).toEqual(["c1", "c2"]);
            expect(hub.size("chat:1")).toBe(2);

            const sent = hub.broadcast("chat:1", { text: "hi all" }, "c1");
            expect(sent).toBe(1);
            expect(c1Msgs.length).toBe(0);
            expect(c2Msgs).toEqual(['{"text":"hi all"}']);

            expect(hub.leave("chat:1", "c1")).toBe(true);
            expect(hub.presence("chat:1").length).toBe(1);
            expect(events).toEqual(["join:c1", "join:c2", "message:c1", "leave:c1"]);

            unsub();
            expect(hub.leaveAll("c2")).toBe(1);
            expect(hub.size("chat:1")).toBe(0);
        });
    });

    // ========================================================================
    // 5. Security Hardening & Malformed-Packet Adversarial Tests
    // ========================================================================
    describe("5. Adversarial Malformed-Packet Tests", () => {
        test("decodeCBOR rejects truncated, invalid, and fuzzed inputs safely", () => {
            // Empty input
            expect(() => decodeCBOR(new Uint8Array([]))).toThrow();
            // Truncated uint64 (major 0, ai=27)
            expect(() => decodeCBOR(new Uint8Array([0x1b, 0x01, 0x02]))).toThrow();
            // Truncated text string (major 3, len=10, only 2 bytes)
            expect(() => decodeCBOR(new Uint8Array([0x6a, 0x61, 0x62]))).toThrow();
            // Unsupported simple value ai=31 outside indefinite container
            expect(() => decodeCBOR(new Uint8Array([0xff]))).toThrow();
            // Unterminated indefinite-length byte string
            expect(() => decodeCBOR(new Uint8Array([0x5f, 0x41, 0xaa]))).toThrow();

            // Deterministic PRNG fuzzing (200 malformed payloads)
            let seed = 0x1337cafe;
            for (let i = 0; i < 200; i++) {
                seed = (seed * 1664525 + 1013904223) >>> 0;
                const len = (seed % 32) + 1;
                const buf = new Uint8Array(len);
                for (let j = 0; j < len; j++) {
                    seed = (seed * 1664525 + 1013904223) >>> 0;
                    buf[j] = seed & 0xff;
                }
                try {
                    decodeCBOR(buf);
                } catch (err) {
                    expect(err).toBeInstanceOf(Error);
                }
            }
        });

        test("decodeCoapPacket rejects short headers, invalid TKL, and truncated options", () => {
            expect(() => decodeCoapPacket(new Uint8Array([0x40, 0x01]))).toThrow();
            // TKL = 12 (> 8)
            expect(() => decodeCoapPacket(new Uint8Array([0x4c, 0x01, 0x00, 0x01]))).toThrow();
            // TKL = 4 but no token bytes
            expect(() => decodeCoapPacket(new Uint8Array([0x44, 0x01, 0x00, 0x01, 0xaa]))).toThrow();
            // Option claims length 10, truncated
            expect(() =>
                decodeCoapPacket(new Uint8Array([0x40, 0x01, 0x00, 0x01, 0xba, 0x01, 0x02]))
            ).toThrow();
        });

        test("decodeMqttPacket handles incomplete frames, rejects >4 byte varint and invalid types", () => {
            // Incomplete returns null
            expect(decodeMqttPacket(new Uint8Array([]))).toBeNull();
            expect(decodeMqttPacket(new Uint8Array([0x10]))).toBeNull();
            // 5-byte remaining length overflow
            expect(() =>
                decodeMqttPacket(new Uint8Array([0x30, 0x80, 0x80, 0x80, 0x80, 0x01]))
            ).toThrow("Malformed MQTT Remaining Length");
            // Invalid packet type 0
            expect(() => decodeMqttPacket(new Uint8Array([0x00, 0x00]))).toThrow(
                "Unsupported MQTT packet type"
            );
            // Invalid packet type 15
            expect(() => decodeMqttPacket(new Uint8Array([0xf0, 0x00]))).toThrow(
                "Unsupported MQTT packet type"
            );
        });

        test("decodeWsFrame returns null on truncated headers/masks/payloads without crashing", () => {
            expect(decodeWsFrame(new Uint8Array([]))).toBeNull();
            expect(decodeWsFrame(new Uint8Array([0x82]))).toBeNull();
            // 126 extended len missing
            expect(decodeWsFrame(new Uint8Array([0x82, 0x7e, 0x00]))).toBeNull();
            // 127 extended len missing
            expect(decodeWsFrame(new Uint8Array([0x82, 0x7f, 0x00, 0x00]))).toBeNull();
            // Masked frame missing mask key
            expect(decodeWsFrame(new Uint8Array([0x82, 0x82, 0xaa, 0xbb]))).toBeNull();
            // Masked frame with huge 64-bit length (overflow / truncated payload)
            expect(
                decodeWsFrame(
                    new Uint8Array([0x82, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4])
                )
            ).toBeNull();
        });
    });
});
