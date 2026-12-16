// Pure TypeScript MQTT v3.1.1 Wire Codec, Topic Matcher & TCP Broker (Bun.listen)
// Zero external dependencies.

import type { Socket, TCPSocketListener } from "bun";
import type { Handler, KilatContext, WebSocketHandlers } from "../core/kilat";
import type { MtlsOptions } from "./tls";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const enum MqttPacketType {
    CONNECT = 1,
    CONNACK = 2,
    PUBLISH = 3,
    PUBACK = 4,
    PUBREC = 5,
    PUBREL = 6,
    PUBCOMP = 7,
    SUBSCRIBE = 8,
    SUBACK = 9,
    UNSUBSCRIBE = 10,
    UNSUBACK = 11,
    PINGREQ = 12,
    PINGRESP = 13,
    DISCONNECT = 14,
}

export interface MqttConnectPacket {
    type: MqttPacketType.CONNECT;
    protocolName: string;
    protocolLevel: number;
    cleanSession: boolean;
    keepAlive: number;
    clientId: string;
    will?: {
        topic: string;
        message: Uint8Array;
        qos: 0 | 1 | 2;
        retain: boolean;
    };
    username?: string;
    password?: string;
}

export interface MqttConnackPacket {
    type: MqttPacketType.CONNACK;
    sessionPresent: boolean;
    returnCode: number;
}

export interface MqttPublishPacket {
    type: MqttPacketType.PUBLISH;
    dup: boolean;
    qos: 0 | 1 | 2;
    retain: boolean;
    topic: string;
    packetId?: number;
    payload: Uint8Array;
}

export interface MqttPubackPacket {
    type: MqttPacketType.PUBACK;
    packetId: number;
}

export interface MqttSubscribePacket {
    type: MqttPacketType.SUBSCRIBE;
    packetId: number;
    subscriptions: Array<{ topicFilter: string; qos: 0 | 1 | 2 }>;
}

export interface MqttSubackPacket {
    type: MqttPacketType.SUBACK;
    packetId: number;
    returnCodes: number[];
}

export interface MqttUnsubscribePacket {
    type: MqttPacketType.UNSUBSCRIBE;
    packetId: number;
    topicFilters: string[];
}

export interface MqttUnsubackPacket {
    type: MqttPacketType.UNSUBACK;
    packetId: number;
}

export interface MqttPingreqPacket {
    type: MqttPacketType.PINGREQ;
}

export interface MqttPingrespPacket {
    type: MqttPacketType.PINGRESP;
}

export interface MqttDisconnectPacket {
    type: MqttPacketType.DISCONNECT;
}

export type MqttPacket =
    | MqttConnectPacket
    | MqttConnackPacket
    | MqttPublishPacket
    | MqttPubackPacket
    | MqttSubscribePacket
    | MqttSubackPacket
    | MqttUnsubscribePacket
    | MqttUnsubackPacket
    | MqttPingreqPacket
    | MqttPingrespPacket
    | MqttDisconnectPacket;

/**
 * Match an MQTT topic against a topic filter supporting `+` and `#` wildcards
 * according to MQTT v3.1.1 section 4.7.
 */
export function matchTopic(filter: string, topic: string): boolean {
    if (!filter || !topic) return false;

    // MQTT 3.1.1 §4.7.2: Topics beginning with '$' MUST NOT match wildcard filters starting with '+' or '#'
    if (topic.startsWith("$") && (filter.startsWith("+") || filter.startsWith("#"))) {
        return false;
    }

    if (filter === "#") return true;
    if (filter === topic) return true;

    const filterParts = filter.split("/");
    const topicParts = topic.split("/");

    for (let i = 0; i < filterParts.length; i++) {
        const f = filterParts[i]!;
        if (f === "#") {
            // '#' must be the last level in the filter
            return i === filterParts.length - 1;
        }
        if (i >= topicParts.length) {
            return false;
        }
        if (f === "+") {
            continue;
        }
        if (f !== topicParts[i]) {
            return false;
        }
    }

    return filterParts.length === topicParts.length;
}

function encodeRemainingLength(len: number): Uint8Array {
    const bytes: number[] = [];
    let x = len;
    do {
        let encodedByte = x % 128;
        x = Math.floor(x / 128);
        if (x > 0) encodedByte |= 0x80;
        bytes.push(encodedByte);
    } while (x > 0);
    return new Uint8Array(bytes);
}

