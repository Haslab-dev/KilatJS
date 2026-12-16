/**
 * KilatJS Auth & Identity Suite — Pure Web Standard (crypto.subtle) OAuth2 + PKCE,
 * JWKS RS256/ES256 Verifier, RBAC Middleware, and RefreshTokenManager with reuse detection.
 * Zero external dependencies.
 */
import type { Middleware } from "../core/types";
import { MemoryStore, type Store } from "../store";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64UrlEncode(data: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < data.length; i++) {
        binary += String.fromCharCode(data[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (str.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function sha256Hex(input: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
    return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

function randomBase64Url(byteLength = 32): string {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
}

// ============================================================================
// 1. OAuth2 + PKCE
// ============================================================================

export interface PKCEPair {
    codeVerifier: string;
    codeChallenge: string;
    codeChallengeMethod: "S256";
}

/**
 * Generate a cryptographically random PKCE code_verifier and S256 code_challenge.
 */
export async function generatePKCE(byteLength = 32): Promise<PKCEPair> {
    const codeVerifier = randomBase64Url(byteLength);
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(codeVerifier));
    const codeChallenge = base64UrlEncode(new Uint8Array(digest));
    return {
        codeVerifier,
        codeChallenge,
        codeChallengeMethod: "S256",
    };
}

export interface OAuth2Config {
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    scopes?: string[];
}

export interface AuthUrlOptions {
    state?: string;
    scope?: string | string[];
    codeChallenge?: string;
    codeChallengeMethod?: "S256" | "plain";
    redirectUri?: string;
    extraParams?: Record<string, string>;
}

export interface ExchangeCodeOptions {
    code: string;
    codeVerifier?: string;
    redirectUri?: string;
    fetchFn?: typeof fetch;
}

export interface OAuth2TokenResponse {
    access_token: string;
    token_type: string;
    expires_in?: number;
    refresh_token?: string;
    id_token?: string;
    scope?: string;
    [key: string]: unknown;
}

export interface OAuth2PresetOptions {
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    scopes?: string[];
}

export class OAuth2Client {
    readonly config: OAuth2Config;

    constructor(config: OAuth2Config) {
        this.config = config;
    }

    async generatePKCE(byteLength = 32): Promise<PKCEPair> {
        return generatePKCE(byteLength);
    }

    authUrl(options: AuthUrlOptions = {}): string {
        const url = new URL(this.config.authorizationEndpoint);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("client_id", this.config.clientId);
        url.searchParams.set("redirect_uri", options.redirectUri ?? this.config.redirectUri);

        const scopeVal = options.scope
            ? Array.isArray(options.scope)
                ? options.scope.join(" ")
                : options.scope
            : this.config.scopes?.join(" ");
        if (scopeVal) {
            url.searchParams.set("scope", scopeVal);
        }

        if (options.state) {
            url.searchParams.set("state", options.state);
        }
        if (options.codeChallenge) {
            url.searchParams.set("code_challenge", options.codeChallenge);
            url.searchParams.set("code_challenge_method", options.codeChallengeMethod ?? "S256");
        }
        if (options.extraParams) {
            for (const [k, v] of Object.entries(options.extraParams)) {
                url.searchParams.set(k, v);
            }
        }
        return url.toString();
    }

    async exchangeCode(options: ExchangeCodeOptions): Promise<OAuth2TokenResponse> {
        const fetchImpl = options.fetchFn ?? fetch;
        const body = new URLSearchParams({
            grant_type: "authorization_code",
            code: options.code,
            redirect_uri: options.redirectUri ?? this.config.redirectUri,
            client_id: this.config.clientId,
        });
        if (this.config.clientSecret) {
            body.set("client_secret", this.config.clientSecret);
        }
        if (options.codeVerifier) {
            body.set("code_verifier", options.codeVerifier);
        }

        const res = await fetchImpl(this.config.tokenEndpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                Accept: "application/json",
            },
            body: body.toString(),
        });

        if (!res.ok) {
            const text = await res.text();
            throw new Error(`OAuth2 token exchange failed (${res.status}): ${text}`);
        }
        return (await res.json()) as OAuth2TokenResponse;
    }

    static google(opts: OAuth2PresetOptions): OAuth2Client {
        return new OAuth2Client({
            ...opts,
            authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
            tokenEndpoint: "https://oauth2.googleapis.com/token",
            scopes: opts.scopes ?? ["openid", "email", "profile"],
        });
    }

    static github(opts: OAuth2PresetOptions): OAuth2Client {
        return new OAuth2Client({
            ...opts,
            authorizationEndpoint: "https://github.com/login/oauth/authorize",
            tokenEndpoint: "https://github.com/login/oauth/access_token",
            scopes: opts.scopes ?? ["read:user", "user:email"],
        });
    }

    static microsoft(opts: OAuth2PresetOptions & { tenant?: string }): OAuth2Client {
        const tenant = opts.tenant ?? "common";
        return new OAuth2Client({
            ...opts,
            authorizationEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
            tokenEndpoint: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
            scopes: opts.scopes ?? ["openid", "email", "profile"],
        });
    }

    static keycloak(opts: OAuth2PresetOptions & { baseUrl: string; realm: string }): OAuth2Client {
        const base = opts.baseUrl.replace(/\/+$/, "");
        return new OAuth2Client({
            ...opts,
            authorizationEndpoint: `${base}/realms/${opts.realm}/protocol/openid-connect/auth`,
            tokenEndpoint: `${base}/realms/${opts.realm}/protocol/openid-connect/token`,
            scopes: opts.scopes ?? ["openid", "email", "profile"],
        });
    }
}

// ============================================================================
// 2. JWKSVerifier (RS256 & ES256 via crypto.subtle)
// ============================================================================

export interface JWKSVerifierOptions {
    jwksUri: string;
    store?: Store;
    cacheTtlMs?: number;
    issuer?: string;
    audience?: string | string[];
    fetchFn?: typeof fetch;
}

interface JwkKey extends JsonWebKey {
    kid?: string;
    alg?: string;
    use?: string;
}

export class JWKSVerifier {
    private jwksUri: string;
    private store: Store;
    private cacheTtlMs: number;
    private issuer?: string;
    private audience?: string | string[];
    private fetchFn: typeof fetch;
    private cacheKey: string;

    constructor(options: JWKSVerifierOptions) {
        this.jwksUri = options.jwksUri;
        this.store = options.store ?? new MemoryStore();
        this.cacheTtlMs = options.cacheTtlMs ?? 3600_000;
        this.issuer = options.issuer;
        this.audience = options.audience;
        this.fetchFn = options.fetchFn ?? fetch;
        this.cacheKey = `jwks:${this.jwksUri}`;
    }

    private async fetchJwks(forceRefresh = false): Promise<JwkKey[]> {
        if (!forceRefresh) {
            const cached = await this.store.get<JwkKey[]>(this.cacheKey);
            if (Array.isArray(cached) && cached.length > 0) {
                return cached;
            }
        }
        const res = await this.fetchFn(this.jwksUri, {
            headers: { Accept: "application/json" },
        });
        if (!res.ok) {
            throw new Error(`Failed to fetch JWKS (${res.status}) from ${this.jwksUri}`);
        }
        const body = (await res.json()) as { keys?: JwkKey[] };
        const keys = Array.isArray(body.keys) ? body.keys : [];
        await this.store.set(this.cacheKey, keys, this.cacheTtlMs);
        return keys;
    }

    private async importJwk(jwk: JwkKey, alg: string): Promise<CryptoKey> {
        if (alg === "RS256") {
            return crypto.subtle.importKey(
                "jwk",
                jwk,
                { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
                false,
                ["verify"]
            );
        }
        if (alg === "ES256") {
            return crypto.subtle.importKey(
                "jwk",
                jwk,
                { name: "ECDSA", namedCurve: "P-256" },
                false,
                ["verify"]
            );
        }
        throw new Error(`Unsupported JWT algorithm: ${alg}`);
    }

    async verify<TPayload extends Record<string, any> = Record<string, any>>(token: string): Promise<TPayload> {
        const parts = token.split(".");
        if (parts.length !== 3) {
            throw new Error("Invalid JWT format");
        }
        const [headerB64, payloadB64, sigB64] = parts;
        const header = JSON.parse(decoder.decode(base64UrlDecode(headerB64))) as {
            alg?: string;
            kid?: string;
            typ?: string;
        };
        const alg = header.alg;
        if (alg !== "RS256" && alg !== "ES256") {
            throw new Error(`Unsupported JWT algorithm: ${alg ?? "none"}`);
        }

        let keys = await this.fetchJwks(false);
        let match = this.findMatchingKey(keys, header.kid, alg);
        if (!match) {
            keys = await this.fetchJwks(true);
            match = this.findMatchingKey(keys, header.kid, alg);
        }
        if (!match) {
            throw new Error(`No matching JWK found for kid=${header.kid ?? "none"} alg=${alg}`);
        }

        const cryptoKey = await this.importJwk(match, alg);
        const signingInput = encoder.encode(`${headerB64}.${payloadB64}`);
        const signature = base64UrlDecode(sigB64);

        const verifyAlg: AlgorithmIdentifier | EcdsaParams =
            alg === "RS256" ? { name: "RSASSA-PKCS1-v1_5" } : { name: "ECDSA", hash: "SHA-256" };

        const valid = await crypto.subtle.verify(
            verifyAlg,
            cryptoKey,
            signature as BufferSource,
            signingInput as BufferSource
        );
        if (!valid) {
            throw new Error("Invalid JWT signature");
        }

        const payload = JSON.parse(decoder.decode(base64UrlDecode(payloadB64))) as TPayload;
        const now = Math.floor(Date.now() / 1000);

        if (typeof payload.exp === "number" && now >= payload.exp) {
            throw new Error("JWT has expired");
        }
        if (typeof payload.nbf === "number" && now < payload.nbf) {
            throw new Error("JWT is not active yet");
        }
        if (this.issuer && payload.iss !== this.issuer) {
            throw new Error(`Invalid JWT issuer: expected ${this.issuer}`);
        }
        if (this.audience) {
            const expected = Array.isArray(this.audience) ? this.audience : [this.audience];
            const actual = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
            if (!expected.some((a) => actual.includes(a))) {
                throw new Error("Invalid JWT audience");
            }
        }

        return payload;
    }

    private findMatchingKey(keys: JwkKey[], kid: string | undefined, alg: string): JwkKey | undefined {
        if (kid) {
            return keys.find((k) => k.kid === kid && (!k.alg || k.alg === alg));
        }
        return keys.find((k) => (!k.alg || k.alg === alg) && (!k.use || k.use === "sig"));
    }

    middleware(options: { getToken?: (req: Request) => string | null } = {}): Middleware {
        const getToken =
            options.getToken ??
            ((req: Request) => {
                const auth = req.headers.get("Authorization");
                return auth?.startsWith("Bearer ") ? auth.slice(7) : null;
            });

        return async (ctx, next) => {
            const token = getToken(ctx.request);
            if (!token) {
                return Response.json({ error: "Unauthorized: No token provided" }, { status: 401 });
            }
            try {
                const payload = await this.verify(token);
                ctx.state.user = payload;
                return next();
            } catch (err) {
                return Response.json(
                    { error: err instanceof Error ? err.message : "Unauthorized" },
                    { status: 401 }
                );
            }
        };
    }
}

// ============================================================================
// 3. RBAC Middleware (requireRole, requirePermission)
// ============================================================================

function getUserFromContext(ctx: { state?: Record<string, any>; get?: (key: string) => any }): Record<string, any> | null {
    const fromState = ctx.state?.user;
    if (fromState && typeof fromState === "object") return fromState;
    if (typeof ctx.get === "function") {
        const fromGet = ctx.get("user");
        if (fromGet && typeof fromGet === "object") return fromGet;
    }
    return null;
}

/**
 * Require that the authenticated user (`ctx.state.user`) holds at least one of the specified roles.
 */
export function requireRole(...roles: string[]): Middleware {
    return async (ctx, next) => {
        const user = getUserFromContext(ctx as any);
        if (!user) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const userRoles = new Set<string>();
        if (typeof user.role === "string") userRoles.add(user.role);
        if (Array.isArray(user.roles)) {
            for (const r of user.roles) {
                if (typeof r === "string") userRoles.add(r);
            }
        }
        if (Array.isArray(user.realm_access?.roles)) {
            for (const r of user.realm_access.roles) {
                if (typeof r === "string") userRoles.add(r);
            }
        }

        const allowed = roles.length === 0 || roles.some((r) => userRoles.has(r));
        if (!allowed) {
            return Response.json(
                { error: "Forbidden: Insufficient role", requiredRoles: roles },
                { status: 403 }
            );
        }
        return next();
    };
}

/**
 * Require that the authenticated user (`ctx.state.user`) holds all specified permissions.
 */
export function requirePermission(...perms: string[]): Middleware {
    return async (ctx, next) => {
        const user = getUserFromContext(ctx as any);
        if (!user) {
            return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        const userPerms = new Set<string>();
        const permList = user.permissions ?? user.perms;
        if (Array.isArray(permList)) {
            for (const p of permList) {
                if (typeof p === "string") userPerms.add(p);
            }
        }
        if (typeof user.scope === "string") {
            for (const s of user.scope.split(/\s+/)) {
                if (s) userPerms.add(s);
            }
        }

        const allowed = perms.every((p) => userPerms.has(p));
        if (!allowed) {
            return Response.json(
                { error: "Forbidden: Insufficient permissions", requiredPermissions: perms },
                { status: 403 }
            );
        }
        return next();
    };
}

// ============================================================================
// 4. RefreshTokenManager (Rotation + Reuse Detection)
// ============================================================================

export interface RefreshTokenManagerOptions {
    store: Store;
    ttlMs?: number;
    prefix?: string;
}

interface RefreshTokenRecord {
    familyId: string;
    tokenHash: string;
    userId: string;
    used: boolean;
    metadata?: Record<string, any>;
}

interface RefreshFamilyRecord {
    familyId: string;
    userId: string;
    activeTokenHash: string;
    revoked: boolean;
    metadata?: Record<string, any>;
}

export class RefreshTokenManager {
    private store: Store;
    private ttlMs: number;
    private prefix: string;

    constructor(options: RefreshTokenManagerOptions) {
        this.store = options.store;
        this.ttlMs = options.ttlMs ?? 30 * 24 * 60 * 60 * 1000;
        this.prefix = options.prefix ?? "rt:";
    }

    private tokenKey(hash: string): string {
        return `${this.prefix}tok:${hash}`;
    }

    private familyKey(familyId: string): string {
        return `${this.prefix}fam:${familyId}`;
    }

    async issue(
        userId: string,
        metadata?: Record<string, any>
    ): Promise<{ refreshToken: string; familyId: string; expiresAt: number }> {
        const familyId = randomBase64Url(16);
        const refreshToken = `rt_${randomBase64Url(32)}`;
        const tokenHash = await sha256Hex(refreshToken);
        const expiresAt = Date.now() + this.ttlMs;

        const family: RefreshFamilyRecord = {
            familyId,
            userId,
            activeTokenHash: tokenHash,
            revoked: false,
            metadata,
        };
        const record: RefreshTokenRecord = {
            familyId,
            tokenHash,
            userId,
            used: false,
            metadata,
        };

        await this.store.set(this.familyKey(familyId), family, this.ttlMs);
        await this.store.set(this.tokenKey(tokenHash), record, this.ttlMs);

        return { refreshToken, familyId, expiresAt };
    }

    async rotate(refreshToken: string): Promise<{
        refreshToken: string;
        userId: string;
        familyId: string;
        metadata?: Record<string, any>;
    }> {
        const tokenHash = await sha256Hex(refreshToken);
        const record = await this.store.get<RefreshTokenRecord>(this.tokenKey(tokenHash));
        if (!record) {
            throw new Error("Invalid or expired refresh token");
        }

        const family = await this.store.get<RefreshFamilyRecord>(this.familyKey(record.familyId));
        if (!family || family.revoked) {
            throw new Error("Refresh token family has been revoked");
        }

        // Reuse detection: if this token was already used OR is not the active token in the family
        if (record.used || family.activeTokenHash !== tokenHash) {
            family.revoked = true;
            await this.store.set(this.familyKey(family.familyId), family, this.ttlMs);
            throw new Error("Refresh token reuse detected; token family revoked");
        }

        // Mark old token as used
        record.used = true;
        await this.store.set(this.tokenKey(tokenHash), record, this.ttlMs);

        // Issue new token in the same family
        const nextToken = `rt_${randomBase64Url(32)}`;
        const nextHash = await sha256Hex(nextToken);
        family.activeTokenHash = nextHash;

        const nextRecord: RefreshTokenRecord = {
            familyId: family.familyId,
            tokenHash: nextHash,
            userId: record.userId,
            used: false,
            metadata: record.metadata,
        };

        await this.store.set(this.familyKey(family.familyId), family, this.ttlMs);
        await this.store.set(this.tokenKey(nextHash), nextRecord, this.ttlMs);

        return {
            refreshToken: nextToken,
            userId: record.userId,
            familyId: family.familyId,
            metadata: record.metadata,
        };
    }

    async revokeFamily(familyId: string): Promise<void> {
        const family = await this.store.get<RefreshFamilyRecord>(this.familyKey(familyId));
        if (family) {
            family.revoked = true;
            await this.store.set(this.familyKey(familyId), family, this.ttlMs);
        }
    }

    async verify(
        refreshToken: string
    ): Promise<{ userId: string; familyId: string; metadata?: Record<string, any> } | null> {
        const tokenHash = await sha256Hex(refreshToken);
        const record = await this.store.get<RefreshTokenRecord>(this.tokenKey(tokenHash));
        if (!record || record.used) return null;
        const family = await this.store.get<RefreshFamilyRecord>(this.familyKey(record.familyId));
        if (!family || family.revoked || family.activeTokenHash !== tokenHash) return null;
        return {
            userId: record.userId,
            familyId: record.familyId,
            metadata: record.metadata,
        };
    }
}
