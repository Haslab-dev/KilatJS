import { readFileSync, statSync, existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { ViewEngine } from "../core/types";

export type { ViewEngine };

export interface KilatViewOptions {
    /** Re-check file mtime on every render and recompile if changed (dev mode) */
    reload?: boolean;
    /** Default template file extension (default: ".kilat.html", falls back to ".html") */
    extension?: string;
}

export type AstNode =
    | { type: "text"; value: string }
    | { type: "echo"; expr: string; raw: boolean }
    | { type: "if"; branches: Array<{ cond: string | null; body: AstNode[] }> }
    | { type: "for"; itemVar: string; listExpr: string; body: AstNode[]; emptyBody: AstNode[] }
    | { type: "extends"; parent: string }
    | { type: "section"; name: string; body: AstNode[] }
    | { type: "yield"; name: string; defaultVal?: string }
    | { type: "include"; template: string; dataExpr?: string };

interface CachedTemplate {
    ast: AstNode[];
    mtimeMs: number;
    resolvedPath: string;
}

function escapeHtml(val: unknown): string {
    if (val === null || val === undefined) return "";
    const str = String(val);
    let out = "";
    let last = 0;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        let esc: string | null = null;
        if (c === 38) esc = "&amp;";
        else if (c === 60) esc = "&lt;";
        else if (c === 62) esc = "&gt;";
        else if (c === 34) esc = "&quot;";
        else if (c === 39) esc = "&#39;";
        if (esc !== null) {
            if (i > last) out += str.slice(last, i);
            out += esc;
            last = i + 1;
        }
    }
    return last === 0 ? str : out + str.slice(last);
}

// ==================== Expression Parser & Evaluator (CSP/Edge-safe, zero eval) ====================

class ExprParser {
    private pos = 0;
    constructor(
        private src: string,
        private scope: Record<string, any>
    ) {}

    private skipWs(): void {
        while (this.pos < this.src.length && this.src.charCodeAt(this.pos) <= 32) {
            this.pos++;
        }
    }

    parse(): any {
        const val = this.parseNullish();
        this.skipWs();
        return val;
    }

    private parseNullish(): any {
        let left = this.parseOr();
        while (true) {
            this.skipWs();
            if (this.src.startsWith("??", this.pos)) {
                this.pos += 2;
                const right = this.parseOr();
                left = left !== null && left !== undefined ? left : right;
            } else {
                break;
            }
        }
        return left;
    }

    private parseOr(): any {
        let left = this.parseAnd();
        while (true) {
            this.skipWs();
            if (this.src.startsWith("||", this.pos)) {
                this.pos += 2;
                const right = this.parseAnd();
                left = Boolean(left) ? left : right;
            } else {
                break;
            }
        }
        return left;
    }

    private parseAnd(): any {
        let left = this.parseEquality();
        while (true) {
            this.skipWs();
            if (this.src.startsWith("&&", this.pos)) {
                this.pos += 2;
                const right = this.parseEquality();
                left = Boolean(left) ? right : left;
            } else {
                break;
            }
        }
        return left;
    }

    private parseEquality(): any {
        let left = this.parseRelational();
        while (true) {
            this.skipWs();
            if (this.src.startsWith("===", this.pos)) {
                this.pos += 3;
                left = left === this.parseRelational();
            } else if (this.src.startsWith("!==", this.pos)) {
                this.pos += 3;
                left = left !== this.parseRelational();
            } else if (this.src.startsWith("==", this.pos)) {
                this.pos += 2;
                // eslint-disable-next-line eqeqeq
                left = left == this.parseRelational();
            } else if (this.src.startsWith("!=", this.pos)) {
                this.pos += 2;
                // eslint-disable-next-line eqeqeq
                left = left != this.parseRelational();
            } else {
                break;
            }
        }
        return left;
    }

