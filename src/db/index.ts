/**
 * KilatDB — Zero-dependency Bun-native SQLite database layer, multi-dialect QueryBuilder,
 * transaction/savepoint manager, SQL Migrator, and persistent SqliteStore.
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../store";
import type { Middleware, RouteContext } from "../core/types";
import { ProblemDetail } from "../helpers";

export type Dialect = "sqlite" | "postgres" | "mysql";

export interface SlowQueryInfo {
    sql: string;
    params: any[];
    durationMs: number;
}

export interface KilatDBOptions {
    dialect?: Dialect;
    slowQueryMs?: number;
    onSlowQuery?: (info: SlowQueryInfo) => void;
    readonly?: boolean;
    create?: boolean;
}

export interface CompiledQuery {
    sql: string;
    params: any[];
}

type QueryMode = "select" | "insert" | "upsert" | "update" | "delete" | "softDelete";

interface JoinClause {
    type: "INNER" | "LEFT" | "RIGHT";
    table: string;
    on: string;
}

interface WhereClause {
    sql: string;
    params: any[];
}

function quoteIdent(ident: string, dialect: Dialect): string {
    const trimmed = ident.trim();
    if (trimmed === "*" || trimmed.includes("(") || trimmed.includes(" ") || trimmed.includes(".")) {
        // Handle table.col or expressions like COUNT(*) AS c
        if (trimmed.includes(".") && !trimmed.includes("(") && !trimmed.includes(" ")) {
            return trimmed
                .split(".")
                .map((part) => (part === "*" ? "*" : quoteSimpleIdent(part, dialect)))
                .join(".");
        }
        return trimmed;
    }
    return quoteSimpleIdent(trimmed, dialect);
}

function quoteSimpleIdent(ident: string, dialect: Dialect): string {
    const clean = ident.replace(/[`"]/g, "");
    return dialect === "mysql" ? `\`${clean}\`` : `"${clean}"`;
}

function replacePlaceholders(sql: string, params: any[], dialect: Dialect, startIndex: number): { sql: string; nextIndex: number } {
    if (dialect !== "postgres") {
        return { sql, nextIndex: startIndex + params.length };
    }
    let idx = startIndex;
    const replaced = sql.replace(/\?/g, () => `$${idx++}`);
    return { sql: replaced, nextIndex: idx };
}

/**
 * Fluent multi-dialect SQL QueryBuilder supporting SQLite, PostgreSQL, and MySQL.
 */
export class QueryBuilder {
    private mode: QueryMode = "select";
    private dialect: Dialect;
    private db?: KilatDB;
    private tableName = "";
    private selectCols: string[] = ["*"];
    private joins: JoinClause[] = [];
    private wheres: WhereClause[] = [];
    private orders: Array<{ col: string; dir: "ASC" | "DESC" }> = [];
    private limitVal?: number;
    private offsetVal?: number;
    private insertRows: Record<string, any>[] = [];
    private updateData: Record<string, any> = {};
    private conflictCols: string[] = [];
    private upsertUpdateCols?: string[];
    private softDeleteCol = "deleted_at";
    private softDeleteVal: any = null;

    constructor(dialect: Dialect = "sqlite", db?: KilatDB) {
        this.dialect = dialect;
        this.db = db;
    }

    select(...cols: string[]): this {
        this.mode = "select";
        if (cols.length > 0) {
            this.selectCols = cols;
        }
        return this;
    }

    from(table: string): this {
        this.tableName = table;
        return this;
    }

    where(condition: string | Record<string, any>, ...params: any[]): this {
        if (typeof condition === "string") {
            this.wheres.push({ sql: condition, params });
        } else {
            const keys = Object.keys(condition);
            for (const key of keys) {
                const val = condition[key];
                const col = quoteIdent(key, this.dialect);
                if (val === null || val === undefined) {
                    this.wheres.push({ sql: `${col} IS NULL`, params: [] });
                } else {
                    this.wheres.push({ sql: `${col} = ?`, params: [val] });
                }
            }
        }
        return this;
    }

    join(table: string, on: string, type: "INNER" | "LEFT" | "RIGHT" = "INNER"): this {
        this.joins.push({ type, table, on });
        return this;
    }

