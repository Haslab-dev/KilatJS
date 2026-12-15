// Zero-dependency Web Standard JSX runtime for KilatJS (Cloudflare Workers, Bun, Deno, Node)
// Use with tsconfig.json: { "jsx": "react-jsx", "jsxImportSource": "kilatjs/jsx" }

const VOID_TAGS = new Set([
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
]);

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export class HtmlEscapedString {
    constructor(public readonly value: string) {}
    toString(): string {
        return this.value;
    }
}

export function raw(htmlStr: string): HtmlEscapedString {
    return new HtmlEscapedString(htmlStr);
}

export type Child =
    | HtmlEscapedString
    | string
    | number
    | boolean
    | null
    | undefined
    | Child[];

function renderChild(child: Child): string {
    if (child === null || child === undefined || typeof child === "boolean") {
        return "";
    }
    if (child instanceof HtmlEscapedString) {
        return child.value;
    }
    if (Array.isArray(child)) {
        let out = "";
        for (let i = 0; i < child.length; i++) {
            out += renderChild(child[i]);
        }
        return out;
    }
    return escapeHtml(String(child));
}

export function Fragment(props: { children?: Child }): HtmlEscapedString {
    return new HtmlEscapedString(renderChild(props.children));
}

export function jsx(
    tag: string | ((props: any) => HtmlEscapedString | string),
    props: Record<string, any> | null
): HtmlEscapedString {
    const p = props || {};
    if (typeof tag === "function") {
        const res = tag(p);
        return res instanceof HtmlEscapedString ? res : new HtmlEscapedString(escapeHtml(String(res ?? "")));
    }

    let attrs = "";
    let innerHtml: string | null = null;

    for (const [k, v] of Object.entries(p)) {
        if (k === "children" || v === undefined || v === null || v === false) continue;
        if (k === "dangerouslySetInnerHTML" && v && typeof v.__html === "string") {
            innerHtml = v.__html;
            continue;
        }
        const attrName = k === "className" ? "class" : k === "htmlFor" ? "for" : k;
        if (v === true) {
            attrs += ` ${attrName}`;
        } else {
            attrs += ` ${attrName}="${escapeHtml(String(v))}"`;
        }
    }

    if (VOID_TAGS.has(tag)) {
        return new HtmlEscapedString(`<${tag}${attrs} />`);
    }

    const content = innerHtml !== null ? innerHtml : renderChild(p.children);
    return new HtmlEscapedString(`<${tag}${attrs}>${content}</${tag}>`);
}

export const jsxs = jsx;
export const jsxDEV = jsx;

export namespace JSX {
    export type Element = HtmlEscapedString;
    export interface IntrinsicElements {
        [elemName: string]: Record<string, any>;
    }
    export interface ElementChildrenAttribute {
        children: {};
    }
}
