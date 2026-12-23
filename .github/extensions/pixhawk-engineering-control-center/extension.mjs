import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };

const extensionDir = path.dirname(fileURLToPath(import.meta.url));
const dashboardPath = path.join(extensionDir, "dashboard.html");
const servers = new Map();
const stateQueues = new Map();
const issueCache = new Map();
const roadmapStatuses = ["Backlog", "To Do", "In Progress", "Testing", "Completed", "Blocked"];
const testCommands = {
    run_host_tests: ["test", "-e", "native"],
    build_air_firmware: ["run", "-e", "air"],
    build_ground_firmware: ["run", "-e", "ground"],
};

function runSync(command, args, cwd) {
    const result = spawnSync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 8000 });
    if (result.error || result.status !== 0) return "";
    return (result.stdout || "").trim();
}

function projectKey(root) {
    const remote = runSync("git", ["config", "--get", "remote.origin.url"], root);
    const match = remote.match(/(?:[:/])([^/:]+\/[^/]+?)(?:\.git)?$/i);
    const name = match?.[1] || path.basename(root);
    return name.replace(/[^a-zA-Z0-9._-]/g, "-").toLowerCase();
}

function statePath(root) {
    return path.join(homedir(), ".copilot", "extensions", "pixhawk-engineering-control-center", "artifacts", `${projectKey(root)}.json`);
}

function defaultState() {
    return {
        version: 1,
        ui: { section: "overview", simulation: false, docSearch: "", taskSearch: "", mavlinkFilter: "All" },
        checklist: {},
        notes: {},
        taskOverrides: {},
        customTasks: [],
        runHistory: [],
    };
}

function normalizeState(value) {
    const defaults = defaultState();
    if (!value || typeof value !== "object" || Array.isArray(value)) return defaults;
    return {
        ...defaults,
        ...value,
        ui: { ...defaults.ui, ...(value.ui && typeof value.ui === "object" ? value.ui : {}) },
        checklist: value.checklist && typeof value.checklist === "object" ? value.checklist : {},
        notes: value.notes && typeof value.notes === "object" ? value.notes : {},
        taskOverrides: value.taskOverrides && typeof value.taskOverrides === "object" ? value.taskOverrides : {},
        customTasks: Array.isArray(value.customTasks) ? value.customTasks : [],
        runHistory: Array.isArray(value.runHistory) ? value.runHistory.slice(-30) : [],
    };
}

async function loadState(root) {
    try {
        return normalizeState(JSON.parse(await readFile(statePath(root), "utf8")));
    } catch (error) {
        if (error.code === "ENOENT") return defaultState();
        if (error instanceof SyntaxError) throw new Error(`Saved dashboard state is invalid JSON: ${error.message}`);
        throw error;
    }
}

async function saveState(root, value) {
    const target = statePath(root);
    await mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(normalizeState(value), null, 2)}\n`, "utf8");
    await rename(temporary, target);
}

async function updateState(root, update) {
    const target = statePath(root);
    const previous = stateQueues.get(target) || Promise.resolve();
    const operation = previous.then(async () => {
        const state = await loadState(root);
        const next = await update(state);
        await saveState(root, next || state);
        return next || state;
    });
    stateQueues.set(target, operation.catch(() => {}));
    return operation;
}

function allowedRepositoryPath(relativePath) {
    if (typeof relativePath !== "string" || !relativePath.trim()) return false;
    const normalized = relativePath.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.includes("\0")) return false;
    const parts = normalized.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return false;
    const rootFiles = new Set([
        "README.md", "STATUS.md", "FIRMWARE_PRINCIPLES.md", "HARDWARE_SETUP.md",
        "platformio.ini", "CHANGELOG.md", "CONTRIBUTING.md", "LICENSE",
    ]);
    if (parts.length === 1) return rootFiles.has(normalized);
    if (!/^(docs|include|src|lib|test|logs|hardware|tools|results)\//.test(normalized)) return false;
    if (/\.(?:env|pem|key|p12|pfx|secret|secrets)$/i.test(normalized)) return false;
    return /\.(?:md|ini|h|hpp|cpp|c|py|json|txt|csv|svg|log|xml|ya?ml)$/i.test(normalized);
}

async function safeFile(root, relativePath) {
    if (!allowedRepositoryPath(relativePath)) throw new Error("Requested path is not an allowed repository document or source file.");
    const rootReal = await realpath(root);
    const candidate = path.resolve(rootReal, relativePath);
    const relative = path.relative(rootReal, candidate);
    if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
        if (!relative) return { fullPath: candidate, rootReal };
        throw new Error("Requested path is outside the repository.");
    }
    const fullPath = await realpath(candidate);
    const actualRelative = path.relative(rootReal, fullPath);
    if (actualRelative.startsWith(`..${path.sep}`) || actualRelative === ".." || path.isAbsolute(actualRelative)) {
        throw new Error("Requested path resolves outside the repository.");
    }
    return { fullPath, rootReal };
}

async function readRepoFile(root, relativePath, maxBytes = 512 * 1024) {
    const { fullPath } = await safeFile(root, relativePath);
    const fileInfo = await stat(fullPath);
    if (!fileInfo.isFile()) throw new Error("Requested repository path is not a file.");
    if (fileInfo.size > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte dashboard read limit.`);
    return readFile(fullPath, "utf8");
}