    orderBy(column: string, direction: "ASC" | "DESC" = "ASC"): this {
        this.orders.push({ col: column, dir: direction });
        return this;
    }

    limit(n: number): this {
        this.limitVal = n;
        return this;
    }

    offset(n: number): this {
        this.offsetVal = n;
        return this;
    }

    /**
     * Keyset cursor pagination: filters rows after `value` on `column` and orders by `column`.
     */
    cursorAfter(column: string, value: any, direction: "ASC" | "DESC" = "ASC"): this {
        const op = direction === "ASC" ? ">" : "<";
        const col = quoteIdent(column, this.dialect);
        this.wheres.push({ sql: `${col} ${op} ?`, params: [value] });
        if (!this.orders.some((o) => o.col === column)) {
            this.orders.push({ col: column, dir: direction });
        }
        return this;
    }

    insert(table: string, data: Record<string, any> | Record<string, any>[]): this {
        this.mode = "insert";
        this.tableName = table;
        this.insertRows = Array.isArray(data) ? data : [data];
        return this;
    }

    upsert(
        table: string,
        data: Record<string, any>,
        conflictKeys: string | string[],
        updateCols?: string[]
    ): this {
        this.mode = "upsert";
        this.tableName = table;
        this.insertRows = [data];
        this.conflictCols = Array.isArray(conflictKeys) ? conflictKeys : [conflictKeys];
        this.upsertUpdateCols = updateCols;
        return this;
    }

    update(table: string, data: Record<string, any>): this {
        this.mode = "update";
        this.tableName = table;
        this.updateData = data;
        return this;
    }

    delete(table?: string): this {
        this.mode = "delete";
        if (table) this.tableName = table;
        return this;
    }

    softDelete(table: string, deletedAtCol = "deleted_at", value: any = new Date().toISOString()): this {
        this.mode = "softDelete";
        this.tableName = table;
        this.softDeleteCol = deletedAtCol;
        this.softDeleteVal = value;
        return this;
    }

    private buildWhere(startIndex: number): { clause: string; params: any[]; nextIndex: number } {
        if (this.wheres.length === 0) {
            return { clause: "", params: [], nextIndex: startIndex };
        }
        const parts: string[] = [];
        const params: any[] = [];
        let idx = startIndex;
        for (const w of this.wheres) {
            const res = replacePlaceholders(w.sql, w.params, this.dialect, idx);
            parts.push(`(${res.sql})`);
            params.push(...w.params);
            idx = res.nextIndex;
        }
        return { clause: ` WHERE ${parts.join(" AND ")}`, params, nextIndex: idx };
    }

