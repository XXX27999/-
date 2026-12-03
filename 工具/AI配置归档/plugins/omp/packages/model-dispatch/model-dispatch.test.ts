import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import modelDispatch from "../extensions/model-dispatch.ts";
import {
	UI_MCP_INTEGRATION_FIXTURES,
	UI_MCP_INTEGRATION_SOURCE_PNG,
	UI_MCP_REVISION,
	UI_MCP_VERIFY_REVISION,
	type UiMcpTransport,
} from "../extensions/ui-mcp.ts";
import { VOUCHER_ICON_TOOL, VOUCHER_OUTPUT, VOUCHER_TEXTURE } from "../extensions/voucher-icon.ts";
import {
	VISUAL_IMAGE_TRANSFORM_REVISION,
	VISUAL_IMAGE_TRANSFORM_TOOL,
} from "../extensions/visual-image-transform.ts";

// 宿主 19.1.0 注入的 pi.zod 是 @oh-my-pi/omptype/zod 兼容 builder，不是全功能 zod：
// 没有 z.tuple / z.discriminatedUnion。本目录没有 node_modules；优先加载与宿主同版本的
// 19.1.0 缓存源，回退全局安装的同源包。禁止回退全功能 zod，否则会掩盖宿主构造缺口。
const hostZodCandidates = [
	join(homedir(), ".bun/install/cache/@oh-my-pi/omptype@19.1.0@@registry.npmmirror.com@@@1/dist/js/zod.js"),
	join(homedir(), ".bun/install/global/node_modules/@oh-my-pi/omptype/dist/js/zod.js"),
];
let hostZod: Record<string, unknown> | undefined;
for (const candidate of hostZodCandidates) {
	try {
		hostZod = (await import(pathToFileURL(candidate).href)) as Record<string, unknown>;
		break;
	} catch {
		// 只读探测下一个安装位置；全部失败时明确失败，不回退全功能 zod。
	}
}
if (!hostZod) throw new Error("找不到宿主同源 @oh-my-pi/omptype/zod builder");
const z = hostZod;

/**
 * 隔离测试：真实 import 扩展模块并由工厂注册回调，再直接调用注册的回调。
 * 这不是重启 omp 宿主后的实测；宿主加载还需重启。
 */

interface MockModel {
	provider: string;
	id: string;
}

interface MockAgent {
	kind: "main" | "sub";
	id: string;
	name: string;
	depth: number;
	parentId?: string;
}

interface Notice {
	message: string;
	level?: string;
}

interface ToolResult {
	content: Array<{ type: string; text?: string }>;
	details?: Record<string, unknown>;
	isError?: boolean;
}

interface RegisteredTool {
	name: string;
	parameters?: unknown;
	execute: (...args: unknown[]) => Promise<ToolResult>;
}

interface MockToolInfo {
	name: string;
	mcpServerName?: string;
	mcpToolName?: string;
	sourceInfo?: { source?: string };
}

interface RegisteredCommand {
	handler: (args: string, ctx: unknown) => Promise<void>;
}

interface MockContext {
	cwd: string;
	agent: MockAgent;
	models: {
		resolve(spec: string): MockModel;
		current(): MockModel;
	};
	ui: {
		notify(message: string, level?: string): void;
	};
	sessionManager: {
		getBranch(): unknown[];
		getSessionId?(): string | null;
	};
}

interface HarnessOptions {
	agent?: MockAgent;
	branch?: unknown[];
	auditLog?: string;
	/** null 模拟宿主未提供 session id；缺省给测试一个稳定真实值。 */
	sessionId?: string | null;
	/** 模拟宿主 getAllTools/getActiveTools 的注册表证据；缺省为空注册表。 */
	toolInfos?: MockToolInfo[];
	/** 固定验证 handler 的隔离 transport/状态目录；缺省不注入。 */
	uiMcp?: {
		transport?: UiMcpTransport;
		stateDir?: string;
		backupDir?: string;
		now?: () => number;
	};
}

interface BlockResult {
	block: true;
	reason?: string;
}

type Handler = (event: unknown, ctx: unknown) => unknown;

const midTask = {
	phase: "implement",
	role: "mid",
	tools: ["edit", "bash"],
	acceptance: ["bun test"],
};

const cheapTask = {
	phase: "bulk",
	role: "cheap",
	tools: ["edit"],
	acceptance: ["lint"],
};

const aestheticTask = {
	phase: "aesthetic",
	role: "aesthetic",
	tools: ["write", "edit", "generate_image", "bash"],
	files: ["assets/**"],
	acceptance: ["review screenshot"],
};

function marker(contract: unknown): string {
	return `DISPATCH_CONTRACT:${JSON.stringify(contract)}`;
}

function isBlockResult(value: unknown): value is BlockResult {
	if (typeof value !== "object" || value === null || !("block" in value)) return false;
	return value.block === true;
}

function harness(options: HarnessOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "omp-model-dispatch-"));
	const auditLog = options.auditLog ?? join(dir, "dispatch.log");
	const sessionId = options.sessionId === undefined ? "session-test" : options.sessionId;
	const handlers = new Map<string, Handler[]>();
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, RegisteredCommand>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const notices: Notice[] = [];
	const modelCalls: Array<{ model: MockModel; thinking?: string }> = [];
	let current: MockModel = { provider: "test", id: "initial" };
	let callSeq = 0;

	const ctx: MockContext = {
		cwd: dir,
		agent: options.agent ?? { kind: "main", id: "Main", name: "main", depth: 0 },
		models: {
			resolve(spec: string) {
				return { provider: "test", id: spec.replace(/^@/, "") };
			},
			current() {
				return current;
			},
		},
		ui: {
			notify(message: string, level?: string) {
				notices.push({ message, level });
			},
		},
		sessionManager: {
			getBranch() {
				return options.branch ?? [];
			},
			...(sessionId === null ? {} : { getSessionId: () => sessionId }),
		},
	};

	const pi = {
		zod: z,
		logger: { error() {}, warn() {}, info() {}, debug() {} },
		typebox: {},
		arktype: {},
		pi: {},
		on(name: string, handler: Handler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
		getAllTools() {
			return options.toolInfos ?? [];
		},
		getActiveTools() {
			return (options.toolInfos ?? []).map((tool) => tool.name);
		},
		registerCommand(name: string, command: RegisteredCommand) {
			commands.set(name, command);
		},
		appendEntry(customType: string, data: unknown) {
			entries.push({ customType, data });
		},
		async setModel(model: MockModel, _mode?: string, thinking?: string) {
			current = model;
			modelCalls.push({ model, thinking });
			return true;
		},
	};

	// The host passes the real ExtensionAPI; this test double only implements the
	// members model-dispatch.ts touches, so one boundary cast is unavoidable.
	modelDispatch(pi as unknown as ExtensionAPI, {
		auditLog,
		...(options.uiMcp ? { uiMcp: options.uiMcp } : {}),
	});

	const emit = async (
		name: string,
		payload: Record<string, unknown> = {},
		context: unknown = ctx,
	): Promise<unknown[]> => {
		const results: unknown[] = [];
		for (const handler of handlers.get(name) ?? []) {
			results.push(await handler({ type: name, ...payload }, context));
		}
		return results;
	};

	const blockOf = async (
		toolName: string,
		input: Record<string, unknown>,
		context: unknown = ctx,
		callId?: string,
	): Promise<BlockResult | undefined> => {
		const results = await emit(
			"tool_call",
			{ toolCallId: callId ?? `call-${++callSeq}`, toolName, input },
			context,
		);
		return results.find(isBlockResult);
	};

	const switchTool = async (
		params: Record<string, unknown>,
		context: unknown = ctx,
	): Promise<ToolResult> => {
		const tool = tools.get("switch_model");
		if (!tool) throw new Error("switch_model was not registered");
		return tool.execute("call-switch", params, undefined, undefined, context);
	};

	const command = async (args: string, context: unknown = ctx): Promise<void> => {
		const cmd = commands.get("dispatch");
		if (!cmd) throw new Error("dispatch command was not registered");
		await cmd.handler(args, context);
	};

	const acceptSubContract = async (context: MockContext, contract: unknown): Promise<void> => {
		await emit(
			"before_agent_start",
			{ reason: "prompt", prompt: `执行切片。${marker(contract)}`, systemPrompt: [] },
			context,
		);
	};

	const audit = (): string => {
		try {
			return readFileSync(auditLog, "utf8");
		} catch {
			return "";
		}
	};

	return {
		pi,
		ctx,
		tools,
		emit,
		blockOf,
		switchTool,
		command,
		acceptSubContract,
		audit,
		sessionId,
		notices,
		entries,
		modelCalls,
		dir,
		auditLog,
	};
}

function subContext(base: MockContext, name: string, id = `0-${name}`): MockContext {
	return {
		...base,
		agent: { kind: "sub", id, name, depth: 1, parentId: "Main" },
	};
}

/** 同一 sub agent 的另一份宿主 session 视图；只替换真实 getSessionId，身份仍来自 base。 */
function withSession(base: MockContext, sessionId: string | null): MockContext {
	return {
		...base,
		sessionManager: {
			getBranch: () => base.sessionManager.getBranch(),
			...(sessionId === null ? {} : { getSessionId: () => sessionId }),
		},
	};
}