const knownFiles = [
    "README.md", "STATUS.md", "FIRMWARE_PRINCIPLES.md", "HARDWARE_SETUP.md", "platformio.ini",
    "docs/ARCHITECTURE.md", "docs/PRD.md", "docs/FEASIBILITY.md", "docs/ROADMAP.md",
    "docs/TEST_PLAN.md", "docs/BOM.md", "docs/BUDGET.md", "docs/DECISIONS.md", "docs/RISKS.md",
    "docs/PIN_DIAGRAM.md", "docs/COMPONENTS.md", "docs/HEADER_REFERENCE.md", "docs/GCS_CONNECTIVITY.md",
    "docs/REPO_STRUCTURE.md", "include/config.h", "include/pins.h", "include/radio_config.h",
    "include/air_unit.h", "include/ground_unit.h", "src/air/main.cpp", "src/ground/main.cpp",
    "src/common/radio_link.cpp", "src/common/radio_link.h", "lib/LinkCore/src/bridge.h",
    "lib/LinkCore/src/frame.h", "tools/mavlink_sniff.py",
];

async function readAvailableFiles(root) {
    const entries = await Promise.all(knownFiles.map(async (relativePath) => {
        try {
            return [relativePath, await readRepoFile(root, relativePath)];
        } catch (error) {
            if (error.code === "ENOENT") return [relativePath, null];
            throw error;
        }
    }));
    return Object.fromEntries(entries);
}

async function listRepositoryFiles(root) {
    const result = [];
    async function walk(relative) {
        let entries;
        try {
            entries = await readdir(path.join(root, relative), { withFileTypes: true });
        } catch (error) {
            if (error.code === "ENOENT") return;
            throw error;
        }
        for (const entry of entries) {
            if (entry.name.startsWith(".") || [".git", ".pio", "node_modules", "build", "dist"].includes(entry.name)) continue;
            const child = relative ? path.join(relative, entry.name) : entry.name;
            if (entry.isDirectory()) await walk(child);
            else if (entry.isFile() && result.length < 3000) result.push(child.replaceAll(path.sep, "/"));
        }
    }
    for (const folder of ["docs", "include", "src", "lib", "test", "logs", "hardware", "tools", "results"]) await walk(folder);
    const rootEntries = await readdir(root, { withFileTypes: true });
    for (const entry of rootEntries) {
        if (entry.isFile() && /\.(md|ini|txt)$/i.test(entry.name)) result.push(entry.name);
    }
    return [...new Set(result)].sort((a, b) => a.localeCompare(b));
}

function valueAfter(pattern, text, fallback = "Unavailable") {
    return text.match(pattern)?.[1]?.trim() || fallback;
}