function encodeUtf8String(str: string): Uint8Array {
    const bytes = textEncoder.encode(str);
    const out = new Uint8Array(2 + bytes.length);
    out[0] = (bytes.length >> 8) & 0xff;
    out[1] = bytes.length & 0xff;
    out.set(bytes, 2);
    return out;
}

function encodeBinaryField(bytes: Uint8Array): Uint8Array {
    const out = new Uint8Array(2 + bytes.length);
    out[0] = (bytes.length >> 8) & 0xff;
    out[1] = bytes.length & 0xff;
    out.set(bytes, 2);
    return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const c of chunks) total += c.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

function readU16(buf: Uint8Array, offset: number): number {
    return ((buf[offset]! << 8) | buf[offset + 1]!) >>> 0;
}

function readUtf8String(buf: Uint8Array, offset: number): { value: string; nextOffset: number } {
    const len = readU16(buf, offset);
    const start = offset + 2;
    const end = start + len;
    if (end > buf.length) {
        throw new RangeError("MQTT string exceeds packet bounds");
    }
    return {
        value: textDecoder.decode(buf.subarray(start, end)),
        nextOffset: end,
    };
}

function readBinaryField(buf: Uint8Array, offset: number): { value: Uint8Array; nextOffset: number } {
    const len = readU16(buf, offset);
    const start = offset + 2;
    const end = start + len;
    if (end > buf.length) {
        throw new RangeError("MQTT binary field exceeds packet bounds");
    }
    return {
        value: buf.slice(start, end),
        nextOffset: end,
    };
}

/**
 * Encode an MQTT v3.1.1 packet to wire bytes.
 */
export function encodeMqttPacket(packet: MqttPacket): Uint8Array {
    let flags = 0;
    let body: Uint8Array;

    switch (packet.type) {
        case MqttPacketType.CONNECT: {
            const chunks: Uint8Array[] = [
                encodeUtf8String(packet.protocolName || "MQTT"),
                new Uint8Array([packet.protocolLevel ?? 4]),
            ];
            let connectFlags = 0;
            if (packet.cleanSession) connectFlags |= 0x02;
            if (packet.will) {
                connectFlags |= 0x04;
                connectFlags |= (packet.will.qos & 0x03) << 3;
                if (packet.will.retain) connectFlags |= 0x20;
            }
            if (packet.password !== undefined) connectFlags |= 0x40;
            if (packet.username !== undefined) connectFlags |= 0x80;

            const keepAlive = packet.keepAlive ?? 60;
            chunks.push(new Uint8Array([connectFlags, (keepAlive >> 8) & 0xff, keepAlive & 0xff]));
            chunks.push(encodeUtf8String(packet.clientId));
            if (packet.will) {
                chunks.push(encodeUtf8String(packet.will.topic));
                chunks.push(encodeBinaryField(packet.will.message));
            }
            if (packet.username !== undefined) chunks.push(encodeUtf8String(packet.username));
            if (packet.password !== undefined) chunks.push(encodeUtf8String(packet.password));
            body = concatBytes(chunks);
            break;
        }
        case MqttPacketType.CONNACK: {
            body = new Uint8Array([packet.sessionPresent ? 0x01 : 0x00, packet.returnCode & 0xff]);
            break;
        }
        case MqttPacketType.PUBLISH: {
            flags = ((packet.dup ? 1 : 0) << 3) | ((packet.qos & 0x03) << 1) | (packet.retain ? 1 : 0);
            const topicBytes = encodeUtf8String(packet.topic);
            const chunks: Uint8Array[] = [topicBytes];
            if (packet.qos > 0) {
                const pid = packet.packetId ?? 1;
                chunks.push(new Uint8Array([(pid >> 8) & 0xff, pid & 0xff]));
            }
            chunks.push(packet.payload);
            body = concatBytes(chunks);
            break;
        }
        case MqttPacketType.PUBACK: {
            body = new Uint8Array([(packet.packetId >> 8) & 0xff, packet.packetId & 0xff]);
            break;
        }
        case MqttPacketType.SUBSCRIBE: {
            flags = 0x02;
            const chunks: Uint8Array[] = [
                new Uint8Array([(packet.packetId >> 8) & 0xff, packet.packetId & 0xff]),
            ];
            for (const sub of packet.subscriptions) {
                chunks.push(encodeUtf8String(sub.topicFilter));
                chunks.push(new Uint8Array([sub.qos & 0x03]));
            }
            body = concatBytes(chunks);
            break;
        }
        case MqttPacketType.SUBACK: {
            body = concatBytes([
                new Uint8Array([(packet.packetId >> 8) & 0xff, packet.packetId & 0xff]),
                new Uint8Array(packet.returnCodes),
            ]);
            break;
        }
        case MqttPacketType.UNSUBSCRIBE: {
            flags = 0x02;
            const chunks: Uint8Array[] = [
                new Uint8Array([(packet.packetId >> 8) & 0xff, packet.packetId & 0xff]),
            ];
            for (const filter of packet.topicFilters) {
                chunks.push(encodeUtf8String(filter));
            }
            body = concatBytes(chunks);
            break;
        }
        case MqttPacketType.UNSUBACK: {
            body = new Uint8Array([(packet.packetId >> 8) & 0xff, packet.packetId & 0xff]);
            break;
        }
        case MqttPacketType.PINGREQ:
        case MqttPacketType.PINGRESP:
        case MqttPacketType.DISCONNECT: {
            body = new Uint8Array(0);
            break;
        }
    }

    const headerByte = ((packet.type & 0x0f) << 4) | (flags & 0x0f);
    const remLen = encodeRemainingLength(body.length);
    const out = new Uint8Array(1 + remLen.length + body.length);
    out[0] = headerByte;
    out.set(remLen, 1);
    out.set(body, 1 + remLen.length);
    return out;
}

