// Pure TypeScript RFC 7252 CoAP Codec & UDP Router (Bun.udpSocket)
// Zero external dependencies.

import type { udp } from "bun";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const enum CoapType {
    CON = 0,
    NON = 1,
    ACK = 2,
    RST = 3,
}

/**
 * CoAP Code represented as `(class << 5) | detail`.
 * E.g. 0.01 = 1, 2.05 = (2 << 5) | 5 = 69, 4.04 = (4 << 5) | 4 = 132.
 */
export const CoapCode = {
    EMPTY: 0,
    GET: 1,
    POST: 2,
    PUT: 3,
    DELETE: 4,
    CREATED: (2 << 5) | 1,       // 2.01 (65)
    DELETED: (2 << 5) | 2,       // 2.02 (66)
    VALID: (2 << 5) | 3,         // 2.03 (67)
    CHANGED: (2 << 5) | 4,       // 2.04 (68)
    CONTENT: (2 << 5) | 5,       // 2.05 (69)
    BAD_REQUEST: (4 << 5) | 0,   // 4.00 (128)
    NOT_FOUND: (4 << 5) | 4,     // 4.04 (132)
    INTERNAL_ERROR: (5 << 5) | 0 // 5.00 (160)
} as const;

export const enum CoapOptionNumber {
    OBSERVE = 6,
    URI_PATH = 11,
    CONTENT_FORMAT = 12,
    URI_QUERY = 15,
}

export const CoapContentFormat = {
    TEXT_PLAIN: 0,
    LINK_FORMAT: 40,
    APPLICATION_JSON: 50,
    APPLICATION_CBOR: 60,
} as const;

export interface CoapOption {
    number: number;
    value: Uint8Array;
}

export interface CoapPacket {
    version?: number;
    type: CoapType;
    code: number;
    messageId: number;
    token?: Uint8Array;
    options?: CoapOption[];
    payload?: Uint8Array;
}

function encodeExtended(val: number): { nibble: number; extra: number[] } {
    if (val < 13) return { nibble: val, extra: [] };
    if (val < 269) return { nibble: 13, extra: [val - 13] };
    const adj = val - 269;
    return { nibble: 14, extra: [(adj >> 8) & 0xff, adj & 0xff] };
}

function decodeExtended(nibble: number, buf: Uint8Array, offset: number): { value: number; nextOffset: number } {
    if (nibble < 13) return { value: nibble, nextOffset: offset };
    if (nibble === 13) {
        if (offset >= buf.length) throw new RangeError("Truncated CoAP extended option");
        return { value: buf[offset]! + 13, nextOffset: offset + 1 };
    }
    if (nibble === 14) {
        if (offset + 1 >= buf.length) throw new RangeError("Truncated CoAP extended option");
        return { value: ((buf[offset]! << 8) | buf[offset + 1]!) + 269, nextOffset: offset + 2 };
    }
    throw new Error("Invalid CoAP option nibble 15");
}

/**
 * Encode a CoAP packet into RFC 7252 wire format.
 */
export function encodeCoapPacket(packet: CoapPacket): Uint8Array {
    const version = packet.version ?? 1;
    const token = packet.token ?? new Uint8Array(0);
    if (token.length > 8) {
        throw new RangeError("CoAP token length cannot exceed 8 bytes");
    }

    const bytes: number[] = [
        ((version & 0x03) << 6) | ((packet.type & 0x03) << 4) | (token.length & 0x0f),
        packet.code & 0xff,
        (packet.messageId >> 8) & 0xff,
        packet.messageId & 0xff,
    ];

    for (let i = 0; i < token.length; i++) {
        bytes.push(token[i]!);
    }

    const sortedOptions = [...(packet.options ?? [])].sort((a, b) => a.number - b.number);
    let prevNumber = 0;
    for (const opt of sortedOptions) {
        const delta = opt.number - prevNumber;
        prevNumber = opt.number;
        const d = encodeExtended(delta);
        const l = encodeExtended(opt.value.length);
        bytes.push(((d.nibble & 0x0f) << 4) | (l.nibble & 0x0f));
        for (const b of d.extra) bytes.push(b);
        for (const b of l.extra) bytes.push(b);
        for (let i = 0; i < opt.value.length; i++) bytes.push(opt.value[i]!);
    }

    if (packet.payload && packet.payload.length > 0) {
        bytes.push(0xff);
        for (let i = 0; i < packet.payload.length; i++) {
            bytes.push(packet.payload[i]!);
        }
    }

    return new Uint8Array(bytes);
}

