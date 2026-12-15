// Pure TypeScript / Web Standard RFC 8949 CBOR Encoder & Decoder
// Zero external dependencies. Supports integers (including bigint), float64,
// UTF-8 strings, Uint8Array, booleans, null, undefined, arrays, and plain objects.

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Dynamic growable byte buffer for fast CBOR encoding.
 */
class ByteWriter {
    private buf: Uint8Array;
    private view: DataView;
    private offset = 0;

    constructor(initialCapacity = 256) {
        this.buf = new Uint8Array(initialCapacity);
        this.view = new DataView(this.buf.buffer);
    }

    private ensure(needed: number): void {
        if (this.offset + needed <= this.buf.length) return;
        let nextSize = this.buf.length * 2;
        while (nextSize < this.offset + needed) nextSize *= 2;
        const next = new Uint8Array(nextSize);
        next.set(this.buf.subarray(0, this.offset));
        this.buf = next;
        this.view = new DataView(this.buf.buffer);
    }

    writeU8(v: number): void {
        this.ensure(1);
        this.buf[this.offset++] = v;
    }

    writeU16(v: number): void {
        this.ensure(2);
        this.view.setUint16(this.offset, v, false);
        this.offset += 2;
    }

    writeU32(v: number): void {
        this.ensure(4);
        this.view.setUint32(this.offset, v, false);
        this.offset += 4;
    }

    writeU64(v: bigint): void {
        this.ensure(8);
        this.view.setBigUint64(this.offset, v, false);
        this.offset += 8;
    }

    writeF64(v: number): void {
        this.ensure(8);
        this.view.setFloat64(this.offset, v, false);
        this.offset += 8;
    }

    writeBytes(bytes: Uint8Array): void {
        this.ensure(bytes.length);
        this.buf.set(bytes, this.offset);
        this.offset += bytes.length;
    }

    writeTypeAndLength(majorType: number, length: number | bigint): void {
        const prefix = (majorType & 0x07) << 5;
        if (typeof length === "bigint") {
            if (length < 0n) {
                throw new RangeError("CBOR length/argument cannot be negative");
            }
            if (length <= 0xffffffffn) {
                this.writeTypeAndLength(majorType, Number(length));
                return;
            }
            if (length > 0xffffffffffffffffn) {
                throw new RangeError("CBOR integer exceeds 64-bit unsigned range");
            }
            this.writeU8(prefix | 27);
            this.writeU64(length);
            return;
        }

        if (length < 24) {
            this.writeU8(prefix | length);
        } else if (length <= 0xff) {
            this.writeU8(prefix | 24);
            this.writeU8(length);
        } else if (length <= 0xffff) {
            this.writeU8(prefix | 25);
            this.writeU16(length);
        } else if (length <= 0xffffffff) {
            this.writeU8(prefix | 26);
            this.writeU32(length);
        } else {
            this.writeU8(prefix | 27);
            this.writeU64(BigInt(length));
        }
    }

    finish(): Uint8Array {
        return this.buf.slice(0, this.offset);
    }
}