/**
 * Decode a single MQTT v3.1.1 packet from a byte buffer.
 * Returns `null` if the buffer does not yet contain a complete packet.
 */
export function decodeMqttPacket(buf: Uint8Array): { packet: MqttPacket; bytesRead: number } | null {
    if (buf.length < 2) return null;

    const firstByte = buf[0]!;
    const type = (firstByte >> 4) & 0x0f;
    const flags = firstByte & 0x0f;

    let multiplier = 1;
    let remainingLength = 0;
    let offset = 1;
    let encodedByte = 0;

    do {
        if (offset >= buf.length) return null;
        encodedByte = buf[offset++]!;
        remainingLength += (encodedByte & 0x7f) * multiplier;
        if (multiplier > 128 * 128 * 128) {
            throw new Error("Malformed MQTT Remaining Length");
        }
        multiplier *= 128;
    } while ((encodedByte & 0x80) !== 0);

    const totalLen = offset + remainingLength;
    if (buf.length < totalLen) return null;

    const body = buf.subarray(offset, totalLen);

    let packet: MqttPacket;
    switch (type) {
        case MqttPacketType.CONNECT: {
            let pos = 0;
            const proto = readUtf8String(body, pos);
            pos = proto.nextOffset;
            const protocolLevel = body[pos++]!;
            const connectFlags = body[pos++]!;
            const keepAlive = readU16(body, pos);
            pos += 2;

            const cleanSession = (connectFlags & 0x02) !== 0;
            const willFlag = (connectFlags & 0x04) !== 0;
            const willQos = ((connectFlags >> 3) & 0x03) as 0 | 1 | 2;
            const willRetain = (connectFlags & 0x20) !== 0;
            const hasPassword = (connectFlags & 0x40) !== 0;
            const hasUsername = (connectFlags & 0x80) !== 0;

            const cid = readUtf8String(body, pos);
            pos = cid.nextOffset;

            let will: MqttConnectPacket["will"];
            if (willFlag) {
                const wt = readUtf8String(body, pos);
                pos = wt.nextOffset;
                const wm = readBinaryField(body, pos);
                pos = wm.nextOffset;
                will = { topic: wt.value, message: wm.value, qos: willQos, retain: willRetain };
            }

            let username: string | undefined;
            if (hasUsername) {
                const u = readUtf8String(body, pos);
                username = u.value;
                pos = u.nextOffset;
            }

            let password: string | undefined;
            if (hasPassword) {
                const p = readUtf8String(body, pos);
                password = p.value;
                pos = p.nextOffset;
            }

            packet = {
                type: MqttPacketType.CONNECT,
                protocolName: proto.value,
                protocolLevel,
                cleanSession,
                keepAlive,
                clientId: cid.value,
                will,
                username,
                password,
            };
            break;
        }
        case MqttPacketType.CONNACK: {
            packet = {
                type: MqttPacketType.CONNACK,
                sessionPresent: (body[0]! & 0x01) !== 0,
                returnCode: body[1]!,
            };
            break;
        }
        case MqttPacketType.PUBLISH: {
            const dup = (flags & 0x08) !== 0;
            const qos = ((flags >> 1) & 0x03) as 0 | 1 | 2;
            const retain = (flags & 0x01) !== 0;
            const topicRes = readUtf8String(body, 0);
            let pos = topicRes.nextOffset;
            let packetId: number | undefined;
            if (qos > 0) {
                packetId = readU16(body, pos);
                pos += 2;
            }
            const payload = body.slice(pos);
            packet = {
                type: MqttPacketType.PUBLISH,
                dup,
                qos,
                retain,
                topic: topicRes.value,
                packetId,
                payload,
            };
            break;
        }
        case MqttPacketType.PUBACK: {
            packet = {
                type: MqttPacketType.PUBACK,
                packetId: readU16(body, 0),
            };
            break;
        }
        case MqttPacketType.SUBSCRIBE: {
            const packetId = readU16(body, 0);
            let pos = 2;
            const subscriptions: Array<{ topicFilter: string; qos: 0 | 1 | 2 }> = [];
            while (pos < body.length) {
                const tf = readUtf8String(body, pos);
                pos = tf.nextOffset;
                const qos = (body[pos++]! & 0x03) as 0 | 1 | 2;
                subscriptions.push({ topicFilter: tf.value, qos });
            }
            packet = { type: MqttPacketType.SUBSCRIBE, packetId, subscriptions };
            break;
        }
        case MqttPacketType.SUBACK: {
            const packetId = readU16(body, 0);
            const returnCodes = Array.from(body.subarray(2));
            packet = { type: MqttPacketType.SUBACK, packetId, returnCodes };
            break;
        }
        case MqttPacketType.UNSUBSCRIBE: {
            const packetId = readU16(body, 0);
            let pos = 2;
            const topicFilters: string[] = [];
            while (pos < body.length) {
                const tf = readUtf8String(body, pos);
                pos = tf.nextOffset;
                topicFilters.push(tf.value);
            }
            packet = { type: MqttPacketType.UNSUBSCRIBE, packetId, topicFilters };
            break;
        }
        case MqttPacketType.UNSUBACK: {
            packet = { type: MqttPacketType.UNSUBACK, packetId: readU16(body, 0) };
            break;
        }
        case MqttPacketType.PINGREQ:
            packet = { type: MqttPacketType.PINGREQ };
            break;
        case MqttPacketType.PINGRESP:
            packet = { type: MqttPacketType.PINGRESP };
            break;
        case MqttPacketType.DISCONNECT:
            packet = { type: MqttPacketType.DISCONNECT };
            break;
        default:
            throw new Error(`Unsupported MQTT packet type: ${type}`);
    }

    return { packet, bytesRead: totalLen };
}

