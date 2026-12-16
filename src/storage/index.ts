/**
 * KilatJS Unified Object Storage — LocalStorage (filesystem) and S3Storage
 * with pure Web Crypto AWS SigV4 signing & presigned URLs (S3 / R2 / MinIO).
 * Zero external dependencies.
 */
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";

const encoder = new TextEncoder();

export interface ObjectMetadata {
    key: string;
    size: number;
    contentType?: string;
    etag?: string;
    lastModified?: Date;
}

export interface PutObjectOptions {
    contentType?: string;
    metadata?: Record<string, string>;
}

export interface PresignOptions {
    method?: "GET" | "PUT" | "DELETE" | "HEAD";
    expiresInSeconds?: number;
    contentType?: string;
}

export interface ObjectStorage {
    put(
        key: string,
        data: Uint8Array | ArrayBuffer | string | Blob,
        options?: PutObjectOptions
    ): Promise<ObjectMetadata>;
    get(key: string): Promise<Uint8Array | null>;
    delete(key: string): Promise<boolean>;
    head(key: string): Promise<ObjectMetadata | null>;
    presignUrl(key: string, options?: PresignOptions): Promise<string>;
}

async function toBytes(data: Uint8Array | ArrayBuffer | string | Blob): Promise<Uint8Array> {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof data === "string") return encoder.encode(data);
    return new Uint8Array(await data.arrayBuffer());
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return toHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
    const rawKey = typeof key === "string" ? encoder.encode(key) : key;
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        rawKey as BufferSource,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
    return new Uint8Array(sig);
}

function toHex(bytes: Uint8Array): string {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, "0");
    }
    return out;
}

// ============================================================================
// LocalStorage (Filesystem)
// ============================================================================

export interface LocalStorageOptions {
    rootDir: string;
    baseUrl?: string;
    presignSecret?: string;
}

export class LocalStorage implements ObjectStorage {
    readonly rootDir: string;
    private baseUrl: string;
    private presignSecret: string;

    constructor(options: LocalStorageOptions | string) {
        if (typeof options === "string") {
            this.rootDir = resolve(options);
            this.baseUrl = "http://localhost:3000/storage";
            this.presignSecret = "kilat-local-storage-secret";
        } else {
            this.rootDir = resolve(options.rootDir);
            this.baseUrl = (options.baseUrl ?? "http://localhost:3000/storage").replace(/\/+$/, "");
            this.presignSecret = options.presignSecret ?? "kilat-local-storage-secret";
        }
    }

    private resolveKey(key: string): string {
        const clean = key.replace(/^\/+/, "");
        const full = resolve(this.rootDir, clean);
        if (full !== this.rootDir && !full.startsWith(this.rootDir + sep)) {
            throw new Error(`Invalid storage key (path traversal blocked): ${key}`);
        }
        return full;
    }

    async put(
        key: string,
        data: Uint8Array | ArrayBuffer | string | Blob,
        options: PutObjectOptions = {}
    ): Promise<ObjectMetadata> {
        const filePath = this.resolveKey(key);
        const bytes = await toBytes(data);
        await mkdir(dirname(filePath), { recursive: true });
        await writeFile(filePath, bytes);
        const etag = await sha256Hex(bytes);
        const st = await stat(filePath);
        return {
            key,
            size: bytes.byteLength,
            contentType: options.contentType,
            etag,
            lastModified: st.mtime,
        };
    }

    async get(key: string): Promise<Uint8Array | null> {
        const filePath = this.resolveKey(key);
        try {
            const buf = await readFile(filePath);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        } catch (err: any) {
            if (err?.code === "ENOENT") return null;
            throw err;
        }
    }

    async delete(key: string): Promise<boolean> {
        const filePath = this.resolveKey(key);
        try {
            await unlink(filePath);
            return true;
        } catch (err: any) {
            if (err?.code === "ENOENT") return false;
            throw err;
        }
    }

    async head(key: string): Promise<ObjectMetadata | null> {
        const filePath = this.resolveKey(key);
        try {
            const st = await stat(filePath);
            if (!st.isFile()) return null;
            return {
                key,
                size: st.size,
                lastModified: st.mtime,
            };
        } catch (err: any) {
            if (err?.code === "ENOENT") return null;
            throw err;
        }
    }