    private parseRelational(): any {
        let left = this.parseUnary();
        while (true) {
            this.skipWs();
            if (this.src.startsWith(">=", this.pos)) {
                this.pos += 2;
                left = left >= this.parseUnary();
            } else if (this.src.startsWith("<=", this.pos)) {
                this.pos += 2;
                left = left <= this.parseUnary();
            } else if (this.src[this.pos] === ">") {
                this.pos += 1;
                left = left > this.parseUnary();
            } else if (this.src[this.pos] === "<") {
                this.pos += 1;
                left = left < this.parseUnary();
            } else {
                break;
            }
        }
        return left;
    }

    private parseUnary(): any {
        this.skipWs();
        if (this.src[this.pos] === "!" && this.src[this.pos + 1] !== "=") {
            this.pos++;
            return !this.parseUnary();
        }
        return this.parsePrimary();
    }

    private parsePrimary(): any {
        this.skipWs();
        if (this.pos >= this.src.length) return undefined;
        const ch = this.src[this.pos];

        // Parenthesized expression
        if (ch === "(") {
            this.pos++;
            const val = this.parseNullish();
            this.skipWs();
            if (this.src[this.pos] === ")") this.pos++;
            return this.parsePostfix(val);
        }

        // String literal
        if (ch === '"' || ch === "'") {
            return this.parsePostfix(this.parseString());
        }

        // Object literal
        if (ch === "{") {
            return this.parseObject();
        }

        // Array literal
        if (ch === "[") {
            return this.parseArray();
        }

        // Number literal
        if ((ch >= "0" && ch <= "9") || (ch === "-" && this.src[this.pos + 1] >= "0" && this.src[this.pos + 1] <= "9")) {
            const start = this.pos;
            if (ch === "-") this.pos++;
            while (this.pos < this.src.length && ((this.src[this.pos] >= "0" && this.src[this.pos] <= "9") || this.src[this.pos] === ".")) {
                this.pos++;
            }
            return Number(this.src.slice(start, this.pos));
        }

        // Identifier / keyword / function call
        const ident = this.parseIdent();
        if (!ident) return undefined;

        let val: any;
        if (ident === "true") val = true;
        else if (ident === "false") val = false;
        else if (ident === "null") val = null;
        else if (ident === "undefined") val = undefined;
        else val = this.scope[ident];

        return this.parsePostfix(val, ident);
    }

    private parsePostfix(val: any, rootName?: string): any {
        while (this.pos < this.src.length) {
            this.skipWs();
            const ch = this.src[this.pos];
            if (ch === ".") {
                this.pos++;
                const prop = this.parseIdent();
                if (!prop) break;
                val = val != null ? val[prop] : undefined;
                rootName = undefined;
            } else if (ch === "[") {
                this.pos++;
                const key = this.parseNullish();
                this.skipWs();
                if (this.src[this.pos] === "]") this.pos++;
                val = val != null ? val[key] : undefined;
                rootName = undefined;
            } else if (ch === "(") {
                this.pos++;
                const args: any[] = [];
                this.skipWs();
                if (this.src[this.pos] !== ")") {
                    while (this.pos < this.src.length) {
                        args.push(this.parseNullish());
                        this.skipWs();
                        if (this.src[this.pos] === ",") {
                            this.pos++;
                        } else {
                            break;
                        }
                    }
                }
                this.skipWs();
                if (this.src[this.pos] === ")") this.pos++;
                if (typeof val === "function") {
                    val = val(...args);
                } else {
                    throw new Error(`Template helper "${rootName ?? "fn"}" is not a function`);
                }
                rootName = undefined;
            } else {
                break;
            }
        }
        return val;
    }

    private parseString(): string {
        const quote = this.src[this.pos++];
        let out = "";
        while (this.pos < this.src.length) {
            const c = this.src[this.pos++];
            if (c === "\\") {
                const next = this.src[this.pos++];
                if (next === "n") out += "\n";
                else if (next === "t") out += "\t";
                else if (next === "r") out += "\r";
                else out += next ?? "";
            } else if (c === quote) {
                return out;
            } else {
                out += c;
            }
        }
        return out;
    }