export interface MqttMessage {
    topic: string;
    payload: Uint8Array;
    text: string;
    json: <T = unknown>() => T;
    retain: boolean;
    qos: 0 | 1 | 2;
    dup: boolean;
    clientId?: string;
}

export type MqttMessageHandler = (message: MqttMessage) => void | Promise<void>;

export type MqttAuthHandler = (credentials: {
    clientId: string;
    username?: string;
    password?: string;
}) => boolean | Promise<boolean>;

interface MqttTransport {
    write(data: Uint8Array): void;
    end(): void;
}

interface ClientState {
    socket: MqttTransport;
    buffer: Uint8Array;
    connected: boolean;
    clientId: string;
    subscriptions: Map<string, 0 | 1 | 2>;
    will?: MqttConnectPacket["will"];
    gracefulDisconnect: boolean;
}

/**
 * Lightweight, zero-dependency MQTT v3.1.1 TCP Broker powered by `Bun.listen`.
 */
export class MqttBroker {
    private listener: TCPSocketListener<ClientState> | null = null;
    private clients = new Set<ClientState>();
    private retained = new Map<string, { payload: Uint8Array; qos: 0 | 1 | 2 }>();
    private handlers: Array<{ filter: string; handler: MqttMessageHandler }> = [];
    private authHandler: MqttAuthHandler | null = null;
    private nextPacketId = 1;

