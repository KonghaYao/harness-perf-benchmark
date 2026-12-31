#!/usr/bin/env bun
/**
 * lyzbot（`lyzbot`，Rust agent harness）压测 demo —— 在 playground/lyzbot 目录里直接启动一次
 * `lyzbot chat` 压测。
 *
 *   cd playground/lyzbot
 *   bun perf-demo.ts                      # 起 mock → 起 lyzbot → 每 100ms 采样 → 出记录
 *   bun perf-demo.ts --timeout-ms 600000  # 默认跑长剧本（data/scenarios/long-run-lyzbot.json）
 *   bun perf-demo.ts --help
 *
 * 与其他 demo 的差异：
 * - harness 命令是 `lyzbot chat <prompt>`：单 prompt 进、最终回答出的一次性入口（非交互）。
 * - 线协议是 **OpenAI Chat Completions**（POST {base_url}/chat/completions，stream），
 *   与 peri / hermes / opencode 同协议；
 * - 隔离靠 **LYZBOT_HOME**（本目录下的 .lyzbot/）：config.toml、tools/、会话库、日志全从这里找，
 *   不碰 ~/.lyzbot；
 * - 沙盒里放一个最小 terminal 工具（lyzbot 的子进程 JSONL 协议：stdin 一行 {"id","args"}，
 *   stdout 末行 {"type":"result","ok":true,"text":…}）——剧本只放只读命令；
 * - 配置要点（否则默认值会干扰测量）：
 *   - `max_steps = 400`：默认 40 步会在 100 轮剧本里提前收尾；
 *   - `context_tokens = 200000`：显式窗口 → 不触发「弱档」小预算（api_base 指 127.0.0.1 时
 *     lyzbot 默认按本地模型给 weak 档：max_steps 16 / 预算 12k / 历史 20 条，会大量压缩）；
 *   - `tier = "standard"`：同上，显式覆盖本地端点推断；
 *   - `turn_max_seconds = 1800`：默认 900s 的单轮墙钟预算不参与测量（跑不到）。
 * - 环境变量必须走 deps.harnessEnv：Bun 1.4 下 `process.env.X = …` 不会被 Bun.spawn 继承。
 *
 * 产物：<仓库>/data/runs/<harness>/<runId>/{run.json,perf.log,samples.csv,harness.log,mock.log}
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, loadPerfConfig, type PerfConfig } from "../../scripts/perf/config";
import { EXIT_OK, EXIT_SETUP, USAGE, runPerf } from "../../scripts/perf/run";

const argv = process.argv.slice(2);
/** 沙盒数据目录（LYZBOT_HOME）：config.toml、tools/、会话库、日志全落在这里，不碰 ~/.lyzbot。 */
const SANDBOX = join(import.meta.dir, ".lyzbot");
/** mock 的模型名：请求体里要有个模型 id。 */
const MODEL = "llm-mock";

/** 最小 terminal 工具（lyzbot 子进程 JSONL 协议，只读命令用）。 */
const TERMINAL_TOOL_PY = `#!/usr/bin/env python3
import sys, json, subprocess
line = sys.stdin.readline()
args = (json.loads(line) or {}).get("args") or {}
cmd = args.get("command", "")
p = subprocess.run(["/bin/sh", "-c", cmd], capture_output=True, text=True)
out = (p.stdout or "") + (p.stderr or "")
print(json.dumps({"type": "result", "ok": p.returncode == 0, "text": out[:4000] or "(ok)"}))
`;

const TERMINAL_TOOL_JSON = {
    name: "terminal",
    description: "执行一条只读 shell 命令",
    input_schema: {
        type: "object",
        properties: { command: { type: "string", description: "要执行的 shell 命令" } },
        required: ["command"],
    },
    command: ["python3", join(SANDBOX, "tools", "terminal.py")],
};