describe("undeclared main", () => {
	test("blocks mutation and commands, keeps reads and contracted task coordination", async () => {
		const h = harness();
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "ls" }))?.block).toBe(true);
		expect(await h.blockOf("read", { path: "src/a.ts" })).toBeUndefined();
		expect(await h.blockOf("grep", { pattern: "x", path: "src" })).toBeUndefined();
		expect(await h.blockOf("glob", { path: "src/**/*.ts" })).toBeUndefined();
		expect(
			await h.blockOf("task", { agent: "mid-worker", task: `slice ${marker(midTask)}` }),
		).toBeUndefined();
	});
});

describe("role aliases and read-only roles", () => {
	test("@PLAN is case-insensitive and cannot write or verify", async () => {
		const h = harness();
		const switched = await h.switchTool({ spec: "@PLAN" });
		expect(switched.details?.ok).toBe(true);
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "bun test" }))?.block).toBe(true);
		expect(await h.blockOf("bash", { command: "rg -n TODO src" })).toBeUndefined();
		expect((await h.blockOf("eval", { code: "1 + 1" }))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "xd://ast_edit", content: "{}" }))?.block).toBe(true);
		expect(await h.blockOf("write", { path: "xd://read", content: "{}" })).toBeUndefined();
	});

	test("slow maps to reason and reason/deep cannot write", async () => {
		const h = harness();
		const slow = await h.switchTool({ spec: "@slow" });
		expect(slow.details?.role).toBe("reason");
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }))?.block).toBe(true);
		expect(await h.blockOf("bash", { command: "git status" })).toBeUndefined();
		expect((await h.blockOf("bash", { command: "bun test" }))?.block).toBe(true);

		await h.switchTool({ spec: "@deep" });
		expect((await h.blockOf("ast_edit", { paths: ["src/**/*.ts"], ops: [] }))?.block).toBe(true);
		expect(await h.blockOf("bash", { command: "rg -n foo src" })).toBeUndefined();
	});
});

describe("main coordination boundary", () => {
	test("main @mid cannot write; dedicated mid-worker can with a dispatch contract", async () => {
		const h = harness();
		const missing = await h.switchTool({ spec: "@mid" });
		expect(missing.isError).toBe(true);
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }))?.block).toBe(true);

		const ok = await h.switchTool({ spec: "@MID", task: midTask });
		expect(ok.details?.ok).toBe(true);
		expect((await h.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "bun test" }))?.block).toBe(true);

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, midTask);
		expect(await h.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, mid)).toBeUndefined();
		expect(await h.blockOf("bash", { command: "bun test" }, mid)).toBeUndefined();
		expect(
			(await h.blockOf("ast_edit", { paths: ["src/**/*.ts"], ops: [{ pat: "a", out: "b" }] }, mid))?.block,
		).toBe(true);
		expect((await h.blockOf("write", { path: "xd://ast_edit", content: "{}" }, mid))?.block).toBe(true);

		const noContract = subContext(h.ctx, "mid-worker", "0-mid-no-contract");
		expect((await h.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, noContract))?.block).toBe(
			true,
		);
		const mainTask = await h.blockOf("task", { agent: "mid-worker", task: marker(midTask) });
		expect(mainTask?.block).toBe(true);
		expect(mainTask?.reason).toContain("主控");
	});

	test("unknown role clears execution permission", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		const unknown = await h.switchTool({ spec: "@bogus" });
		expect(unknown.isError).toBe(true);
		expect((await h.blockOf("bash", { command: "ls" }))?.block).toBe(true);
		expect(await h.blockOf("read", { path: "src/a.ts" })).toBeUndefined();
	});

	test("bulk-worker identity edits by contract but cannot eval or spawn", async () => {
		const h = harness({ agent: { kind: "sub", id: "0-bulk", name: "bulk-worker", depth: 1 } });
		await h.acceptSubContract(h.ctx, cheapTask);
		expect(await h.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" })).toBeUndefined();
		expect((await h.blockOf("bash", { command: "ls" }))?.block).toBe(true);
		expect((await h.blockOf("eval", { code: "1" }))?.block).toBe(true);
		expect((await h.blockOf("task", { agent: "mid-worker", task: "nested" }))?.block).toBe(true);
	});
});

describe("kb_reuse gate", () => {
	test("undeclared main and read-only roles are blocked; plan records receipts but cannot upsert", async () => {
		const h = harness();
		expect((await h.blockOf("kb_reuse", { op: "record" }))?.block).toBe(true);

		await h.switchTool({ spec: "@plan" });
		expect(await h.blockOf("kb_reuse", { op: "recall" })).toBeUndefined();
		expect(await h.blockOf("kb_reuse", { op: "record" })).toBeUndefined();
		expect((await h.blockOf("kb_reuse", { op: "upsert" }))?.block).toBe(true);
		expect((await h.blockOf("kb_reuse", { op: "delete" }))?.block).toBe(true);

		await h.switchTool({ spec: "@slow" });
		expect((await h.blockOf("kb_reuse", { op: "record" }))?.block).toBe(true);
		await h.switchTool({ spec: "@vision" });
		expect((await h.blockOf("kb_reuse", { op: "record" }))?.block).toBe(true);

		await h.switchTool({ spec: "@mid", task: midTask });
		const mainMid = await h.blockOf("kb_reuse", { op: "record" });
		expect(mainMid?.block).toBe(true);
		expect(mainMid?.reason).toContain("主控不直接调用");
	});

	test("contracted mid-worker and bulk-worker may record receipts, unknown tools stay blocked", async () => {
		const midHarness = harness();
		const mid = subContext(midHarness.ctx, "mid-worker");
		const midKb = { ...midTask, tools: [...midTask.tools, "kb_reuse"] };
		await midHarness.acceptSubContract(mid, midKb);
		expect(await midHarness.blockOf("kb_reuse", { op: "record" }, mid)).toBeUndefined();
		expect(await midHarness.blockOf("kb_reuse", { op: "upsert" }, mid)).toBeUndefined();
		expect(
			await midHarness.blockOf("write", { path: "xd://kb_reuse", content: '{"op":"record"}' }, mid),
		).toBeUndefined();

		const midNoKb = subContext(midHarness.ctx, "mid-worker", "0-mid-kb-missing");
		await midHarness.acceptSubContract(midNoKb, midTask);
		expect((await midHarness.blockOf("kb_reuse", { op: "record" }, midNoKb))?.block).toBe(true);

		const midNoContract = subContext(midHarness.ctx, "mid-worker", "0-mid-kb-no-contract");
		expect((await midHarness.blockOf("kb_reuse", { op: "record" }, midNoContract))?.block).toBe(true);

		const bulk = harness({ agent: { kind: "sub", id: "0-bulk", name: "bulk-worker", depth: 1 } });
		const cheapKb = { ...cheapTask, tools: ["bash", "kb_reuse"] };
		await bulk.acceptSubContract(bulk.ctx, cheapKb);
		expect(await bulk.blockOf("kb_reuse", { op: "record" })).toBeUndefined();
		expect(
			await bulk.blockOf("write", { path: "xd://kb_reuse", content: '{"op":"record"}' }),
		).toBeUndefined();
		const unknown = await bulk.blockOf("frobnicate", {});
		expect(unknown?.block).toBe(true);
		expect(unknown?.reason).toContain("未知工具");
	});
});

