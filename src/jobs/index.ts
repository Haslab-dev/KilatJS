/**
 * Embedded Background Jobs, Cron Scheduler & Signed Webhook Engine for KilatJS v0.5.0.
 * Zero external npm dependencies. Uses Web Crypto (crypto.subtle) for Bun & Cloudflare Edge compatibility.
 */

import type { Middleware } from "../core/types";

// ============================================================================
// 1. JobQueue with Concurrency, Exponential Backoff Retry & Dead Letter Queue
// ============================================================================

export type JobHandler<T = unknown> = (payload: T, meta: { id: string; attempt: number; name: string }) => void | Promise<void>;

export interface JobQueueOptions {
    concurrency?: number;
    maxRetries?: number;
    backoffMs?: number;
    maxBackoffMs?: number;
}

export interface EnqueueOptions {
    id?: string;
    maxRetries?: number;
    backoffMs?: number;
    delayMs?: number;
}

export interface DeadLetterJob<T = unknown> {
    id: string;
    name: string;
    payload: T;
    attempts: number;
    error: string;
    failedAt: number;
}

interface InternalJob<T = unknown> {
    id: string;
    name: string;
    payload: T;
    attempt: number;
    maxRetries: number;
    backoffMs: number;
    runAt: number;
}

export class JobQueue {
    private readonly concurrency: number;
    private readonly defaultMaxRetries: number;
    private readonly defaultBackoffMs: number;
    private readonly maxBackoffMs: number;

    private handlers = new Map<string, JobHandler<any>>();
    private pending: InternalJob[] = [];
    private delayedTimers = new Set<ReturnType<typeof setTimeout>>();
    private deadLetters: DeadLetterJob[] = [];
    private activeCount = 0;
    private running = false;
    private drainResolvers: Array<() => void> = [];

    constructor(options: JobQueueOptions = {}) {
        this.concurrency = Math.max(1, options.concurrency ?? 4);
        this.defaultMaxRetries = Math.max(0, options.maxRetries ?? 3);
        this.defaultBackoffMs = Math.max(1, options.backoffMs ?? 50);
        this.maxBackoffMs = Math.max(this.defaultBackoffMs, options.maxBackoffMs ?? 30_000);
    }

    get dlq(): readonly DeadLetterJob[] {
        return this.deadLetters;
    }

    register<T = unknown>(name: string, fn: JobHandler<T>): this {
        this.handlers.set(name, fn as JobHandler<any>);
        return this;
    }

    enqueue<T = unknown>(name: string, payload: T, opts: EnqueueOptions = {}): string {
        const id = opts.id ?? crypto.randomUUID();
        const delayMs = opts.delayMs ?? 0;
        const job: InternalJob<T> = {
            id,
            name,
            payload,
            attempt: 0,
            maxRetries: opts.maxRetries ?? this.defaultMaxRetries,
            backoffMs: opts.backoffMs ?? this.defaultBackoffMs,
            runAt: Date.now() + Math.max(0, delayMs),
        };

        if (delayMs > 0) {
            this.scheduleDelayed(job, delayMs);
        } else {
            this.pending.push(job);
            if (this.running) this.pump();
        }
        return id;
    }

    start(): this {
        this.running = true;
        this.pump();
        return this;
    }

