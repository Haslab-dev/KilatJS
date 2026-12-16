import { describe, expect, it } from "bun:test";
import { KilatJS } from "./core";
import { MemoryStore } from "./store";
import { idempotency } from "./middleware/resilience";
import { rateLimit } from "./middleware/production";
import {
    JobQueue,
    CronScheduler,
    matchesCron,
    signWebhook,
    verifyWebhook,
    webhookVerifier,
    deliverWebhook,
} from "./jobs";
import { McpServer } from "./mcp";
import {
    MqttBroker,
    MqttPacketType,
    ShadowStore,
    encodeMqttPacket,
    decodeMqttPacket,
    computeWebSocketAccept,
    encodeWsUpgradeResponse,
    encodeWsFrame,
    decodeWsFrame,
    WsOpcode,
    mtlsAuth,
    CborRpcServer,
    CborRpcClient,
} from "./iot";

describe("KilatJS v0.5.0 Production Suite", () => {
    // =========================================================================
    // 1. Unified Store Interface + Middleware & ShadowStore integration
    // =========================================================================
    describe("1. Unified Store Interface", () => {
        it("MemoryStore supports get/set/delete, TTL expiration, cleanup, and incr", async () => {
            const store = new MemoryStore();
            store.set("k1", { ok: true }, 40);
            expect(store.get<{ ok: boolean }>("k1")).toEqual({ ok: true });

            await new Promise((r) => setTimeout(r, 60));
            expect(store.get("k1")).toBeNull();

            store.set("k2", "v2", 20);
            store.set("k3", "v3");
            await new Promise((r) => setTimeout(r, 35));
            expect(store.cleanup()).toBe(1);
            expect(store.get("k3")).toBe("v3");
            expect(store.delete("k3")).toBe(true);
            expect(store.get("k3")).toBeNull();

            // incr preserves window TTL
            expect(store.incr("hits", 80)).toBe(1);
            expect(store.incr("hits", 80)).toBe(2);
            expect(store.incr("hits", 80, 3)).toBe(5);
            await new Promise((r) => setTimeout(r, 95));
            expect(store.incr("hits", 80)).toBe(1);
            store.destroy();
        });

        it("idempotency, rateLimit, and ShadowStore optionally accept a Store", async () => {
            const store = new MemoryStore();
            const app = new KilatJS();
            let hits = 0;

            app.use("/orders", idempotency({ store, ttlMs: 5_000 }));
            app.post("/orders", (c) => c.json({ order: ++hits }, 201));

            app.use("/limited", rateLimit({ store, max: 2, windowMs: 5_000 }));
            app.get("/limited", (c) => c.json({ ok: true }));

            const r1 = await app.request("/orders", {
                method: "POST",
                headers: { "Idempotency-Key": "abc-123" },
            });
            expect(r1.status).toBe(201);
            expect(await r1.json()).toEqual({ order: 1 });

            const r2 = await app.request("/orders", {
                method: "POST",
                headers: { "Idempotency-Key": "abc-123" },
            });
            expect(r2.status).toBe(201);
            expect(r2.headers.get("Idempotency-Replayed")).toBe("true");
            expect(await r2.json()).toEqual({ order: 1 });
            expect(hits).toBe(1);

            const l1 = await app.request("/limited");
            const l2 = await app.request("/limited");
            const l3 = await app.request("/limited");
            expect(l1.status).toBe(200);
            expect(l2.status).toBe(200);
            expect(l3.status).toBe(429);

            const shadowStore = new ShadowStore(undefined, store);
            shadowStore.updateDesired("dev-1", { fan: "high" });
            shadowStore.updateReported("dev-1", { fan: "low" });
            expect(store.get("shadow:dev-1")).toBeTruthy();
            expect(shadowStore.get("dev-1")?.delta).toEqual({ fan: "high" });
            store.destroy();
        });
    });

    // =========================================================================
    // 2. Embedded Background Jobs, Cron & Signed Webhook Engine
    // =========================================================================
    describe("2. JobQueue, CronScheduler & Webhooks", () => {
        it("JobQueue runs with concurrency, exponential backoff retry, and DLQ", async () => {
            const queue = new JobQueue({ concurrency: 2, maxRetries: 2, backoffMs: 10 });
            let flakyAttempts = 0;
            let okResult = "";

            queue.register<{ msg: string }>("succeed-on-retry", async (payload) => {
                flakyAttempts++;
                if (flakyAttempts < 2) throw new Error("transient");
                okResult = payload.msg;
            });

            queue.register("always-fail", async () => {
                throw new Error("permanent failure");
            });

            queue.enqueue("succeed-on-retry", { msg: "done" });
            const failId = queue.enqueue("always-fail", { x: 42 });
            queue.start();

            await new Promise((r) => setTimeout(r, 150));
            expect(okResult).toBe("done");
            expect(flakyAttempts).toBe(2);
            expect(queue.dlq.length).toBe(1);
            expect(queue.dlq[0].id).toBe(failId);
            expect(queue.dlq[0].attempts).toBe(3); // 1 initial + 2 retries
            expect(queue.dlq[0].error).toBe("permanent failure");

            await queue.shutdown();
        });

        it("CronScheduler supports every(ms) and 5-field cron expressions", async () => {
            const scheduler = new CronScheduler();
            let intervalTicks = 0;
            let cronTicks = 0;

            scheduler.every(15, "heartbeat", () => {
                intervalTicks++;
            });
            scheduler.schedule("*/5 14 * * 1-5", "weekday-cron", () => {
                cronTicks++;
            });

            // Wednesday 14:15 -> matches */5 14 * * 1-5
            const wed1415 = new Date(2026, 0, 7, 14, 15, 0);
            expect(matchesCron("*/5 14 * * 1-5", wed1415)).toBe(true);
            expect(matchesCron("*/5 14 * * 1-5", new Date(2026, 0, 7, 14, 16, 0))).toBe(false);

            expect(scheduler.tickCron(wed1415)).toBe(1);
            // Same minute should not double-fire
            expect(scheduler.tickCron(wed1415)).toBe(0);
            expect(cronTicks).toBe(1);

            scheduler.start();
            await new Promise((r) => setTimeout(r, 55));
            scheduler.stop();
            expect(intervalTicks).toBeGreaterThanOrEqual(2);
        });

        it("Webhook signs/verifies HMAC-SHA256, rejects replay/tamper, enforces middleware, and delivers with retry", async () => {
            const secret = "whsec_kilat_test_secret";
            const nowSec = Math.floor(Date.now() / 1000);
            const payload = JSON.stringify({ event: "invoice.paid", amount: 9900 });

            const header = await signWebhook(secret, nowSec, payload);
            expect(header.startsWith(`t=${nowSec},v1=`)).toBe(true);
            expect(await verifyWebhook(secret, header, payload, 300, nowSec)).toBe(true);

            // Tampered payload fails
            expect(await verifyWebhook(secret, header, '{"tampered":true}', 300, nowSec)).toBe(false);
            // Expired timestamp fails anti-replay
            expect(await verifyWebhook(secret, header, payload, 60, nowSec + 120)).toBe(false);

            // Middleware verification
            const app = new KilatJS();
            app.use("/hooks", webhookVerifier(secret, 300));
            app.post("/hooks", (c) => {
                return c.json({ received: c.body });
            });

            const unauth = await app.request("/hooks", { method: "POST", body: payload });
            expect(unauth.status).toBe(401);

            const authed = await app.request("/hooks", {
                method: "POST",
                headers: { "x-webhook-signature": header },
                body: payload,
            });
            expect(authed.status).toBe(200);
            expect(await authed.json()).toEqual({ received: { event: "invoice.paid", amount: 9900 } });

            // deliverWebhook with retry on 503 then 200
            let callCount = 0;
            const res = await deliverWebhook("https://example.test/webhook", { hello: "world" }, {
                secret,
                backoffMs: 5,
                maxRetries: 2,
                fetchFn: async (_url, init) => {
                    callCount++;
                    const sig = new Headers(init?.headers).get("x-webhook-signature");
                    expect(await verifyWebhook(secret, sig, init?.body as string, 300)).toBe(true);
                    if (callCount === 1) return new Response("unavailable", { status: 503 });
                    return new Response("ok", { status: 200 });
                },
            });
            expect(res.ok).toBe(true);
            expect(res.attempts).toBe(2);
            expect(res.status).toBe(200);
        });
    });

    // =========================================================================
    // 3. AI-Native Parity: Model Context Protocol (MCP) Server
    // =========================================================================
    describe("3. MCP Server", () => {
        it("handles initialize, tools/list, tools/call, resources/read, prompts/list, and GET SSE", async () => {
            const mcp = new McpServer("kilat-mcp", "0.5.0")
                .tool(
                    "add",
                    "Add two numbers",
                    { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
                    ({ a, b }) => ({ sum: Number(a) + Number(b) })
                )
                .resource("kilat://status", "System Status", "application/json", () => ({ healthy: true }))
                .prompt("summarize", "Summarize text", ({ topic }) => `Summarize ${topic}`);

            const app = new KilatJS();
            mcp.mount(app, "/mcp");

            const postRpc = async (body: unknown) =>
                app.request("/mcp", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                });

            const initRes = await (await postRpc({ jsonrpc: "2.0", id: 1, method: "initialize" })).json() as any;
            expect(initRes.result.serverInfo).toEqual({ name: "kilat-mcp", version: "0.5.0" });

            const notifRes = await postRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
            expect(notifRes.status).toBe(202);

            const toolsRes = await (await postRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json() as any;
            expect(toolsRes.result.tools.map((t: any) => t.name)).toEqual(["add"]);

            const callRes = await (
                await postRpc({
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: { name: "add", arguments: { a: 7, b: 8 } },
                })
            ).json() as any;
            expect(JSON.parse(callRes.result.content[0].text)).toEqual({ sum: 15 });

            const readRes = await (
                await postRpc({
                    jsonrpc: "2.0",
                    id: 4,
                    method: "resources/read",
                    params: { uri: "kilat://status" },
                })
            ).json() as any;
            expect(JSON.parse(readRes.result.contents[0].text)).toEqual({ healthy: true });

            const promptsRes = await (await postRpc({ jsonrpc: "2.0", id: 5, method: "prompts/list" })).json() as any;
            expect(promptsRes.result.prompts[0].name).toBe("summarize");

            const ac = new AbortController();
            const sseRes = await app.request("/mcp", { method: "GET", signal: ac.signal });
            expect(sseRes.status).toBe(200);
            expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
            const reader = sseRes.body!.getReader();
            const firstChunk = await reader.read();
            const text = new TextDecoder().decode(firstChunk.value);
            expect(text).toContain("event: endpoint");
            ac.abort();
        });
    });

    // =========================================================================
    // 4. IoT & Edge Security: MQTT over WebSockets & mTLS
    // =========================================================================
    describe("4. MQTT over WebSockets & mTLS", () => {
        it("computes RFC 6455 accept key and roundtrips masked/unmasked binary frames", async () => {
            // RFC 6455 Section 4.2.2 canonical test vector
            const accept = await computeWebSocketAccept("dGhlIHNhbXBsZSBub25jZQ==");
            expect(accept).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");

            const upgradeBytes = encodeWsUpgradeResponse(accept, "mqtt");
            const upgradeText = new TextDecoder().decode(upgradeBytes);
            expect(upgradeText).toContain("HTTP/1.1 101 Switching Protocols");
            expect(upgradeText).toContain("Sec-WebSocket-Protocol: mqtt");

            const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);
            const maskedFrame = encodeWsFrame(payload, WsOpcode.BINARY, true);
            const decoded = decodeWsFrame(maskedFrame);
            expect(decoded).not.toBeNull();
            expect(decoded!.frame.masked).toBe(true);
            expect(decoded!.frame.opcode).toBe(WsOpcode.BINARY);
            expect(decoded!.frame.payload).toEqual(payload);
        });

        it("connects WebSocket MQTT client two-way to MqttBroker via broker.wsHandler()", async () => {
            const broker = new MqttBroker();
            const app = new KilatJS();
            app.ws("/mqtt", broker.wsHandler());

            const server = app.listen(0);
            try {
                const ws = new WebSocket(`ws://127.0.0.1:${server.port}/mqtt`, ["mqtt"]);
                ws.binaryType = "arraybuffer";

                const receivedPackets: ReturnType<typeof decodeMqttPacket>[] = [];
                await new Promise<void>((resolve, reject) => {
                    ws.onopen = () => {
                        const pkt = encodeMqttPacket({
                            type: MqttPacketType.CONNECT,
                            protocolName: "MQTT",
                            protocolLevel: 4,
                            clientId: "ws-device-1",
                            cleanSession: true,
                            keepAlive: 30,
                        });
                        ws.send(new Uint8Array(pkt));
                    };
                    ws.onmessage = (ev) => {
                        const buf = new Uint8Array(ev.data as ArrayBuffer);
                        const pkt = decodeMqttPacket(buf);
                        receivedPackets.push(pkt);
                        if (pkt?.packet.type === MqttPacketType.CONNACK) {
                            const subPkt = encodeMqttPacket({
                                type: MqttPacketType.SUBSCRIBE,
                                packetId: 1,
                                subscriptions: [{ topicFilter: "sensors/#", qos: 0 }],
                            });
                            ws.send(new Uint8Array(subPkt));
                        } else if (pkt?.packet.type === MqttPacketType.SUBACK) {
                            broker.publish("sensors/temp", { c: 24.5 });
                        } else if (pkt?.packet.type === MqttPacketType.PUBLISH) {
                            resolve();
                        }
                    };
                    ws.onerror = (e) => reject(e);
                });

                const pub = receivedPackets.find((p) => p?.packet.type === MqttPacketType.PUBLISH)?.packet as any;
                expect(pub.topic).toBe("sensors/temp");
                expect(JSON.parse(new TextDecoder().decode(pub.payload))).toEqual({ c: 24.5 });
                ws.close();
            } finally {
                server.stop(true);
                broker.close();
            }
        });

        it("mtlsAuth middleware validates client cert verification and allowedCNs", async () => {
            const app = new KilatJS();
            app.use("/secure/*", mtlsAuth({ allowedCNs: ["device-01.iot.local"] }));
            app.get("/secure/ping", (c) => c.json({ cert: c.state.clientCert }));

            const noCert = await app.request("/secure/ping");
            expect(noCert.status).toBe(401);

            const wrongCn = await app.request("/secure/ping", {
                headers: {
                    "x-ssl-client-verify": "SUCCESS",
                    "x-client-cert-cn": "rogue-device",
                },
            });
            expect(wrongCn.status).toBe(403);

            const ok = await app.request("/secure/ping", {
                headers: {
                    "x-ssl-client-verify": "SUCCESS",
                    "x-forwarded-client-cert": "By=spiffe://cluster/ns/iot;Subject=\"CN=device-01.iot.local\"",
                },
            });
            expect(ok.status).toBe(200);
            expect(await ok.json()).toEqual({
                cert: { cn: "device-01.iot.local", verified: true, rawVerify: "SUCCESS" },
            });
        });
    });

    // =========================================================================
    // 5. CBOR-RPC (Lightweight Binary Inter-Service RPC)
    // =========================================================================
    describe("5. CBOR-RPC", () => {
        it("roundtrips binary application/cbor RPC calls and errors", async () => {
            const rpc = new CborRpcServer()
                .register<{ a: number; b: number }, { total: number }>("math.add", ({ a, b }) => ({
                    total: a + b,
                }))
                .register("fail", () => {
                    throw new Error("boom");
                });

            const app = new KilatJS();
            rpc.mount(app, "/rpc");

            const client = new CborRpcClient("http://localhost/rpc", {
                fetchFn: (input, init) => Promise.resolve(app.request(input as string, init)),
            });

            const res = await client.call<{ total: number }>("math.add", { a: 19, b: 23 });
            expect(res).toEqual({ total: 42 });

            await expect(client.call("fail")).rejects.toThrow("boom");
            await expect(client.call("unknown.method")).rejects.toThrow("Method not found");
        });
    });
});
