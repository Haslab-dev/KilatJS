import { describe, expect, test } from "bun:test";
import KilatJS from "../core/kilat";
import {
    encodeCBOR,
    decodeCBOR,
    matchTopic,
    encodeMqttPacket,
    decodeMqttPacket,
    MqttPacketType,
    MqttBroker,
    type MqttPacket,
    CoapRouter,
    CoapType,
    CoapCode,
    encodeCoapPacket,
    decodeCoapPacket,
    buildUriOptions,
    ShadowStore,
    registerOTARoutes,
} from "./index";

/** Helper: connect a raw TCP MQTT client and collect decoded packets */
async function connectMqttClient(
    port: number,
    connectOpts: {
        clientId: string;
        username?: string;
        password?: string;
        will?: { topic: string; message: Uint8Array; qos: 0 | 1 | 2; retain: boolean };
    }
) {
    const packets: MqttPacket[] = [];
    let buffer = new Uint8Array(0);
    const waiters: Array<() => void> = [];

    const notify = () => {
        while (waiters.length > 0) {
            waiters.shift()!();
        }
    };

    const socket = await Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
            data(_s, chunk) {
                const incoming = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                const merged = new Uint8Array(buffer.length + incoming.length);
                merged.set(buffer);
                merged.set(incoming, buffer.length);
                buffer = merged;

                while (buffer.length > 0) {
                    const res = decodeMqttPacket(buffer);
                    if (!res) break;
                    buffer = buffer.subarray(res.bytesRead);
                    packets.push(res.packet);
                    notify();
                }
            },
        },
    });

    const nextPacket = async (timeoutMs = 2000): Promise<MqttPacket> => {
        const start = Date.now();
        while (packets.length === 0) {
            if (Date.now() - start > timeoutMs) {
                throw new Error("Timed out waiting for MQTT packet");
            }
            await new Promise<void>((resolve) => {
                waiters.push(resolve);
                setTimeout(resolve, 50);
            });
        }
        return packets.shift()!;
    };

    socket.write(
        encodeMqttPacket({
            type: MqttPacketType.CONNECT,
            protocolName: "MQTT",
            protocolLevel: 4,
            cleanSession: true,
            keepAlive: 60,
            clientId: connectOpts.clientId,
            username: connectOpts.username,
            password: connectOpts.password,
            will: connectOpts.will,
        })
    );

    const connack = await nextPacket();
    return { socket, connack, nextPacket };
}