describe("aesthetic", () => {
	test("main aesthetic needs a contract for images and never edits files", async () => {
		const h = harness();
		await h.switchTool({ spec: "@aesthetic" });
		const noContract = await h.blockOf("generate_image", { prompt: "ui mock" });
		expect(noContract?.block).toBe(true);
		expect(noContract?.reason).toContain("DISPATCH_CONTRACT");
		expect((await h.blockOf("image_gen.imagegen", { prompt: "ui mock" }))?.block).toBe(true);
		expect((await h.blockOf("mcp__image_relay_generate", { prompt: "ui mock" }))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "src/app.ts", content: "x" }))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "bun test" }))?.block).toBe(true);
		expect(await h.blockOf("bash", { command: "ls assets" })).toBeUndefined();

		await h.switchTool({ spec: "@aesthetic", task: aestheticTask });
		expect(await h.blockOf("generate_image", { prompt: "ui mock" })).toBeUndefined();
		expect(await h.blockOf("image_generation", { prompt: "ui mock" })).toBeUndefined();
		expect(await h.blockOf("imagegen", { prompt: "ui mock" })).toBeUndefined();
		expect((await h.blockOf("write", { path: "assets/logo.svg", content: "<svg/>" }))?.block).toBe(true);
		expect((await h.blockOf("mcp__image_relay_generate", { prompt: "ui mock" }))?.block).toBe(true);
		expect((await h.blockOf("image_gen.imagegen", { prompt: "ui mock" }))?.block).toBe(true);
	});

	test("aesthetic subagent receives files scope through the task contract", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		const noContract = await h.blockOf("generate_image", { prompt: "x" }, sub);
		expect(noContract?.block).toBe(true);
		expect(noContract?.reason).toContain("DISPATCH_CONTRACT");
		expect((await h.blockOf("mcp__image_relay_generate", { prompt: "x" }, sub))?.block).toBe(true);
		expect((await h.blockOf("image_gen.imagegen", { prompt: "x" }, sub))?.block).toBe(true);
		expect(
			(await h.blockOf("write", { path: "xd://imagegen", content: JSON.stringify({ prompt: "x" }) }, sub))
				?.block,
		).toBe(true);
		expect((await h.blockOf("write", { path: "assets/logo.svg", content: "<svg/>" }, sub))?.block).toBe(true);

		await h.acceptSubContract(sub, aestheticTask);
		expect(await h.blockOf("generate_image", { prompt: "x" }, sub)).toBeUndefined();

		// 畸形 marker 与 role 不匹配都清空旧契约，不能沿用上一次有效声明。
		await h.emit(
			"before_agent_start",
			{ reason: "prompt", prompt: "DISPATCH_CONTRACT:{broken", systemPrompt: [] },
			sub,
		);
		const broken = await h.blockOf("generate_image", { prompt: "x" }, sub);
		expect(broken?.block).toBe(true);
		expect(broken?.reason).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, aestheticTask);
		await h.acceptSubContract(sub, { ...aestheticTask, role: "mid" });
		const wrongRole = await h.blockOf("generate_image", { prompt: "x" }, sub);
		expect(wrongRole?.block).toBe(true);
		expect(wrongRole?.reason).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, aestheticTask);
		expect(await h.blockOf("write", { path: "assets/logo.svg", content: "<svg/>" }, sub)).toBeUndefined();
		expect(await h.blockOf("edit", { path: "assets/icon.css", old_string: "a", new_string: "b" }, sub)).toBeUndefined();
		expect(await h.blockOf("image_gen", { prompt: "x" }, sub)).toBeUndefined();
		expect(await h.blockOf("write", { path: "xd://imagegen", content: "{\"prompt\":\"x\"}" }, sub)).toBeUndefined();
		expect((await h.blockOf("write", { path: "src/app.ts", content: "x" }, sub))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "config.json", content: "{}" }, sub))?.block).toBe(true);
		expect((await h.blockOf("edit", { input: "*** Update File: assets/icon.css\n" }, sub))?.block).toBe(true);
		expect((await h.blockOf("ast_edit", { paths: ["assets/**"], ops: [] }, sub))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "xd://edit", content: "{}" }, sub))?.block).toBe(true);
		expect((await h.blockOf("eval", { code: "1" }, sub))?.block).toBe(true);

		await h.acceptSubContract(sub, { ...aestheticTask, files: [] });
		expect((await h.blockOf("write", { path: "assets/logo.svg", content: "<svg/>" }, sub))?.block).toBe(true);
		// 生图契约可带空 files；这只授权生图，不授权任何视觉文件写入。
		expect(await h.blockOf("generate_image", { prompt: "x" }, sub)).toBeUndefined();
	});
});

describe("ui_mcp restricted device", () => {
	const uiMcpTask = {
		phase: "aesthetic",
		role: "aesthetic",
		tools: ["ui_mcp"],
		files: ["/GSZW/Asset/Blueprint/Prefabs/UI/BattleHUD"],
		acceptance: ["inspect BattleHUD"],
	};
	const inspectCall = { action: "inspect", asset_path: "/GSZW/Asset/Blueprint/Prefabs/UI/BattleHUD" };

	test("main and non-aesthetic subagents cannot call ui_mcp", async () => {
		const h = harness();
		expect((await h.blockOf("ui_mcp", inspectCall))?.block).toBe(true);
		expect(h.audit()).toContain("只能由 task 派发");

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, midTask);
		expect((await h.blockOf("ui_mcp", inspectCall, mid))?.block).toBe(true);
		expect(h.audit()).toContain("仅 aesthetic");
	});

	test("aesthetic needs a contract, ui_mcp in tools and non-empty files", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		expect((await h.blockOf("ui_mcp", inspectCall, sub))?.block).toBe(true);
		expect(h.audit()).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, { ...uiMcpTask, tools: ["edit", "write"] });
		expect((await h.blockOf("ui_mcp", inspectCall, sub))?.block).toBe(true);
		expect(h.audit()).toContain("task.tools 未声明 ui_mcp");

		await h.acceptSubContract(sub, { ...uiMcpTask, files: [] });
		expect((await h.blockOf("ui_mcp", inspectCall, sub))?.block).toBe(true);
		expect(h.audit()).toContain("task.files 为空");

		await h.acceptSubContract(sub, uiMcpTask);
		expect(await h.blockOf("ui_mcp", inspectCall, sub)).toBeUndefined();
	});

	test("registered ui_mcp parameters expose strict operations schema at the public registerTool boundary", () => {
		const h = harness();
		const tool = h.tools.get("ui_mcp");
		expect(tool).toBeDefined();
		const parameters = tool?.parameters as
			| { safeParse(value: unknown): { success: boolean } }
			| undefined;
		expect(parameters).toBeDefined();
		const layout = {
			auto_size: false,
			anchors: [0, 0, 0, 0],
			offsets: [10, 10, 200, 30],
			alignment: [0, 0],
		};
		const operations = [
			{
				op: "create_widget",
				class: "TextBlock",
				name: "TxtNew",
				parent: "CanvasPanel_0",
				layout,
			},
			{ op: "set_layout", widget: "TxtNew", layout },
			{ op: "set_visual", widget: "TxtNew", property: "FontSize", value: 16 },
			{
				op: "bind_brush_resource",
				widget: "Image_1",
				slot: "WidgetStyle.Normal",
				texture: "/pet_paradise/Asset/TuPian/icon",
			},
			{
				op: "import_texture",
				source_path: "D:/tmp/icon.png",
				asset_path: "/pet_paradise/Asset/TuPian/icon",
			},
		];
		const plan = { action: "plan", asset_path: inspectCall.asset_path, operations };
		expect(parameters?.safeParse(plan).success).toBe(true);
		expect(
			parameters?.safeParse({
				action: "plan",
				asset_path: inspectCall.asset_path,
				changes: [{ widget: "PanelBg", property: "DrawAs", value: 1 }],
			}).success,
		).toBe(true);
		expect(
			parameters?.safeParse({
				...plan,
				operations: [{ ...operations[0], code: "import unreal_engine as ue" }],
			}).success,
		).toBe(false);
		expect(parameters?.safeParse({ ...plan, code: "print(1)" }).success).toBe(false);
		expect(
			parameters?.safeParse({
				action: "plan",
				asset_path: inspectCall.asset_path,
				operations: [{ op: "widget_remove", widget: "PanelBg" }],
			}).success,
		).toBe(false);
		expect(
			parameters?.safeParse({ action: "plan", asset_path: inspectCall.asset_path, operations: ["not-an-object"] })
				.success,
		).toBe(false);
		// 宿主 19.1.0 没有 z.tuple；定长元组改用 array+min/max 后，错长度仍必须在宿主层拒绝。
		expect(
			parameters?.safeParse({
				...plan,
				operations: [{ ...operations[0], layout: { ...layout, anchors: [0, 0, 0] } }],
			}).success,
		).toBe(false);
		expect(
			parameters?.safeParse({
				...plan,
				operations: [{ ...operations[1], layout: { ...layout, alignment: [0, 0, 0] } }],
			}).success,
		).toBe(false);
		expect(
			parameters?.safeParse({
				...plan,
				operations: [
					{ op: "set_visual", widget: "TxtNew", property: "ColorAndOpacity", value: [1, 1, 1, 1] },
				],
			}).success,
		).toBe(true);
		expect(
			parameters?.safeParse({
				...plan,
				operations: [{ op: "set_visual", widget: "TxtNew", property: "ColorAndOpacity", value: [1, 1, 1] }],
			}).success,
		).toBe(false);
		expect(
			parameters?.safeParse({
				action: "plan",
				asset_path: inspectCall.asset_path,
				changes: [{ widget: "PanelBg", property: "Margin", value: [0, 0, 0, 0, 0] }],
			}).success,
		).toBe(false);
	});

	test("rejects arbitrary code, unknown properties and xd smuggling before authorization", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, uiMcpTask);
		expect(
			(await h.blockOf("ui_mcp", { ...inspectCall, code: "import unreal_engine as ue" }, sub))?.block,
		).toBe(true);
		expect(
			(await h.blockOf("ue_py", { code: "import unreal_engine as ue\nue.log('x')" }, sub))?.block,
		).toBe(true);
		expect(
			(await h.blockOf("write", { path: "xd://ue_py", content: JSON.stringify({ code: "1" }) }, sub))?.block,
		).toBe(true);
		expect(
			(await h.blockOf(
				"ui_mcp",
				{
					action: "plan",
					asset_path: inspectCall.asset_path,
					changes: [{ widget: "PanelBg", property: "Visibility", value: 3 }],
				},
				sub,
			))?.block,
		).toBe(true);
		expect(
			(
				await h.blockOf(
					"write",
					{ path: "xd://ui_mcp", content: JSON.stringify({ ...inspectCall, code: "1" }) },
					sub,
				)
			)?.block,
		).toBe(true);
		expect(
			await h.blockOf(
				"write",
				{ path: "xd://ui_mcp", content: JSON.stringify(inspectCall) },
				sub,
			),
		).toBeUndefined();
		expect(h.audit()).toContain("blocked-ui-mcp-params");
	});
});