function parseRoadmap(markdown) {
    const tasks = [];
    let heading = "Roadmap";
    for (const line of markdown.split(/\r?\n/)) {
        const headingMatch = line.match(/^#{2,4}\s+(.+)/);
        if (headingMatch) heading = headingMatch[1].trim();
        const taskMatch = line.match(/^\s*-\s+\[([ x~])\]\s+(.+)/i);
        if (!taskMatch) continue;
        const checked = taskMatch[1].toLowerCase() === "x";
        const text = taskMatch[2].replace(/\*\*/g, "").trim();
        tasks.push({
            id: `roadmap-${String(tasks.length + 1).padStart(3, "0")}`,
            title: text.replace(/^(You:\s*)/i, ""),
            description: `${heading}: ${text}`,
            priority: /gate|must|first real build|wire both|t-0[1-6]/i.test(text) ? "High" : "Medium",
            status: checked ? "Completed" : (/blocked/i.test(text) ? "Blocked" : "Backlog"),
            relatedFiles: (text.match(/(?:[\w.-]+\/)*[\w.-]+\.(?:md|h|cpp|py|csv)/g) || []),
            acceptanceCriteria: "",
            source: "docs/ROADMAP.md",
            editable: true,
        });
    }
    return tasks;
}

function parseTests(markdown) {
    const tests = [];
    for (const line of markdown.split(/\r?\n/)) {
        const cells = line.split("|").map((cell) => cell.trim());
        if (cells.length < 6 || !/^T-\d+/i.test(cells[1] || "")) continue;
        tests.push({
            id: cells[1],
            name: cells[2],
            description: cells[3],
            expected: cells[4],
            plannedWhen: cells[5],
            status: "Not Started",
            actual: "No per-test execution result is recorded in the results table.",
            lastExecution: "Not recorded",
            evidence: "docs/TEST_PLAN.md",
        });
    }
    return tests;
}

function parsePins(pinsText) {
    const pins = [];
    const labels = {
        PIN_NRF_SCK: ["nRF24 SPI clock", "Both units", "SPI"],
        PIN_NRF_MISO: ["nRF24 MISO", "Both units", "SPI"],
        PIN_NRF_MOSI: ["nRF24 MOSI", "Both units", "SPI"],
        PIN_NRF_CSN: ["nRF24 chip select", "Both units", "SPI"],
        PIN_NRF_CE: ["nRF24 chip enable", "Both units", "GPIO"],
        PIN_NRF_IRQ: ["nRF24 interrupt (unused by v1.0)", "Both units", "GPIO"],
        PIN_PIXHAWK_RX: ["Pixhawk TELEM1 TX -> ESP32 RX", "Air", "UART1"],
        PIN_PIXHAWK_TX: ["ESP32 TX -> Pixhawk TELEM1 RX", "Air", "UART1"],
        PIN_PC_UART_RX: ["USB-TTL TX -> ESP32 RX", "Ground UART variant", "UART"],
        PIN_PC_UART_TX: ["ESP32 TX -> USB-TTL RX", "Ground UART variant", "UART"],
        PIN_LED: ["Onboard status LED", "Both units", "GPIO"],
    };
    for (const match of pinsText.matchAll(/constexpr\s+uint8_t\s+(PIN_[A-Z0-9_]+)\s*=\s*(\d+)\s*;/g)) {
        const [name, unit, protocol] = labels[match[1]] || [match[1], "Documented", "GPIO"];
        pins.push({ key: match[1], pin: Number(match[2]), name, unit, protocol, source: "include/pins.h" });
    }
    return pins;
}

function radioConfig(files) {
    const radio = files["include/radio_config.h"] || "";
    const config = files["include/config.h"] || "";
    const arch = files["docs/ARCHITECTURE.md"] || "";
    const rate = valueAfter(/\/\*rate\*\/\s*(RF24_[A-Z0-9]+)\s*,/, radio);
    const rateLabel = ({ RF24_250KBPS: "250 kbps", RF24_1MBPS: "1 Mbps", RF24_2MBPS: "2 Mbps" })[rate] || rate;
    const address = radio.match(/\/\*address\*\/\s*\{([^}]+)\}/)?.[1]?.replace(/\s/g, "") || "Unavailable";
    const bytes = address === "Unavailable" ? address : address.split(",").map((v) => `${Number(v).toString(16).padStart(2, "0")}`).join(":").toUpperCase();
    return {
        channel: valueAfter(/\/\*channel\*\/\s*(\d+)/, radio),
        frequency: (() => { const ch = Number(valueAfter(/\/\*channel\*\/\s*(\d+)/, radio)); return Number.isFinite(ch) ? `${2400 + ch} MHz` : "Unavailable"; })(),
        dataRate: rateLabel,
        paLevel: valueAfter(/\/\*pa\*\/\s*(RF24_PA_[A-Z]+)/, radio),
        retryDelay: `${(Number(valueAfter(/\/\*retryDelay\*\/\s*(\d+)/, radio)) + 1) * 250} us`,
        retryCount: valueAfter(/\/\*retryCount\*\/\s*(\d+)/, radio),
        address: bytes,
        crc: /setCRCLength\(RF24_CRC_16\)/.test(files["src/common/radio_link.cpp"] || "") ? "16-bit" : "Unavailable",
        ackPayloads: /enableAckPayload\(\)/.test(files["src/common/radio_link.cpp"] || ""),
        dynamicPayloads: /enableDynamicPayloads\(\)/.test(files["src/common/radio_link.cpp"] || ""),
        pollInterval: `${Number(valueAfter(/kPollIntervalUs\s*=\s*(\d+)/, config)) / 1000 || "Unavailable"} ms`,
        pollRate: `${1_000_000 / Number(valueAfter(/kPollIntervalUs\s*=\s*(\d+)/, config)) || "Unavailable"} polls/s`,
        payload: /kMaxData\s*=\s*kMaxFrame\s*-\s*kHeaderSize/.test(files["lib/LinkCore/src/frame.h"] || "") ? "31 stream bytes + 1-byte header (32-byte max frame)" : "Unavailable",
        frame: "4-bit sequence + 4-bit flags + up to 31 raw serial bytes",
        source: ["include/radio_config.h", "include/config.h", "src/common/radio_link.cpp", "lib/LinkCore/src/frame.h", "lib/LinkCore/src/ground_unit.h", "docs/ARCHITECTURE.md"].filter((p) => p !== "lib/LinkCore/src/ground_unit.h" || files[p]),
        note: arch.includes("500") ? "Repository docs describe the polling design; current values above were parsed from firmware headers." : "Values parsed from current repository files.",
    };
}

async function gitActivity(root) {
    const raw = runSync("git", ["--no-pager", "log", "-8", "--format=%h%x1f%ad%x1f%s", "--date=short"], root);
    return raw ? raw.split(/\r?\n/).map((line) => {
        const [hash, date, subject] = line.split("\x1f");
        return { hash, date, subject };
    }) : [];
}

function recentFiles(root) {
    const raw = runSync("git", ["--no-pager", "log", "-1", "--format=", "--name-only"], root);
    return [...new Set(raw.split(/\r?\n/).map((file) => file.trim()).filter((file) => file && file.length <= 512))];
}

async function githubIssues(root) {
    const key = projectKey(root);
    const cached = issueCache.get(key);
    if (cached && Date.now() - cached.checkedAt < 60_000) return cached.value;
    const result = spawnSync("gh", [
        "issue", "list", "--repo", "VEB4697/pixhawk-nrf24-telemetry", "--state", "open",
        "--json", "number,title,updatedAt", "--limit", "50",
    ], { cwd: root, encoding: "utf8", windowsHide: true, timeout: 8000 });
    let value;
    if (result.error || result.status !== 0) {
        value = { available: false, reason: result.error?.message || result.stderr?.trim() || "GitHub CLI query failed.", issues: [] };
    } else {
        try {
            const issues = JSON.parse(result.stdout || "[]");
            value = { available: true, issues: Array.isArray(issues) ? issues : [] };
        } catch (error) {
            value = { available: false, reason: `GitHub CLI returned invalid JSON: ${error.message}`, issues: [] };
        }
    }
    issueCache.set(key, { checkedAt: Date.now(), value });
    return value;
}