    async presignUrl(key: string, options: PresignOptions = {}): Promise<string> {
        this.resolveKey(key);
        const method = options.method ?? "GET";
        const expiresIn = options.expiresInSeconds ?? 900;
        const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
        const encodedKey = key
            .replace(/^\/+/, "")
            .split("/")
            .map((s) => encodeURIComponent(s))
            .join("/");
        const canonical = `${method}:${key}:${expiresAt}`;
        const sig = toHex(await hmacSha256(this.presignSecret, canonical));
        return `${this.baseUrl}/${encodedKey}?method=${method}&expires=${expiresAt}&sig=${sig}`;
    }
}

// ============================================================================
// S3Storage (Pure Web Crypto AWS SigV4 for S3 / R2 / MinIO)
// ============================================================================

export interface S3StorageOptions {
    endpoint: string;
    bucket: string;
    region?: string;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    forcePathStyle?: boolean;
    fetchFn?: typeof fetch;
}

function encodeRfc3986(str: string): string {
    return encodeURIComponent(str).replace(
        /[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
    );
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
    const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
    return {
        amzDate: iso,
        dateStamp: iso.slice(0, 8),
    };
}

export class S3Storage implements ObjectStorage {
    private endpointUrl: URL;
    private bucket: string;
    private region: string;
    private accessKeyId: string;
    private secretAccessKey: string;
    private sessionToken?: string;
    private forcePathStyle: boolean;
    private fetchFn: typeof fetch;

    constructor(options: S3StorageOptions) {
        this.endpointUrl = new URL(options.endpoint);
        this.bucket = options.bucket;
        this.region = options.region ?? "auto";
        this.accessKeyId = options.accessKeyId;
        this.secretAccessKey = options.secretAccessKey;
        this.sessionToken = options.sessionToken;
        this.forcePathStyle = options.forcePathStyle ?? true;
        this.fetchFn = options.fetchFn ?? fetch;
    }

    private buildObjectUrl(key: string): { url: URL; canonicalUri: string; host: string } {
        const cleanKey = key.replace(/^\/+/, "");
        const encodedKey = cleanKey
            .split("/")
            .map((seg) => encodeRfc3986(seg))
            .join("/");
        const basePath = this.endpointUrl.pathname.replace(/\/+$/, "");

        if (this.forcePathStyle) {
            const path = `${basePath}/${encodeRfc3986(this.bucket)}/${encodedKey}`;
            const url = new URL(this.endpointUrl.origin);
            url.pathname = path;
            return { url, canonicalUri: path, host: this.endpointUrl.host };
        }

        const url = new URL(this.endpointUrl.origin);
        url.hostname = `${this.bucket}.${this.endpointUrl.hostname}`;
        const path = `${basePath}/${encodedKey}`;
        url.pathname = path;
        return { url, canonicalUri: path, host: url.host };
    }

    private async deriveSigningKey(dateStamp: string): Promise<Uint8Array> {
        const kDate = await hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
        const kRegion = await hmacSha256(kDate, this.region);
        const kService = await hmacSha256(kRegion, "s3");
        return hmacSha256(kService, "aws4_request");
    }

    private async signRequest(
        method: string,
        key: string,
        bodyBytes: Uint8Array,
        extraHeaders: Record<string, string> = {}
    ): Promise<{ url: string; headers: Record<string, string> }> {
        const { url, canonicalUri, host } = this.buildObjectUrl(key);
        const { amzDate, dateStamp } = formatAmzDate(new Date());
        const payloadHash = await sha256Hex(bodyBytes);

        const headers: Record<string, string> = {
            host,
            "x-amz-content-sha256": payloadHash,
            "x-amz-date": amzDate,
            ...Object.fromEntries(
                Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])
            ),
        };
        if (this.sessionToken) {
            headers["x-amz-security-token"] = this.sessionToken;
        }

        const sortedHeaderKeys = Object.keys(headers).sort();
        const canonicalHeaders = sortedHeaderKeys
            .map((k) => `${k}:${headers[k].trim()}\n`)
            .join("");
        const signedHeaders = sortedHeaderKeys.join(";");

        const canonicalRequest = [
            method,
            canonicalUri,
            "",
            canonicalHeaders,
            signedHeaders,
            payloadHash,
        ].join("\n");

        const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
        const stringToSign = [
            "AWS4-HMAC-SHA256",
            amzDate,
            scope,
            await sha256Hex(canonicalRequest),
        ].join("\n");

        const signingKey = await this.deriveSigningKey(dateStamp);
        const signature = toHex(await hmacSha256(signingKey, stringToSign));

        headers["authorization"] =
            `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

        return { url: url.toString(), headers };
    }

    async put(
        key: string,
        data: Uint8Array | ArrayBuffer | string | Blob,
        options: PutObjectOptions = {}
    ): Promise<ObjectMetadata> {
        const bytes = await toBytes(data);
        const extra: Record<string, string> = {};
        if (options.contentType) {
            extra["content-type"] = options.contentType;
        }
        const { url, headers } = await this.signRequest("PUT", key, bytes, extra);
        const res = await this.fetchFn(url, {
            method: "PUT",
            headers,
            body: bytes as BodyInit,
        });
        if (!res.ok) {
            throw new Error(`S3 PUT failed (${res.status}): ${await res.text()}`);
        }
        return {
            key,
            size: bytes.byteLength,
            contentType: options.contentType,
            etag: res.headers.get("etag")?.replace(/"/g, "") ?? (await sha256Hex(bytes)),
            lastModified: new Date(),
        };
    }

    async get(key: string): Promise<Uint8Array | null> {
        const { url, headers } = await this.signRequest("GET", key, new Uint8Array(0));
        const res = await this.fetchFn(url, { method: "GET", headers });
        if (res.status === 404) return null;
        if (!res.ok) {
            throw new Error(`S3 GET failed (${res.status}): ${await res.text()}`);
        }
        return new Uint8Array(await res.arrayBuffer());
    }

    async delete(key: string): Promise<boolean> {
        const { url, headers } = await this.signRequest("DELETE", key, new Uint8Array(0));
        const res = await this.fetchFn(url, { method: "DELETE", headers });
        if (res.status === 404) return false;
        if (!res.ok) {
            throw new Error(`S3 DELETE failed (${res.status}): ${await res.text()}`);
        }
        return true;
    }

    async head(key: string): Promise<ObjectMetadata | null> {
        const { url, headers } = await this.signRequest("HEAD", key, new Uint8Array(0));
        const res = await this.fetchFn(url, { method: "HEAD", headers });
        if (res.status === 404) return null;
        if (!res.ok) {
            throw new Error(`S3 HEAD failed (${res.status})`);
        }
        const len = Number(res.headers.get("content-length") ?? 0);
        const lm = res.headers.get("last-modified");
        return {
            key,
            size: Number.isFinite(len) ? len : 0,
            contentType: res.headers.get("content-type") ?? undefined,
            etag: res.headers.get("etag")?.replace(/"/g, "") ?? undefined,
            lastModified: lm ? new Date(lm) : undefined,
        };
    }

    async presignUrl(key: string, options: PresignOptions = {}): Promise<string> {
        const method = options.method ?? "GET";
        const expiresIn = Math.max(1, Math.min(604800, options.expiresInSeconds ?? 900));
        const { url, canonicalUri, host } = this.buildObjectUrl(key);
        const { amzDate, dateStamp } = formatAmzDate(new Date());
        const scope = `${dateStamp}/${this.region}/s3/aws4_request`;

        const queryParams: Record<string, string> = {
            "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
            "X-Amz-Credential": `${this.accessKeyId}/${scope}`,
            "X-Amz-Date": amzDate,
            "X-Amz-Expires": String(expiresIn),
            "X-Amz-SignedHeaders": "host",
        };
        if (this.sessionToken) {
            queryParams["X-Amz-Security-Token"] = this.sessionToken;
        }

        const canonicalQuery = Object.keys(queryParams)
            .sort()
            .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(queryParams[k])}`)
            .join("&");

        const canonicalHeaders = `host:${host}\n`;
        const canonicalRequest = [
            method,
            canonicalUri,
            canonicalQuery,
            canonicalHeaders,
            "host",
            "UNSIGNED-PAYLOAD",
        ].join("\n");

        const stringToSign = [
            "AWS4-HMAC-SHA256",
            amzDate,
            scope,
            await sha256Hex(canonicalRequest),
        ].join("\n");

        const signingKey = await this.deriveSigningKey(dateStamp);
        const signature = toHex(await hmacSha256(signingKey, stringToSign));

        url.search = `${canonicalQuery}&X-Amz-Signature=${signature}`;
        return url.toString();
    }
}