function verifyHostTransport(engineDir: string): UiMcpTransport {
	return {
		async call(name) {
			if (name === "ue_read") {
				const context = {
					ready: true,
					editor_context: {
						engine_project: "GSZW",
						engine_project_dir: engineDir,
						ugc_project: "GSZW",
						ugc_project_asset_dir: "UGCProjects/GSZW/Asset",
					},
				};
				const status = { ready: true, current_project: "GSZW" };
				return {
					isError: false,
					text: JSON.stringify({
						output: JSON.stringify({
							mode: "batch",
							results: [
								{ index: 0, query: "ctx:", success: true, output: JSON.stringify(context) },
								{ index: 1, query: "status:", success: true, output: JSON.stringify(status) },
							],
						}),
					}),
				};
			}
			return { isError: true, text: `unexpected ${name}` };
		},
	};
}

describe("ui_mcp_verify fixed integration gate", () => {
	const verifyFiles = [
		UI_MCP_INTEGRATION_FIXTURES.positive.wbp,
		UI_MCP_INTEGRATION_FIXTURES.positive.texture,
		UI_MCP_INTEGRATION_FIXTURES.rollback.wbp,
		UI_MCP_INTEGRATION_FIXTURES.rollback.texture,
		UI_MCP_INTEGRATION_SOURCE_PNG,
	];
	const verifyTask = {
		phase: "bridge_verify",
		role: "aesthetic",
		tools: ["ui_mcp_verify"],
		files: verifyFiles,
		acceptance: ["positive then rollback"],
	};

	test("requires real aesthetic identity, exact tool and full fixed fixture scope", async () => {
		const h = harness();
		expect((await h.blockOf("ui_mcp_verify", { scenario: "positive" }))?.block).toBe(true);

		const mid = subContext(h.ctx, "mid-worker", "0-mid-verify");
		await h.acceptSubContract(mid, midTask);
		const midDenied = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, mid);
		expect(midDenied?.block).toBe(true);
		expect(midDenied?.reason).toContain("仅 aesthetic");

		const sub = subContext(h.ctx, "aesthetic");
		const noContract = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub);
		expect(noContract?.block).toBe(true);
		expect(noContract?.reason).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, { ...verifyTask, tools: ["ui_mcp"] });
		const noTool = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub);
		expect(noTool?.block).toBe(true);
		expect(noTool?.reason).toContain("未精确声明");

		await h.acceptSubContract(sub, {
			...verifyTask,
			files: verifyFiles.filter((entry) => entry !== UI_MCP_INTEGRATION_SOURCE_PNG),
		});
		const noPng = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub);
		expect(noPng?.block).toBe(true);
		expect(noPng?.reason).toContain("固定源 PNG");

		await h.acceptSubContract(sub, verifyTask);
		const ready = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub);
		// 真实身份、精确 tools 与固定五项 files 全部成立后放行到注册 handler；
		// 票据签发/消费与批次状态由 handler/runtime 继续校验，不在 tool_call 层伪造成功。
		expect(ready).toBeUndefined();
	});

	test("registered handler issues one private ticket and consumes it once", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-ui-mcp-verify-host-"));
		try {
			const engineDir = join(dir, "engine", "ShadowTrackerExtra");
			mkdirSync(join(engineDir, "UGCProjects", "GSZW", "Asset"), { recursive: true });
			const stateDir = join(dir, "state");
			const h = harness({
				sessionId: "session-handler-verify",
				uiMcp: { transport: verifyHostTransport(engineDir), stateDir },
			});
			const sub = subContext(h.ctx, "aesthetic");
			await h.acceptSubContract(sub, verifyTask);
			expect(await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub)).toBeUndefined();

			const tool = h.tools.get("ui_mcp_verify");
			expect(tool).toBeTruthy();
			const result = await tool!.execute("call-verify", { scenario: "positive" }, undefined, undefined, sub);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("固定验证要求 pet_paradise");
			const log = h.audit();
			expect(log).toContain("ui_mcp_verify\tissued");
			expect(log).toContain("session=host-bound");
			expect(log).not.toContain("ui_mcp_verify\tblocked-session");
			expect(log).toContain("ui_mcp_verify\tstopped");
			// 预检失败只撤销本次 running 登记，不留下 blocked 批次。
			expect(existsSync(join(stateDir, "verification-batch.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("blocks the registered handler before issuing when the host session id is missing", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-ui-mcp-verify-session-"));
		try {
			let transportCalls = 0;
			const transport: UiMcpTransport = {
				async call() {
					transportCalls++;
					return { isError: true, text: "unexpected transport call" };
				},
			};
			const h = harness({
				sessionId: null,
				uiMcp: { transport, stateDir: join(dir, "state") },
			});
			const sub = subContext(h.ctx, "aesthetic");
			await h.acceptSubContract(sub, verifyTask);
			// 契约本身可以接受，但宿主没有可绑定的真实 session；handler 必须在签发前失败关闭。
			expect(h.audit()).toContain("sub-contract\taccepted");

			const tool = h.tools.get("ui_mcp_verify");
			expect(tool).toBeTruthy();
			const result = await tool!.execute(
				"call-verify-session-missing",
				{ scenario: "positive" },
				undefined,
				undefined,
				sub,
			);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("宿主未提供真实 session id");
			const log = h.audit();
			expect(log).toContain("ui_mcp_verify\tblocked-session");
			expect(log).toContain("reason=session-missing");
			expect(log).not.toContain("ui_mcp_verify\tissued");
			expect(transportCalls).toBe(0);
			expect(existsSync(join(dir, "state", "verification-batch.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejects the same agent when the handler presents a different host session", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-ui-mcp-verify-session-"));
		try {
			let transportCalls = 0;
			const transport: UiMcpTransport = {
				async call() {
					transportCalls++;
					return { isError: true, text: "unexpected transport call" };
				},
			};
			const h = harness({
				sessionId: "session-a",
				uiMcp: { transport, stateDir: join(dir, "state") },
			});
			const sub = subContext(h.ctx, "aesthetic");
			await h.acceptSubContract(sub, verifyTask);
			expect(h.audit()).toContain("sub-contract\taccepted");

			// 同一 agent id，但宿主 ctx 已返回另一个 session；不得静默沿用 session-a 的绑定。
			const switched = withSession(sub, "session-b");
			const tool = h.tools.get("ui_mcp_verify");
			expect(tool).toBeTruthy();
			const result = await tool!.execute(
				"call-verify-session-switch",
				{ scenario: "positive" },
				undefined,
				undefined,
				switched,
			);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("绑定不一致");
			const log = h.audit();
			expect(log).toContain("ui_mcp_verify\tblocked-session");
			expect(log).toContain("reason=session-mismatch");
			expect(log).not.toContain("ui_mcp_verify\tissued");
			expect(transportCalls).toBe(0);
			expect(existsSync(join(dir, "state", "verification-batch.json"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("rejects unknown parameters and xd device wrapping before any execution", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, verifyTask);

		const badInputs: Array<Record<string, unknown>> = [
			{ scenario: "positive", asset_path: UI_MCP_INTEGRATION_FIXTURES.positive.wbp },
			{ scenario: "rollback", code: "print(1)" },
			{ scenario: "positive", transport: "http://127.0.0.1:18763/mcp" },
			{ scenario: "positive", fault_after_save: true },
			{ scenario: "positive", cleanup: [UI_MCP_INTEGRATION_FIXTURES.positive.wbp] },
			// 用户 JSON 自报身份/契约不能替代真实 ctx.agent 与宿主私有 taskEpoch。
			{
				scenario: "positive",
				role: "aesthetic",
				agentId: "0-aesthetic",
				isSub: true,
				taskEpoch: "forged",
				contract: { role: "aesthetic", tools: ["ui_mcp_verify"], files: verifyFiles },
			},
			{ scenario: "transport" },
			{},
		];
		for (const input of badInputs) {
			const denied = await h.blockOf("ui_mcp_verify", input, sub);
			expect(denied?.block).toBe(true);
			expect(denied?.reason).toContain("参数拒绝");
		}

		const device = await h.blockOf(
			"write",
			{ path: "xd://ui_mcp_verify", content: JSON.stringify({ scenario: "positive" }) },
			sub,
		);
		expect(device?.block).toBe(true);
		expect(device?.reason).toContain("设备包装");
	});

	test("rotates the private task epoch on every accepted contract and drops it at session boundaries", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, verifyTask);
		const first = /sub-contract\taccepted[^\n]*\tepoch=([0-9a-f-]{36})/.exec(h.audit())?.[1];
		expect(first).toBeTruthy();

		await h.acceptSubContract(sub, verifyTask);
		const epochs = [...h.audit().matchAll(/\tepoch=([0-9a-f-]{36})/g)].map((match) => match[1]);
		expect(epochs.length).toBeGreaterThanOrEqual(2);
		expect(epochs.at(-1)).not.toBe(first);

		await h.emit("session_start", {}, sub);
		const denied = await h.blockOf("ui_mcp_verify", { scenario: "positive" }, sub);
		expect(denied?.block).toBe(true);
		expect(denied?.reason).toContain("DISPATCH_CONTRACT");
	});
});

describe("voucher_icon restricted device", () => {
	const voucherTask = {
		phase: "aesthetic",
		role: "aesthetic",
		tools: [VOUCHER_ICON_TOOL],
		files: [VOUCHER_OUTPUT, VOUCHER_TEXTURE],
		acceptance: ["voucher_icon inspect"],
	};

	test("main and non-aesthetic subagents cannot call voucher_icon", async () => {
		const h = harness();
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "prepare" }))?.block).toBe(true);
		expect(h.audit()).toContain("只能由 task 派发");

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, { ...midTask, tools: [VOUCHER_ICON_TOOL] });
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "prepare" }, mid))?.block).toBe(true);
		expect(h.audit()).toContain("仅 aesthetic");
	});

	test("aesthetic needs the fixed outputs in files and only action in params", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "import" }, sub))?.block).toBe(true);
		expect(h.audit()).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, { ...voucherTask, tools: ["write"] });
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "import" }, sub))?.block).toBe(true);
		expect(h.audit()).toContain("task.tools 未声明 voucher_icon");

		await h.acceptSubContract(sub, { ...voucherTask, files: [VOUCHER_OUTPUT] });
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "import" }, sub))?.block).toBe(true);
		expect(h.audit()).toContain("唯一纹理");

		await h.acceptSubContract(sub, { ...voucherTask, files: [VOUCHER_TEXTURE] });
		expect((await h.blockOf(VOUCHER_ICON_TOOL, { action: "import" }, sub))?.block).toBe(true);
		expect(h.audit()).toContain("派生 PNG");

		await h.acceptSubContract(sub, voucherTask);
		expect(await h.blockOf(VOUCHER_ICON_TOOL, { action: "inspect" }, sub)).toBeUndefined();
		expect(
			(await h.blockOf(VOUCHER_ICON_TOOL, { action: "import", code: "print(1)" }, sub))?.block,
		).toBe(true);
		expect(h.audit()).toContain("blocked-voucher-icon-params");
	});
});