/**
 * Decode an RFC 7252 CoAP packet from wire bytes.
 */
export function decodeCoapPacket(buf: Uint8Array): CoapPacket {
    if (buf.length < 4) {
        throw new RangeError("CoAP packet must be at least 4 bytes");
    }

    const b0 = buf[0]!;
    const version = (b0 >> 6) & 0x03;
    const type = ((b0 >> 4) & 0x03) as CoapType;
    const tkl = b0 & 0x0f;
    if (tkl > 8) {
        throw new Error("Invalid CoAP token length > 8");
    }

    const code = buf[1]!;
    const messageId = ((buf[2]! << 8) | buf[3]!) >>> 0;

    let offset = 4;
    if (offset + tkl > buf.length) {
        throw new RangeError("Truncated CoAP token");
    }
    const token = buf.slice(offset, offset + tkl);
    offset += tkl;

    const options: CoapOption[] = [];
    let currentNumber = 0;
    let payload: Uint8Array = new Uint8Array(0);

    while (offset < buf.length) {
        const marker = buf[offset]!;
        if (marker === 0xff) {
            offset++;
            payload = buf.slice(offset);
            break;
        }
        offset++;
        const deltaNibble = (marker >> 4) & 0x0f;
        const lenNibble = marker & 0x0f;
        const deltaRes = decodeExtended(deltaNibble, buf, offset);
        offset = deltaRes.nextOffset;
        const lenRes = decodeExtended(lenNibble, buf, offset);
        offset = lenRes.nextOffset;

        currentNumber += deltaRes.value;
        if (offset + lenRes.value > buf.length) {
            throw new RangeError("Truncated CoAP option value");
        }
        const value = buf.slice(offset, offset + lenRes.value);
        offset += lenRes.value;
        options.push({ number: currentNumber, value });
    }

    return {
        version,
        type,
        code,
        messageId,
        token,
        options,
        payload,
    };
}

export function encodeUintOption(value: number): Uint8Array {
    if (value === 0) return new Uint8Array(0);
    const bytes: number[] = [];
    let v = value;
    while (v > 0) {
        bytes.unshift(v & 0xff);
        v >>>= 8;
    }
    return new Uint8Array(bytes);
}

export function decodeUintOption(bytes: Uint8Array): number {
    let val = 0;
    for (let i = 0; i < bytes.length; i++) {
        val = (val << 8) | bytes[i]!;
    }
    return val >>> 0;
}

export function extractCoapUri(packet: CoapPacket): { path: string; query: URLSearchParams } {
    const segments: string[] = [];
    const query = new URLSearchParams();
    for (const opt of packet.options ?? []) {
        if (opt.number === CoapOptionNumber.URI_PATH) {
            segments.push(textDecoder.decode(opt.value));
        } else if (opt.number === CoapOptionNumber.URI_QUERY) {
            const q = textDecoder.decode(opt.value);
            const eq = q.indexOf("=");
            if (eq === -1) {
                query.append(q, "");
            } else {
                query.append(q.slice(0, eq), q.slice(eq + 1));
            }
        }
    }
    return {
        path: "/" + segments.join("/"),
        query,
    };
}

export function buildUriOptions(path: string, query?: Record<string, string>): CoapOption[] {
    const opts: CoapOption[] = [];
    const clean = path.replace(/^\/+|\/+$/g, "");
    if (clean.length > 0) {
        for (const seg of clean.split("/")) {
            opts.push({
                number: CoapOptionNumber.URI_PATH,
                value: textEncoder.encode(seg),
            });
        }
    }
    if (query) {
        for (const [k, v] of Object.entries(query)) {
            opts.push({
                number: CoapOptionNumber.URI_QUERY,
                value: textEncoder.encode(`${k}=${v}`),
            });
        }
    }
    return opts;
}

