import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { brotliDecompressSync } from "node:zlib";
import { KilatJS, compress } from "./core";
import { buildCompileArgs, compileAOT, resolveCompileEntry } from "./server/aot";

describe("Bun 1.5 Upgrade & AOT Compilation", () => {
    test("runtime is Bun >= 1.5.0", () => {
        const [major, minor] = Bun.version.split(".").map(Number);
        expect(major > 1 || (major === 1 && minor >= 5)).toBe(true);
    });

    test("buildCompileArgs constructs valid bun compile flags", () => {
        const args = buildCompileArgs("./server.ts", {
            outDir: "./dist",
            outfile: "./dist/my-app",
            trim: true,
            noCompileRuntime: true,
            allowCodeFromDisk: true,
            target: "bun-linux-x64",
            explain: "json",
            harden: "bounds-checks",
            obfuscate: true,
            production: true,
            noFunctionSource: true,
            recordOrder: true,
            order: ["order1.txt", "order2.txt"],
            assets: ["./public", "./views", "./public"],
        });

        expect(args).toEqual([
            "compile",
            "--no-script",
            "./server.ts",
            "--outfile",
            "./dist/my-app",
            "--production",
            "--no-compile-runtime",
            "--aot-allow-code-from-disk",
            "--trim",
            "--target",
            "bun-linux-x64",
            "--explain",
            "json",
            "--aot-harden",
            "bounds-checks",
            "--obfuscate",
            "--no-compile-function-source",
            "--aot-record-order",
            "--aot-order",
            "order1.txt",
            "--aot-order",
            "order2.txt",
            "--asset",
            "./public",
            "--asset",
            "./views",
        ]);
    });

    test("compileAOT dryRun resolves entry and publicDir relative to cwd", async () => {
        const dir = mkdtempSync(join(tmpdir(), "kilat-aot-dry-"));
        try {
            mkdirSync(join(dir, "public"), { recursive: true });
            writeFileSync(join(dir, "server.ts"), "export const ok = true;\n");

            const entry = resolveCompileEntry(dir, "./dist");
            expect(entry).toBe("server.ts");

            const res = await compileAOT({
                cwd: dir,
                outDir: "./dist",
                publicDir: "./public",
                dryRun: true,
                allowCodeFromDisk: true,
            });

            expect(res.dryRun).toBe(true);
            expect(res.exitCode).toBe(0);
            expect(res.entry).toBe("server.ts");
            expect(res.outfile).toBe("./dist/server");
            expect(res.args).toContain("--asset");
            expect(res.args).toContain("./public");
            expect(res.args).toContain("--aot-allow-code-from-disk");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("compileAOT produces a runnable slim AOT program (--no-compile-runtime)", async () => {
        const dir = mkdtempSync(join(tmpdir(), "kilat-aot-run-"));
        try {
            const entryPath = join(dir, "hello.ts");
            writeFileSync(
                entryPath,
                `const msg: string = "kilat-aot-ok";\nconsole.log(msg);\n`
            );

            const res = await compileAOT({
                cwd: dir,
                entry: "./hello.ts",
                outfile: "./hello.aot",
                noCompileRuntime: true,
            });

            expect(res.exitCode).toBe(0);
            expect(existsSync(join(dir, "hello.aot"))).toBe(true);
            expect((res.sizeBytes ?? 0) > 0).toBe(true);

            const proc = Bun.spawn(["bun", "--aot-program-file", "./hello.aot"], {
                cwd: dir,
                stdout: "pipe",
                stderr: "pipe",
            });
            const stdout = await new Response(proc.stdout).text();
            const exitCode = await proc.exited;
            expect(exitCode).toBe(0);
            expect(stdout.trim()).toBe("kilat-aot-ok");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30_000);

    test("compress() middleware supports Brotli (br) roundtrip", async () => {
        const app = new KilatJS();
        app.use(compress({ minBytes: 32, brotliQuality: 4 }));
        const payload = "KilatJS + Bun 1.5 Brotli compression test! ".repeat(20);
        app.get("/br", () => new Response(payload, { headers: { "Content-Type": "text/plain" } }));

        const res = await app.fetch(
            new Request("http://localhost/br", {
                headers: { "Accept-Encoding": "br" },
            })
        );

        expect(res.status).toBe(200);
        expect(res.headers.get("content-encoding")).toBe("br");
        expect(res.headers.get("vary")).toBe("Accept-Encoding");

        const compressed = new Uint8Array(await res.arrayBuffer());
        expect(compressed.byteLength).toBeLessThan(payload.length);

        const decompressed = brotliDecompressSync(compressed).toString("utf8");
        expect(decompressed).toBe(payload);
    });

    test("app.listen() supports Bun 1.5 ListenOptions with http2: true", async () => {
        const app = new KilatJS();
        app.get("/h2", () => Response.json({ ok: true, bun: Bun.version }));

        let callbackRan = false;
        const server = app.listen(0, {
            hostname: "127.0.0.1",
            http2: true,
            idleTimeout: 30,
            callback: () => {
                callbackRan = true;
            },
        });

        try {
            expect(callbackRan).toBe(true);
            const res = await fetch(`http://127.0.0.1:${server.port}/h2`);
            expect(res.status).toBe(200);
            const json = (await res.json()) as { ok: boolean; bun: string };
            expect(json.ok).toBe(true);
            expect(json.bun).toBe(Bun.version);
        } finally {
            server.stop(true);
        }
    });
});