    toSQL(): CompiledQuery {
        if (!this.tableName) {
            throw new Error("QueryBuilder: table name is required");
        }
        const table = quoteIdent(this.tableName, this.dialect);
        const params: any[] = [];
        let paramIdx = 1;

        const nextPlaceholder = () => (this.dialect === "postgres" ? `$${paramIdx++}` : "?");

        switch (this.mode) {
            case "select": {
                const cols = this.selectCols.map((c) => quoteIdent(c, this.dialect)).join(", ");
                let sql = `SELECT ${cols} FROM ${table}`;
                for (const j of this.joins) {
                    sql += ` ${j.type} JOIN ${quoteIdent(j.table, this.dialect)} ON ${j.on}`;
                }
                const w = this.buildWhere(paramIdx);
                sql += w.clause;
                params.push(...w.params);
                paramIdx = w.nextIndex;
                if (this.orders.length > 0) {
                    const orderStr = this.orders
                        .map((o) => `${quoteIdent(o.col, this.dialect)} ${o.dir}`)
                        .join(", ");
                    sql += ` ORDER BY ${orderStr}`;
                }
                if (this.limitVal !== undefined) {
                    sql += ` LIMIT ${this.limitVal}`;
                }
                if (this.offsetVal !== undefined) {
                    sql += ` OFFSET ${this.offsetVal}`;
                }
                return { sql, params };
            }

            case "insert":
            case "upsert": {
                if (this.insertRows.length === 0) {
                    throw new Error("QueryBuilder: insert requires at least one row");
                }
                const cols = Object.keys(this.insertRows[0]);
                const quotedCols = cols.map((c) => quoteIdent(c, this.dialect)).join(", ");
                const rowPlaceholders: string[] = [];
                for (const row of this.insertRows) {
                    const phs: string[] = [];
                    for (const col of cols) {
                        phs.push(nextPlaceholder());
                        params.push(row[col] ?? null);
                    }
                    rowPlaceholders.push(`(${phs.join(", ")})`);
                }
                let sql = `INSERT INTO ${table} (${quotedCols}) VALUES ${rowPlaceholders.join(", ")}`;

                if (this.mode === "upsert") {
                    const updateTargets =
                        this.upsertUpdateCols ?? cols.filter((c) => !this.conflictCols.includes(c));
                    if (this.dialect === "mysql") {
                        if (updateTargets.length > 0) {
                            const assigns = updateTargets
                                .map((c) => `${quoteIdent(c, this.dialect)} = VALUES(${quoteIdent(c, this.dialect)})`)
                                .join(", ");
                            sql += ` ON DUPLICATE KEY UPDATE ${assigns}`;
                        }
                    } else {
                        const conflict = this.conflictCols.map((c) => quoteIdent(c, this.dialect)).join(", ");
                        if (updateTargets.length > 0) {
                            const assigns = updateTargets
                                .map((c) => `${quoteIdent(c, this.dialect)} = excluded.${quoteIdent(c, this.dialect)}`)
                                .join(", ");
                            sql += ` ON CONFLICT (${conflict}) DO UPDATE SET ${assigns}`;
                        } else {
                            sql += ` ON CONFLICT (${conflict}) DO NOTHING`;
                        }
                    }
                }
                return { sql, params };
            }

            case "update": {
                const keys = Object.keys(this.updateData);
                if (keys.length === 0) {
                    throw new Error("QueryBuilder: update requires at least one column");
                }
                const sets = keys.map((k) => {
                    params.push(this.updateData[k]);
                    return `${quoteIdent(k, this.dialect)} = ${nextPlaceholder()}`;
                });
                const w = this.buildWhere(paramIdx);
                params.push(...w.params);
                return {
                    sql: `UPDATE ${table} SET ${sets.join(", ")}${w.clause}`,
                    params,
                };
            }

            case "softDelete": {
                params.push(this.softDeleteVal);
                const setClause = `${quoteIdent(this.softDeleteCol, this.dialect)} = ${nextPlaceholder()}`;
                const w = this.buildWhere(paramIdx);
                params.push(...w.params);
                return {
                    sql: `UPDATE ${table} SET ${setClause}${w.clause}`,
                    params,
                };
            }

            case "delete": {
                const w = this.buildWhere(paramIdx);
                params.push(...w.params);
                return {
                    sql: `DELETE FROM ${table}${w.clause}`,
                    params,
                };
            }
        }
    }

    private requireDb(): KilatDB {
        if (!this.db) {
            throw new Error("QueryBuilder is not bound to a KilatDB instance. Use db.query() or pass toSql().");
        }
        return this.db;
    }

    all<T = any>(): T[] {
        const { sql, params } = this.toSQL();
        return this.requireDb().all<T>(sql, ...params);
    }

    get<T = any>(): T | null {
        const { sql, params } = this.toSQL();
        return this.requireDb().get<T>(sql, ...params);
    }

    run(): { changes: number; lastInsertRowid: number | bigint } {
        const { sql, params } = this.toSQL();
        return this.requireDb().run(sql, ...params);
    }
}

/**
 * KilatDB — Native bun:sqlite wrapper with slow-query logging, transactions, savepoints, and QueryBuilder.
 */
export class KilatDB {
    readonly raw: Database;
    readonly dialect: Dialect;
    private slowQueryMs: number;
    private onSlowQuery?: (info: SlowQueryInfo) => void;
    private txDepth = 0;

    constructor(pathOrDb: string | Database = ":memory:", options: KilatDBOptions = {}) {
        if (typeof pathOrDb === "string") {
            this.raw = new Database(pathOrDb, {
                readonly: options.readonly ?? false,
                create: options.create ?? true,
            });
        } else {
            this.raw = pathOrDb;
        }
        this.dialect = options.dialect ?? "sqlite";
        this.slowQueryMs = options.slowQueryMs ?? 100;
        this.onSlowQuery = options.onSlowQuery;
    }