export interface CoapContext {
    packet: CoapPacket;
    path: string;
    params: Record<string, string>;
    query: URLSearchParams;
    payload: Uint8Array;
    text: string;
    json: <T = unknown>() => T;
    contentFormat?: number;
    observe?: number;
    remoteAddress: string;
    remotePort: number;
}

export interface CoapResponseObject {
    code?: number;
    payload?: string | Uint8Array | unknown;
    contentFormat?: number;
    options?: CoapOption[];
}

export type CoapHandlerResult = CoapResponseObject | string | Uint8Array | Record<string, unknown> | void;
export type CoapHandler = (ctx: CoapContext) => CoapHandlerResult | Promise<CoapHandlerResult>;

interface CoapRoute {
    method: number;
    segments: string[];
    handler: CoapHandler;
}

/**
 * Lightweight RFC 7252 CoAP UDP Router powered by `Bun.udpSocket`.
 */
export class CoapRouter {
    private routes: CoapRoute[] = [];
    private socket: udp.Socket<"buffer"> | null = null;

    private addRoute(method: number, path: string, handler: CoapHandler): this {
        const clean = path.replace(/^\/+|\/+$/g, "");
        const segments = clean.length === 0 ? [] : clean.split("/");
        this.routes.push({ method, segments, handler });
        return this;
    }

    get(path: string, handler: CoapHandler): this {
        return this.addRoute(CoapCode.GET, path, handler);
    }

    post(path: string, handler: CoapHandler): this {
        return this.addRoute(CoapCode.POST, path, handler);
    }

    put(path: string, handler: CoapHandler): this {
        return this.addRoute(CoapCode.PUT, path, handler);
    }

    delete(path: string, handler: CoapHandler): this {
        return this.addRoute(CoapCode.DELETE, path, handler);
    }

    private match(method: number, path: string): { handler: CoapHandler; params: Record<string, string> } | null {
        const clean = path.replace(/^\/+|\/+$/g, "");
        const incoming = clean.length === 0 ? [] : clean.split("/");

        for (const route of this.routes) {
            if (route.method !== method) continue;
            if (route.segments.length !== incoming.length) continue;

            const params: Record<string, string> = {};
            let matched = true;
            for (let i = 0; i < route.segments.length; i++) {
                const pat = route.segments[i]!;
                const seg = incoming[i]!;
                if (pat.startsWith(":")) {
                    params[pat.slice(1)] = decodeURIComponent(seg);
                } else if (pat !== seg) {
                    matched = false;
                    break;
                }
            }
            if (matched) return { handler: route.handler, params };
        }
        return null;
    }

    /**
     * Start listening for CoAP UDP datagrams using `Bun.udpSocket`.
     */
    async listen(
        port = 5683,
        hostname = "0.0.0.0"
    ): Promise<{ port: number; hostname: string; close: () => void }> {
        const router = this;
        this.socket = await Bun.udpSocket({
            hostname,
            port,
            socket: {
                data(socket, buf, remotePort, remoteAddress) {
                    void router.handleDatagram(socket, new Uint8Array(buf), remotePort, remoteAddress);
                },
            },
        });

        return {
            port: this.socket.port,
            hostname: this.socket.hostname,
            close: () => this.close(),
        };
    }

    /**
     * Close the underlying UDP socket.
     */
    close(): void {
        if (this.socket) {
            this.socket.close();
            this.socket = null;
        }
    }