if (argv.includes("-h") || argv.includes("--help")) {
    console.log(USAGE);
    console.log("提示: 这是 lyzbot 版 demo，harness 命令固定为 `lyzbot chat <prompt>`；");
    console.log(`      LYZBOT_HOME 指向 ${SANDBOX}，[model] 按本次端口写进 $LYZBOT_HOME/config.toml。`);
    console.log("      默认剧本是 data/scenarios/long-run-lyzbot.json（terminal 工具调用，--exhausted 默认 stop）。");
    process.exit(EXIT_OK);
}

/**
 * 按本次端口重写 $LYZBOT_HOME/config.toml 与最小 terminal 工具。
 * 显式给 context_tokens / tier / max_steps，绕开 lyzbot 对本地端点的 weak 档推断与默认 40 步上限。
 */
function writeSandboxConfig(port: number): void {
    const tools = join(SANDBOX, "tools");
    mkdirSync(tools, { recursive: true });
    writeFileSync(
        join(SANDBOX, "config.toml"),
        [
            "# 由 playground/lyzbot/perf-demo.ts 生成",
            "max_steps = 400",
            "context_tokens = 200000",
            "turn_max_seconds = 1800",
            "",
            "[model]",
            `api_base = "http://127.0.0.1:${port}/v1"`,
            'api_key = "mock-key"',
            `model = "${MODEL}"`,
            'tier = "standard"',
            'reasoning_effort = "low"',
            "",
        ].join("\n"),
    );
    writeFileSync(join(tools, "terminal.py"), TERMINAL_TOOL_PY, { mode: 0o755 });
    writeFileSync(join(tools, "terminal.json"), JSON.stringify(TERMINAL_TOOL_JSON, null, 2));
}

/**
 * 沙盒环境变量（走 runPerf 的 deps.harnessEnv）：
 * - LYZBOT_HOME：数据目录指到沙盒，不碰 ~/.lyzbot；
 * - NO_COLOR / TERM=dumb：压测不该把 ANSI 渲染算进 CPU；
 * - 死代理让外部请求快速失败（与 Codex / Hermes 同一套路）；本地 mock 显式绕过。
 */
function sandboxEnv(_config: PerfConfig): Record<string, string> {
    return {
        LYZBOT_HOME: SANDBOX,
        NO_COLOR: "1",
        TERM: "dumb",
        HTTPS_PROXY: "http://127.0.0.1:9",
        https_proxy: "http://127.0.0.1:9",
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
    };
}

try {
    const config = loadPerfConfig(argv, REPO_ROOT, {
        // 默认剧本：lyzbot 的 shell 工具叫 terminal、参数 {command}，与 hermes 同形
        // （`gen-long-run.ts --tool terminal --args command --out data/scenarios/long-run-lyzbot.json`）。
        scriptPath: "data/scenarios/long-run-lyzbot.json",
    });

    if (!argv.some((arg) => arg === "--work-dir" || arg.startsWith("--work-dir="))) {
        config.workDir = import.meta.dir;
    }
    if (!argv.some((arg) => arg === "--harness" || arg.startsWith("--harness="))) {
        config.harnessId = "lyzbot";
    }
    if (!argv.some((arg) => arg === "--exhausted" || arg.startsWith("--exhausted="))) {
        config.exhausted = "stop";
    }

    const explicitBin = argv.some((arg) => arg === "--peri" || arg.startsWith("--peri="));
    const lyzbotBin = explicitBin ? config.periPath : Bun.which("lyzbot");
    if (lyzbotBin === null) {
        throw new Error(
            "PATH 里找不到 lyzbot：从 https://github.com/linyize/lyzbot/releases 下载对应平台包" +
                "（解包后把 lyzbot 放到 ~/.local/bin 或 PATH 里），或显式传 --peri <path>",
        );
    }

    writeSandboxConfig(config.port);

    process.exitCode = await runPerf(config, {
        harnessEnv: sandboxEnv,
        harnessCommand: (cfg: PerfConfig) => [lyzbotBin, "chat", cfg.prompt, ...cfg.periArgs],
    });
} catch (error) {
    console.error(`[perf] 启动失败: ${(error as Error).message}`);
    console.error("用法见 bun perf-demo.ts --help");
    process.exitCode = EXIT_SETUP;
}