describe("KilatJS IoT Module", () => {
    describe("RFC 8949 CBOR Codec", () => {
        test("roundtrips integers, bigints, floats, strings, bytes, booleans, null, arrays, and objects", () => {
            const payload = {
                zero: 0,
                smallPos: 23,
                u8: 200,
                u16: 50000,
                u32: 3_000_000_000,
                negSmall: -1,
                negMed: -1000,
                negLarge: -100_000,
                bigIntPos: 9_007_199_254_740_995n,
                bigIntNeg: -9_007_199_254_740_995n,
                hugeBigInt: (1n << 80n) + 12345n,
                floatVal: 23.456789,
                str: "hello 🌍 kilat-iot",
                emptyStr: "",
                bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
                t: true,
                f: false,
                n: null,
                arr: [1, "two", [3, 4], { nested: true }],
            };

            const encoded = encodeCBOR(payload);
            expect(encoded).toBeInstanceOf(Uint8Array);
            const decoded = decodeCBOR(encoded) as typeof payload;

            expect(decoded.zero).toBe(0);
            expect(decoded.smallPos).toBe(23);
            expect(decoded.u8).toBe(200);
            expect(decoded.u16).toBe(50000);
            expect(decoded.u32).toBe(3_000_000_000);
            expect(decoded.negSmall).toBe(-1);
            expect(decoded.negMed).toBe(-1000);
            expect(decoded.negLarge).toBe(-100_000);
            expect(decoded.bigIntPos).toBe(9_007_199_254_740_995n);
            expect(decoded.bigIntNeg).toBe(-9_007_199_254_740_995n);
            expect(decoded.hugeBigInt).toBe((1n << 80n) + 12345n);
            expect(decoded.floatVal).toBeCloseTo(23.456789, 10);
            expect(decoded.str).toBe("hello 🌍 kilat-iot");
            expect(decoded.emptyStr).toBe("");
            expect(Array.from(decoded.bytes)).toEqual([0xde, 0xad, 0xbe, 0xef]);
            expect(decoded.t).toBe(true);
            expect(decoded.f).toBe(false);
            expect(decoded.n).toBeNull();
            expect(decoded.arr).toEqual([1, "two", [3, 4], { nested: true }]);
        });
    });

    describe("MQTT Topic Matching & TCP Broker", () => {
        test("matchTopic handles +, #, and $SYS/$things rules", () => {
            expect(matchTopic("sensors/+/temp", "sensors/room1/temp")).toBe(true);
            expect(matchTopic("sensors/+/temp", "sensors/room1/humidity")).toBe(false);
            expect(matchTopic("sensors/#", "sensors")).toBe(true);
            expect(matchTopic("sensors/#", "sensors/room1/temp")).toBe(true);
            expect(matchTopic("#", "a/b/c")).toBe(true);
            expect(matchTopic("#", "$SYS/broker/clients")).toBe(false);
            expect(matchTopic("+/broker/clients", "$SYS/broker/clients")).toBe(false);
            expect(matchTopic("$things/+/shadow/#", "$things/dev1/shadow/update/delta")).toBe(true);
            expect(matchTopic("a/#/b", "a/x/b")).toBe(false);
        });

        test("real TCP MqttBroker supports CONNECT, SUBSCRIBE, PUBLISH QoS 0/1, Retained, LWT, handle(), and onAuth", async () => {
            const broker = new MqttBroker();
            broker.onAuth(({ username, password }) => {
                return username === "device" && password === "secret";
            });

            const handled: Array<{ topic: string; text: string }> = [];
            broker.handle("sensors/+/temp", (msg) => {
                handled.push({ topic: msg.topic, text: msg.text });
            });

            const server = broker.listen(0, "127.0.0.1");
            try {
                // 1. Auth rejection
                const badClient = await connectMqttClient(server.port, {
                    clientId: "bad-client",
                    username: "device",
                    password: "wrong",
                });
                expect(badClient.connack).toEqual({
                    type: MqttPacketType.CONNACK,
                    sessionPresent: false,
                    returnCode: 4,
                });

                // 2. Valid subscriber & publisher
                const sub = await connectMqttClient(server.port, {
                    clientId: "sub-1",
                    username: "device",
                    password: "secret",
                });
                expect(sub.connack).toEqual({
                    type: MqttPacketType.CONNACK,
                    sessionPresent: false,
                    returnCode: 0,
                });

                sub.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.SUBSCRIBE,
                        packetId: 10,
                        subscriptions: [{ topicFilter: "sensors/#", qos: 1 }],
                    })
                );
                const suback = await sub.nextPacket();
                expect(suback).toEqual({
                    type: MqttPacketType.SUBACK,
                    packetId: 10,
                    returnCodes: [1],
                });

                const pub = await connectMqttClient(server.port, {
                    clientId: "pub-1",
                    username: "device",
                    password: "secret",
                    will: {
                        topic: "sensors/pub-1/status",
                        message: new TextEncoder().encode("offline"),
                        qos: 0,
                        retain: false,
                    },
                });
                expect((pub.connack as any).returnCode).toBe(0);

                // QoS 1 publish + retained
                pub.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.PUBLISH,
                        dup: false,
                        qos: 1,
                        retain: true,
                        topic: "sensors/room1/temp",
                        packetId: 42,
                        payload: new TextEncoder().encode("24.5"),
                    })
                );

                const puback = await pub.nextPacket();
                expect(puback).toEqual({ type: MqttPacketType.PUBACK, packetId: 42 });

                const delivered = await sub.nextPacket();
                expect(delivered.type).toBe(MqttPacketType.PUBLISH);
                if (delivered.type === MqttPacketType.PUBLISH) {
                    expect(delivered.topic).toBe("sensors/room1/temp");
                    expect(new TextDecoder().decode(delivered.payload)).toBe("24.5");
                }
                expect(handled).toEqual([{ topic: "sensors/room1/temp", text: "24.5" }]);

                // 3. Late subscriber receives retained message
                const lateSub = await connectMqttClient(server.port, {
                    clientId: "late-sub",
                    username: "device",
                    password: "secret",
                });
                lateSub.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.SUBSCRIBE,
                        packetId: 11,
                        subscriptions: [{ topicFilter: "sensors/+/temp", qos: 0 }],
                    })
                );
                await lateSub.nextPacket(); // SUBACK
                const retainedMsg = await lateSub.nextPacket();
                expect(retainedMsg.type).toBe(MqttPacketType.PUBLISH);
                if (retainedMsg.type === MqttPacketType.PUBLISH) {
                    expect(retainedMsg.retain).toBe(true);
                    expect(new TextDecoder().decode(retainedMsg.payload)).toBe("24.5");
                }

                // 4. Ungraceful disconnect triggers LWT
                pub.socket.end();
                const lwtMsg = await sub.nextPacket();
                expect(lwtMsg.type).toBe(MqttPacketType.PUBLISH);
                if (lwtMsg.type === MqttPacketType.PUBLISH) {
                    expect(lwtMsg.topic).toBe("sensors/pub-1/status");
                    expect(new TextDecoder().decode(lwtMsg.payload)).toBe("offline");
                }

                sub.socket.write(encodeMqttPacket({ type: MqttPacketType.DISCONNECT }));
                lateSub.socket.write(encodeMqttPacket({ type: MqttPacketType.DISCONNECT }));
                sub.socket.end();
                lateSub.socket.end();
            } finally {
                broker.close();
            }
        });

        test("sseBridge streams matching MQTT messages over SSE", async () => {
            const broker = new MqttBroker();
            const app = new KilatJS();
            app.get("/events", broker.sseBridge("telemetry/#"));

            const controller = new AbortController();
            const req = new Request("http://localhost/events", { signal: controller.signal });
            const res = await app.fetch(req);
            expect(res.status).toBe(200);
            expect(res.headers.get("content-type")).toContain("text/event-stream");

            broker.publish("telemetry/dev1", { temp: 22.1 });

            const reader = res.body!.getReader();
            const { value } = await reader.read();
            const text = new TextDecoder().decode(value);
            expect(text).toContain("event: mqtt");
            expect(text).toContain("telemetry/dev1");
            controller.abort();
            await reader.cancel();
        });
    });

    describe("RFC 7252 CoAP Router over UDP", () => {
        test("handles CON GET with :id -> ACK 2.05 and unknown route -> ACK 4.04", async () => {
            const router = new CoapRouter();
            router.get("/sensors/:id", (ctx) => ({
                id: ctx.params.id,
                unit: ctx.query.get("unit") ?? "C",
                value: 25.4,
            }));

            const server = await router.listen(0, "127.0.0.1");
            const replies: Uint8Array[] = [];
            let notify: (() => void) | null = null;

            const client = await Bun.udpSocket({
                hostname: "127.0.0.1",
                port: 0,
                socket: {
                    data(_s, buf) {
                        replies.push(new Uint8Array(buf));
                        if (notify) {
                            const r = notify;
                            notify = null;
                            r();
                        }
                    },
                },
            });

            const nextReply = async () => {
                while (replies.length === 0) {
                    await new Promise<void>((r) => {
                        notify = r;
                        setTimeout(r, 50);
                    });
                }
                return decodeCoapPacket(replies.shift()!);
            };

            try {
                // 1. Valid GET /sensors/temp-1?unit=F
                const token = new Uint8Array([0xaa, 0xbb]);
                const req1 = encodeCoapPacket({
                    type: CoapType.CON,
                    code: CoapCode.GET,
                    messageId: 0x1234,
                    token,
                    options: buildUriOptions("/sensors/temp-1", { unit: "F" }),
                });
                client.send(req1, server.port, "127.0.0.1");

                const res1 = await nextReply();
                expect(res1.type).toBe(CoapType.ACK);
                expect(res1.code).toBe(CoapCode.CONTENT); // 2.05
                expect(res1.messageId).toBe(0x1234);
                expect(Array.from(res1.token ?? [])).toEqual([0xaa, 0xbb]);
                const body = JSON.parse(new TextDecoder().decode(res1.payload));
                expect(body).toEqual({ id: "temp-1", unit: "F", value: 25.4 });

                // 2. Missing route -> 4.04
                const req2 = encodeCoapPacket({
                    type: CoapType.CON,
                    code: CoapCode.GET,
                    messageId: 0x1235,
                    token: new Uint8Array([0x01]),
                    options: buildUriOptions("/nonexistent"),
                });
                client.send(req2, server.port, "127.0.0.1");

                const res2 = await nextReply();
                expect(res2.type).toBe(CoapType.ACK);
                expect(res2.code).toBe(CoapCode.NOT_FOUND); // 4.04
                expect(res2.messageId).toBe(0x1235);
            } finally {
                client.close();
                router.close();
            }
        });
    });

    describe("ShadowStore & OTA Gateway Routes", () => {
        test("ShadowStore computes delta and publishes to $things/:id/shadow/update/delta", () => {
            const broker = new MqttBroker();
            const published: Array<{ topic: string; data: any }> = [];
            broker.handle("$things/+/shadow/update/delta", (msg) => {
                published.push({ topic: msg.topic, data: msg.json() });
            });

            const store = new ShadowStore(broker);
            store.updateReported("lamp-1", { power: "off", brightness: 50 });
            const shadow = store.updateDesired("lamp-1", { power: "on", brightness: 50 });

            expect(shadow.delta).toEqual({ power: "on" });
            expect(store.delta("lamp-1")).toEqual({ power: "on" });
            expect(published.length).toBe(1);
            expect(published[0]!.topic).toBe("$things/lamp-1/shadow/update/delta");
            expect(published[0]!.data.state).toEqual({ power: "on" });

            // Device catches up
            const synced = store.updateReported("lamp-1", { power: "on" });
            expect(synced.delta).toEqual({});
        });

        test("registerOTARoutes serves manifest.json and firmware with 206 Partial Content", async () => {
            const app = new KilatJS();
            const fwBytes = new TextEncoder().encode("0123456789ABCDEF");

            registerOTARoutes(app, "/ota", {
                manifest: { version: "1.2.0", file: "fw-1.2.0.bin", size: fwBytes.length },
                files: { "fw-1.2.0.bin": fwBytes },
            });

            const manifestRes = await app.fetch(new Request("http://localhost/ota/manifest.json"));
            expect(manifestRes.status).toBe(200);
            expect(await manifestRes.json()).toEqual({
                version: "1.2.0",
                file: "fw-1.2.0.bin",
                size: 16,
            });

            const rangeRes = await app.fetch(
                new Request("http://localhost/ota/firmware/fw-1.2.0.bin", {
                    headers: { Range: "bytes=4-7" },
                })
            );
            expect(rangeRes.status).toBe(206);
            expect(rangeRes.headers.get("content-range")).toBe("bytes 4-7/16");
            expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
            expect(await rangeRes.text()).toBe("4567");
        });
    });
});