    private async handleDatagram(
        socket: udp.Socket<"buffer">,
        buf: Uint8Array,
        remotePort: number,
        remoteAddress: string
    ): Promise<void> {
        let packet: CoapPacket;
        try {
            packet = decodeCoapPacket(buf);
        } catch {
            return;
        }

        // Only handle request codes (class 0, codes 1..4)
        if (packet.code < 1 || packet.code > 4) {
            return;
        }

        const replyType = packet.type === CoapType.CON ? CoapType.ACK : CoapType.NON;
        const { path, query } = extractCoapUri(packet);
        const matched = this.match(packet.code, path);

        if (!matched) {
            const notFound = encodeCoapPacket({
                type: replyType,
                code: CoapCode.NOT_FOUND,
                messageId: packet.messageId,
                token: packet.token,
            });
            socket.send(notFound, remotePort, remoteAddress);
            return;
        }

        const payload = packet.payload ?? new Uint8Array(0);
        let cachedText: string | undefined;
        let contentFormat: number | undefined;
        let observe: number | undefined;
        for (const opt of packet.options ?? []) {
            if (opt.number === CoapOptionNumber.CONTENT_FORMAT) {
                contentFormat = decodeUintOption(opt.value);
            } else if (opt.number === CoapOptionNumber.OBSERVE) {
                observe = decodeUintOption(opt.value);
            }
        }

        const ctx: CoapContext = {
            packet,
            path,
            params: matched.params,
            query,
            payload,
            get text() {
                if (cachedText === undefined) cachedText = textDecoder.decode(payload);
                return cachedText;
            },
            json<T = unknown>(): T {
                return JSON.parse(this.text) as T;
            },
            contentFormat,
            observe,
            remoteAddress,
            remotePort,
        };

        try {
            const result = await matched.handler(ctx);
            const defaultCode =
                packet.code === CoapCode.GET
                    ? CoapCode.CONTENT
                    : packet.code === CoapCode.POST
                        ? CoapCode.CREATED
                        : packet.code === CoapCode.DELETE
                            ? CoapCode.DELETED
                            : CoapCode.CHANGED;

            let respCode: number = defaultCode;
            let respPayload: Uint8Array | undefined;
            const respOptions: CoapOption[] = [];

            if (result instanceof Uint8Array) {
                respPayload = result;
            } else if (typeof result === "string") {
                respPayload = textEncoder.encode(result);
                respOptions.push({
                    number: CoapOptionNumber.CONTENT_FORMAT,
                    value: encodeUintOption(CoapContentFormat.TEXT_PLAIN),
                });
            } else if (result && typeof result === "object" && isCoapResponseObject(result)) {
                if (result.code !== undefined) respCode = result.code;
                if (result.options) respOptions.push(...result.options);
                if (result.contentFormat !== undefined) {
                    respOptions.push({
                        number: CoapOptionNumber.CONTENT_FORMAT,
                        value: encodeUintOption(result.contentFormat),
                    });
                }
                if (result.payload !== undefined) {
                    if (result.payload instanceof Uint8Array) {
                        respPayload = result.payload;
                    } else if (typeof result.payload === "string") {
                        respPayload = textEncoder.encode(result.payload);
                    } else {
                        respPayload = textEncoder.encode(JSON.stringify(result.payload));
                    }
                }
            } else if (result && typeof result === "object") {
                respPayload = textEncoder.encode(JSON.stringify(result));
                respOptions.push({
                    number: CoapOptionNumber.CONTENT_FORMAT,
                    value: encodeUintOption(CoapContentFormat.APPLICATION_JSON),
                });
            }

            const reply = encodeCoapPacket({
                type: replyType,
                code: respCode,
                messageId: packet.messageId,
                token: packet.token,
                options: respOptions,
                payload: respPayload,
            });
            socket.send(reply, remotePort, remoteAddress);
        } catch {
            const errReply = encodeCoapPacket({
                type: replyType,
                code: CoapCode.INTERNAL_ERROR,
                messageId: packet.messageId,
                token: packet.token,
            });
            socket.send(errReply, remotePort, remoteAddress);
        }
    }
}

function isCoapResponseObject(obj: unknown): obj is CoapResponseObject {
    if (!obj || typeof obj !== "object") return false;
    const rec = obj as Record<string, unknown>;
    return "code" in rec || "payload" in rec || "contentFormat" in rec || "options" in rec;
}