    private parseObject(): Record<string, any> {
        this.pos++; // skip '{'
        const obj: Record<string, any> = {};
        this.skipWs();
        if (this.src[this.pos] === "}") {
            this.pos++;
            return obj;
        }
        while (this.pos < this.src.length) {
            this.skipWs();
            let key: string;
            if (this.src[this.pos] === '"' || this.src[this.pos] === "'") {
                key = this.parseString();
            } else {
                key = this.parseIdent();
            }
            this.skipWs();
            if (this.src[this.pos] === ":") {
                this.pos++;
                obj[key] = this.parseNullish();
            } else if (key) {
                obj[key] = this.scope[key];
            }
            this.skipWs();
            if (this.src[this.pos] === ",") {
                this.pos++;
                this.skipWs();
                if (this.src[this.pos] === "}") {
                    this.pos++;
                    break;
                }
            } else if (this.src[this.pos] === "}") {
                this.pos++;
                break;
            } else {
                break;
            }
        }
        return obj;
    }

    private parseArray(): any[] {
        this.pos++; // skip '['
        const arr: any[] = [];
        this.skipWs();
        if (this.src[this.pos] === "]") {
            this.pos++;
            return arr;
        }
        while (this.pos < this.src.length) {
            arr.push(this.parseNullish());
            this.skipWs();
            if (this.src[this.pos] === ",") {
                this.pos++;
            } else if (this.src[this.pos] === "]") {
                this.pos++;
                break;
            } else {
                break;
            }
        }
        return arr;
    }

    private parseIdent(): string {
        this.skipWs();
        const start = this.pos;
        while (this.pos < this.src.length) {
            const c = this.src.charCodeAt(this.pos);
            const isAlphaNum =
                (c >= 65 && c <= 90) ||
                (c >= 97 && c <= 122) ||
                (c >= 48 && c <= 57 && this.pos > start) ||
                c === 95 ||
                c === 36;
            if (!isAlphaNum) break;
            this.pos++;
        }
        return this.src.slice(start, this.pos);
    }
}

function evalExpr(expr: string, scope: Record<string, any>): any {
    return new ExprParser(expr, scope).parse();
}

// ==================== Lexer & Parser ====================

type Token =
    | { kind: "text"; value: string }
    | { kind: "echo"; expr: string; raw: boolean }
    | { kind: "directive"; name: string; args?: string };

const DIRECTIVES_WITH_ARGS = new Set([
    "if",
    "elseif",
    "for",
    "extends",
    "section",
    "yield",
    "include",
]);

const DIRECTIVES_NO_ARGS = new Set([
    "else",
    "endif",
    "empty",
    "endfor",
    "endsection",
]);

function readBalancedParens(src: string, openIdx: number): { args: string; endIdx: number } {
    let depth = 0;
    let quote: string | null = null;
    for (let i = openIdx; i < src.length; i++) {
        const c = src[i];
        if (quote) {
            if (c === "\\") {
                i++;
                continue;
            }
            if (c === quote) quote = null;
            continue;
        }
        if (c === '"' || c === "'") {
            quote = c;
            continue;
        }
        if (c === "(") depth++;
        else if (c === ")") {
            depth--;
            if (depth === 0) {
                return { args: src.slice(openIdx + 1, i), endIdx: i + 1 };
            }
        }
    }
    throw new Error("Unclosed parenthesis in template directive");
}