    private allocPacketId(): number {
        const id = this.nextPacketId;
        this.nextPacketId = this.nextPacketId >= 0xffff ? 1 : this.nextPacketId + 1;
        return id;
    }

    /**
     * Register an authentication hook called on MQTT CONNECT.
     */
    onAuth(fn: MqttAuthHandler): this {
        this.authHandler = fn;
        return this;
    }

    /**
     * Register an in-process handler for messages matching `topicFilter`.
     * Returns an unsubscribe function.
     */
    handle(topicFilter: string, handler: MqttMessageHandler): () => void {
        const entry = { filter: topicFilter, handler };
        this.handlers.push(entry);
        return () => {
            const idx = this.handlers.indexOf(entry);
            if (idx !== -1) this.handlers.splice(idx, 1);
        };
    }

    /**
     * Alias for `handle(topicFilter, handler)`.
     */
    subscribe(topicFilter: string, handler: MqttMessageHandler): () => void {
        return this.handle(topicFilter, handler);
    }

    /**
     * Publish a message from the broker to all matching TCP subscribers and in-process handlers.
     */
    publish(topic: string, payload: string | Uint8Array | unknown, retain = false): void {
        const bytes = toPayloadBytes(payload);
        this.dispatchPublish(topic, bytes, retain, 0, false, undefined);
    }

    private createSocketHandlers() {
        const broker = this;
        return {
            open(socket: Socket<ClientState>) {
                const state: ClientState = {
                    socket: {
                        write: (data: Uint8Array) => {
                            socket.write(data);
                        },
                        end: () => {
                            socket.end();
                        },
                    },
                    buffer: new Uint8Array(0),
                    connected: false,
                    clientId: "",
                    subscriptions: new Map(),
                    gracefulDisconnect: false,
                };
                socket.data = state;
                broker.clients.add(state);
            },
            data(socket: Socket<ClientState>, chunk: Buffer | Uint8Array) {
                const state = socket.data;
                const incoming = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
                broker.feedBuffer(state, incoming);
            },
            close(socket: Socket<ClientState>) {
                broker.handleDisconnect(socket.data);
            },
            error(socket: Socket<ClientState>) {
                broker.handleDisconnect(socket.data);
            },
        };
    }

    private feedBuffer(state: ClientState, incoming: Uint8Array): void {
        if (state.buffer.length === 0) {
            state.buffer = incoming.slice();
        } else {
            const merged = new Uint8Array(state.buffer.length + incoming.length);
            merged.set(state.buffer);
            merged.set(incoming, state.buffer.length);
            state.buffer = merged;
        }
        this.processBuffer(state);
    }

    /**
     * Start listening for MQTT TCP connections using `Bun.listen`.
     */
    listen(port = 1883, hostname = "0.0.0.0"): { port: number; hostname: string; stop: () => void } {
        this.listener = Bun.listen<ClientState>({
            hostname,
            port,
            socket: this.createSocketHandlers(),
        });

        return {
            port: this.listener.port,
            hostname: this.listener.hostname,
            stop: () => this.close(),
        };
    }

    /**
     * Start listening for MQTT over TLS / mTLS connections using `Bun.listen({ tls })`.
     */
    listenTLS(
        port = 8883,
        tlsOpts: MtlsOptions,
        hostname = "0.0.0.0"
    ): { port: number; hostname: string; stop: () => void } {
        this.listener = Bun.listen<ClientState>({
            hostname,
            port,
            tls: {
                cert: tlsOpts.cert,
                key: tlsOpts.key,
                ca: tlsOpts.ca,
                requestCert: tlsOpts.requestCert,
                rejectUnauthorized: tlsOpts.rejectUnauthorized,
            },
            socket: this.createSocketHandlers(),
        });

        return {
            port: this.listener.port,
            hostname: this.listener.hostname,
            stop: () => this.close(),
        };
    }

