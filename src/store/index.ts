/**
 * Unified Store interface and in-memory TTL Store for KilatJS v0.5.0.
 * Zero external dependencies. Works in Bun, Node, and Edge runtimes.
 */

export interface Store {
    get<T = unknown>(key: string): T | null | Promise<T | null>;
    set<T = unknown>(key: string, value: T, ttlMs?: number): void | Promise<void>;
    delete(key: string): boolean | void | Promise<boolean | void>;
    incr(key: string, ttlMs?: number, delta?: number): number | Promise<number>;
}

export interface MemoryStoreOptions {
    /** Optional automatic expired-entry sweep interval in ms (disabled if omitted or <= 0). */
    cleanupIntervalMs?: number;
}

interface MemoryEntry {
    value: unknown;
    expiresAt?: number;
}

/**
 * In-memory Store implementation with per-key TTL expiration and cleanup.
 */
export class MemoryStore implements Store {
    private entries = new Map<string, MemoryEntry>();
    private timer: ReturnType<typeof setInterval> | null = null;

    constructor(options: MemoryStoreOptions = {}) {
        const interval = options.cleanupIntervalMs ?? 0;
        if (interval > 0) {
            this.timer = setInterval(() => {
                this.cleanup();
            }, interval);
            if (typeof (this.timer as { unref?: () => void }).unref === "function") {
                (this.timer as { unref: () => void }).unref();
            }
        }
    }

    get<T = unknown>(key: string): T | null {
        const entry = this.entries.get(key);
        if (!entry) return null;
        if (entry.expiresAt !== undefined && Date.now() >= entry.expiresAt) {
            this.entries.delete(key);
            return null;
        }
        return entry.value as T;
    }

    set<T = unknown>(key: string, value: T, ttlMs?: number): void {
        if (ttlMs !== undefined && ttlMs <= 0) {
            this.entries.delete(key);
            return;
        }
        this.entries.set(key, {
            value,
            expiresAt: ttlMs !== undefined ? Date.now() + ttlMs : undefined,
        });
    }

    delete(key: string): boolean {
        return this.entries.delete(key);
    }

    incr(key: string, ttlMs?: number, delta = 1): number {
        const now = Date.now();
        const existing = this.entries.get(key);

        if (!existing || (existing.expiresAt !== undefined && now >= existing.expiresAt)) {
            if (ttlMs !== undefined && ttlMs <= 0) {
                this.entries.delete(key);
                return delta;
            }
            this.entries.set(key, {
                value: delta,
                expiresAt: ttlMs !== undefined ? now + ttlMs : undefined,
            });
            return delta;
        }

        const current = typeof existing.value === "number" ? existing.value : Number(existing.value) || 0;
        const next = current + delta;
        existing.value = next;
        if (existing.expiresAt === undefined && ttlMs !== undefined && ttlMs > 0) {
            existing.expiresAt = now + ttlMs;
        }
        return next;
    }

    /**
     * Sweep all expired entries and return the number of removed keys.
     */
    cleanup(now = Date.now()): number {
        let removed = 0;
        for (const [key, entry] of this.entries.entries()) {
            if (entry.expiresAt !== undefined && now >= entry.expiresAt) {
                this.entries.delete(key);
                removed++;
            }
        }
        return removed;
    }

    /**
     * Number of non-expired entries currently in the store.
     */
    get size(): number {
        this.cleanup();
        return this.entries.size;
    }

    clear(): void {
        this.entries.clear();
    }

    destroy(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.entries.clear();
    }
}