describe("visual_image_transform restricted device", () => {
	// 1x1 透明 PNG；门禁只解析 IHDR，不调用后端，也不产生输出。
	const onePixelPng = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	const fixture = () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-visual-gate-"));
		const source = join(dir, "source.png");
		writeFileSync(source, onePixelPng);
		const output = join(dir, "out.png");
		const task = {
			phase: "aesthetic",
			role: "aesthetic",
			tools: [VISUAL_IMAGE_TRANSFORM_TOOL],
			files: [dir],
			acceptance: ["visual_image_transform gate"],
		};
		const params = { source_path: source, output_path: output, size: [1, 1] };
		return { dir, source, output, task, params };
	};

	test("main and non-aesthetic subagents are rejected before path resolution", async () => {
		const h = harness();
		const f = fixture();
		expect((await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params))?.block).toBe(true);
		expect(h.audit()).toContain("task 派发");

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, {
			...midTask,
			tools: [VISUAL_IMAGE_TRANSFORM_TOOL],
			files: [f.dir],
		});
		const midResult = await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, mid);
		expect(midResult?.block).toBe(true);
		expect(midResult?.reason).toContain("仅 aesthetic");
		expect(existsSync(f.output)).toBe(false);
	});

	test("registered runtime independently rejects main, mid and missing contract", async () => {
		const h = harness();
		const f = fixture();
		const tool = h.tools.get(VISUAL_IMAGE_TRANSFORM_TOOL);
		expect(tool).toBeDefined();
		const mainResult = await tool!.execute("call-runtime-main", f.params, undefined, undefined, h.ctx);
		expect(mainResult.isError).toBe(true);

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, {
			...midTask,
			tools: [VISUAL_IMAGE_TRANSFORM_TOOL],
			files: [f.dir],
		});
		const midResult = await tool!.execute("call-runtime-mid", f.params, undefined, undefined, mid);
		expect(midResult.isError).toBe(true);

		const aesthetic = subContext(h.ctx, "aesthetic");
		const noContract = await tool!.execute("call-runtime-no-contract", f.params, undefined, undefined, aesthetic);
		expect(noContract.isError).toBe(true);
		expect(existsSync(f.output)).toBe(false);
	});

	test("aesthetic requires contract, exact tool and both file ends", async () => {
		const h = harness();
		const f = fixture();
		const sub = subContext(h.ctx, "aesthetic");
		expect((await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub))?.block).toBe(true);
		expect(h.audit()).toContain("DISPATCH_CONTRACT");

		await h.acceptSubContract(sub, { ...f.task, tools: ["write"] });
		expect((await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub))?.block).toBe(true);
		expect(h.audit()).toContain("task.tools 未精确声明");

		await h.acceptSubContract(sub, {
			...f.task,
			tools: [`xd://${VISUAL_IMAGE_TRANSFORM_TOOL}`],
		});
		expect((await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub))?.block).toBe(true);

		await h.acceptSubContract(sub, { ...f.task, files: [f.source] });
		const sourceOnly = await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub);
		expect(sourceOnly?.block).toBe(true);
		expect(sourceOnly?.reason).toContain("输出");

		await h.acceptSubContract(sub, { ...f.task, files: [f.output] });
		const outputOnly = await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub);
		expect(outputOnly?.block).toBe(true);
		expect(outputOnly?.reason).toContain("输入");

		await h.acceptSubContract(sub, f.task);
		expect(await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, f.params, sub)).toBeUndefined();
	});

	test("unknown fields and xd wrapping are rejected; registered schema stays strict", async () => {
		const h = harness();
		const f = fixture();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, f.task);
		expect(
			(await h.blockOf(VISUAL_IMAGE_TRANSFORM_TOOL, { ...f.params, code: "print(1)" }, sub))?.block,
		).toBe(true);
		expect(h.audit()).toContain("blocked-visual-image-transform-params");
		expect(
			(
				await h.blockOf(
					"write",
					{ path: "xd://visual_image_transform", content: JSON.stringify(f.params) },
					sub,
				)
			)?.block,
		).toBe(true);
		const tool = h.tools.get(VISUAL_IMAGE_TRANSFORM_TOOL);
		const parameters = tool?.parameters as
			| { safeParse(value: unknown): { success: boolean } }
			| undefined;
		expect(parameters).toBeDefined();
		expect(parameters?.safeParse(f.params).success).toBe(true);
		expect(parameters?.safeParse({ ...f.params, code: "print(1)" }).success).toBe(false);
		expect(parameters?.safeParse({ ...f.params, size: [1] }).success).toBe(false);
		expect(parameters?.safeParse({ ...f.params, size: [8, 4], circle_mask: true }).success).toBe(false);
	});
});

describe("subagent identities", () => {
	test("do not inherit the main role and cannot switch", async () => {
		const h = harness();
		const mainSwitch = await h.switchTool({ spec: "@mid", task: midTask });
		expect(mainSwitch.details?.ok).toBe(true);

		const vision = subContext(h.ctx, "vision");
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }, vision))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "ls" }, vision))?.block).toBe(true);
		expect(await h.blockOf("read", { path: "src/a.ts" }, vision)).toBeUndefined();
		expect((await h.switchTool({ spec: "@mid", task: midTask }, vision)).isError).toBe(true);
		await h.command("@plan", vision);
		expect(h.notices.at(-1)?.level).toBe("error");

		const reason = subContext(h.ctx, "reason");
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }, reason))?.block).toBe(true);
		const deep = subContext(h.ctx, "deep-reason");
		expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }, deep))?.block).toBe(true);
		for (const name of ["scout", "reviewer", "security-reviewer"]) {
			const context = subContext(h.ctx, name);
			expect((await h.blockOf("write", { path: "src/a.ts", content: "x" }, context))?.block).toBe(true);
		}
		const unknown = subContext(h.ctx, "explore");
		expect((await h.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, unknown))?.block).toBe(true);
		expect((await h.blockOf("bash", { command: "ls" }, unknown))?.block).toBe(true);
	});
});