async function repositorySnapshot(root) {
    const files = await readAvailableFiles(root);
    const status = files["STATUS.md"] || "";
    const roadmap = files["docs/ROADMAP.md"] || "";
    const testsDoc = files["docs/TEST_PLAN.md"] || "";
    const platformio = files["platformio.ini"] || "";
    const pinsText = files["include/pins.h"] || "";
    const available = Object.entries(files).filter(([, content]) => content !== null).map(([name]) => name);
    const roadmapTasks = parseRoadmap(roadmap);
    const completed = roadmapTasks.filter((task) => task.status === "Completed").length;
    const phase = valueAfter(/^\*\*Current phase:\*\*\s*(.+)$/m, status);
    const health = valueAfter(/^\*\*Overall health:\*\*\s*(.+)$/m, status);
    const blockers = valueAfter(/## Blockers\s*\n([\s\S]*?)(?=\n## |\s*$)/, status, "Not documented");
    const framework = valueAfter(/^\s*framework\s*=\s*(.+)$/mi, platformio);
    const buildEnvs = [...platformio.matchAll(/^\[env:([^\]]+)\]/gm)].map((match) => match[1]);
    const testSummary = valueAfter(/`pio test -e native`\s*=\s*\*\*(\d+ tests in \d+ suites)\*\*/i, testsDoc, "No verified host-test summary found.");
    const dayThreeLog = files["logs/DAY-03_2026-10-01.md"] || "";
    const testReported = /63 host tests\s*\/\s*8 suites pass|63\/63 pass|63 tests in 8 suites|63 tests,\s*0 failures/i.test(status + dayThreeLog);
    const documentPurposes = new Map();
    for (const line of (files["README.md"] || "").split(/\r?\n/)) {
        const row = line.match(/^\|\s*\[[^\]]+\]\(([^)]+)\)\s*\|\s*(.*?)\s*\|$/);
        if (row) documentPurposes.set(row[1].replace(/^\.\//, ""), row[2].replace(/\*\*/g, ""));
    }
    const repositoryFiles = await listRepositoryFiles(root);
    const docs = repositoryFiles.filter((name) => /\.md$/i.test(name)).map((file) => ({
        path: file,
        title: path.basename(file, ".md").replace(/[_-]/g, " "),
        category: file.startsWith("docs/") ? "Project docs" : file.startsWith("logs/") ? "Development logs" : "Repository",
        purpose: documentPurposes.get(file) || (file.startsWith("logs/") ? "Daily work log and recorded results." : "Repository Markdown; see its headings for scope."),
    }));
    const milestones = [...roadmap.matchAll(/^#{2,4}\s+(.+)$/gm)]
        .map((match) => match[1].trim())
        .filter((title) => /\b(?:week|day\s+\d|v\d+(?:\.\d+)*)\b/i.test(title));
    return {
        repository: "VEB4697/pixhawk-nrf24-telemetry",
        owner: "Vaibhav (VEB4697)",
        project: "Pixhawk NRF24 Telemetry",
        tagline: "Bidirectional, transparent MAVLink byte bridge over nRF24L01+ PA+LNA radios.",
        controller: "Pixhawk 2.4.8",
        microcontroller: "ESP32-C3 SuperMini (air + ground)",
        wireless: "nRF24L01+ PA+LNA",
        protocol: "MAVLink v1/v2 carried transparently; firmware does not parse MAVLink.",
        framework,
        buildSystem: "PlatformIO",
        phase,
        health,
        blockers: blockers.trim(),
        overallProgress: roadmapTasks.length ? Math.round((completed / roadmapTasks.length) * 100) : null,
        roadmapCounts: { completed, total: roadmapTasks.length },
        firmwareStatus: "Air/ground source and LinkCore are present; host simulation is documented. Real ESP32 toolchain build remains unverified.",
        hardwareStatus: "Pin map and wiring documents exist; continuity, radio bring-up, and measured link tests remain pending.",
        hostTests: {
            summary: testSummary,
            documentedPassing: testReported,
            currentExecution: "Not run by the dashboard yet",
            suites: ["test_core", "test_bridge", "test_firmware", "test_air_main", "test_ground_main", "test_ground_uart_main", "test_selftest_air", "test_selftest_ground"],
        },
        currentMilestone: "Day 3 / Gate G1: first real build, wiring, T-01/T-02/T-03 throughput verification.",
        nextActions: [
            "Run the native host suite and compile the air and ground firmware.",
            "Wire both units using docs/PIN_DIAGRAM.md; verify continuity and power before applying power.",
            "Run T-01/T-02/T-03 on hardware and record measured throughput; do not treat simulation as measurement.",
        ],
        availableFiles: [...new Set([...available, ...repositoryFiles])].sort(),
        docs,
        pins: parsePins(pinsText),
        radio: radioConfig(files),
        roadmap: roadmapTasks,
        milestones,
        tests: parseTests(testsDoc),
        buildEnvs,
        recentCommits: await gitActivity(root),
        recentFiles: recentFiles(root),
        issues: await githubIssues(root),
        lastUpdated: new Date().toISOString(),
        statusMarkdown: status,
        architectureMarkdown: files["docs/ARCHITECTURE.md"] || null,
        firmwarePrinciples: files["FIRMWARE_PRINCIPLES.md"] || null,
        config: {
            pixhawkBaud: valueAfter(/kPixhawkBaud\s*=\s*(\d+)/, files["include/config.h"] || ""),
            pcUartBaud: valueAfter(/kPcUartBaud\s*=\s*(\d+)/, files["include/config.h"] || ""),
            pollIntervalUs: valueAfter(/kPollIntervalUs\s*=\s*(\d+)/, files["include/config.h"] || ""),
            ringSize: valueAfter(/kRingSize\s*=\s*(\d+)/, files["include/config.h"] || ""),
        },
        files,
    };
}

function sourceList(snapshot) {
    return snapshot.availableFiles.filter((file) => /^(src|include|lib|test|tools)\//.test(file));
}

async function getTasks(root, snapshot) {
    const state = await loadState(root);
    const overrides = state.taskOverrides;
    const roadmapTasks = snapshot.roadmap.map((task) => ({
        ...task,
        ...overrides[task.id],
        relatedFiles: overrides[task.id]?.relatedFiles || task.relatedFiles,
    }));
    const customTasks = state.customTasks.map((task) => ({ ...task, editable: true, source: "Dashboard task" }));
    return [...roadmapTasks, ...customTasks];
}

function testResults(snapshot, state) {
    const lastRun = state.runHistory.find((run) => run.action === "run_host_tests");
    return {
        tests: snapshot.tests,
        hostSuite: {
            documented: snapshot.hostTests,
            lastRun: lastRun || null,
        },
        hardwareTests: snapshot.tests.filter((test) => !["host", "native"].some((word) => test.name.toLowerCase().includes(word))),
        note: "The test-plan results table is empty. A documented host-suite pass is historical evidence, not a current run; hardware tests are not reported as passed.",
    };
}

function architecture() {
    return {
        verifiedFrom: ["docs/ARCHITECTURE.md", "docs/PIN_DIAGRAM.md", "include/pins.h", "include/config.h", "src/air/main.cpp", "src/ground/main.cpp"],
        components: [
            { id: "pixhawk", name: "Pixhawk 2.4.8", role: "Telemetry source / destination", connection: "TELEM1 UART, 57600 8N1; TX/RX crossed; GPIO1 RX and GPIO0 TX", protocol: "MAVLink v1/v2 byte stream over UART", voltage: "3.3 V UART logic; TELEM1 supplies 5 V to air unit", firmware: "No Pixhawk firmware changes shown; serial parameters are documented for ArduPilot/PX4.", files: ["docs/HARDWARE_SETUP.md", "include/pins.h", "include/config.h"], testCases: ["T-04 MAVLink integrity", "T-07 uplink command"] },
            { id: "air", name: "Air ESP32-C3", role: "PRX responder; pumps UART bytes to/from LinkCore bridge", connection: "UART1 GPIO0/1 + SPI GPIO4/5/6/7, CE GPIO10, IRQ GPIO3", protocol: "UART1 + nRF24 Enhanced ShockBurst", voltage: "5 V input; GPIO logic 3.3 V", firmware: "Receives ground polls, carries uplink bytes to Pixhawk, queues downlink ACK payloads.", files: ["src/air/main.cpp", "include/air_unit.h", "include/pins.h"], testCases: ["T-01 module sanity", "T-02 two-way exchange", "T-03 sustained throughput", "T-13 outage purge"] },
            { id: "air-radio", name: "Air nRF24L01+ PA+LNA", role: "PRX radio", connection: "SPI to air ESP32-C3; 2.4 GHz link; ACK payload downlink", protocol: "nRF24 Enhanced ShockBurst / ACK payload", voltage: "Radio module 3.3 V from 5 V socket adapter; decoupling required", firmware: "RF24 adapter initializes channel/rate/address and drains/queues frames.", files: ["src/common/radio_link.cpp", "include/radio_config.h", "lib/LinkCore/src/bridge.h"], testCases: ["T-01 module sanity", "T-02 two-way exchange", "T-03 sustained throughput", "T-08 LOS range"] },
            { id: "ground-radio", name: "Ground nRF24L01+ PA+LNA", role: "PTX poller", connection: "SPI to ground ESP32-C3; polls every configured interval", protocol: "nRF24 Enhanced ShockBurst / auto-ACK", voltage: "Radio module 3.3 V from 5 V socket adapter; decoupling required", firmware: "Sends uplink stream/polls and receives air ACK payloads.", files: ["src/common/radio_link.cpp", "include/radio_config.h", "lib/LinkCore/src/bridge.h"], testCases: ["T-01 module sanity", "T-02 two-way exchange", "T-03 sustained throughput", "T-08 LOS range"] },
            { id: "ground", name: "Ground ESP32-C3", role: "PTX poller and USB CDC serial endpoint", connection: "Native USB CDC by default; optional UART GPIO20/21; SPI to radio", protocol: "USB CDC serial stream or optional UART 115200", voltage: "5 V from USB-C; GPIO logic 3.3 V", firmware: "Pumps GCS bytes into the radio bridge and radio bytes to GCS.", files: ["src/ground/main.cpp", "include/ground_unit.h", "platformio.ini"], testCases: ["T-02 two-way exchange", "T-06 GCS soak", "T-14 COM-port open/close", "T-15 Android connect"] },
            { id: "gcs", name: "Ground station computer", role: "Mission Planner / QGroundControl / MAVProxy endpoint", connection: "USB-C serial CDC or documented ground_uart USB-TTL path", protocol: "MAVLink serial stream to GCS software", voltage: "USB powered; exact host/device behavior depends on platform", firmware: "No direct browser serial integration is provided by this extension.", files: ["docs/GCS_CONNECTIVITY.md", "docs/TEST_PLAN.md"], testCases: ["T-04 MAVLink integrity", "T-06 GCS soak", "T-14 COM-port open/close"] },
        ],
        safety: "Telemetry is not a control or failsafe link. Keep RC and vehicle failsafes independent; this dashboard cannot arm or control a vehicle.",
    };
}

async function runBuild(root, action) {
    const args = testCommands[action];
    if (!args) throw new Error("This build/test operation is not allowlisted.");
    const startedAt = new Date().toISOString();
    const command = `pio ${args.join(" ")}`;
    const result = await new Promise((resolve) => {
        let settled = false;
        let output = "";
        let process;
        try {
            process = spawn("pio", args, { cwd: root, shell: false, windowsHide: true });
        } catch (error) {
            resolve({ exitCode: null, error: error.message, output: "" });
            return;
        }
        const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            process.kill();
            resolve({ exitCode: null, error: "Command timed out after 8 minutes.", output });
        }, 8 * 60 * 1000);
        const append = (chunk) => {
            output += chunk.toString();
            if (output.length > 200_000) output = output.slice(-200_000);
        };
        process.stdout.on("data", append);
        process.stderr.on("data", append);
        process.on("error", (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve({ exitCode: null, error: error.message, output });
        });
        process.on("close", (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve({ exitCode: code, signal, output });
        });
    });
    const run = {
        action, command, startedAt, finishedAt: new Date().toISOString(),
        exitCode: result.exitCode, error: result.error || null,
        status: result.exitCode === 0 ? "Passed" : result.error?.includes("timed out") ? "Timed out" : result.exitCode === null ? "Unavailable" : "Failed",
        output: result.output || "",
    };
    await updateState(root, (state) => {
        state.runHistory.unshift(run);
        state.runHistory = state.runHistory.slice(0, 30);
        return state;
    });
    return run;
}

async function summarizeDocument(root, relativePath) {
    const content = await readRepoFile(root, relativePath);
    const headings = content.split(/\r?\n/).filter((line) => /^#{1,4}\s/.test(line)).slice(0, 12);
    const paragraphs = content.split(/\r?\n\s*\r?\n/).map((part) => part.trim())
        .filter((part) => part && !part.startsWith("#") && !part.startsWith("|") && !part.startsWith("```"))
        .slice(0, 4).map((part) => part.replace(/\s+/g, " ").slice(0, 500));
    return { path: relativePath, headings, keyText: paragraphs, source: relativePath, note: "Extracted from the current repository file; this is not an edit." };
}

async function dispatchAction(action, input, context) {
    const root = context.root;
    const snapshot = await repositorySnapshot(root);
    const state = await loadState(root);
    switch (action) {
        case "get_project_status":
        case "refresh_repository_status":
            return {
                repository: snapshot.repository, phase: snapshot.phase, health: snapshot.health,
                progress: snapshot.overallProgress === null ? "Progress not quantified" : `${snapshot.overallProgress}% of documented roadmap checklist items (${snapshot.roadmapCounts.completed}/${snapshot.roadmapCounts.total})`,
                blockers: snapshot.blockers, nextActions: snapshot.nextActions, lastUpdated: snapshot.lastUpdated,
                openIssues: snapshot.issues.available ? snapshot.issues.issues : { unavailable: snapshot.issues.reason },
            };
        case "get_architecture": return architecture();
        case "get_hardware_configuration":
            return { pins: snapshot.pins, checklist: state.checklist, powerWarnings: [
                "Do not connect USB power and Pixhawk TELEM1 5 V to the air unit simultaneously.",
                "Use the nRF24 socket adapter regulator and local 10-100 uF + 0.1 uF capacitors; do not power PA+LNA from the ESP32 3.3 V pin.",
                "Verify Pixhawk pinout, TX/RX crossover, common ground, continuity, and antenna before power.",
            ], source: ["include/pins.h", "docs/PIN_DIAGRAM.md", "docs/HARDWARE_SETUP.md"] };
        case "get_firmware_status":
            return { status: snapshot.firmwareStatus, environments: snapshot.buildEnvs, sourceFiles: sourceList(snapshot), framework: snapshot.framework, verified: ["LinkCore logic and firmware main files are documented as exercised by host tests."], unverified: ["Real ESP32 toolchain build", "RF24 behavior and radio performance on hardware", "UART/USB integration with a real Pixhawk/GCS"], source: ["src/air/main.cpp", "src/ground/main.cpp", "lib/LinkCore/src/bridge.h", "docs/HEADER_REFERENCE.md", "STATUS.md"] };
        case "get_radio_configuration": return snapshot.radio;
        case "get_test_results": return testResults(snapshot, state);
        case "get_roadmap":
            return { phase: snapshot.phase, milestoneHeadings: snapshot.milestones, milestones: snapshot.roadmap, counts: snapshot.roadmapCounts, source: "docs/ROADMAP.md" };
        case "get_project_blockers":
            return { documentedBlockers: snapshot.blockers, watchItems: ["Real ESP32 toolchain build and all radio numbers remain unverified, per STATUS.md."], openIssues: snapshot.issues, source: "STATUS.md and GitHub CLI issue list" };
        case "get_recent_activity": return { commits: snapshot.recentCommits, source: snapshot.recentCommits.length ? "git log" : "No local commits available." };
        case "get_tasks": return { tasks: await getTasks(root, snapshot), columns: roadmapStatuses };
        case "add_task": {
            if (typeof input.title !== "string" || !input.title.trim()) throw new Error("Task title is required.");
            const task = {
                id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
                title: input.title.trim().slice(0, 180),
                description: String(input.description || "").slice(0, 4000),
                priority: ["Low", "Medium", "High", "Critical"].includes(input.priority) ? input.priority : "Medium",
                status: roadmapStatuses.includes(input.status) ? input.status : "Backlog",
                relatedFiles: Array.isArray(input.relatedFiles) ? input.relatedFiles.filter((item) => typeof item === "string").slice(0, 20) : [],
                acceptanceCriteria: String(input.acceptanceCriteria || "").slice(0, 2000),
                createdAt: new Date().toISOString(),
            };
            const updated = await updateState(root, (saved) => { saved.customTasks.push(task); return saved; });
            return { task, taskCount: updated.customTasks.length };
        }
        case "update_task": {
            if (typeof input.taskId !== "string" || !/^(?:roadmap-\d{3}|custom-[a-z0-9-]{1,80})$/i.test(input.taskId)) throw new Error("A valid dashboard task ID is required.");
            const updated = await updateState(root, (saved) => {
                const custom = saved.customTasks.find((task) => task.id === input.taskId);
                if (custom) {
                    for (const key of ["title", "description", "acceptanceCriteria"]) if (typeof input[key] === "string") custom[key] = input[key].slice(0, 4000);
                    if (["Low", "Medium", "High", "Critical"].includes(input.priority)) custom.priority = input.priority;
                    if (roadmapStatuses.includes(input.status)) custom.status = input.status;
                    if (Array.isArray(input.relatedFiles)) custom.relatedFiles = input.relatedFiles.filter((item) => typeof item === "string").slice(0, 20);
                } else {
                    saved.taskOverrides[input.taskId] = { ...(saved.taskOverrides[input.taskId] || {}) };
                    const override = saved.taskOverrides[input.taskId];
                    for (const key of ["title", "description", "acceptanceCriteria"]) if (typeof input[key] === "string") override[key] = input[key].slice(0, 4000);
                    if (["Low", "Medium", "High", "Critical"].includes(input.priority)) override.priority = input.priority;
                    if (roadmapStatuses.includes(input.status)) override.status = input.status;
                    if (Array.isArray(input.relatedFiles)) override.relatedFiles = input.relatedFiles.filter((item) => typeof item === "string").slice(0, 20);
                }
                return saved;
            });
            return { taskId: input.taskId, saved: true, stateFile: path.basename(statePath(root)), customTaskCount: updated.customTasks.length };
        }
        case "move_task": {
            if (!roadmapStatuses.includes(input.status)) throw new Error("Unsupported task status.");
            return dispatchAction("update_task", { taskId: input.taskId, status: input.status }, context);
        }
        case "mark_task_complete":
            return dispatchAction("update_task", { taskId: input.taskId, status: "Completed" }, context);
        case "run_host_tests":
        case "build_air_firmware":
        case "build_ground_firmware":
            return runBuild(root, action);
        case "get_build_results":
            return { runs: state.runHistory, manualCommands: ["pio test -e native", "pio run -e air", "pio run -e ground"], note: "Build actions never upload or flash firmware." };
        case "get_documentation":
            return { documents: snapshot.docs, recentlyChanged: snapshot.recentCommits, availableFiles: snapshot.availableFiles.filter((file) => /^(docs|logs)\//.test(file)) };
        case "summarize_document":
            if (typeof input.path !== "string") throw new Error("Document path is required.");
            return summarizeDocument(root, input.path);
        case "suggest_documentation_update":
            if (typeof input.path !== "string" || typeof input.proposal !== "string" || !input.proposal.trim()) throw new Error("Provide a document path and a proposed update.");
            await safeFile(root, input.path);
            return { path: input.path, proposal: input.proposal.slice(0, 5000), written: false, message: "Proposal only. No repository document was changed." };
        case "explain_source_file": {
            if (typeof input.path !== "string") throw new Error("Source path is required.");
            const content = await readRepoFile(root, input.path, 200_000);
            return { path: input.path, content, explanation: `Current file content from ${input.path}. Ask the agent to explain or trace specific functions; no source files were changed.` };
        }
        default: throw new Error(`Unsupported canvas action: ${action}`);
    }
}

function sendJson(response, status, value) {
    response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    });
    response.end(JSON.stringify(value));
}

async function readRequestBody(request) {
    let body = "";
    for await (const chunk of request) {
        body += chunk;
        if (body.length > 128 * 1024) throw new Error("Request body exceeds the 128 KiB limit.");
    }
    return body ? JSON.parse(body) : {};
}

async function startServer(instanceId, root, session) {
    const server = createServer(async (request, response) => {
        try {
            const url = new URL(request.url, "http://127.0.0.1");
            if (request.method === "GET" && url.pathname === "/") {
                response.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "Referrer-Policy": "no-referrer",
                });
                createReadStream(dashboardPath).pipe(response);
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/dashboard") {
                const [snapshot, state] = await Promise.all([repositorySnapshot(root), loadState(root)]);
                sendJson(response, 200, { snapshot, state, tasks: await getTasks(root, snapshot), architecture: architecture(), tests: testResults(snapshot, state) });
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/document") {
                const relativePath = url.searchParams.get("path") || "";
                sendJson(response, 200, { path: relativePath, content: await readRepoFile(root, relativePath) });
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/state") {
                sendJson(response, 200, await loadState(root));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/state") {
                const body = await readRequestBody(request);
                const updated = await updateState(root, (state) => {
                    if (body.ui && typeof body.ui === "object") {
                        if (typeof body.ui.section === "string" && /^[a-z-]{1,40}$/.test(body.ui.section)) state.ui.section = body.ui.section;
                        if (typeof body.ui.simulation === "boolean") state.ui.simulation = body.ui.simulation;
                        if (typeof body.ui.docSearch === "string") state.ui.docSearch = body.ui.docSearch.slice(0, 200);
                        if (typeof body.ui.taskSearch === "string") state.ui.taskSearch = body.ui.taskSearch.slice(0, 200);
                        if (["All", "HEARTBEAT", "SYS_STATUS", "GPS_RAW_INT", "GLOBAL_POSITION_INT", "ATTITUDE", "VFR_HUD", "BATTERY_STATUS"].includes(body.ui.mavlinkFilter)) state.ui.mavlinkFilter = body.ui.mavlinkFilter;
                    }
                    if (body.checklist && typeof body.checklist === "object") {
                        for (const [key, value] of Object.entries(body.checklist)) {
                            if (/^[A-Za-z0-9_-]{1,80}$/.test(key) && !["__proto__", "constructor", "prototype"].includes(key) && ["Connected", "Verified", "Needs checking", "Not connected"].includes(value)) state.checklist[key] = value;
                        }
                    }
                    if (body.notes && typeof body.notes === "object") {
                        for (const [key, value] of Object.entries(body.notes)) if (/^[A-Za-z0-9_-]{1,80}$/.test(key) && !["__proto__", "constructor", "prototype"].includes(key) && typeof value === "string") state.notes[key] = value.slice(0, 5000);
                    }
                    return state;
                });
                sendJson(response, 200, { saved: true, state: updated });
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/action") {
                const body = await readRequestBody(request);
                const result = await dispatchAction(body.action, body.input || {}, { root, session });
                sendJson(response, 200, result);
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/assistant") {
                const body = await readRequestBody(request);
                const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 4000) : "";
                if (!prompt) throw new Error("Enter an engineering question.");
                const message = `Answer the user's engineering question about this repository using its actual current files. Cite relevant file paths. Clearly distinguish verified repository facts, recommendations, and unverified assumptions. Never treat telemetry as a flight-safety or control link, and do not recommend unsafe vehicle operations.\n\nQuestion: ${prompt}`;
                const result = await session.sendAndWait(message, 120_000);
                sendJson(response, 200, { answer: result?.data?.content || "The agent did not return a final response.", status: "completed" });
                return;
            }
            sendJson(response, 404, { error: "Route not found." });
        } catch (error) {
            sendJson(response, 400, { error: error.message || "Canvas request failed." });
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not determine the canvas server port.");
    return { server, url: `http://127.0.0.1:${address.port}/`, root, session };
}

const [declaration] = manifest.canvases;
const actionHandlers = Object.fromEntries(declaration.actions.map((action) => [
    action.name,
    (ctx) => dispatchAction(action.name, ctx.input || {}, {
        root: ctx.workingDirectory || process.cwd(),
        session: ctx.session,
    }),
]));

await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions.map((action) => ({ ...action, handler: actionHandlers[action.name] })),
                open: async (ctx) => {
                    let entry = servers.get(ctx.instanceId);
                    if (!entry || entry.root !== (ctx.workingDirectory || process.cwd())) {
                        if (entry) await new Promise((resolve) => entry.server.close(resolve));
                        entry = await startServer(ctx.instanceId, ctx.workingDirectory || process.cwd(), ctx.session);
                        servers.set(ctx.instanceId, entry);
                    } else {
                        entry.session = ctx.session;
                    }
                    return { title: declaration.displayName, url: entry.url };
                },
                onClose: async (ctx) => {
                    const entry = servers.get(ctx.instanceId);
                    if (!entry) return;
                    servers.delete(ctx.instanceId);
                    await new Promise((resolve) => entry.server.close(resolve));
                },
            }),
        ],
    },
});