    private measure<T>(sql: string, params: any[], fn: () => T): T {
        if (!this.onSlowQuery) {
            return fn();
        }
        const start = performance.now();
        try {
            return fn();
        } finally {
            const durationMs = performance.now() - start;
            if (durationMs >= this.slowQueryMs) {
                this.onSlowQuery({ sql, params, durationMs });
            }
        }
    }

    query(dialect: Dialect = this.dialect): QueryBuilder {
        return new QueryBuilder(dialect, this);
    }

    select(...cols: string[]): QueryBuilder {
        return this.query().select(...cols);
    }

    insert(table: string, data: Record<string, any> | Record<string, any>[]): QueryBuilder {
        return this.query().insert(table, data);
    }

    upsert(
        table: string,
        data: Record<string, any>,
        conflictKeys: string | string[],
        updateCols?: string[]
    ): QueryBuilder {
        return this.query().upsert(table, data, conflictKeys, updateCols);
    }

    update(table: string, data: Record<string, any>): QueryBuilder {
        return this.query().update(table, data);
    }

    delete(table: string): QueryBuilder {
        return this.query().delete(table);
    }

    softDelete(table: string, deletedAtCol = "deleted_at", value?: any): QueryBuilder {
        return this.query().softDelete(table, deletedAtCol, value);
    }

    exec(sql: string, ...params: any[]): void {
        this.measure(sql, params, () => {
            if (params.length > 0) {
                this.raw.prepare(sql).run(...params);
            } else {
                this.raw.exec(sql);
            }
        });
    }

    run(sql: string, ...params: any[]): { changes: number; lastInsertRowid: number | bigint } {
        return this.measure(sql, params, () => {
            const res = this.raw.prepare(sql).run(...params);
            return {
                changes: res.changes,
                lastInsertRowid: res.lastInsertRowid,
            };
        });
    }

    all<T = any>(sql: string, ...params: any[]): T[] {
        return this.measure(sql, params, () => {
            return this.raw.prepare(sql).all(...params) as T[];
        });
    }

    get<T = any>(sql: string, ...params: any[]): T | null {
        return this.measure(sql, params, () => {
            const row = this.raw.prepare(sql).get(...params);
            return (row ?? null) as T | null;
        });
    }

    /**
     * Execute `fn` inside a transaction. Automatically rolls back on throw.
     * Supports nested calls via SQLite SAVEPOINTs.
     */
    tx<T>(fn: (db: KilatDB) => T): T {
        if (this.txDepth > 0) {
            return this.savepoint(`kilat_sp_${this.txDepth}`, fn);
        }
        this.txDepth++;
        this.raw.exec("BEGIN");
        try {
            const result = fn(this);
            this.raw.exec("COMMIT");
            return result;
        } catch (err) {
            try {
                this.raw.exec("ROLLBACK");
            } catch {
                // ignore rollback failure if already rolled back
            }
            throw err;
        } finally {
            this.txDepth--;
        }
    }

    /**
     * Execute `fn` inside a named SQLite SAVEPOINT. Rolls back to the savepoint on throw.
     */
    savepoint<T>(name: string, fn: (db: KilatDB) => T): T {
        const sp = `"${name.replace(/"/g, "")}"`;
        this.raw.exec(`SAVEPOINT ${sp}`);
        try {
            const result = fn(this);
            this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
            return result;
        } catch (err) {
            try {
                this.raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
                this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
            } catch {
                // ignore
            }
            throw err;
        }
    }

    ping(): boolean {
        try {
            const row = this.raw.prepare("SELECT 1 AS ok").get() as { ok: number } | null;
            return row?.ok === 1;
        } catch {
            return false;
        }
    }

    close(): void {
        this.raw.close();
    }
}

export interface Migration {
    name: string;
    up: string;
    down?: string;
}

export type MigrationSource =
    | string
    | Migration[]
    | Record<string, { up: string; down?: string }>;

