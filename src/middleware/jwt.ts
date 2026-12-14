import { Middleware } from "../core/types";

export interface JwtOptions {
    secret: string;
    algorithm?: "HS256" | "HS384" | "HS512";
    algorithms?: string[];
    getToken?: (request: Request) => string | null;
}

const ALG_MAP: Record<string, string> = {
    HS256: "SHA-256",
    HS384: "SHA-384",
    HS512: "SHA-512",
};

const encoder = new TextEncoder();

function base64UrlEncode(data: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < data.length; i++) {
        binary += String.fromCharCode(data[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecodeToBytes(str: string): Uint8Array {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (str.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function base64UrlDecodeJson(str: string): any {
    const bytes = base64UrlDecodeToBytes(str);
    return JSON.parse(new TextDecoder().decode(bytes));
}

async function importHmacKey(secret: string, hash: string): Promise<CryptoKey> {
    return crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash },
        false,
        ["sign", "verify"]
    );
}

/**
 * Sign a JWT token using Web Crypto HMAC (HS256/HS384/HS512)
 */
export async function signJwt(
    payload: Record<string, any>,
    secret: string,
    options: { algorithm?: "HS256" | "HS384" | "HS512"; expiresInSeconds?: number } = {}
): Promise<string> {
    const alg = options.algorithm ?? "HS256";
    const hash = ALG_MAP[alg] ?? "SHA-256";
    const now = Math.floor(Date.now() / 1000);
    const fullPayload = {
        iat: now,
        ...(options.expiresInSeconds ? { exp: now + options.expiresInSeconds } : {}),
        ...payload,
    };

    const headerB64 = base64UrlEncode(encoder.encode(JSON.stringify({ alg, typ: "JWT" })));
    const payloadB64 = base64UrlEncode(encoder.encode(JSON.stringify(fullPayload)));
    const signingInput = `${headerB64}.${payloadB64}`;

    const key = await importHmacKey(secret, hash);
    const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
    return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

/**
 * JWT Middleware for KilatJS with Web Crypto signature & expiration verification
 */
export const jwt = (options: JwtOptions): Middleware => {
    const alg = options.algorithm ?? "HS256";
    const hash = ALG_MAP[alg] ?? "SHA-256";
    const keyPromise = importHmacKey(options.secret, hash);
    const getAuthToken =
        options.getToken ||
        ((req: Request) => {
            const auth = req.headers.get("Authorization");
            if (auth && auth.startsWith("Bearer ")) {
                return auth.slice(7);
            }
            return null;
        });

    return async (ctx, next) => {
        const token = getAuthToken(ctx.request);

        if (!token) {
            return Response.json({ error: "Unauthorized: No token provided" }, { status: 401 });
        }

        try {
            const parts = token.split(".");
            if (parts.length !== 3) throw new Error("Invalid token format");

            const [headerB64, payloadB64, sigB64] = parts;
            const header = base64UrlDecodeJson(headerB64);
            if (header.alg !== alg) {
                throw new Error("Algorithm mismatch");
            }

            const key = await keyPromise;
            const sigBytes = base64UrlDecodeToBytes(sigB64);
            const valid = await crypto.subtle.verify(
                "HMAC",
                key,
                sigBytes as BufferSource,
                encoder.encode(`${headerB64}.${payloadB64}`)
            );
            if (!valid) {
                throw new Error("Invalid signature");
            }

            const payload = base64UrlDecodeJson(payloadB64);
            const now = Math.floor(Date.now() / 1000);
            if (typeof payload.exp === "number" && payload.exp < now) {
                throw new Error("Token expired");
            }
            if (typeof payload.nbf === "number" && payload.nbf > now) {
                throw new Error("Token not yet valid");
            }

            ctx.state.user = payload;
            return await next();
        } catch {
            return Response.json({ error: "Unauthorized: Invalid token" }, { status: 401 });
        }
    };
};