function tokenize(src: string): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    let textStart = 0;

    const flushText = (end: number) => {
        if (end > textStart) {
            tokens.push({ kind: "text", value: src.slice(textStart, end) });
        }
    };

    while (i < src.length) {
        // Comment: {{-- ... --}}
        if (src.startsWith("{{--", i)) {
            flushText(i);
            const end = src.indexOf("--}}", i + 4);
            if (end === -1) {
                throw new Error("Unclosed template comment {{--");
            }
            i = end + 4;
            textStart = i;
            continue;
        }

        // Raw echo: {!! ... !!}
        if (src.startsWith("{!!", i)) {
            flushText(i);
            const end = src.indexOf("!!}", i + 3);
            if (end === -1) {
                throw new Error("Unclosed raw echo tag {!!");
            }
            tokens.push({ kind: "echo", expr: src.slice(i + 3, end).trim(), raw: true });
            i = end + 3;
            textStart = i;
            continue;
        }

        // Escaped echo: {{ ... }}
        if (src.startsWith("{{", i)) {
            flushText(i);
            const end = src.indexOf("}}", i + 2);
            if (end === -1) {
                throw new Error("Unclosed echo tag {{");
            }
            tokens.push({ kind: "echo", expr: src.slice(i + 2, end).trim(), raw: false });
            i = end + 2;
            textStart = i;
            continue;
        }

        // Directive: @name(...) or @name
        if (src[i] === "@") {
            // Check escaped @@
            if (src[i + 1] === "@") {
                flushText(i);
                tokens.push({ kind: "text", value: "@" });
                i += 2;
                textStart = i;
                continue;
            }
            let j = i + 1;
            while (j < src.length && ((src[j] >= "a" && src[j] <= "z") || (src[j] >= "A" && src[j] <= "Z"))) {
                j++;
            }
            const name = src.slice(i + 1, j);
            if (DIRECTIVES_WITH_ARGS.has(name)) {
                let k = j;
                while (k < src.length && (src[k] === " " || src[k] === "\t")) k++;
                if (src[k] === "(") {
                    flushText(i);
                    const { args, endIdx } = readBalancedParens(src, k);
                    tokens.push({ kind: "directive", name, args: args.trim() });
                    i = endIdx;
                    // Consume a single trailing newline for block directives to keep output clean
                    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
                    else if (src[i] === "\n") i += 1;
                    textStart = i;
                    continue;
                }
            } else if (DIRECTIVES_NO_ARGS.has(name)) {
                const nextCh = src[j];
                const isIdentCont =
                    nextCh !== undefined &&
                    ((nextCh >= "a" && nextCh <= "z") ||
                        (nextCh >= "A" && nextCh <= "Z") ||
                        (nextCh >= "0" && nextCh <= "9") ||
                        nextCh === "_");
                if (!isIdentCont) {
                    flushText(i);
                    tokens.push({ kind: "directive", name });
                    i = j;
                    if (src[i] === "\r" && src[i + 1] === "\n") i += 2;
                    else if (src[i] === "\n") i += 1;
                    textStart = i;
                    continue;
                }
            }
        }

        i++;
    }

    flushText(src.length);
    return tokens;
}

function stripQuotes(s: string): string {
    const t = s.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
        return t.slice(1, -1);
    }
    return t;
}

function parseArgsPair(args: string): [string, string?] {
    let quote: string | null = null;
    let depth = 0;
    for (let i = 0; i < args.length; i++) {
        const c = args[i];
        if (quote) {
            if (c === "\\") { i++; continue; }
            if (c === quote) quote = null;
            continue;
        }
        if (c === '"' || c === "'") { quote = c; continue; }
        if (c === "(" || c === "{" || c === "[") depth++;
        else if (c === ")" || c === "}" || c === "]") depth--;
        else if (c === "," && depth === 0) {
            return [stripQuotes(args.slice(0, i)), args.slice(i + 1).trim()];
        }
    }
    return [stripQuotes(args)];
}

type DirectiveToken = Extract<Token, { kind: "directive" }>;