/**
 * SQL Migrator using `_kilat_migrations` tracking table.
 * Accepts a directory path (`0001_init.up.sql` / `0001_init.down.sql`), an array, or an in-memory map.
 */
export class Migrator {
    private db: KilatDB;
    private migrations: Migration[];

    constructor(db: KilatDB, source: MigrationSource) {
        this.db = db;
        this.migrations = this.loadMigrations(source);
        this.ensureTable();
    }

    private ensureTable(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS _kilat_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                applied_at TEXT NOT NULL
            )
        `);
    }

    private loadMigrations(source: MigrationSource): Migration[] {
        if (Array.isArray(source)) {
            return [...source].sort((a, b) => a.name.localeCompare(b.name));
        }
        if (typeof source === "object") {
            return Object.entries(source)
                .map(([name, sql]) => ({ name, up: sql.up, down: sql.down }))
                .sort((a, b) => a.name.localeCompare(b.name));
        }
        if (!existsSync(source)) {
            return [];
        }
        const files = readdirSync(source).sort();
        const map = new Map<string, Migration>();
        for (const file of files) {
            if (file.endsWith(".up.sql")) {
                const name = file.slice(0, -".up.sql".length);
                const existing = map.get(name) ?? { name, up: "" };
                existing.up = readFileSync(join(source, file), "utf8");
                map.set(name, existing);
            } else if (file.endsWith(".down.sql")) {
                const name = file.slice(0, -".down.sql".length);
                const existing = map.get(name) ?? { name, up: "" };
                existing.down = readFileSync(join(source, file), "utf8");
                map.set(name, existing);
            }
        }
        return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
    }

    private getAppliedNames(): string[] {
        const rows = this.db.all<{ name: string }>(
            "SELECT name FROM _kilat_migrations ORDER BY id ASC"
        );
        return rows.map((r) => r.name);
    }

    status(): { applied: string[]; pending: string[] } {
        const applied = this.getAppliedNames();
        const appliedSet = new Set(applied);
        const pending = this.migrations
            .filter((m) => !appliedSet.has(m.name))
            .map((m) => m.name);
        return { applied, pending };
    }

    async up(steps?: number): Promise<string[]> {
        const appliedSet = new Set(this.getAppliedNames());
        const pending = this.migrations.filter((m) => !appliedSet.has(m.name));
        const toRun = steps !== undefined ? pending.slice(0, steps) : pending;
        const ran: string[] = [];

        for (const mig of toRun) {
            this.db.tx((txDb) => {
                txDb.exec(mig.up);
                txDb.run(
                    "INSERT INTO _kilat_migrations (name, applied_at) VALUES (?, ?)",
                    mig.name,
                    new Date().toISOString()
                );
            });
            ran.push(mig.name);
        }
        return ran;
    }

    async down(steps = 1): Promise<string[]> {
        const applied = this.getAppliedNames();
        const toRevert = applied.slice(-steps).reverse();
        const migMap = new Map(this.migrations.map((m) => [m.name, m]));
        const reverted: string[] = [];

        for (const name of toRevert) {
            const mig = migMap.get(name);
            if (!mig?.down) {
                throw new Error(`Migration "${name}" has no down SQL`);
            }
            this.db.tx((txDb) => {
                txDb.exec(mig.down!);
                txDb.run("DELETE FROM _kilat_migrations WHERE name = ?", name);
            });
            reverted.push(name);
        }
        return reverted;
    }
}

export interface SqliteStoreOptions {
    tableName?: string;
    cleanupIntervalMs?: number;
}

/**
 * Persistent SQLite-backed Store implementing `kilatjs/store` `Store` interface with TTL & atomic incr.
 */
export class SqliteStore implements Store {
    private db: KilatDB;
    private ownsDb: boolean;
    private table: string;
    private timer: ReturnType<typeof setInterval> | null = null;

    constructor(dbOrPath: KilatDB | string = ":memory:", options: SqliteStoreOptions = {}) {
        if (typeof dbOrPath === "string") {
            this.db = new KilatDB(dbOrPath);
            this.ownsDb = true;
        } else {
            this.db = dbOrPath;
            this.ownsDb = false;
        }
        this.table = quoteSimpleIdent(options.tableName ?? "_kilat_store", "sqlite");
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS ${this.table} (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                expires_at INTEGER
            )
        `);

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
        const row = this.db.get<{ value: string; expires_at: number | null }>(
            `SELECT value, expires_at FROM ${this.table} WHERE key = ?`,
            key
        );
        if (!row) return null;
        if (row.expires_at !== null && Date.now() >= row.expires_at) {
            this.db.run(`DELETE FROM ${this.table} WHERE key = ?`, key);
            return null;
        }
        return JSON.parse(row.value) as T;
    }

    set<T = unknown>(key: string, value: T, ttlMs?: number): void {
        if (ttlMs !== undefined && ttlMs <= 0) {
            this.db.run(`DELETE FROM ${this.table} WHERE key = ?`, key);
            return;
        }
        const expiresAt = ttlMs !== undefined ? Date.now() + ttlMs : null;
        this.db.run(
            `INSERT OR REPLACE INTO ${this.table} (key, value, expires_at) VALUES (?, ?, ?)`,
            key,
            JSON.stringify(value),
            expiresAt
        );
    }

    delete(key: string): boolean {
        const res = this.db.run(`DELETE FROM ${this.table} WHERE key = ?`, key);
        return res.changes > 0;
    }

    incr(key: string, ttlMs?: number, delta = 1): number {
        return this.db.tx((txDb) => {
            const now = Date.now();
            const row = txDb.get<{ value: string; expires_at: number | null }>(
                `SELECT value, expires_at FROM ${this.table} WHERE key = ?`,
                key
            );
            if (!row || (row.expires_at !== null && now >= row.expires_at)) {
                if (ttlMs !== undefined && ttlMs <= 0) {
                    txDb.run(`DELETE FROM ${this.table} WHERE key = ?`, key);
                    return delta;
                }
                const expiresAt = ttlMs !== undefined && ttlMs > 0 ? now + ttlMs : null;
                txDb.run(
                    `INSERT OR REPLACE INTO ${this.table} (key, value, expires_at) VALUES (?, ?, ?)`,
                    key,
                    JSON.stringify(delta),
                    expiresAt
                );
                return delta;
            }
            const parsed = JSON.parse(row.value);
            const current = typeof parsed === "number" ? parsed : Number(parsed) || 0;
            const next = current + delta;
            const expiresAt =
                row.expires_at === null && ttlMs !== undefined && ttlMs > 0
                    ? now + ttlMs
                    : row.expires_at;
            txDb.run(
                `UPDATE ${this.table} SET value = ?, expires_at = ? WHERE key = ?`,
                JSON.stringify(next),
                expiresAt,
                key
            );
            return next;
        });
    }

    cleanup(now = Date.now()): number {
        const res = this.db.run(
            `DELETE FROM ${this.table} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
            now
        );
        return res.changes;
    }

    clear(): void {
        this.db.exec(`DELETE FROM ${this.table}`);
    }

    destroy(): void {
        if (this.timer !== null) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.ownsDb) {
            this.db.close();
        }
    }
}

/**
 * Laravel-style Route Model Binding middleware.
 * Queries `table` by `paramName` (matching `column`, default `"id"`), attaches the row to
 * `ctx.state[paramName]` (accessible via `c.get(paramName)` / `c.var[paramName]`), or returns
 * an RFC 7807 404 ProblemDetail response when not found.
 */
export function bindModel(
    db: KilatDB,
    table: string,
    paramName: string,
    column: string = "id"
): Middleware {
    return async (ctx: RouteContext, next: () => Promise<Response>) => {
        const val = ctx.params?.[paramName];
        if (val === undefined) {
            return new ProblemDetail({
                status: 404,
                title: "Not Found",
                detail: `Missing route parameter "${paramName}" for ${table}`,
            }).getResponse();
        }
        const row = db.select().from(table).where({ [column]: val }).get();
        if (!row) {
            return new ProblemDetail({
                status: 404,
                title: "Not Found",
                detail: `${table} with ${column}=${val} not found`,
            }).getResponse();
        }
        ctx.state[paramName] = row;
        return next();
    };
}
