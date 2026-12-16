// IoT Gateway Utilities: Device Shadow Store & OTA Firmware Update Routes
// Zero external dependencies.

import { resolve, sep } from "path";
import type { KilatJS } from "../core/kilat";
import type { Store } from "../store";
import type { MqttBroker } from "./mqtt";

export interface DeviceShadow {
    deviceId: string;
    reported: Record<string, unknown>;
    desired: Record<string, unknown>;
    delta: Record<string, unknown>;
    version: number;
    updatedAt: number;
}

function deepEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (!deepEqual(a[i], b[i])) return false;
        }
        return true;
    }
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
        if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
        if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
    }
    return true;
}

function computeDelta(
    desired: Record<string, unknown>,
    reported: Record<string, unknown>
): Record<string, unknown> {
    const delta: Record<string, unknown> = {};
    for (const [key, desiredVal] of Object.entries(desired)) {
        const reportedVal = reported[key];
        if (
            desiredVal !== null &&
            typeof desiredVal === "object" &&
            !Array.isArray(desiredVal) &&
            reportedVal !== null &&
            typeof reportedVal === "object" &&
            !Array.isArray(reportedVal)
        ) {
            const nested = computeDelta(
                desiredVal as Record<string, unknown>,
                reportedVal as Record<string, unknown>
            );
            if (Object.keys(nested).length > 0) {
                delta[key] = nested;
            }
        } else if (!deepEqual(desiredVal, reportedVal)) {
            delta[key] = desiredVal;
        }
    }
    return delta;
}

function mergeState(
    target: Record<string, unknown>,
    patch: Record<string, unknown>
): Record<string, unknown> {
    const out: Record<string, unknown> = { ...target };
    for (const [k, v] of Object.entries(patch)) {
        if (v === null) {
            delete out[k];
        } else if (
            typeof v === "object" &&
            !Array.isArray(v) &&
            out[k] !== null &&
            typeof out[k] === "object" &&
            !Array.isArray(out[k])
        ) {
            out[k] = mergeState(out[k] as Record<string, unknown>, v as Record<string, unknown>);
        } else {
            out[k] = v;
        }
    }
    return out;
}

/**
 * In-memory Device Shadow Store with automatic MQTT delta publishing to
 * `$things/${deviceId}/shadow/update/delta`.
 */
export class ShadowStore {
    private shadows = new Map<string, DeviceShadow>();

    constructor(private broker?: MqttBroker, private store?: Store) {}

    private ensureShadow(deviceId: string): DeviceShadow {
        let shadow = this.shadows.get(deviceId);
        if (!shadow && this.store) {
            const fromStore = this.store.get<DeviceShadow>(`shadow:${deviceId}`);
            if (fromStore && !(fromStore instanceof Promise)) {
                shadow = fromStore;
                this.shadows.set(deviceId, shadow);
            }
        }
        if (!shadow) {
            shadow = {
                deviceId,
                reported: {},
                desired: {},
                delta: {},
                version: 0,
                updatedAt: Date.now(),
            };
            this.shadows.set(deviceId, shadow);
        }
        return shadow;
    }

    /**
     * Update the device's reported state and recompute delta.
     */
    updateReported(deviceId: string, state: Record<string, unknown>): DeviceShadow {
        const shadow = this.ensureShadow(deviceId);
        shadow.reported = mergeState(shadow.reported, state);
        shadow.delta = computeDelta(shadow.desired, shadow.reported);
        shadow.version += 1;
        shadow.updatedAt = Date.now();
        const cloned = this.cloneShadow(shadow);
        if (this.store) {
            void this.store.set(`shadow:${deviceId}`, cloned);
        }
        return cloned;
    }

    /**
     * Update the device's desired state, recompute delta, and publish to
     * `$things/${deviceId}/shadow/update/delta` if a delta exists.
     */
    updateDesired(deviceId: string, state: Record<string, unknown>): DeviceShadow {
        const shadow = this.ensureShadow(deviceId);
        shadow.desired = mergeState(shadow.desired, state);
        shadow.delta = computeDelta(shadow.desired, shadow.reported);
        shadow.version += 1;
        shadow.updatedAt = Date.now();

        if (this.broker && Object.keys(shadow.delta).length > 0) {
            this.broker.publish(
                `$things/${deviceId}/shadow/update/delta`,
                {
                    state: shadow.delta,
                    version: shadow.version,
                    timestamp: shadow.updatedAt,
                },
                false
            );
        }

        const cloned = this.cloneShadow(shadow);
        if (this.store) {
            void this.store.set(`shadow:${deviceId}`, cloned);
        }
        return cloned;
    }

    /**
     * Get the current shadow document for a device.
     */
    get(deviceId: string): DeviceShadow | undefined {
        let shadow = this.shadows.get(deviceId);
        if (!shadow && this.store) {
            const fromStore = this.store.get<DeviceShadow>(`shadow:${deviceId}`);
            if (fromStore && !(fromStore instanceof Promise)) {
                shadow = fromStore;
                this.shadows.set(deviceId, shadow);
            }
        }
        return shadow ? this.cloneShadow(shadow) : undefined;
    }