function encodeItem(writer: ByteWriter, value: unknown): void {
    if (value === null) {
        writer.writeU8(0xf6);
        return;
    }
    if (value === undefined) {
        writer.writeU8(0xf7);
        return;
    }
    if (value === false) {
        writer.writeU8(0xf4);
        return;
    }
    if (value === true) {
        writer.writeU8(0xf5);
        return;
    }

    const t = typeof value;

    if (t === "number") {
        const num = value as number;
        if (Number.isInteger(num) && Number.isSafeInteger(num)) {
            if (num >= 0) {
                writer.writeTypeAndLength(0, num);
            } else {
                writer.writeTypeAndLength(1, -1 - num);
            }
        } else {
            // NaN, Infinity, -Infinity, non-integer floats, or unsafe integer floats -> float64
            writer.writeU8(0xfb);
            writer.writeF64(num);
        }
        return;
    }

    if (t === "bigint") {
        const bi = value as bigint;
        if (bi >= 0n) {
            if (bi <= 0xffffffffffffffffn) {
                writer.writeTypeAndLength(0, bi);
            } else {
                // RFC 8949 Tag 2: positive bignum
                writer.writeTypeAndLength(6, 2);
                const bytes = bigintToBytes(bi);
                writer.writeTypeAndLength(2, bytes.length);
                writer.writeBytes(bytes);
            }
        } else {
            const mag = -1n - bi;
            if (mag <= 0xffffffffffffffffn) {
                writer.writeTypeAndLength(1, mag);
            } else {
                // RFC 8949 Tag 3: negative bignum (-1 - n)
                writer.writeTypeAndLength(6, 3);
                const bytes = bigintToBytes(mag);
                writer.writeTypeAndLength(2, bytes.length);
                writer.writeBytes(bytes);
            }
        }
        return;
    }

    if (t === "string") {
        const bytes = textEncoder.encode(value as string);
        writer.writeTypeAndLength(3, bytes.length);
        writer.writeBytes(bytes);
        return;
    }

    if (value instanceof Uint8Array) {
        writer.writeTypeAndLength(2, value.length);
        writer.writeBytes(value);
        return;
    }

    if (value instanceof ArrayBuffer) {
        const bytes = new Uint8Array(value);
        writer.writeTypeAndLength(2, bytes.length);
        writer.writeBytes(bytes);
        return;
    }

    if (Array.isArray(value)) {
        writer.writeTypeAndLength(4, value.length);
        for (let i = 0; i < value.length; i++) {
            encodeItem(writer, value[i]);
        }
        return;
    }

    if (value instanceof Map) {
        writer.writeTypeAndLength(5, value.size);
        for (const [k, v] of value.entries()) {
            encodeItem(writer, k);
            encodeItem(writer, v);
        }
        return;
    }

    if (value instanceof Date) {
        // RFC 8949 Tag 0: standard date/time string
        writer.writeTypeAndLength(6, 0);
        const bytes = textEncoder.encode(value.toISOString());
        writer.writeTypeAndLength(3, bytes.length);
        writer.writeBytes(bytes);
        return;
    }

    if (t === "object") {
        const obj = value as Record<string, unknown>;
        const entries = Object.entries(obj);
        writer.writeTypeAndLength(5, entries.length);
        for (let i = 0; i < entries.length; i++) {
            const [k, v] = entries[i]!;
            const keyBytes = textEncoder.encode(k);
            writer.writeTypeAndLength(3, keyBytes.length);
            writer.writeBytes(keyBytes);
            encodeItem(writer, v);
        }
        return;
    }

    throw new TypeError(`Unsupported CBOR value type: ${t}`);
}