function parseTokens(tokens: Token[], stopAt: Set<string>, state = { pos: 0 }): { nodes: AstNode[]; stopToken?: DirectiveToken } {
    const nodes: AstNode[] = [];

    while (state.pos < tokens.length) {
        const tok = tokens[state.pos];
        if (tok.kind === "text") {
            nodes.push({ type: "text", value: tok.value });
            state.pos++;
            continue;
        }
        if (tok.kind === "echo") {
            nodes.push({ type: "echo", expr: tok.expr, raw: tok.raw });
            state.pos++;
            continue;
        }

        // Directive
        if (stopAt.has(tok.name)) {
            state.pos++;
            return { nodes, stopToken: tok };
        }

        state.pos++;
        switch (tok.name) {
            case "if": {
                const branches: Array<{ cond: string | null; body: AstNode[] }> = [];
                let curCond: string | null = tok.args ?? "";
                while (true) {
                    const res = parseTokens(tokens, new Set(["elseif", "else", "endif"]), state);
                    branches.push({ cond: curCond, body: res.nodes });
                    if (!res.stopToken) {
                        throw new Error("Unclosed @if directive (missing @endif)");
                    }
                    if (res.stopToken.name === "endif") {
                        break;
                    }
                    if (res.stopToken.name === "elseif") {
                        curCond = res.stopToken.args ?? "";
                    } else if (res.stopToken.name === "else") {
                        curCond = null;
                    }
                }
                nodes.push({ type: "if", branches });
                break;
            }
            case "for": {
                const match = /^([a-zA-Z_$][a-zA-Z0-9_$]*)\s+in\s+(.+)$/.exec(tok.args ?? "");
                if (!match) {
                    throw new Error(`Invalid @for syntax: @for(${tok.args ?? ""}). Expected @for(item in items)`);
                }
                const itemVar = match[1];
                const listExpr = match[2].trim();
                const res = parseTokens(tokens, new Set(["empty", "endfor"]), state);
                if (!res.stopToken) {
                    throw new Error(`Unclosed @for(${tok.args}) directive (missing @endfor)`);
                }
                let emptyBody: AstNode[] = [];
                if (res.stopToken.name === "empty") {
                    const emptyRes = parseTokens(tokens, new Set(["endfor"]), state);
                    if (!emptyRes.stopToken) {
                        throw new Error(`Unclosed @for(${tok.args}) @empty block (missing @endfor)`);
                    }
                    emptyBody = emptyRes.nodes;
                }
                nodes.push({ type: "for", itemVar, listExpr, body: res.nodes, emptyBody });
                break;
            }
            case "section": {
                const name = stripQuotes(tok.args ?? "");
                const res = parseTokens(tokens, new Set(["endsection"]), state);
                if (!res.stopToken) {
                    throw new Error(`Unclosed @section("${name}") directive (missing @endsection)`);
                }
                nodes.push({ type: "section", name, body: res.nodes });
                break;
            }
            case "extends": {
                nodes.push({ type: "extends", parent: stripQuotes(tok.args ?? "") });
                break;
            }
            case "yield": {
                const [name, defExpr] = parseArgsPair(tok.args ?? "");
                nodes.push({ type: "yield", name, defaultVal: defExpr ? stripQuotes(defExpr) : undefined });
                break;
            }
            case "include": {
                const [template, dataExpr] = parseArgsPair(tok.args ?? "");
                nodes.push({ type: "include", template, dataExpr });
                break;
            }
            default: {
                throw new Error(`Unexpected @${tok.name} directive`);
            }
        }
    }

    return { nodes };
}

export function compileTemplate(source: string): AstNode[] {
    const tokens = tokenize(source);
    const { nodes } = parseTokens(tokens, new Set());
    return nodes;
}

// ==================== KilatView Engine ====================

export class KilatView implements ViewEngine {
    private dir: string | null;
    private resolvedDir: string | null;
    private reload: boolean;
    private extension: string;
    private memoryMap: Map<string, string> | null = null;
    private cache = new Map<string, CachedTemplate>();

    constructor(dir: string, options: KilatViewOptions = {}) {
        this.dir = dir;
        this.resolvedDir = resolve(dir);
        this.reload = options.reload ?? false;
        this.extension = options.extension ?? ".kilat.html";
    }