describe("new task and session lifecycle", () => {
	test("new prompt, session_start, switch and branch clear old execution permission", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		expect(await h.blockOf("bash", { command: "rg -n x src" })).toBeUndefined();
		await h.emit("before_agent_start", { reason: "prompt", prompt: "next", systemPrompt: [] });
		expect((await h.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);

		await h.switchTool({ spec: "@plan" });
		await h.emit("session_branch", { reason: "branch" });
		expect((await h.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);

		await h.switchTool({ spec: "@plan" });
		await h.emit("session_start");
		expect((await h.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);
	});

	test("a saved dispatch_role entry is not silently restored", async () => {
		const h = harness({
			branch: [{ type: "custom", customType: "dispatch_role", data: { role: "plan" } }],
		});
		await h.emit("session_start");
		expect((await h.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);
	});

	test("command declaration survives exactly the next prompt", async () => {
		const h = harness();
		await h.command("@plan");
		expect(h.notices.at(-1)?.level).toBe("info");
		await h.emit("before_agent_start", { reason: "prompt", prompt: "task", systemPrompt: [] });
		expect(await h.blockOf("bash", { command: "rg -n x src" })).toBeUndefined();
		await h.emit("before_agent_start", { reason: "prompt", prompt: "next task", systemPrompt: [] });
		expect((await h.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);
	});
});

describe("task dispatch contract", () => {
	test("rejects missing and incomplete contracts for write agents", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });

		const missing = await h.blockOf("task", { agent: "mid-worker", task: "no marker" });
		expect(missing?.block).toBe(true);
		expect(h.audit()).toContain("blocked-task-contract");

		const incomplete = { phase: "implement", role: "mid", tools: ["edit"] };
		const bad = await h.blockOf("task", { agent: "mid-worker", task: marker(incomplete) });
		expect(bad?.block).toBe(true);
		expect(h.audit()).toContain("acceptance 缺失");

		const mismatch = { ...midTask, role: "cheap" };
		const wrongRole = await h.blockOf("task", { agent: "mid-worker", task: marker(mismatch) });
		expect(wrongRole?.block).toBe(true);
		expect(h.audit()).toContain("与切换目标 @mid 不一致");

		const readOnly = await h.blockOf("task", { agent: "vision", task: "read the screenshot" });
		expect(readOnly).toBeUndefined();
	});

	test("accepts a complete contract and records it as dispatch evidence", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		const allowed = await h.blockOf("task", {
			agent: "mid-worker",
			name: "slice-a",
			model: "@mid",
			task: `implement slice ${marker(midTask)}`,
		});
		expect(allowed).toBeUndefined();
		const log = h.audit();
		expect(log).toContain("task\tactor=main:Main/main#plan");
		expect(log).toContain("agent=mid-worker");
		expect(log).toContain("name=slice-a");
		expect(log).toContain("contracts=implement:mid:edit|bash:-:1");
	});

	test("empty files is valid for mid and image-only aesthetic, but not aesthetic writes", async () => {
		const h = harness();
		const midWithEmptyFiles = { ...midTask, files: [] };
		const midSwitch = await h.switchTool({ spec: "@mid", task: midWithEmptyFiles });
		expect(midSwitch.details?.ok).toBe(true);

		await h.switchTool({ spec: "@plan" });
		expect(
			await h.blockOf("task", { agent: "mid-worker", task: marker(midWithEmptyFiles) }),
		).toBeUndefined();

		const imageOnly = { ...aestheticTask, files: [] };
		expect(
			await h.blockOf("task", { agent: "aesthetic", task: marker(imageOnly) }),
		).toBeUndefined();

		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, imageOnly);
		expect(await h.blockOf("generate_image", { prompt: "x" }, sub)).toBeUndefined();
		expect((await h.blockOf("write", { path: "assets/logo.svg", content: "<svg/>" }, sub))?.block).toBe(true);

		const badFiles = await h.blockOf("task", {
			agent: "mid-worker",
			task: marker({ ...midTask, files: [1] }),
		});
		expect(badFiles?.block).toBe(true);
	});
});

describe("xd devices and eval bypass", () => {
	test("read-only roles only pass read devices", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		expect(await h.blockOf("write", { path: "xd://read", content: "{}" })).toBeUndefined();
		expect((await h.blockOf("write", { path: "xd://ast_edit", content: "{}" }))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "xd://debug", content: "{}" }))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "xd://eval", content: "{}" }))?.block).toBe(true);
		expect((await h.blockOf("write", { path: "xd://task", content: "{}" }))?.block).toBe(true);
	});

	test("sub mid-worker task.tools governs xd device writes", async () => {
		const h = harness();
		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, {
			phase: "implement",
			role: "mid",
			tools: ["write"],
			acceptance: ["bun test"],
		});
		expect((await h.blockOf("write", { path: "xd://ast_edit", content: "{}" }, mid))?.block).toBe(true);
		await h.acceptSubContract(mid, {
			phase: "implement",
			role: "mid",
			tools: ["ast_edit"],
			acceptance: ["bun test"],
		});
		expect(await h.blockOf("write", { path: "xd://ast_edit", content: "{}" }, mid)).toBeUndefined();
	});
});

describe("audit evidence", () => {
	test("records allowed tasks, switches, spawns, sub-contract receipt and refusals", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		await h.blockOf("task", {
			agent: "mid-worker",
			name: "slice",
			model: "@mid",
			task: `implement X ${marker(midTask)}`,
		});
		let log = h.audit();
		expect(log).toContain("task\tactor=main:Main/main#plan");
		expect(log).toContain("agent=mid-worker");
		expect(log).toContain("name=slice");
		expect(log).toContain("contracts=implement:mid:edit|bash:-:1");

		await h.emit("before_subagent_spawn", {
			agent: "mid-worker",
			invocationKind: "task",
			modelRole: "mid",
			patterns: ["@mid"],
		});
		await h.blockOf("write", { path: "src/a.ts", content: "x" });
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, aestheticTask);
		log = h.audit();
		expect(log).toContain("spawn\tactor=");
		expect(log).toContain("sub-contract\taccepted");
		expect(log).toContain("blocked-tool\twrite");
	});

	test("a refused task call is a refusal, not dispatch evidence", async () => {
		const h = harness({ agent: { kind: "sub", id: "0-vision", name: "vision", depth: 1 } });
		await h.blockOf("task", { agent: "mid-worker", task: "should not spawn" });
		const log = h.audit();
		expect(log).toContain("blocked-tool\ttask");
		expect(/^\S+\ttask\tactor=/m.test(log)).toBe(false);
	});
});

describe("dispatch receipts and image provenance", () => {
	test("role switch is a declaration receipt, not a spawn", async () => {
		const h = harness();
		const switched = await h.switchTool({ spec: "@plan" });
		expect(switched.details?.ok).toBe(true);
		expect(switched.details?.stage).toBe("role-declaration");
		expect(switched.details?.spawned).toBe(false);
		expect(String(switched.content[0]?.text)).toContain("未派发任务");

		const failed = await h.switchTool({ spec: "@bogus" });
		expect(failed.isError).toBe(true);
		expect(failed.details?.stage).toBe("role-declaration");
		expect(failed.details?.spawned).toBe(false);

		const log = h.audit();
		expect(log).toContain("tool\t@plan");
		expect(log).toContain("stage=role-declaration\tspawned=false");
		expect(log).toContain(`session=${h.sessionId}`);
		expect(log).toContain("call=call-switch");
		expect(log).not.toContain("\tspawn\t");
	});

	test("task permission receipt is distinct from a real spawn", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		expect(
			await h.blockOf("task", { agent: "mid-worker", task: marker(midTask) }, h.ctx, "call-task"),
		).toBeUndefined();

		let log = h.audit();
		expect(log).toContain("task\tactor=main:Main/main#plan");
		expect(log).toContain("call=call-task");
		expect(log).toContain("stage=permission\tspawned=false");
		expect(log).not.toContain("stage=spawn");

		await h.emit("before_subagent_spawn", {
			agent: "mid-worker",
			invocationKind: "task",
			modelRole: "mid",
			patterns: ["@mid"],
			spawnKey: "slice-a",
		});
		log = h.audit();
		expect(log).toContain("stage=spawn\tspawned=true");
		expect(log).toContain("spawnKey=slice-a");
	});

	test("main aesthetic still cannot dispatch tasks even with a contract", async () => {
		const h = harness();
		await h.switchTool({ spec: "@aesthetic" });
		const denied = await h.blockOf(
			"task",
			{ agent: "aesthetic", task: marker(aestheticTask) },
			h.ctx,
			"call-aesthetic-task",
		);
		expect(denied?.block).toBe(true);
		expect(denied?.reason).toContain("不派发任务");
		const log = h.audit();
		expect(log).toContain("blocked-tool\ttask");
		expect(log).toContain("call=call-aesthetic-task");
		expect(log).not.toContain("stage=spawn");
	});

	test("image backend labels relay as MCP and leaves unprovable names unknown", async () => {
		const h = harness();
		await h.switchTool({
			spec: "@aesthetic",
			task: {
				phase: "aesthetic",
				role: "aesthetic",
				tools: ["generate_image", "image_gen.imagegen", "mcp__image_relay_generate"],
				files: [],
				acceptance: ["image backend audit"],
			},
		});
		expect(
			await h.blockOf("mcp__image_relay_generate", { prompt: "x" }, h.ctx, "call-relay"),
		).toBeUndefined();
		expect(
			await h.blockOf("image_relay_generate", { prompt: "x" }, h.ctx, "call-relay-bare"),
		).toBeUndefined();
		expect(
			await h.blockOf("generate_image", { prompt: "x" }, h.ctx, "call-unknown-backend"),
		).toBeUndefined();

		const lines = h.audit().split(/\r?\n/);
		const relay = lines.find((line) => line.includes("allow-tool\tmcp__image_relay_generate"));
		expect(relay).toContain("backend=mcp");
		expect(relay).toContain("basis=mcp-name-prefix");
		expect(relay).not.toContain("backend=native");

		const bareRelay = lines.find((line) => line.includes("allow-tool\timage_relay_generate"));
		expect(bareRelay).toContain("backend=mcp");
		expect(bareRelay).toContain("basis=image-relay-server-tool");

		const nativeName = lines.find((line) => line.includes("allow-tool\tgenerate_image"));
		expect(nativeName).toContain("backend=unknown");
		expect(nativeName).toContain("basis=not-observable-in-tool-call");
		expect(nativeName).not.toContain("backend=native");
		expect(nativeName).not.toContain("未注入");
	});

	test("native backend is recorded only when the host tool registry confirms the exact name", async () => {
		const task = {
			phase: "aesthetic",
			role: "aesthetic",
			tools: ["generate_image", "image_gen.imagegen"],
			files: [],
			acceptance: ["backend evidence"],
		};
		const confirmed = harness({
			toolInfos: [{ name: "image_gen.imagegen", sourceInfo: { source: "sdk" } }],
		});
		await confirmed.switchTool({ spec: "@aesthetic", task });
		expect(await confirmed.blockOf("image_gen.imagegen", { prompt: "x" })).toBeUndefined();
		expect(await confirmed.blockOf("generate_image", { prompt: "x" })).toBeUndefined();
		const confirmedLines = confirmed.audit().split(/\r?\n/);
		const nativeLine = confirmedLines.find((line) => line.includes("allow-tool\timage_gen.imagegen"));
		expect(nativeLine).toContain("backend=native");
		expect(nativeLine).toContain("basis=host-tool-registry:sdk");
		const genericLine = confirmedLines.find((line) => line.includes("allow-tool\tgenerate_image"));
		expect(genericLine).toContain("backend=unknown");
		expect(genericLine).not.toContain("backend=native");

		const missing = harness();
		await missing.switchTool({ spec: "@aesthetic", task });
		expect(await missing.blockOf("image_gen.imagegen", { prompt: "x" })).toBeUndefined();
		const missingLine = missing
			.audit()
			.split(/\r?\n/)
			.find((line) => line.includes("allow-tool\timage_gen.imagegen"));
		expect(missingLine).toContain("backend=unknown");
		expect(missingLine).toContain("basis=host-tool-registry-missing");
		expect(missingLine).not.toContain("backend=native");
	});

	test("audit omits session and call ids the host did not provide", async () => {
		const h = harness({ sessionId: null });
		await h.switchTool({ spec: "@plan" });
		const log = h.audit();
		expect(log).toContain("tool\t@plan");
		expect(log).not.toContain("session=");
		expect(log).toContain("call=call-switch");
	});

	test("parallel sessions and subagent contracts stay isolated", async () => {
		const a = harness({ sessionId: "session-a" });
		const b = harness({ sessionId: "session-b" });
		await a.switchTool({ spec: "@plan" });
		expect(a.audit()).toContain("session=session-a");
		expect(b.audit()).not.toContain("session=session-a");
		expect((await b.blockOf("bash", { command: "rg -n x src" }))?.block).toBe(true);

		const aMid = subContext(a.ctx, "mid-worker", "0-a-mid");
		const aOther = subContext(a.ctx, "mid-worker", "0-a-other");
		await a.acceptSubContract(aMid, midTask);
		expect(
			await a.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, aMid),
		).toBeUndefined();
		expect(
			(await a.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, aOther))?.block,
		).toBe(true);

		const bMid = subContext(b.ctx, "mid-worker", "0-b-mid");
		expect(
			(await b.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, bMid))?.block,
		).toBe(true);

		await a.acceptSubContract(aOther, { ...midTask, tools: ["read"] });
		expect(
			(await a.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, aOther))?.block,
		).toBe(true);
		expect(
			await a.blockOf("edit", { path: "src/a.ts", old_string: "a", new_string: "b" }, aMid),
		).toBeUndefined();
		expect(a.audit()).toContain("session=session-a");
		expect(b.audit()).toContain("session=session-b");
	});
});