function bigintToBytes(value: bigint): Uint8Array {
    if (value === 0n) return new Uint8Array([0]);
    const hex = value.toString(16);
    const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
    const out = new Uint8Array(padded.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

function bytesToBigint(bytes: Uint8Array): bigint {
    let result = 0n;
    for (let i = 0; i < bytes.length; i++) {
        result = (result << 8n) | BigInt(bytes[i]!);
    }
    return result;
}

/**
 * Encode a JavaScript value into RFC 8949 CBOR binary format.
 */
export function encodeCBOR(value: unknown): Uint8Array {
    const writer = new ByteWriter();
    encodeItem(writer, value);
    return writer.finish();
}

class CBORDecoder {
    private view: DataView;
    private offset = 0;

    constructor(private data: Uint8Array) {
        this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    }

    private readU8(): number {
        if (this.offset >= this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        return this.data[this.offset++]!;
    }

    private readU16(): number {
        if (this.offset + 2 > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const v = this.view.getUint16(this.offset, false);
        this.offset += 2;
        return v;
    }

    private readU32(): number {
        if (this.offset + 4 > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const v = this.view.getUint32(this.offset, false);
        this.offset += 4;
        return v;
    }

    private readU64(): bigint {
        if (this.offset + 8 > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const v = this.view.getBigUint64(this.offset, false);
        this.offset += 8;
        return v;
    }

    private readBytes(len: number): Uint8Array {
        if (this.offset + len > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const slice = this.data.slice(this.offset, this.offset + len);
        this.offset += len;
        return slice;
    }

    private readArgument(ai: number): number | bigint {
        if (ai < 24) return ai;
        if (ai === 24) return this.readU8();
        if (ai === 25) return this.readU16();
        if (ai === 26) return this.readU32();
        if (ai === 27) return this.readU64();
        throw new Error(`Invalid CBOR additional info: ${ai}`);
    }

    private readLength(ai: number): number {
        const arg = this.readArgument(ai);
        const num = typeof arg === "bigint" ? Number(arg) : arg;
        if (!Number.isSafeInteger(num) || num < 0) {
            throw new RangeError("CBOR length exceeds safe integer range");
        }
        return num;
    }

    private decodeFloat16(): number {
        const half = this.readU16();
        const exp = (half >> 10) & 0x1f;
        const mant = half & 0x3ff;
        let val: number;
        if (exp === 0) {
            val = mant * Math.pow(2, -24);
        } else if (exp !== 31) {
            val = (mant + 1024) * Math.pow(2, exp - 25);
        } else {
            val = mant === 0 ? Infinity : NaN;
        }
        return half & 0x8000 ? -val : val;
    }

    private decodeFloat32(): number {
        if (this.offset + 4 > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const v = this.view.getFloat32(this.offset, false);
        this.offset += 4;
        return v;
    }

    private decodeFloat64(): number {
        if (this.offset + 8 > this.data.length) {
            throw new RangeError("Unexpected end of CBOR input");
        }
        const v = this.view.getFloat64(this.offset, false);
        this.offset += 8;
        return v;
    }

    decode(): unknown {
        const initial = this.readU8();
        const majorType = initial >> 5;
        const ai = initial & 0x1f;

        switch (majorType) {
            case 0: {
                // Unsigned integer
                const arg = this.readArgument(ai);
                if (typeof arg === "bigint") {
                    return arg <= MAX_SAFE_BIGINT ? Number(arg) : arg;
                }
                return arg;
            }
            case 1: {
                // Negative integer: -1 - n
                const arg = this.readArgument(ai);
                if (typeof arg === "bigint") {
                    const val = -1n - arg;
                    return val >= -MAX_SAFE_BIGINT ? Number(val) : val;
                }
                const val = -1 - arg;
                return Number.isSafeInteger(val) ? val : -1n - BigInt(arg);
            }
            case 2: {
                // Byte string
                if (ai === 31) {
                    const chunks: Uint8Array[] = [];
                    let total = 0;
                    while (this.data[this.offset] !== 0xff) {
                        const chunk = this.decode();
                        if (!(chunk instanceof Uint8Array)) {
                            throw new Error("Invalid indefinite-length byte string chunk");
                        }
                        chunks.push(chunk);
                        total += chunk.length;
                    }
                    this.offset++; // consume break (0xff)
                    const out = new Uint8Array(total);
                    let pos = 0;
                    for (const c of chunks) {
                        out.set(c, pos);
                        pos += c.length;
                    }
                    return out;
                }
                const len = this.readLength(ai);
                return this.readBytes(len);
            }
            case 3: {
                // Text string (UTF-8)
                if (ai === 31) {
                    let result = "";
                    while (this.data[this.offset] !== 0xff) {
                        const chunk = this.decode();
                        if (typeof chunk !== "string") {
                            throw new Error("Invalid indefinite-length text string chunk");
                        }
                        result += chunk;
                    }
                    this.offset++;
                    return result;
                }
                const len = this.readLength(ai);
                const bytes = this.readBytes(len);
                return textDecoder.decode(bytes);
            }
            case 4: {
                // Array
                if (ai === 31) {
                    const arr: unknown[] = [];
                    while (this.data[this.offset] !== 0xff) {
                        arr.push(this.decode());
                    }
                    this.offset++;
                    return arr;
                }
                const len = this.readLength(ai);
                const arr: unknown[] = new Array(len);
                for (let i = 0; i < len; i++) {
                    arr[i] = this.decode();
                }
                return arr;
            }
            case 5: {
                // Map -> plain object
                const obj: Record<string, unknown> = {};
                if (ai === 31) {
                    while (this.data[this.offset] !== 0xff) {
                        const key = String(this.decode());
                        obj[key] = this.decode();
                    }
                    this.offset++;
                    return obj;
                }
                const len = this.readLength(ai);
                for (let i = 0; i < len; i++) {
                    const key = String(this.decode());
                    obj[key] = this.decode();
                }
                return obj;
            }
            case 6: {
                // Semantic tag
                const tag = this.readArgument(ai);
                const inner = this.decode();
                if (tag === 2 && inner instanceof Uint8Array) {
                    return bytesToBigint(inner);
                }
                if (tag === 3 && inner instanceof Uint8Array) {
                    return -1n - bytesToBigint(inner);
                }
                return inner;
            }
            case 7: {
                // Simple values & floats
                if (ai === 20) return false;
                if (ai === 21) return true;
                if (ai === 22) return null;
                if (ai === 23) return undefined;
                if (ai === 24) {
                    const simple = this.readU8();
                    return simple;
                }
                if (ai === 25) return this.decodeFloat16();
                if (ai === 26) return this.decodeFloat32();
                if (ai === 27) return this.decodeFloat64();
                if (ai < 20) return ai;
                throw new Error(`Unsupported CBOR simple/float value: ${ai}`);
            }
            default:
                throw new Error(`Invalid CBOR major type: ${majorType}`);
        }
    }
}

/**
 * Decode an RFC 8949 CBOR binary payload into a JavaScript value.
 */
export function decodeCBOR(data: Uint8Array): unknown {
    const decoder = new CBORDecoder(data);
    return decoder.decode();
}