    /**
     * Create an in-memory KilatView instance (Edge / Cloudflare Workers / testing friendly).
     */
    static fromMap(templates: Record<string, string>, options: { extension?: string } = {}): KilatView {
        const instance = new KilatView("", { reload: false, extension: options.extension });
        instance.dir = null;
        instance.resolvedDir = null;
        instance.memoryMap = new Map(Object.entries(templates));
        return instance;
    }

    private assertSafeName(name: string): void {
        if (!name || typeof name !== "string") {
            throw new Error("Template name must be a non-empty string");
        }
        if (name.includes("\0") || name.startsWith("/") || name.startsWith("\\") || /^[a-zA-Z]:/.test(name)) {
            throw new Error(`Path traversal detected in template name: "${name}"`);
        }
        const parts = name.split(/[\\/]/);
        for (const p of parts) {
            if (p === "..") {
                throw new Error(`Path traversal detected in template name: "${name}"`);
            }
        }
    }

    private resolveTemplatePath(name: string): string {
        this.assertSafeName(name);
        if (!this.resolvedDir) {
            throw new Error("Filesystem directory not configured");
        }
        const candidates = [
            `${name}${this.extension}`,
            `${name}.html`,
            name,
        ];
        for (const candidate of candidates) {
            const full = resolve(this.resolvedDir, candidate);
            if (!full.startsWith(this.resolvedDir + sep)) {
                throw new Error(`Path traversal detected in template name: "${name}"`);
            }
            if (existsSync(full)) {
                return full;
            }
        }
        throw new Error(`Template "${name}" not found in "${this.dir}"`);
    }

    private getAst(name: string): AstNode[] {
        this.assertSafeName(name);

        if (this.memoryMap !== null) {
            const cached = this.cache.get(name);
            if (cached) return cached.ast;

            const candidates = [name, `${name}${this.extension}`, `${name}.html`];
            let source: string | undefined;
            for (const c of candidates) {
                if (this.memoryMap.has(c)) {
                    source = this.memoryMap.get(c);
                    break;
                }
            }
            if (source === undefined) {
                throw new Error(`Template "${name}" not found`);
            }
            const ast = compileTemplate(source);
            this.cache.set(name, { ast, mtimeMs: 0, resolvedPath: name });
            return ast;
        }

        const cached = this.cache.get(name);
        if (cached && !this.reload) {
            return cached.ast;
        }

        const fullPath = cached ? cached.resolvedPath : this.resolveTemplatePath(name);
        const mtimeMs = statSync(fullPath).mtimeMs;
        if (cached && cached.mtimeMs === mtimeMs) {
            return cached.ast;
        }

        const source = readFileSync(fullPath, "utf8");
        const ast = compileTemplate(source);
        this.cache.set(name, { ast, mtimeMs, resolvedPath: fullPath });
        return ast;
    }

    private buildScope(data: Record<string, any>): Record<string, any> {
        const app = data.__kilatApp;
        const scope: Record<string, any> = {
            csrf_field: (token?: string) => {
                const val = token ?? data._csrf ?? data.csrfToken ?? "";
                return `<input type="hidden" name="_token" value="${escapeHtml(val)}">`;
            },
            method_field: (method: string) => {
                return `<input type="hidden" name="_method" value="${escapeHtml(String(method).toUpperCase())}">`;
            },
            route: (name: string, params?: Record<string, string | number>, query?: Record<string, string | number>) => {
                if (typeof data.route === "function") return data.route(name, params, query);
                if (app && typeof app.url === "function") return app.url(name, params, query);
                throw new Error(`route("${name}") helper requires KilatJS app context`);
            },
            signed_route: (
                name: string,
                params?: Record<string, string | number>,
                opts?: { expiresIn?: number; secret: string; query?: Record<string, string | number> }
            ) => {
                if (typeof data.signed_route === "function") return data.signed_route(name, params, opts);
                if (app && typeof app.signedUrl === "function") {
                    if (!opts?.secret) throw new Error("signed_route() requires { secret } option");
                    return app.signedUrl(name, params, opts);
                }
                throw new Error(`signed_route("${name}") helper requires KilatJS app context`);
            },
            ...data,
        };
        return scope;
    }

