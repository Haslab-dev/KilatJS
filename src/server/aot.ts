import { existsSync, statSync } from "fs";
import { resolve } from "path";
import type { AOTConfig } from "../core/types";

export interface AOTCompileOptions extends AOTConfig {
    /** Entry point file to compile (auto-detected if omitted) */
    entry?: string;
    /** Output directory used for default outfile resolution */
    outDir?: string;
    /** Public assets directory to embed if it exists */
    publicDir?: string;
    /** Working directory for resolving paths and running bun compile */
    cwd?: string;
    /** If true, build args without invoking bun compile */
    dryRun?: boolean;
}

export interface AOTCompileResult {
    entry: string;
    outfile: string;
    args: string[];
    exitCode: number;
    durationMs: number;
    sizeBytes?: number;
    dryRun: boolean;
}

/**
 * Build the `bun compile` CLI argument list for Bun 1.5 AOT compilation.
 */
export function buildCompileArgs(
    entry: string,
    options: Omit<AOTCompileOptions, "entry" | "cwd" | "dryRun"> = {}
): string[] {
    const outDir = options.outDir || "./dist";
    const defaultOutfile = options.noCompileRuntime
        ? `${outDir}/server.aot`
        : `${outDir}/server`;
    const outfile = options.outfile || defaultOutfile;

    const args: string[] = ["compile", "--no-script", entry, "--outfile", outfile];

    if (options.production === false) {
        args.push("--development");
    } else if (options.production === true) {
        args.push("--production");
    }

    if (options.noCompileRuntime) {
        args.push("--no-compile-runtime");
    }

    if (options.allowCodeFromDisk) {
        args.push("--aot-allow-code-from-disk");
    }

    if (options.trim) {
        args.push("--trim");
    }

    if (options.target) {
        args.push("--target", options.target);
    }

    if (options.explain) {
        args.push("--explain", options.explain);
    }

    if (options.harden) {
        args.push("--aot-harden", options.harden);
    }

    if (options.obfuscate) {
        args.push("--obfuscate");
    }

    if (options.noFunctionSource) {
        args.push("--no-compile-function-source");
    }

    if (options.recordOrder) {
        args.push("--aot-record-order");
    }

    if (options.order && options.order.length > 0) {
        for (const orderFile of options.order) {
            args.push("--aot-order", orderFile);
        }
    }

    const seenAssets = new Set<string>();
    const addAsset = (assetPath: string) => {
        if (!seenAssets.has(assetPath)) {
            seenAssets.add(assetPath);
            args.push("--asset", assetPath);
        }
    };

    if (options.assets) {
        for (const asset of options.assets) {
            addAsset(asset);
        }
    }

    if (options.publicDir && existsSync(options.publicDir)) {
        addAsset(options.publicDir);
    }

    return args;
}

/**
 * Resolve the default entry point for AOT compilation.
 */
export function resolveCompileEntry(cwd: string, outDir: string, explicitEntry?: string): string {
    if (explicitEntry) {
        return explicitEntry;
    }

    const candidates = [
        `${outDir}/server.js`,
        "server.ts",
        "server.js",
        "src/server.ts",
        "src/index.ts",
        "index.ts",
        "index.js",
    ];

    for (const candidate of candidates) {
        const full = resolve(cwd, candidate);
        if (existsSync(full) && statSync(full).isFile()) {
            return candidate;
        }
    }

    throw new Error(
        `No entry point found for AOT compilation. Pass an explicit entry file or run 'kilat build' first.`
    );
}

/**
 * Compile a KilatJS application ahead-of-time into a native executable using Bun 1.5 `bun compile`.
 */
export async function compileAOT(options: AOTCompileOptions = {}): Promise<AOTCompileResult> {
    const cwd = options.cwd || process.cwd();
    const outDir = options.outDir || "./dist";
    const entry = resolveCompileEntry(cwd, outDir, options.entry);
    const defaultOutfile = options.noCompileRuntime
        ? `${outDir}/server.aot`
        : `${outDir}/server`;
    const outfile = options.outfile || defaultOutfile;

    // Add verified publicDir directly to assets so cwd mismatch can't drop it
    const assets = [...(options.assets || [])];
    if (options.publicDir && existsSync(resolve(cwd, options.publicDir))) {
        if (!assets.includes(options.publicDir)) {
            assets.push(options.publicDir);
        }
    }

    const args = buildCompileArgs(entry, {
        ...options,
        outDir,
        outfile,
        assets,
        publicDir: undefined,
    });

    if (options.dryRun) {
        return {
            entry,
            outfile,
            args,
            exitCode: 0,
            durationMs: 0,
            dryRun: true,
        };
    }

    const start = performance.now();
    const proc = Bun.spawn(["bun", ...args], {
        cwd,
        stdio: ["inherit", "inherit", "inherit"],
    });
    const exitCode = await proc.exited;
    const durationMs = performance.now() - start;

    let sizeBytes: number | undefined;
    const absOutfile = resolve(cwd, outfile);
    if (exitCode === 0 && existsSync(absOutfile)) {
        try {
            sizeBytes = statSync(absOutfile).size;
        } catch {
            // ignore stat errors
        }
    }

    return {
        entry,
        outfile,
        args,
        exitCode,
        durationMs,
        sizeBytes,
        dryRun: false,
    };
}