    /**
     * Compute and return the current delta (`desired` - `reported`) for a device.
     */
    delta(deviceId: string): Record<string, unknown> {
        const shadow = this.shadows.get(deviceId);
        if (!shadow) return {};
        return { ...shadow.delta };
    }

    private cloneShadow(shadow: DeviceShadow): DeviceShadow {
        return {
            deviceId: shadow.deviceId,
            reported: { ...shadow.reported },
            desired: { ...shadow.desired },
            delta: { ...shadow.delta },
            version: shadow.version,
            updatedAt: shadow.updatedAt,
        };
    }
}

export interface OTAManifestEntry {
    version: string;
    file: string;
    size?: number;
    sha256?: string;
    [key: string]: unknown;
}

export interface OTARoutesOptions {
    /** Directory containing firmware binaries on disk */
    firmwareDir?: string;
    /** Optional in-memory firmware files (filename -> bytes) */
    files?: Record<string, Uint8Array>;
    /** Static manifest object or async/sync provider */
    manifest:
        | OTAManifestEntry
        | Record<string, unknown>
        | (() => OTAManifestEntry | Record<string, unknown> | Promise<OTAManifestEntry | Record<string, unknown>>);
}

/**
 * Register Over-The-Air (OTA) firmware update routes on a KilatJS app:
 * - `GET ${prefix}/manifest.json`
 * - `GET ${prefix}/firmware/:file` with HTTP `Range` (`206 Partial Content`) support
 */
export function registerOTARoutes(
    app: KilatJS<any>,
    prefix: string,
    options: OTARoutesOptions
): void {
    const cleanPrefix = prefix === "/" ? "" : prefix.replace(/\/+$/, "");
    const resolvedDir = options.firmwareDir ? resolve(options.firmwareDir) : null;

    app.get(`${cleanPrefix}/manifest.json`, async (c) => {
        const data = typeof options.manifest === "function" ? await options.manifest() : options.manifest;
        return c.json(data);
    });

    app.get(`${cleanPrefix}/firmware/:file`, async (c) => {
        const fileName = c.params.file;
        if (!fileName || fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
            return c.json({ error: "Invalid firmware filename" }, 400);
        }

        let totalSize: number;
        let readSlice: (start: number, endInclusive: number) => BodyInit;

        if (options.files && Object.prototype.hasOwnProperty.call(options.files, fileName)) {
            const bytes = options.files[fileName]!;
            totalSize = bytes.byteLength;
            readSlice = (start, endInclusive) => new Uint8Array(bytes.subarray(start, endInclusive + 1));
        } else if (resolvedDir) {
            const fullPath = resolve(resolvedDir, fileName);
            if (!fullPath.startsWith(resolvedDir + sep)) {
                return c.json({ error: "Forbidden" }, 403);
            }
            const file = Bun.file(fullPath);
            if (!(await file.exists())) {
                return c.json({ error: "Firmware not found" }, 404);
            }
            totalSize = file.size;
            readSlice = (start, endInclusive) => file.slice(start, endInclusive + 1);
        } else {
            return c.json({ error: "Firmware not found" }, 404);
        }

        const rangeHeader = c.request.headers.get("range");
        if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
            if (!match) {
                return new Response("Range Not Satisfiable", {
                    status: 416,
                    headers: { "Content-Range": `bytes */${totalSize}` },
                });
            }

            const startStr = match[1]!;
            const endStr = match[2]!;
            let start: number;
            let end: number;

            if (startStr === "" && endStr !== "") {
                // Suffix range: bytes=-N
                const suffix = parseInt(endStr, 10);
                start = Math.max(0, totalSize - suffix);
                end = totalSize - 1;
            } else if (startStr !== "" && endStr === "") {
                start = parseInt(startStr, 10);
                end = totalSize - 1;
            } else if (startStr !== "" && endStr !== "") {
                start = parseInt(startStr, 10);
                end = Math.min(parseInt(endStr, 10), totalSize - 1);
            } else {
                return new Response("Range Not Satisfiable", {
                    status: 416,
                    headers: { "Content-Range": `bytes */${totalSize}` },
                });
            }

            if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
                return new Response("Range Not Satisfiable", {
                    status: 416,
                    headers: { "Content-Range": `bytes */${totalSize}` },
                });
            }

            const chunk = readSlice(start, end);
            const length = end - start + 1;
            return new Response(chunk, {
                status: 206,
                headers: {
                    "Content-Type": "application/octet-stream",
                    "Accept-Ranges": "bytes",
                    "Content-Range": `bytes ${start}-${end}/${totalSize}`,
                    "Content-Length": String(length),
                },
            });
        }

        const full = readSlice(0, Math.max(0, totalSize - 1));
        return new Response(totalSize === 0 ? new Uint8Array(0) : full, {
            status: 200,
            headers: {
                "Content-Type": "application/octet-stream",
                "Accept-Ranges": "bytes",
                "Content-Length": String(totalSize),
            },
        });
    });
}
