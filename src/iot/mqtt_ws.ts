/**
 * Pure TypeScript RFC 6455 WebSocket Handshake (Web Crypto SHA-1) & Binary Frame Codec
 * for MQTT-over-WebSockets in KilatJS v0.5.0. Zero external dependencies.
 */

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const textEncoder = new TextEncoder();

export enum WsOpcode {
    CONTINUATION = 0x0,
    TEXT = 0x1,
    BINARY = 0x2,
    CLOSE = 0x8,
    PING = 0x9,
    PONG = 0xa,
}

export interface WsFrame {
    fin: boolean;
    opcode: number;
    masked: boolean;
    payload: Uint8Array;
}

/**
 * Compute RFC 6455 `Sec-WebSocket-Accept` header value using Web Crypto SHA-1.
 */
export async function computeWebSocketAccept(secWebSocketKey: string): Promise<string> {
    const input = textEncoder.encode(`${secWebSocketKey.trim()}${WS_GUID}`);
    const digest = await crypto.subtle.digest("SHA-1", input);
    const bytes = new Uint8Array(digest);
    let bin = "";
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin);
}

/**
 * Build raw HTTP/1.1 101 Switching Protocols response bytes for raw TCP/TLS WebSocket upgrades.
 */
export function encodeWsUpgradeResponse(acceptKey: string, protocol = "mqtt"): Uint8Array {
    const lines = [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${acceptKey}`,
    ];
    if (protocol) {
        lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
    }
    lines.push("", "");
    return textEncoder.encode(lines.join("\r\n"));
}

/**
 * Encode a WebSocket frame according to RFC 6455.
 */
export function encodeWsFrame(
    payload: Uint8Array,
    opcode: number = WsOpcode.BINARY,
    mask = false,
    fin = true
): Uint8Array {
    const len = payload.length;
    let headerLen = 2;
    if (len >= 126 && len <= 0xffff) headerLen += 2;
    else if (len > 0xffff) headerLen += 8;
    if (mask) headerLen += 4;

    const out = new Uint8Array(headerLen + len);
    out[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

    let offset = 2;
    const maskBit = mask ? 0x80 : 0x00;

    if (len < 126) {
        out[1] = maskBit | len;
    } else if (len <= 0xffff) {
        out[1] = maskBit | 126;
        out[2] = (len >>> 8) & 0xff;
        out[3] = len & 0xff;
        offset = 4;
    } else {
        out[1] = maskBit | 127;
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        view.setBigUint64(2, BigInt(len), false);
        offset = 10;
    }

    if (mask) {
        const maskKey = crypto.getRandomValues(new Uint8Array(4));
        out.set(maskKey, offset);
        offset += 4;
        for (let i = 0; i < len; i++) {
            out[offset + i] = payload[i] ^ maskKey[i & 3];
        }
    } else {
        out.set(payload, offset);
    }

    return out;
}

/**
 * Decode a single RFC 6455 WebSocket frame from a buffer.
 * Returns `null` if more bytes are needed.
 */
export function decodeWsFrame(buffer: Uint8Array): { frame: WsFrame; bytesRead: number } | null {
    if (buffer.length < 2) return null;

    const b0 = buffer[0];
    const b1 = buffer[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let offset = 2;

    if (payloadLen === 126) {
        if (buffer.length < offset + 2) return null;
        payloadLen = (buffer[offset] << 8) | buffer[offset + 1];
        offset += 2;
    } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return null;
        const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 8);
        payloadLen = Number(view.getBigUint64(0, false));
        offset += 8;
    }

    let maskKey: Uint8Array | null = null;
    if (masked) {
        if (buffer.length < offset + 4) return null;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
    }

    if (buffer.length < offset + payloadLen) return null;

    const rawPayload = buffer.subarray(offset, offset + payloadLen);
    const payload = new Uint8Array(payloadLen);
    if (maskKey) {
        for (let i = 0; i < payloadLen; i++) {
            payload[i] = rawPayload[i] ^ maskKey[i & 3];
        }
    } else {
        payload.set(rawPayload);
    }

    return {
        frame: { fin, opcode, masked, payload },
        bytesRead: offset + payloadLen,
    };
}