    async shutdown(timeoutMs = 5_000): Promise<void> {
        this.running = false;
        for (const timer of this.delayedTimers) {
            clearTimeout(timer);
        }
        this.delayedTimers.clear();

        if (this.activeCount === 0) return;

        await Promise.race([
            new Promise<void>((resolve) => {
                this.drainResolvers.push(resolve);
            }),
            new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
    }

    retryDlq(id: string): boolean {
        const idx = this.deadLetters.findIndex((d) => d.id === id);
        if (idx === -1) return false;
        const [item] = this.deadLetters.splice(idx, 1);
        this.enqueue(item.name, item.payload, { id: item.id });
        return true;
    }

    clearDlq(): void {
        this.deadLetters.length = 0;
    }

    stats(): { pending: number; active: number; dlq: number; running: boolean } {
        return {
            pending: this.pending.length,
            active: this.activeCount,
            dlq: this.deadLetters.length,
            running: this.running,
        };
    }

    private scheduleDelayed(job: InternalJob, delayMs: number): void {
        const timer = setTimeout(() => {
            this.delayedTimers.delete(timer);
            this.pending.push(job);
            if (this.running) this.pump();
        }, delayMs);
        if (typeof (timer as { unref?: () => void }).unref === "function") {
            (timer as { unref: () => void }).unref();
        }
        this.delayedTimers.add(timer);
    }

    private pump(): void {
        while (this.running && this.activeCount < this.concurrency && this.pending.length > 0) {
            const job = this.pending.shift()!;
            this.activeCount++;
            void this.executeJob(job);
        }
    }

    private async executeJob(job: InternalJob): Promise<void> {
        const handler = this.handlers.get(job.name);
        job.attempt++;
        try {
            if (!handler) {
                throw new Error(`No handler registered for job "${job.name}"`);
            }
            await handler(job.payload, { id: job.id, attempt: job.attempt, name: job.name });
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (job.attempt <= job.maxRetries) {
                const delay = Math.min(this.maxBackoffMs, job.backoffMs * Math.pow(2, job.attempt - 1));
                this.scheduleDelayed(job, delay);
            } else {
                this.deadLetters.push({
                    id: job.id,
                    name: job.name,
                    payload: job.payload,
                    attempts: job.attempt,
                    error: message,
                    failedAt: Date.now(),
                });
            }
        } finally {
            this.activeCount--;
            if (this.running) {
                this.pump();
            } else if (this.activeCount === 0 && this.drainResolvers.length > 0) {
                const resolvers = this.drainResolvers.splice(0);
                for (const resolve of resolvers) resolve();
            }
        }
    }
}

// ============================================================================
// 2. CronScheduler (Interval + 5-field Cron Expression)
// ============================================================================

export type CronTaskFn = () => void | Promise<void>;

interface IntervalJob {
    kind: "interval";
    name: string;
    ms: number;
    fn: CronTaskFn;
    timer: ReturnType<typeof setInterval> | null;
}

interface CronExprJob {
    kind: "cron";
    name: string;
    expr: string;
    parsed: ParsedCron;
    fn: CronTaskFn;
    lastRunMinute: number;
}

interface ParsedCron {
    minutes: Set<number>;
    hours: Set<number>;
    dom: Set<number>;
    months: Set<number>;
    dow: Set<number>;
}

function parseCronField(field: string, min: number, max: number): Set<number> {
    const out = new Set<number>();
    const parts = field.split(",");
    for (const part of parts) {
        const trimmed = part.trim();
        if (trimmed === "*") {
            for (let i = min; i <= max; i++) out.add(i);
            continue;
        }
        const stepSplit = trimmed.split("/");
        const rangePart = stepSplit[0];
        const step = stepSplit[1] ? Number(stepSplit[1]) : 1;
        if (!Number.isInteger(step) || step <= 0) {
            throw new Error(`Invalid cron step "${trimmed}"`);
        }

        let start = min;
        let end = max;
        if (rangePart !== "*") {
            if (rangePart.includes("-")) {
                const [a, b] = rangePart.split("-").map(Number);
                if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
                    throw new Error(`Invalid cron range "${trimmed}"`);
                }
                start = a;
                end = b;
            } else {
                const val = Number(rangePart);
                if (!Number.isInteger(val) || val < min || val > max) {
                    throw new Error(`Invalid cron value "${trimmed}"`);
                }
                start = val;
                end = stepSplit[1] ? max : val;
            }
        }
        for (let i = start; i <= end; i += step) {
            out.add(i);
        }
    }
    return out;
}

export function parseCronExpression(expr: string): ParsedCron {
    const fields = expr.trim().split(/\s+/);
    if (fields.length !== 5) {
        throw new Error(`Expected 5-field cron expression, got "${expr}"`);
    }
    return {
        minutes: parseCronField(fields[0], 0, 59),
        hours: parseCronField(fields[1], 0, 23),
        dom: parseCronField(fields[2], 1, 31),
        months: parseCronField(fields[3], 1, 12),
        dow: parseCronField(fields[4], 0, 6),
    };
}

export function matchesCron(expr: string | ParsedCron, date = new Date()): boolean {
    const parsed = typeof expr === "string" ? parseCronExpression(expr) : expr;
    return (
        parsed.minutes.has(date.getMinutes()) &&
        parsed.hours.has(date.getHours()) &&
        parsed.dom.has(date.getDate()) &&
        parsed.months.has(date.getMonth() + 1) &&
        parsed.dow.has(date.getDay())
    );
}

export class CronScheduler {
    private intervalJobs: IntervalJob[] = [];
    private cronJobs: CronExprJob[] = [];
    private cronTicker: ReturnType<typeof setInterval> | null = null;
    private running = false;

