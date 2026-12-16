/**
 * mTLS Options & HTTP Client-Certificate Verification Middleware for KilatJS v0.5.0.
 * Zero external dependencies.
 */

import type { Middleware } from "../core/types";

export interface MtlsOptions {
    cert: string | Uint8Array;
    key: string | Uint8Array;
    ca?: string | Uint8Array | Array<string | Uint8Array>;
    requestCert?: boolean;
    rejectUnauthorized?: boolean;
}

export interface MtlsCertInfo {
    cn?: string;
    verified: boolean;
    rawVerify?: string;
}

export interface MtlsAuthOptions {
    /** Allowed Common Names (CN). If omitted, any verified cert is allowed. */
    allowedCNs?: string[];
    /** Require verification header/status to be valid (default: true). */
    requireVerified?: boolean;
    /** Header carrying the client certificate CN (default: "x-client-cert-cn"). */
    cnHeader?: string;
    /** Header carrying TLS verification status (default: "x-ssl-client-verify"). */
    verifyHeader?: string;
}

function extractCnFromForwardedCert(headerVal: string): string | undefined {
    const match = headerVal.match(/CN=([^,;/"\s]+)/i);
    return match?.[1];
}

/**
 * HTTP middleware verifying mTLS client certificate CN and verification headers
 * (from reverse proxies such as Envoy/Nginx/Cloudflare mTLS or custom TLS terminators).
 */
export const mtlsAuth = (options: MtlsAuthOptions = {}): Middleware => {
    const requireVerified = options.requireVerified ?? true;
    const cnHeader = options.cnHeader ?? "x-client-cert-cn";
    const verifyHeader = options.verifyHeader ?? "x-ssl-client-verify";
    const allowedSet = options.allowedCNs ? new Set(options.allowedCNs) : null;

    return async (ctx, next) => {
        const headers = ctx.request.headers;
        const rawVerify = headers.get(verifyHeader)?.trim();
        let cn = headers.get(cnHeader)?.trim();

        if (!cn) {
            const xfcc = headers.get("x-forwarded-client-cert") ?? headers.get("x-ssl-client-s-dn");
            if (xfcc) cn = extractCnFromForwardedCert(xfcc);
        }

        const verified =
            rawVerify !== undefined
                ? rawVerify.toUpperCase() === "SUCCESS" || rawVerify.toLowerCase() === "true" || rawVerify === "1"
                : Boolean(cn);

        if (requireVerified && !verified) {
            return Response.json(
                { error: "Client certificate required or unverified" },
                { status: 401 }
            );
        }

        if (allowedSet && (!cn || !allowedSet.has(cn))) {
            return Response.json(
                { error: "Client certificate CN not authorized" },
                { status: 403 }
            );
        }

        const certInfo: MtlsCertInfo = { cn, verified, rawVerify };
        ctx.state.clientCert = certInfo;
        return next();
    };
};
