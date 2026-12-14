import { spawn } from "bun";

interface BenchResult {
    framework: string;
    endpoint: string;
    reqPerSec: number;
    latencyAvg: string;
}

const frameworks = [
    { name: "KilatJS", file: "benchmarks/kilat.ts", port: 4001 },
    { name: "ElysiaJS", file: "benchmarks/elysia.ts", port: 4002 },
    { name: "Hono", file: "benchmarks/hono.ts", port: 4003 },
];

const endpoints = [
    { label: "GET /", path: "/", lua: false },
    { label: "GET /json", path: "/json", lua: false },
    { label: "GET /id/:id?name=", path: "/id/123?name=kilat", lua: false },
    { label: "GET /api/v1/target/:id", path: "/api/v1/target/99", lua: false },
    { label: "POST /json", path: "/json", lua: true },
];

async function waitForServer(url: string) {
    for (let i = 0; i < 50; i++) {
        try {
            const res = await fetch(url);
            if (res.ok) return;
        } catch {}
        await Bun.sleep(100);
    }
    throw new Error(`Server at ${url} did not start in time`);
}

async function runWrk(url: string, duration: string, threads: number, conns: number, luaScript?: string) {
    const args = ["wrk", `-t${threads}`, `-c${conns}`, `-d${duration}`];
    if (luaScript) {
        args.push("-s", luaScript);
    }
    args.push(url);

    const proc = spawn(args, { stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;

    const reqMatch = out.match(/Requests\/sec:\s+([\d.]+)/);
    const latMatch = out.match(/Latency\s+([\d.]+\w+)/);
    return {
        reqPerSec: reqMatch ? parseFloat(reqMatch[1]) : 0,
        latencyAvg: latMatch ? latMatch[1] : "N/A",
        raw: out,
    };
}

const results: BenchResult[] = [];

for (const fw of frameworks) {
    console.log(`\n🚀 Starting ${fw.name} on port ${fw.port}...`);
    const proc = spawn(["bun", "run", fw.file], {
        env: { ...process.env, PORT: String(fw.port), NODE_ENV: "production" },
        stdout: "ignore",
        stderr: "pipe",
    });

    try {
        await waitForServer(`http://127.0.0.1:${fw.port}/`);
        // Warmup
        await runWrk(`http://127.0.0.1:${fw.port}/`, "1s", 2, 16);

        for (const ep of endpoints) {
            const url = `http://127.0.0.1:${fw.port}${ep.path}`;
            const res = await runWrk(url, "3s", 4, 64, ep.lua ? "benchmarks/post.lua" : undefined);
            console.log(`  ${ep.label.padEnd(20)} -> ${res.reqPerSec.toFixed(0).padStart(8)} req/s  (avg latency: ${res.latencyAvg})`);
            results.push({
                framework: fw.name,
                endpoint: ep.label,
                reqPerSec: res.reqPerSec,
                latencyAvg: res.latencyAvg,
            });
        }
    } finally {
        proc.kill();
        await proc.exited;
        await Bun.sleep(500);
    }
}

console.log("\n📊 Summary (Requests/sec - higher is better):");
console.log("=".repeat(72));
const header = "Endpoint".padEnd(22) + frameworks.map((f) => f.name.padStart(15)).join("");
console.log(header);
console.log("-".repeat(72));

for (const ep of endpoints) {
    let row = ep.label.padEnd(22);
    for (const fw of frameworks) {
        const r = results.find((x) => x.framework === fw.name && x.endpoint === ep.label);
        row += (r ? `${r.reqPerSec.toFixed(0)} req/s` : "N/A").padStart(15);
    }
    console.log(row);
}
console.log("=".repeat(72));