    every(ms: number, name: string, fn: CronTaskFn): this {
        const job: IntervalJob = { kind: "interval", name, ms: Math.max(1, ms), fn, timer: null };
        this.intervalJobs.push(job);
        if (this.running) {
            this.startIntervalJob(job);
        }
        return this;
    }

    schedule(expr: string, name: string, fn: CronTaskFn): this {
        const parsed = parseCronExpression(expr);
        this.cronJobs.push({ kind: "cron", name, expr, parsed, fn, lastRunMinute: -1 });
        return this;
    }

    start(): this {
        if (this.running) return this;
        this.running = true;
        for (const job of this.intervalJobs) {
            this.startIntervalJob(job);
        }
        if (this.cronJobs.length > 0 || !this.cronTicker) {
            this.cronTicker = setInterval(() => {
                this.tickCron();
            }, 1_000);
            if (typeof (this.cronTicker as { unref?: () => void }).unref === "function") {
                (this.cronTicker as { unref: () => void }).unref();
            }
        }
        return this;
    }

    stop(): this {
        this.running = false;
        for (const job of this.intervalJobs) {
            if (job.timer !== null) {
                clearInterval(job.timer);
                job.timer = null;
            }
        }
        if (this.cronTicker !== null) {
            clearInterval(this.cronTicker);
            this.cronTicker = null;
        }
        return this;
    }

    /** Trigger matching cron jobs for a given Date (also useful for deterministic testing). */
    tickCron(now = new Date()): number {
        const minuteBucket = Math.floor(now.getTime() / 60_000);
        let triggered = 0;
        for (const job of this.cronJobs) {
            if (job.lastRunMinute === minuteBucket) continue;
            if (matchesCron(job.parsed, now)) {
                job.lastRunMinute = minuteBucket;
                triggered++;
                void Promise.resolve(job.fn()).catch(() => {
                    // Isolate task errors from scheduler loop
                });
            }
        }
        return triggered;
    }

    private startIntervalJob(job: IntervalJob): void {
        if (job.timer !== null) return;
        job.timer = setInterval(() => {
            void Promise.resolve(job.fn()).catch(() => {
                // Isolate task errors from scheduler loop
            });
        }, job.ms);
        if (typeof (job.timer as { unref?: () => void }).unref === "function") {
            (job.timer as { unref: () => void }).unref();
        }
    }
}

// ============================================================================
// 3. Signed Webhook Engine (Pure Web Crypto HMAC-SHA256)
// ============================================================================

const encoder = new TextEncoder();

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
    const bytes = new Uint8Array(sigBuf);
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

function timingSafeEqualStr(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
        diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
}

function serializeWebhookPayload(payload: string | Uint8Array | unknown): string {
    if (typeof payload === "string") return payload;
    if (payload instanceof Uint8Array) return new TextDecoder().decode(payload);
    return JSON.stringify(payload);
}

/**
 * Sign a webhook payload using HMAC-SHA256 (Web Crypto) and return `t=<ts>,v1=<hex>`.
 */
export async function signWebhook(
    secret: string,
    ts: number,
    payload: string | Uint8Array | unknown
): Promise<string> {
    const body = serializeWebhookPayload(payload);
    const hex = await hmacSha256Hex(secret, `${ts}.${body}`);
    return `t=${ts},v1=${hex}`;
}

/**
 * Verify a webhook signature header (`t=<ts>,v1=<hex>`) with anti-replay tolerance in seconds.
 */
export async function verifyWebhook(
    secret: string,
    header: string | null | undefined,
    payload: string | Uint8Array | unknown,
    toleranceSec = 300,
    nowSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
    if (!header || !secret) return false;

    let ts: number | null = null;
    const signatures: string[] = [];

    for (const part of header.split(",")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k === "t") {
            const parsed = Number(v);
            if (Number.isFinite(parsed)) ts = parsed;
        } else if (k === "v1" && v.length > 0) {
            signatures.push(v.toLowerCase());
        }
    }