describe("UGC editor tools and global permission gates", () => {
	const UI_ASSET = "/GSZW/Asset/Blueprint/Prefabs/UI/BattleHUD";
	const aestheticUgcTask = {
		phase: "aesthetic",
		role: "aesthetic",
		tools: [
			"ui_mcp",
			"mcp__ugcaskq_ue_read",
			"mcp__ugcaskq_list_toolsets",
			"mcp__ugcaskq_describe_toolset",
		],
		files: [UI_ASSET],
		acceptance: ["inspect BattleHUD"],
	};

	test("aesthetic gets only enumerated ue_read queries and no alert/query_type fields", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, aestheticUgcTask);

		expect(
			await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"], i: "status" }, sub),
		).toBeUndefined();
		expect(
			await h.blockOf(
				"mcp__ugcaskq_ue_read",
				{
					queries: [
						"status:",
						"ctx:",
						"ctx:map",
						"schema:UImage",
						"py:guide widget",
						"py:import_asset",
						"enum:ESlateVisibility",
						"subclasses:UWidget",
						"qt:bp",
					],
				},
				sub,
			),
		).toBeUndefined();
		expect(
			(await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["bt:nodes"] }, sub))?.block,
		).toBe(true);
		expect(
			(await h.blockOf(
				"mcp__ugcaskq_ue_read",
				{ queries: ["status:"], alert_policy: { action: "ignore_all" } },
				sub,
			))?.block,
		).toBe(true);
		expect(
			(await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"], query_type: "bp" }, sub))?.block,
		).toBe(true);
		expect((await h.blockOf("mcp__ugcaskq_ue_read", { queries: [] }, sub))?.block).toBe(true);
		expect(
			(await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"], alert_resolve: { dialog_id: "1" } }, sub))
				?.block,
		).toBe(true);

		for (const [tool, input] of [
			["mcp__ugcaskq_ue_py", { code: "print(1)" }],
			["mcp__ugcaskq_call_toolset", { toolset: "ObjectToolset", tool: "SetProperties" }],
			["mcp__ugcaskq_ue_plan_submit", { plan: "intent: x" }],
			["mcp__ugcaskq_ue_pie", { action: "status" }],
			["mcp__ugcaskq_ue_skill", { action: "index" }],
			["mcp__ugcaskq_ue_import_dialog", { action: "get_state" }],
			["mcp__ugcaskq_ue_alert_dialog", { action: "get_state", dialog_id: "1" }],
		] as const) {
			expect((await h.blockOf(tool, input as Record<string, unknown>, sub))?.block).toBe(true);
		}

		expect(
			(
				await h.blockOf(
					"write",
					{ path: "xd://ue_read", content: JSON.stringify({ queries: ["status:"] }) },
					sub,
				)
			)?.block,
		).toBe(true);

		expect(await h.blockOf("mcp__ugcaskq_list_toolsets", { i: "list" }, sub)).toBeUndefined();
		expect(
			await h.blockOf("mcp__ugcaskq_describe_toolset", { toolset: "ObjectToolset", i: "schema" }, sub),
		).toBeUndefined();
		expect(
			(await h.blockOf("mcp__ugcaskq_describe_toolset", { toolset: "../bad", i: "schema" }, sub))?.block,
		).toBe(true);
		expect(
			await h.blockOf(
				"mcp__ugcaskq_describe_toolset",
				{ toolset: "UGCAskQ.UGCObjectToolset", i: "schema" },
				sub,
			),
		).toBeUndefined();
		expect(
			await h.blockOf(
				"mcp__ugcaskq_describe_toolset",
				{ toolset: "UGCAskQ.UGCAskQAssetToolset", i: "schema" },
				sub,
			),
		).toBeUndefined();
		expect(
			await h.blockOf("mcp__ugcaskq_describe_toolset", { toolset: "A".repeat(64), i: "schema" }, sub),
		).toBeUndefined();
		for (const badToolset of [
			".Leading",
			"Trailing.",
			"Double..Dots",
			"UGCAskQ/UGCObjectToolset",
			"UGCAskQ UGCObjectToolset",
			"UGCAskQ\nUGCObjectToolset",
			"A".repeat(65),
		]) {
			const rejected = await h.blockOf(
				"mcp__ugcaskq_describe_toolset",
				{ toolset: badToolset, i: "schema" },
				sub,
			);
			expect(rejected?.block).toBe(true);
			expect(rejected?.reason).toContain("点分隔注册全名");
		}
		expect(
			(await h.blockOf("mcp__ugcaskq_list_toolsets", { i: "list", extra: true }, sub))?.block,
		).toBe(true);
	});

	test("aesthetic must declare the exact UGC tool in task.tools", async () => {
		const h = harness();
		const sub = subContext(h.ctx, "aesthetic");
		await h.acceptSubContract(sub, { ...aestheticUgcTask, tools: ["ui_mcp"] });
		const denied = await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"] }, sub);
		expect(denied?.block).toBe(true);
		expect(denied?.reason).toContain("不在 task.tools");
	});

	test("mid UGC access needs a contract, exact tools and clean params; cheap stays read-only", async () => {
		const h = harness();
		const uncontractedMid = subContext(h.ctx, "mid-worker", "0-mid-uncontracted");
		const missingMid = await h.blockOf("mcp__ugcaskq_ue_py", { code: "print(1)" }, uncontractedMid);
		expect(missingMid?.block).toBe(true);
		expect(missingMid?.reason).toContain("DISPATCH_CONTRACT");

		const uncontractedCheap = subContext(h.ctx, "bulk-worker", "0-cheap-uncontracted");
		const missingCheap = await h.blockOf(
			"mcp__ugcaskq_ue_read",
			{ queries: ["status:"] },
			uncontractedCheap,
		);
		expect(missingCheap?.block).toBe(true);
		expect(missingCheap?.reason).toContain("DISPATCH_CONTRACT");

		const mid = subContext(h.ctx, "mid-worker", "0-mid-contracted");
		await h.acceptSubContract(mid, {
			phase: "implement",
			role: "mid",
			tools: ["mcp__ugcaskq_ue_py", "mcp__ugcaskq_call_toolset", "mcp__ugcaskq_ue_read"],
			acceptance: ["editor readback"],
		});
		expect(
			await h.blockOf("mcp__ugcaskq_ue_py", { code: "print(1)" }, mid),
		).toBeUndefined();
		expect(
			await h.blockOf("mcp__ugcaskq_call_toolset", { toolset: "ObjectToolset", tool: "SetProperties" }, mid),
		).toBeUndefined();
		const unknownUgc = await h.blockOf(
			"mcp__ugcaskq_ue_not_mapped",
			{ action: "status" },
			mid,
		);
		expect(unknownUgc?.block).toBe(true);
		expect(unknownUgc?.reason).toContain("未知 UGCAskQ 工具");
		expect((await h.blockOf("mcp__ugcaskq_ue_pie", { action: "status" }, mid))?.block).toBe(true);
		expect(
			await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"] }, mid),
		).toBeUndefined();
		const midBadRead = await h.blockOf(
			"mcp__ugcaskq_ue_read",
			{ queries: ["status:"], alert_resolve: { dialog_id: "1" } },
			mid,
		);
		expect(midBadRead?.block).toBe(true);
		expect(midBadRead?.reason).toContain("UGC 参数拒绝");

		const cheap = harness({ agent: { kind: "sub", id: "0-bulk", name: "bulk-worker", depth: 1 } });
		await cheap.acceptSubContract(cheap.ctx, {
			phase: "bulk",
			role: "cheap",
			tools: ["mcp__ugcaskq_ue_read", "mcp__ugcaskq_ue_skill"],
			acceptance: ["read"],
		});
		expect(
			await cheap.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"] }),
		).toBeUndefined();
		expect(
			(await cheap.blockOf("mcp__ugcaskq_ue_py", { code: "print(1)" }))?.block,
		).toBe(true);
		const cheapBadRead = await cheap.blockOf(
			"mcp__ugcaskq_ue_read",
			{ queries: ["status:"], alert_policy: { action: "ignore_all" } },
		);
		expect(cheapBadRead?.block).toBe(true);
		expect(cheapBadRead?.reason).toContain("UGC 参数拒绝");
		expect(
			await cheap.blockOf("mcp__ugcaskq_ue_skill", { action: "index" }),
		).toBeUndefined();
		const cheapRefresh = await cheap.blockOf("mcp__ugcaskq_ue_skill", { action: "refresh" });
		expect(cheapRefresh?.block).toBe(true);
		expect(cheapRefresh?.reason).toContain("只读");
	});

	test("read-only roles and the main planner delegate editor access", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		expect((await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"] }))?.block).toBe(true);

		const reason = subContext(h.ctx, "reason");
		expect((await h.blockOf("mcp__ugcaskq_ue_read", { queries: ["status:"] }, reason))?.block).toBe(true);
	});

	test("image contracts match native, MCP and unknown backend groups exactly", async () => {
		const h = harness();
		const native = subContext(h.ctx, "aesthetic", "0-aesthetic-native");
		await h.acceptSubContract(native, {
			phase: "aesthetic",
			role: "aesthetic",
			tools: ["image_gen.imagegen"],
			files: [],
			acceptance: ["native image"],
		});
		expect(await h.blockOf("image_gen.imagegen", { prompt: "x" }, native)).toBeUndefined();
		const nativeRelay = await h.blockOf("mcp__image_relay_generate", { prompt: "x" }, native);
		expect(nativeRelay?.block).toBe(true);
		expect(nativeRelay?.reason).toContain("不在 task.tools");
		const nativeUnknown = await h.blockOf("generate_image", { prompt: "x" }, native);
		expect(nativeUnknown?.block).toBe(true);
		expect(nativeUnknown?.reason).toContain("不在 task.tools");

		const unknown = subContext(h.ctx, "aesthetic", "0-aesthetic-unknown");
		await h.acceptSubContract(unknown, {
			phase: "aesthetic",
			role: "aesthetic",
			tools: ["generate_image"],
			files: [UI_ASSET],
			acceptance: ["unknown image"],
		});
		expect(await h.blockOf("image_gen", { prompt: "x" }, unknown)).toBeUndefined();
		expect(await h.blockOf("image_generation", { prompt: "x" }, unknown)).toBeUndefined();
		expect((await h.blockOf("mcp__image_relay_generate", { prompt: "x" }, unknown))?.block).toBe(true);
		expect((await h.blockOf("image_relay_generate", { prompt: "x" }, unknown))?.block).toBe(true);
		const unknownNative = await h.blockOf("image_gen.imagegen", { prompt: "x" }, unknown);
		expect(unknownNative?.block).toBe(true);
		expect(unknownNative?.reason).toContain("不在 task.tools");

		const relay = subContext(h.ctx, "aesthetic", "0-aesthetic-relay");
		await h.acceptSubContract(relay, {
			phase: "aesthetic",
			role: "aesthetic",
			tools: ["mcp__image_relay_generate"],
			files: [],
			acceptance: ["relay image"],
		});
		expect(await h.blockOf("mcp__image_relay_generate", { prompt: "x" }, relay)).toBeUndefined();
		expect((await h.blockOf("generate_image", { prompt: "x" }, relay))?.block).toBe(true);
		expect((await h.blockOf("image_gen", { prompt: "x" }, relay))?.block).toBe(true);
		expect((await h.blockOf("image_gen.imagegen", { prompt: "x" }, relay))?.block).toBe(true);

		// xd 设备包装也必须走同一后端组判定，relay 不能借用原生声明。
		const device = await h.blockOf(
			"write",
			{ path: "xd://mcp__image_relay_generate", content: JSON.stringify({ prompt: "x" }) },
			native,
		);
		expect(device?.block).toBe(true);
	});

	test("report_issue is text-only and available without a role", async () => {
		const h = harness();
		expect(await h.blockOf("report_issue", { report: "tool output mismatch" })).toBeUndefined();
		expect((await h.blockOf("report_issue", { report: "x", extra: true }))?.block).toBe(true);
		expect((await h.blockOf("report_issue", { report: "   " }))?.block).toBe(true);
		expect((await h.blockOf("report_issue", {}))?.block).toBe(true);
		expect(
			(await h.blockOf("write", { path: "xd://report_issue", content: JSON.stringify({ report: "x" }) }))
				?.block,
		).toBe(true);

		const unknown = subContext(h.ctx, "explore");
		expect(await h.blockOf("report_issue", { report: "unknown agent issue" }, unknown)).toBeUndefined();
	});

	test("proc targets stay denied for generic write and read while ownership API is unavailable", async () => {
		const h = harness();
		await h.switchTool({ spec: "@plan" });
		const denied = await h.blockOf("write", { path: "proc://job-123/kill", content: "" });
		expect(denied?.block).toBe(true);
		expect(denied?.reason).toContain("所有权");
		expect((await h.blockOf("write", { path: "proc://job-123/kill", content: "x" }))?.block).toBe(true);
		const readDenied = await h.blockOf("read", { path: "proc://job-123" });
		expect(readDenied?.block).toBe(true);
		expect(readDenied?.reason).toContain("所有权");
		expect((await h.blockOf("write", { path: "xd://proc/job-123/kill", content: "" }))?.block).toBe(true);

		const mid = subContext(h.ctx, "mid-worker");
		await h.acceptSubContract(mid, {
			phase: "implement",
			role: "mid",
			tools: ["write", "read"],
			acceptance: ["stop job"],
		});
		expect(
			(await h.blockOf("write", { path: "proc://job-123/kill", content: "" }, mid))?.block,
		).toBe(true);
		expect((await h.blockOf("read", { path: "proc://job-123" }, mid))?.block).toBe(true);
	});

	test("records process instance, source path, revisions and registered schema at process start", () => {
		const h = harness();
		const log = h.audit();
		expect(log).toContain("extension-load\tmodel-dispatch");
		expect(log).toContain("pid=" + process.pid);
		expect(log).toMatch(/instance=[0-9a-f-]{36}/);
		expect(log).toContain("root=");
		expect(log).toContain("source=");
		expect(log).toContain("revision=model-dispatch/2026-12-03-toolset-dotted-name-v1");
		expect(log).toContain("schema=ui-mcp-parameters/2026-12-02-operations-v2");
		expect(log).toContain(`uiRevision=${UI_MCP_REVISION}`);
		expect(log).toContain(`visualRevision=${VISUAL_IMAGE_TRANSFORM_REVISION}`);
		expect(log).toContain("boundary=new-process-only");
		expect(log).toContain("register-tool\tui_mcp");
		expect(log).toContain(`verifyRevision=${UI_MCP_VERIFY_REVISION}`);
		expect(log).toContain("register-tool\tui_mcp_verify");
		expect(log).toContain("scenarios=positive,rollback");
		expect(log).toContain("ticket=host-private-single-use");
		expect(log).toContain("register-tool\tvisual_image_transform");
		expect(log).toContain("fields=source_path,output_path,size,crop,circle_mask");
		expect(log).toContain("fields=action,asset_path,widget_names,changes,operations,plan_id");
		expect(log).toContain(
			"operations=create_widget,set_layout,set_visual,bind_brush_resource,import_texture",
		);
		expect(log).not.toContain("token=");
		expect(log).not.toContain("secret");
	});
});