    /**
     * Create WebSocket handlers compatible with `app.ws("/mqtt", broker.wsHandler())`
     * so MQTT-over-WebSockets (`ws://` / `wss://`) clients connect two-way to this broker.
     */
    wsHandler(): WebSocketHandlers {
        const broker = this;
        const wsStates = new WeakMap<object, ClientState>();

        return {
            open(ws: any) {
                const state: ClientState = {
                    socket: {
                        write: (data: Uint8Array) => {
                            if (typeof ws.sendBinary === "function") {
                                ws.sendBinary(data);
                            } else {
                                ws.send(data);
                            }
                        },
                        end: () => {
                            try {
                                ws.close();
                            } catch {
                                // ignore already-closed ws
                            }
                        },
                    },
                    buffer: new Uint8Array(0),
                    connected: false,
                    clientId: "",
                    subscriptions: new Map(),
                    gracefulDisconnect: false,
                };
                wsStates.set(ws, state);
                broker.clients.add(state);
            },
            message(ws: any, msg: string | Buffer | Uint8Array) {
                const state = wsStates.get(ws);
                if (!state) return;
                const incoming =
                    typeof msg === "string"
                        ? textEncoder.encode(msg)
                        : new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength);
                broker.feedBuffer(state, incoming);
            },
            close(ws: any) {
                const state = wsStates.get(ws);
                if (state) {
                    broker.handleDisconnect(state);
                    wsStates.delete(ws);
                }
            },
        };
    }

    /**
     * Stop the broker and close all connected client sockets.
     */
    close(): void {
        for (const client of this.clients) {
            client.gracefulDisconnect = true;
            try {
                client.socket.end();
            } catch {
                // ignore already-closed sockets
            }
        }
        this.clients.clear();
        if (this.listener) {
            this.listener.stop(true);
            this.listener = null;
        }
    }

    /**
     * Create a KilatJS HTTP route handler that streams matching MQTT messages over SSE (`c.sse()`).
     */
    sseBridge(topicFilter: string): Handler {
        const broker = this;
        return (ctx: KilatContext) => {
            const signal = ctx.request.signal;
            const queue: MqttMessage[] = [];
            let notify: (() => void) | null = null;
            let closed = false;

            const unsub = broker.handle(topicFilter, (msg) => {
                if (closed) return;
                queue.push(msg);
                if (notify) {
                    const resolve = notify;
                    notify = null;
                    resolve();
                }
            });

            const onAbort = () => {
                closed = true;
                unsub();
                if (notify) {
                    const resolve = notify;
                    notify = null;
                    resolve();
                }
            };
            signal?.addEventListener("abort", onAbort, { once: true });

            async function* stream() {
                try {
                    while (!closed) {
                        if (queue.length === 0) {
                            await new Promise<void>((resolve) => {
                                notify = resolve;
                            });
                            continue;
                        }
                        while (queue.length > 0) {
                            const msg = queue.shift()!;
                            yield {
                                event: "mqtt",
                                data: {
                                    topic: msg.topic,
                                    payload: msg.text,
                                    retain: msg.retain,
                                    qos: msg.qos,
                                },
                            };
                        }
                    }
                } finally {
                    closed = true;
                    unsub();
                    signal?.removeEventListener("abort", onAbort);
                }
            }

            return ctx.sse(stream());
        };
    }

    private processBuffer(state: ClientState): void {
        while (state.buffer.length > 0) {
            let decoded: { packet: MqttPacket; bytesRead: number } | null;
            try {
                decoded = decodeMqttPacket(state.buffer);
            } catch {
                state.socket.end();
                return;
            }
            if (!decoded) break;
            state.buffer = state.buffer.subarray(decoded.bytesRead);
            void this.handlePacket(state, decoded.packet);
        }
    }

    private async handlePacket(state: ClientState, packet: MqttPacket): Promise<void> {
        switch (packet.type) {
            case MqttPacketType.CONNECT: {
                if (this.authHandler) {
                    const ok = await this.authHandler({
                        clientId: packet.clientId,
                        username: packet.username,
                        password: packet.password,
                    });
                    if (!ok) {
                        state.socket.write(
                            encodeMqttPacket({
                                type: MqttPacketType.CONNACK,
                                sessionPresent: false,
                                returnCode: 4, // Bad user name or password
                            })
                        );
                        state.gracefulDisconnect = true;
                        state.socket.end();
                        return;
                    }
                }
                state.connected = true;
                state.clientId = packet.clientId || `kilat-${crypto.randomUUID().slice(0, 8)}`;
                state.will = packet.will;
                state.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.CONNACK,
                        sessionPresent: false,
                        returnCode: 0,
                    })
                );
                break;
            }
            case MqttPacketType.PUBLISH: {
                if (packet.qos === 1 && packet.packetId !== undefined) {
                    state.socket.write(
                        encodeMqttPacket({
                            type: MqttPacketType.PUBACK,
                            packetId: packet.packetId,
                        })
                    );
                }
                this.dispatchPublish(
                    packet.topic,
                    packet.payload,
                    packet.retain,
                    packet.qos,
                    packet.dup,
                    state.clientId
                );
                break;
            }
            case MqttPacketType.SUBSCRIBE: {
                const returnCodes: number[] = [];
                for (const sub of packet.subscriptions) {
                    const grantedQos = sub.qos === 2 ? 1 : sub.qos;
                    state.subscriptions.set(sub.topicFilter, grantedQos as 0 | 1);
                    returnCodes.push(grantedQos);
                }
                state.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.SUBACK,
                        packetId: packet.packetId,
                        returnCodes,
                    })
                );
                // Deliver matching retained messages
                for (const [topic, retained] of this.retained.entries()) {
                    for (const sub of packet.subscriptions) {
                        if (matchTopic(sub.topicFilter, topic)) {
                            const qos = Math.min(sub.qos, retained.qos) as 0 | 1;
                            state.socket.write(
                                encodeMqttPacket({
                                    type: MqttPacketType.PUBLISH,
                                    dup: false,
                                    qos,
                                    retain: true,
                                    topic,
                                    packetId: qos > 0 ? this.allocPacketId() : undefined,
                                    payload: retained.payload,
                                })
                            );
                            break;
                        }
                    }
                }
                break;
            }
            case MqttPacketType.UNSUBSCRIBE: {
                for (const filter of packet.topicFilters) {
                    state.subscriptions.delete(filter);
                }
                state.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.UNSUBACK,
                        packetId: packet.packetId,
                    })
                );
                break;
            }
            case MqttPacketType.PINGREQ: {
                state.socket.write(encodeMqttPacket({ type: MqttPacketType.PINGRESP }));
                break;
            }
            case MqttPacketType.DISCONNECT: {
                state.gracefulDisconnect = true;
                state.will = undefined;
                state.socket.end();
                break;
            }
        }
    }

    private handleDisconnect(state: ClientState): void {
        if (!this.clients.has(state)) return;
        this.clients.delete(state);
        if (!state.gracefulDisconnect && state.will) {
            const will = state.will;
            state.will = undefined;
            this.dispatchPublish(will.topic, will.message, will.retain, will.qos, false, state.clientId);
        }
    }

    private dispatchPublish(
        topic: string,
        payload: Uint8Array,
        retain: boolean,
        qos: 0 | 1 | 2,
        dup: boolean,
        clientId?: string
    ): void {
        if (retain) {
            if (payload.length === 0) {
                this.retained.delete(topic);
            } else {
                this.retained.set(topic, { payload: payload.slice(), qos });
            }
        }

        // Notify in-process handlers
        if (this.handlers.length > 0) {
            let cachedText: string | undefined;
            const msg: MqttMessage = {
                topic,
                payload,
                get text() {
                    if (cachedText === undefined) cachedText = textDecoder.decode(payload);
                    return cachedText;
                },
                json<T = unknown>(): T {
                    return JSON.parse(this.text) as T;
                },
                retain,
                qos,
                dup,
                clientId,
            };
            for (const entry of [...this.handlers]) {
                if (matchTopic(entry.filter, topic)) {
                    void entry.handler(msg);
                }
            }
        }

        // Forward to connected TCP subscribers
        for (const client of this.clients) {
            if (!client.connected) continue;
            let matchedQos: 0 | 1 | 2 | null = null;
            for (const [filter, subQos] of client.subscriptions.entries()) {
                if (matchTopic(filter, topic)) {
                    matchedQos = matchedQos === null ? subQos : (Math.max(matchedQos, subQos) as 0 | 1 | 2);
                }
            }
            if (matchedQos !== null) {
                const effectiveQos = Math.min(qos, matchedQos) as 0 | 1;
                client.socket.write(
                    encodeMqttPacket({
                        type: MqttPacketType.PUBLISH,
                        dup: false,
                        qos: effectiveQos,
                        retain: false,
                        topic,
                        packetId: effectiveQos > 0 ? this.allocPacketId() : undefined,
                        payload,
                    })
                );
            }
        }
    }
}

function toPayloadBytes(payload: string | Uint8Array | unknown): Uint8Array {
    if (payload instanceof Uint8Array) return payload;
    if (typeof payload === "string") return textEncoder.encode(payload);
    return textEncoder.encode(JSON.stringify(payload));
}