    if (ts === null || signatures.length === 0) return false;
    if (toleranceSec > 0 && Math.abs(nowSec - ts) > toleranceSec) {
        return false;
    }

    const body = serializeWebhookPayload(payload);
    const expected = await hmacSha256Hex(secret, `${ts}.${body}`);

    for (const sig of signatures) {
        if (timingSafeEqualStr(sig, expected)) return true;
    }
    return false;
}

/**
 * KilatJS middleware verifying incoming HMAC-SHA256 webhook signatures with anti-replay.
 */
export const webhookVerifier = (
    secret: string,
    toleranceSec = 300,
    headerName = "x-webhook-signature"
): Middleware => {
    return async (ctx, next) => {
        const sigHeader = ctx.request.headers.get(headerName);
        if (!sigHeader) {
            return Response.json({ error: "Missing webhook signature" }, { status: 401 });
        }
        const rawBody = await ctx.request.clone().text();
        const valid = await verifyWebhook(secret, sigHeader, rawBody, toleranceSec);
        if (!valid) {
            return Response.json({ error: "Invalid webhook signature" }, { status: 401 });
        }
        ctx.state.rawBody = rawBody;
        return next();
    };
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface DeliverWebhookOptions {
    secret?: string;
    headerName?: string;
    headers?: Record<string, string>;
    maxRetries?: number;
    backoffMs?: number;
    timeoutMs?: number;
    fetchFn?: FetchLike;
}

export interface WebhookDeliveryResult {
    ok: boolean;
    status: number;
    attempts: number;
    response?: Response;
    error?: string;
}

/**
 * Deliver a signed webhook payload with exponential backoff retry on network/5xx/429 failures.
 */
export async function deliverWebhook(
    url: string,
    payload: string | Uint8Array | unknown,
    options: DeliverWebhookOptions = {}
): Promise<WebhookDeliveryResult> {
    const body = serializeWebhookPayload(payload);
    const maxRetries = Math.max(0, options.maxRetries ?? 3);
    const backoffMs = Math.max(1, options.backoffMs ?? 50);
    const headerName = options.headerName ?? "x-webhook-signature";
    const fetchFn = options.fetchFn ?? fetch;

    let attempts = 0;
    let lastStatus = 0;
    let lastError: string | undefined;

    while (attempts <= maxRetries) {
        attempts++;
        const headers = new Headers(options.headers);
        if (!headers.has("content-type")) {
            headers.set("content-type", "application/json");
        }
        if (options.secret) {
            const ts = Math.floor(Date.now() / 1000);
            const sig = await signWebhook(options.secret, ts, body);
            headers.set(headerName, sig);
        }

        try {
            const init: RequestInit = { method: "POST", headers, body };
            if (options.timeoutMs && options.timeoutMs > 0) {
                init.signal = AbortSignal.timeout(options.timeoutMs);
            }
            const res = await fetchFn(url, init);
            lastStatus = res.status;
            if (res.ok) {
                return { ok: true, status: res.status, attempts, response: res };
            }
            // Do not retry non-429 4xx client errors
            if (res.status >= 400 && res.status < 500 && res.status !== 429) {
                return { ok: false, status: res.status, attempts, response: res, error: `HTTP ${res.status}` };
            }
            lastError = `HTTP ${res.status}`;
        } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
        }

        if (attempts <= maxRetries) {
            const delay = backoffMs * Math.pow(2, attempts - 1);
            await new Promise((resolve) => setTimeout(resolve, delay));
        }
    }

    return { ok: false, status: lastStatus, attempts, error: lastError };
}