    async render(name: string, data: Record<string, any> = {}): Promise<string> {
        return this.renderInternal(name, data, new Map(), new Set());
    }

    private async renderInternal(
        name: string,
        data: Record<string, any>,
        sections: Map<string, string>,
        visited: Set<string>
    ): Promise<string> {
        if (visited.has(name)) {
            const chain = [...visited, name].join(" -> ");
            throw new Error(`Circular @extends detected: ${chain}`);
        }
        visited.add(name);

        const ast = this.getAst(name);
        const scope = this.buildScope(data);

        // Check if template extends a parent layout
        let parentName: string | null = null;
        for (const node of ast) {
            if (node.type === "extends") {
                parentName = node.parent;
                break;
            }
        }

        if (parentName !== null) {
            // Render sections into childSections, then pass to parent
            for (const node of ast) {
                if (node.type === "section") {
                    if (!sections.has(node.name)) {
                        const rendered = await this.renderNodes(node.body, scope, sections, visited);
                        sections.set(node.name, rendered);
                    }
                }
            }
            return this.renderInternal(parentName, data, sections, visited);
        }

        return this.renderNodes(ast, scope, sections, visited);
    }

    private async renderNodes(
        nodes: AstNode[],
        scope: Record<string, any>,
        sections: Map<string, string>,
        visited: Set<string>
    ): Promise<string> {
        const out: string[] = [];

        for (const node of nodes) {
            switch (node.type) {
                case "text":
                    out.push(node.value);
                    break;
                case "echo": {
                    let val = evalExpr(node.expr, scope);
                    if (val !== null && typeof val === "object" && typeof val.then === "function") {
                        val = await val;
                    }
                    out.push(node.raw ? (val ?? "").toString() : escapeHtml(val));
                    break;
                }
                case "if": {
                    for (const branch of node.branches) {
                        if (branch.cond === null || Boolean(evalExpr(branch.cond, scope))) {
                            out.push(await this.renderNodes(branch.body, scope, sections, visited));
                            break;
                        }
                    }
                    break;
                }
                case "for": {
                    const list = evalExpr(node.listExpr, scope);
                    const items = Array.isArray(list)
                        ? list
                        : list && typeof list[Symbol.iterator] === "function"
                            ? Array.from(list)
                            : [];
                    if (items.length === 0) {
                        if (node.emptyBody.length > 0) {
                            out.push(await this.renderNodes(node.emptyBody, scope, sections, visited));
                        }
                    } else {
                        const len = items.length;
                        for (let idx = 0; idx < len; idx++) {
                            const loopScope = {
                                ...scope,
                                [node.itemVar]: items[idx],
                                loop: {
                                    index: idx,
                                    first: idx === 0,
                                    last: idx === len - 1,
                                    count: len,
                                },
                            };
                            out.push(await this.renderNodes(node.body, loopScope, sections, visited));
                        }
                    }
                    break;
                }
                case "yield": {
                    if (sections.has(node.name)) {
                        out.push(sections.get(node.name)!);
                    } else if (node.defaultVal !== undefined) {
                        out.push(node.defaultVal);
                    }
                    break;
                }
                case "section": {
                    if (sections.has(node.name)) {
                        out.push(sections.get(node.name)!);
                    } else {
                        out.push(await this.renderNodes(node.body, scope, sections, visited));
                    }
                    break;
                }
                case "include": {
                    const extra = node.dataExpr ? evalExpr(node.dataExpr, scope) : undefined;
                    const includeData = extra && typeof extra === "object" ? { ...scope, ...extra } : scope;
                    out.push(await this.renderInternal(node.template, includeData, sections, new Set(visited)));
                    break;
                }
                case "extends":
                    break;
            }
        }

        return out.join("");
    }
}

export default KilatView;
