import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createUiMcpRuntime,
	createUiMcpVerificationRuntime,
	UI_MCP_INTEGRATION_FIXTURES,
	UI_MCP_INTEGRATION_SOURCE_PNG,
	UI_MCP_MAX_CHANGES,
	UI_MCP_MAX_OPERATIONS,
	UI_MCP_REVISION,
	UI_MCP_TOOL,
	UI_MCP_VERIFY_REVISION,
	uiMcpAccessError,
	validateOperations,
	validateUiMcpParams,
	type UiIntegrationScenario,
	type UiMcpTransport,
	type UiMcpVerificationTicketBinding,
} from "./ui-mcp.ts";
import {
	VOUCHER_ICON_TOOL,
	createVoucherIconRuntime,
	validateVoucherIconParams,
	voucherIconAccessError,
	type VoucherTransport,
} from "./voucher-icon.ts";
import {
	VISUAL_IMAGE_TRANSFORM_FIELDS,
	VISUAL_IMAGE_TRANSFORM_REVISION,
	VISUAL_IMAGE_TRANSFORM_TOOL,
	createVisualImageTransformRuntime,
	resolveVisualImageTransformPaths,
	validateVisualImageTransformParams,
	visualImageTransformAccessError,
	visualImageTransformLogicalScopeError,
} from "./visual-image-transform.ts";

/**
 * model-dispatch
 *
 * 角色声明与工具边界：
 * 1) 主控通过 switch_model / dispatch 声明当前阶段角色；未声明时只允许只读与协调。
 * 2) 子代理角色只从可信 ctx.agent 身份映射，绝不继承主控最后角色。
 * 3) 只读角色、aesthetic 的视觉写范围、xd 设备能力都按保守白名单放行，未知一律拒绝。
 * 4) task 与 before_subagent_spawn 的真实事件写审计，switch_model 本身不算派发。
 *
 * 已知边界：语义分类、自然语言授权、任意第三方插件无法靠 tool_call 门禁完全证明；
 * 路径后缀只是保守范围，不是“视觉文件”的语义证明。
 */

/**
 * 扩展源代码 revision：新进程加载时写入 dispatch.log 的 extension-load 行，
 * 用于区分「磁盘已改」与「当前进程实际加载」。文本 revision 不能证明运行态已热更。
 */
export const MODEL_DISPATCH_REVISION = "model-dispatch/2026-12-03-toolset-dotted-name-v1";

/**
 * 注册 schema revision 与字段指纹：用于新进程审计把「磁盘 revision」和实际注册的
 * ui_mcp 参数结构关联起来。这里只记录字段/操作名，不记录凭据或用户数据。
 */
export const UI_MCP_PARAM_SCHEMA_REVISION = "ui-mcp-parameters/2026-12-02-operations-v2";
const UI_MCP_PARAM_FIELDS = "action,asset_path,widget_names,changes,operations,plan_id";
const UI_MCP_OPERATION_KINDS =
	"create_widget,set_layout,set_visual,bind_brush_resource,import_texture";

/**
 * 固定桥集成验证入口：只接受 scenario=positive|rollback，不暴露资产、transport、
 * 故障注入或清理目标。真实 handler 检查 ctx.agent/子契约/files/任务纪元后签发一次性
 * 进程内票据；票据不可序列化，普通对象不能证明身份。
 */
export const UI_MCP_VERIFY_TOOL = "ui_mcp_verify";
const UI_MCP_VERIFY_SCENARIOS: Record<string, true> = { positive: true, rollback: true };

interface VerificationTicketData extends UiMcpVerificationTicketBinding {
	scenario: UiIntegrationScenario;
	revision: string;
	expiresAt: number;
}

const EXTENSION_SOURCE_PATH = (() => {
	try {
		return fileURLToPath(import.meta.url);
	} catch {
		// 某些打包/数据 URL 加载方式没有文件路径；审计降级为 unknown，不影响门禁。
		return "unknown";
	}
})();
const AGENT_ROOT = EXTENSION_SOURCE_PATH === "unknown" ? "unknown" : resolve(dirname(EXTENSION_SOURCE_PATH), "..");

type ModelRef = Parameters<ExtensionAPI["setModel"]>[0];

interface ModelQuery {
	resolve(spec: string): ModelRef | undefined;
	current(): unknown;
}

interface SwitchParams {
	spec?: unknown;
	thinking?: unknown;
	reason?: unknown;
	task?: unknown;
}

interface TaskContract {
	phase: string;
	role: Role;
	tools: string[];
	files: string[];
	acceptance: string[];
}

type Role =
	| "plan"
	| "vision"
	| "aesthetic"
	| "mid"
	| "cheap"
	| "reason"
	| "deep"
	| "default"
	| "advisor"
	| "judge"
	| "scout"
	| "reviewer"
	| "security-reviewer";

const ROLE_KEYS: Record<string, Role> = {
	plan: "plan",
	vision: "vision",
	aesthetic: "aesthetic",
	mid: "mid",
	"mid-worker": "mid",
	reason: "reason",
	slow: "reason",
	deep: "deep",
	"deep-reason": "deep",
	cheap: "cheap",
	"bulk-worker": "cheap",
	default: "default",
	advisor: "advisor",
	judge: "judge",
	scout: "scout",
	reviewer: "reviewer",
	"security-reviewer": "security-reviewer",
};

/** 子代理身份 -> 固定角色。未列出的子代理身份按未知处理，不能写。 */
const AGENT_ROLES: Record<string, Role> = {
	plan: "plan",
	vision: "vision",
	aesthetic: "aesthetic",
	"mid-worker": "mid",
	reason: "reason",
	"deep-reason": "deep",
	"bulk-worker": "cheap",
	scout: "scout",
	reviewer: "reviewer",
	"security-reviewer": "security-reviewer",
};

const WRITE_CAPABLE_SUB_AGENTS: Record<string, true> = {
	"mid-worker": true,
	"bulk-worker": true,
	aesthetic: true,
};

/** 派发文本中的最小结构化契约标记；必须由真实 task 文本携带，不靠角色名出现即授权。 */
const CONTRACT_MARKER = "DISPATCH_CONTRACT:";

const ROLE_ALIASES =
	"@plan @vision @aesthetic @mid @mid-worker @reason @slow @deep @deep-reason @cheap @bulk-worker @default @advisor @judge @scout @reviewer @security-reviewer";

const READ_ONLY_ROLES: Partial<Record<Role, true>> = {
	plan: true,
	vision: true,
	reason: true,
	deep: true,
	default: true,
	advisor: true,
	judge: true,
	scout: true,
	reviewer: true,
	"security-reviewer": true,
};

const ROLE_LABEL: Record<Role, string> = {
	plan: "任务拆分",
	vision: "识图",
	aesthetic: "视觉",
	mid: "常规实现",
	cheap: "批量机械执行",
	reason: "诊断",
	deep: "决策",
	default: "默认只读",
	advisor: "旁路质询",
	judge: "批量判定",
	scout: "只读侦察",
	reviewer: "只读评审",
	"security-reviewer": "只读安全评审",
};

const READ_TOOL_NAMES: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	find: true,
	ast_grep: true,
	web_search: true,
	ask: true,
	wait: true,
	todo: true,
	recall: true,
	reflect: true,
	think: true,
	yield: true,
};

const WRITE_TOOL_NAMES: Record<string, true> = {
	edit: true,
	write: true,
	ast_edit: true,
	apply_patch: true,
	memory_edit: true,
	manage_skill: true,
	checkpoint: true,
	rewind: true,
	context_notes: true,
	retain: true,
	learn: true,
};

const EXEC_TOOL_NAMES: Record<string, true> = {
	bash: true,
	eval: true,
	debug: true,
	browser: true,
	computer: true,
	ida: true,
	github: true,
	security_scan: true,
	tts: true,
};

const IMAGE_TOOL_NAMES: Record<string, true> = {
	generate_image: true,
	image_gen: true,
	imagegen: true,
	image_generation: true,
	"image_gen.imagegen": true,
	image_relay_generate: true,
	// 宿主把 image_relay MCP 的 image_relay_generate 暴露为原生工具名 mcp__image_relay_generate。
	// 只放行这一个精确全名，不做 mcp__ 前缀通配，status/models 仍按未知工具拒绝。
	"mcp__image_relay_generate": true,
};

/**
 * 已知 UGCAskQ 编辑器工具的精确短名映射。只识别这些名字（含 mcp__ugcaskq_ 前缀或裸名），
 * 不做 mcp__ 前缀通配；未知 UGC 工具仍按 unknown 失败关闭。
 */
const UGC_TOOL_SHORT: Record<string, true> = {
	ue_read: true,
	list_toolsets: true,
	describe_toolset: true,
	ue_skill: true,
	ue_py: true,
	call_toolset: true,
	ue_plan_submit: true,
	ue_pie: true,
	ue_import_dialog: true,
	ue_alert_dialog: true,
};

const UGC_READ_TOOLS: Record<string, true> = {
	ue_read: true,
	list_toolsets: true,
	describe_toolset: true,
	ue_skill: true,
};

/** aesthetic 可用的最小 UGC 只读集合；ue_skill 只给 mid/cheap，不扩大视觉角色面。 */
const UGC_AESTHETIC_READ_TOOLS: Record<string, true> = {
	ue_read: true,
	list_toolsets: true,
	describe_toolset: true,
};

const UGC_EXEC_TOOLS: Record<string, true> = { ue_pie: true };

/** ue_skill 只有这些动作是纯读取；refresh 会重建技能索引，按写入工具处理。 */
const UGC_SKILL_READ_ACTIONS: Record<string, true> = {
	index: true,
	read: true,
	search: true,
};

/** aesthetic 的 ue_read 只允许这些查询形状；额外字段（alert_resolve/alert_policy 等）一律拒绝。 */
const UGC_AESTHETIC_QUERY_PATTERNS: RegExp[] = [
	/^status:$/,
	/^ctx:(?:selected|map)?$/,
	/^schema:[A-Za-z_][A-Za-z0-9_]*$/,
	/^enum:[A-Za-z_][A-Za-z0-9_]*$/,
	/^subclasses:[A-Za-z_][A-Za-z0-9_]*$/,
	/^py:index$/,
	/^py:guide\s+[A-Za-z_][A-Za-z0-9_]*$/,
	/^py:[A-Za-z_][A-Za-z0-9_.]*$/,
	/^qt:[A-Za-z_][A-Za-z0-9_]*$/,
];

const UGC_PREFIX = "mcp__ugcaskq_";

function ugcCanonical(name: string): string | undefined {
	const lower = name.trim().toLowerCase();
	const short = lower.startsWith(UGC_PREFIX) ? lower.slice(UGC_PREFIX.length) : lower;
	return UGC_TOOL_SHORT[short] === true ? short : undefined;
}

function ugcCanonicalName(short: string): string {
	return `${UGC_PREFIX}${short}`;
}

function validateUgcParams(short: string, input: Record<string, unknown>): string | undefined {
	const keys = Object.keys(input);
	if (short === "ue_read") {
		const allowed: Record<string, true> = { queries: true, reasoning: true, level: true, i: true };
		for (const key of keys) {
			if (allowed[key] !== true) return `ue_read 不允许字段 ${key}（alert_resolve/alert_policy/query_type 等不开放）`;
		}
		if (!Array.isArray(input.queries) || input.queries.length === 0) return "ue_read.queries 必须是非空数组";
		if (input.queries.length > 10) return "ue_read.queries 最多 10 项";
		for (const entry of input.queries) {
			if (typeof entry !== "string" || entry.length === 0 || entry.length > 200) {
				return "ue_read.queries 每项必须是非空字符串（≤200）";
			}
			if (/[\u0000-\u001f\u007f]/.test(entry)) return "ue_read.queries 不允许控制字符";
			if (!UGC_AESTHETIC_QUERY_PATTERNS.some((pattern) => pattern.test(entry))) {
				return `ue_read 查询不在允许形状内：${entry.slice(0, 80)}`;
			}
		}
		return undefined;
	}
	if (short === "list_toolsets") {
		if (keys.some((key) => key !== "i")) return "list_toolsets 只允许 i 字段";
		return undefined;
	}
	if (short === "describe_toolset") {
		if (keys.some((key) => key !== "toolset" && key !== "i")) {
			return "describe_toolset 只允许 toolset/i 字段";
		}
		const toolset = input.toolset;
		if (
			typeof toolset !== "string" ||
			toolset.length > 64 ||
			!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/.test(toolset)
		) {
			return "describe_toolset.toolset 必须是 1..64 位点分隔注册全名（每段字母开头，仅字母/数字/下划线）";
		}
		return undefined;
	}
	if (short === "ue_skill") {
		if (keys.some((key) => !["action", "name", "file", "query", "i"].includes(key))) {
			return "ue_skill 只允许 action/name/file/query/i 字段";
		}
		const action = input.action === undefined ? "index" : input.action;
		if (typeof action !== "string" || !["index", "read", "search", "refresh"].includes(action)) {
			return "ue_skill.action 只允许 index/read/search/refresh";
		}
		for (const key of ["name", "file", "query"] as const) {
			const value = input[key];
			if (value !== undefined && (typeof value !== "string" || value.length === 0 || value.length > 512)) {
				return `ue_skill.${key} 必须是非空字符串（≤512）`;
			}
		}
		return undefined;
	}
	return undefined;
}

function ugcKind(short: string, input: Record<string, unknown>): ToolKind {
	if (short === "ue_skill") {
		const action = input.action === undefined ? "index" : input.action;
		if (typeof action === "string" && UGC_SKILL_READ_ACTIONS[action] === true) return "ugc-read";
		// refresh 或未知动作按写入处理；未知动作同时由 validateUgcParams 拒绝。
		return "ugc-write";
	}
	return UGC_READ_TOOLS[short] === true ? "ugc-read" : UGC_EXEC_TOOLS[short] === true ? "ugc-exec" : "ugc-write";
}

function ugcInfo(short: string, input: Record<string, unknown>, displayName?: string): ToolInfoBase {
	const kind = ugcKind(short, input);
	const detail = Array.isArray(input.queries)
		? (input.queries as unknown[]).map((entry) => oneLine(entry, 80)).join(" | ")
		: oneLine(input.action ?? input.toolset ?? input.report ?? input.code ?? "-", 120);
	return {
		tool: displayName ?? ugcCanonicalName(short),
		kind,
		targets: [],
		undetermined: false,
		command: short,
		invalid: validateUgcParams(short, input),
		targetSummary: oneLine(`${short} ${detail}`, 160),
	};
}

/** 只读 LSP 动作；其余动作按写入处理。与宿主 LSP_READONLY_ACTIONS 保持一致。 */
const READ_ONLY_LSP_ACTIONS: Record<string, true> = {
	diagnostics: true,
	definition: true,
	type_definition: true,
	implementation: true,
	references: true,
	hover: true,
	symbols: true,
	status: true,
	capabilities: true,
};

/** aesthetic 可改的视觉文件后缀。后缀只是可解释的保守范围，不证明文件语义。 */
const VISUAL_EXTENSIONS: Record<string, true> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".webp": true,
	".gif": true,
	".svg": true,
	".ico": true,
	".bmp": true,
	".avif": true,
	".css": true,
	".scss": true,
	".sass": true,
	".less": true,
	".styl": true,
	".woff": true,
	".woff2": true,
	".ttf": true,
	".otf": true,
};

/** 只读 bash 的白名单；未知命令一律拒绝。 */
const SAFE_BASH_COMMANDS: Record<string, true> = {
	pwd: true,
	ls: true,
	cat: true,
	head: true,
	tail: true,
	wc: true,
	stat: true,
	file: true,
	rg: true,
	grep: true,
	find: true,
	git: true,
	du: true,
	df: true,
	diff: true,
	cmp: true,
	comm: true,
	cut: true,
	tr: true,
	nl: true,
	uname: true,
	whoami: true,
	which: true,
};

const GIT_READ_SUBCOMMANDS: Record<string, true> = {
	status: true,
	log: true,
	show: true,
	diff: true,
	"rev-parse": true,
	"ls-files": true,
	"ls-tree": true,
	grep: true,
	blame: true,
	describe: true,
	"cat-file": true,
	"name-rev": true,
	"merge-base": true,
	shortlog: true,
	whatchanged: true,
};

const FIND_WRITE_FLAGS = /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;

type ToolKind =
	| "read"
	| "write"
	| "exec"
	| "task"
	| "image"
	| "message"
	| "ui"
	| "ui-verify"
	| "voucher"
	| "visual"
	| "kb"
	| "ugc-read"
	| "ugc-write"
	| "ugc-exec"
	| "qa"
	| "coord"
	| "unknown";

interface ToolInfoBase {
	/** 实际生效的工具/设备名（xd:// 设备已剥离前缀）。 */
	tool: string;
	kind: ToolKind;
	device?: string;
	targets: string[];
	undetermined: boolean;
	command?: string;
	/** 参数层拒绝原因；只有需要严格白名单的工具会填写。 */
	invalid?: string;
	targetSummary: string;
}

interface ToolInfo extends ToolInfoBase {
	/**
	 * 工具后端来源，只对生图工具标注：宿主工具清单能证明原生时标 native，
	 * 调用名或宿主清单能证明 MCP 时标 mcp，其余标 unknown。
	 * 权限能力分组不等于后端；unknown 不得解读为未注入。
	 */
	backend?: "native" | "mcp" | "unknown";
	/** backend 的判定依据。 */
	backendBasis?: string;
}

/** 只读取宿主 ToolInfo 的稳定字段；不复制宿主完整类型，避免与版本绑定。 */
interface HostToolInfo {
	name?: unknown;
	mcpServerName?: unknown;
	mcpToolName?: unknown;
	sourceInfo?: { source?: unknown };
}

interface HostToolSnapshot {
	tools: HostToolInfo[];
	/** 宿主是否真实提供了 getAllTools；空数组与“没有该 API”必须区分。 */
	registryAvailable: boolean;
	/** null 表示宿主未提供 active 列表，不能据此推断未注入。 */
	active: Set<string> | null;
}

interface Decision {
	block: boolean;
	reason?: string;
}

interface DispatchOptions {
	/** 仅用于隔离测试；生产缺省写入 ~/.omp/agent/dispatch.log。 */
	auditLog?: string;
	/** 仅用于隔离测试：替换 12463 直连 transport / 备份目录 / 时钟。 */
	uiMcp?: {
		transport?: UiMcpTransport;
		backupDir?: string;
		/** 仅用于隔离测试：固定验证批次状态/inflight/blocked 的本地目录。 */
		stateDir?: string;
		now?: () => number;
	};
	/** 仅用于隔离测试：voucher_icon 的 transport / Python 路径 / 临时目录。 */
	voucherIcon?: {
		transport?: VoucherTransport;
		pythonPath?: string;
		tempRoot?: string;
		now?: () => number;
	};
	/** 仅用于隔离测试：visual_image_transform 的 Python 路径与后端超时。 */
	visualImageTransform?: {
		pythonPath?: string;
		timeoutMs?: number;
	};
}

interface ParsedSpec {
	raw: string;
	modelSpec: string;
	roleKey?: string;
	role?: Role;
	level?: string;
	roleAttempt: boolean;
}

interface DeclareOutcome {
	ok: boolean;
	text: string;
	role?: Role | null;
}

interface DeclareResult extends DeclareOutcome {
	/** 角色声明/模型切换回执；切换成功不等于任务派发。 */
	stage: "role-declaration" | "model-switch";
	/** 声明路径永不派生任务；真正 spawn 只由 before_subagent_spawn 审计证明。 */
	spawned: false;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function oneLine(value: unknown, max = 160): string {
	let text: string;
	if (typeof value === "string") text = value;
	else if (value === undefined || value === null) text = "-";
	else {
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
	}
	return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) || "-";
}

function describe(model: unknown): string {
	if (!model || typeof model !== "object") return "unknown";
	const record = model as Record<string, unknown>;
	const provider = typeof record.provider === "string" ? record.provider : "?";
	const id =
		typeof record.id === "string"
			? record.id
			: typeof record.modelID === "string"
				? record.modelID
				: "?";
	return `${provider}/${id}`;
}

function canonicalRole(raw: unknown): Role | undefined {
	if (typeof raw !== "string") return undefined;
	const key = raw.trim().replace(/^@/, "").toLowerCase();
	return ROLE_KEYS[key];
}

function roleForAgent(name: string): Role | undefined {
	return AGENT_ROLES[name.trim().toLowerCase()];
}

function parseSpec(raw: string): ParsedSpec {
	const trimmed = raw.trim();
	const colon = trimmed.lastIndexOf(":");
	const [withoutLevel, level] =
		colon > trimmed.lastIndexOf("/") ? [trimmed.slice(0, colon), trimmed.slice(colon + 1)] : [trimmed, undefined];
	if (withoutLevel.startsWith("@")) {
		const roleKey = withoutLevel.slice(1).toLowerCase();
		return {
			raw: trimmed,
			modelSpec: withoutLevel,
			roleKey,
			role: ROLE_KEYS[roleKey],
			level,
			roleAttempt: true,
		};
	}
	const role = ROLE_KEYS[withoutLevel.toLowerCase()];
	return {
		raw: trimmed,
		modelSpec: withoutLevel,
		roleKey: role ? withoutLevel.toLowerCase() : undefined,
		role,
		level,
		roleAttempt: role !== undefined,
	};
}

function nonEmptyStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string" || entry.trim().length === 0) return undefined;
		out.push(entry.trim());
	}
	return out;
}

function validateTask(
	raw: unknown,
	role: Role,
): { ok: true; contract: TaskContract | null } | { ok: false; error: string } {
	if (raw === undefined || raw === null) return { ok: true, contract: null };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "task 必须是对象：{ phase, role, tools, files?, acceptance }" };
	}
	const record = raw as Record<string, unknown>;
	const phase = typeof record.phase === "string" ? record.phase.trim() : "";
	if (!phase) return { ok: false, error: "task.phase 缺失：请写明所属阶段" };
	const declaredRole = canonicalRole(record.role);
	if (!declaredRole) return { ok: false, error: "task.role 缺失或不是已知角色" };
	if (declaredRole !== role) {
		return { ok: false, error: `task.role=@${declaredRole} 与切换目标 @${role} 不一致` };
	}
	const tools = nonEmptyStringArray(record.tools);
	if (!tools) return { ok: false, error: "task.tools 缺失或为空：请声明工具/设备范围" };
	const acceptance = nonEmptyStringArray(record.acceptance);
	if (!acceptance) return { ok: false, error: "task.acceptance 缺失或为空：请写验收命令/场景" };
	const files: string[] = [];
	if (record.files !== undefined) {
		if (!Array.isArray(record.files)) {
			return { ok: false, error: "task.files 必须是字符串数组（可省略或为空数组）" };
		}
		for (const entry of record.files) {
			if (typeof entry !== "string" || entry.trim().length === 0) {
				return { ok: false, error: "task.files 的每一项必须是非空字符串" };
			}
			files.push(entry.trim());
		}
	}
	return { ok: true, contract: { phase, role, tools, files, acceptance } };
}

function extractContractMarker(text: string): unknown | undefined {
	const at = text.indexOf(CONTRACT_MARKER);
	if (at < 0) return undefined;
	const start = text.indexOf("{", at + CONTRACT_MARKER.length);
	if (start < 0) return undefined;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) {
				try {
					return JSON.parse(text.slice(start, index + 1));
				} catch {
					return undefined;
				}
			}
		}
		if (index - start > 12_000) return undefined;
	}
	return undefined;
}

function taskTextOf(input: Record<string, unknown>): string {
	const pieces: string[] = [];
	for (const key of ["task", "context"]) {
		const value = input[key];
		if (typeof value === "string") pieces.push(value);
	}
	if (Array.isArray(input.steps)) {
		for (const step of input.steps) if (typeof step === "string") pieces.push(step);
	}
	return pieces.join("\n");
}

function validateDispatchContracts(
	input: Record<string, unknown>,
): { ok: true; contracts: TaskContract[] } | { ok: false; error: string } {
	const tasks = Array.isArray(input.tasks) ? input.tasks.map(asRecord) : [];
	const items = tasks.length > 0 ? tasks : [input];
	const sharedText = tasks.length > 0 ? taskTextOf(input) : "";
	const contracts: TaskContract[] = [];
	for (const item of items) {
		const agentRaw =
			typeof item.agent === "string"
				? item.agent
				: typeof input.agent === "string"
					? input.agent
					: "";
		const agent = agentRaw.trim().toLowerCase();
		if (WRITE_CAPABLE_SUB_AGENTS[agent] !== true) continue;
		const role = roleForAgent(agent);
		if (!role) return { ok: false, error: `未知写型子代理：${agent}` };
		const marker =
			extractContractMarker(taskTextOf(item)) ??
			(sharedText.length > 0 ? extractContractMarker(sharedText) : undefined);
		if (marker === undefined) {
			return {
				ok: false,
				error:
					`派发 ${agent} 缺少 ${CONTRACT_MARKER}{phase,role,tools,files?,acceptance} 契约；` +
					"请把结构化 JSON 放进 task 文本或 context。",
			};
		}
		const validated = validateTask(marker, role);
		if (!validated.ok) {
			return { ok: false, error: `派发 ${agent} 的契约无效：${validated.error}` };
		}
		if (!validated.contract) {
			return { ok: false, error: `派发 ${agent} 的契约缺少字段` };
		}
		contracts.push(validated.contract);
	}
	return { ok: true, contracts };
}

function bareTool(name: string): string {
	return name.trim().toLowerCase().replace(/^xd:\/\//, "");
}

/**
 * bash 工具里直接调用 switch_model 工具命令的唯一放行形状：
 * 单条命令，禁止 shell 链、重定向、命令替换与换行，避免借放行执行任意命令。
 * switch_model 自身仍校验 spec/task，这里只解「未声明角色时调不到工具」的死锁。
 */
function isSwitchModelToolCommand(command: unknown): boolean {
	if (typeof command !== "string") return false;
	const trimmed = command.trim();
	if (!/^switch_model(?:\s|$)/.test(trimmed)) return false;
	if (/[;&|<>`\r\n]|\$\(/.test(trimmed)) return false;
	return true;
}

function scopeName(name: string): string {
	const bare = bareTool(name);
	if (bare === "apply_patch" || bare === "hashline" || bare === "sloppy") return "edit";
	if (bare === "search") return "grep";
	// UGC 工具在契约中允许写短名或 mcp__ugcaskq_ 全名，统一归一到精确全名比较。
	const ugc = ugcCanonical(bare);
	if (ugc) return ugcCanonicalName(ugc);
	// 原生精确名、后端未知候选、MCP relay 分成三个契约组：
	// 原生限定契约不自动匹配 relay，也不能把 backend=unknown 的候选当成原生。
	if (bare === "mcp__image_relay_generate" || bare === "image_relay_generate") {
		return "generate_image.mcp";
	}
	if (bare === "image_gen.imagegen") return "generate_image.native";
	if (
		bare === "generate_image" ||
		bare === "image_gen" ||
		bare === "imagegen" ||
		bare === "image_generation"
	) {
		return "generate_image.unknown";
	}
	return bare;
}

function deviceFromPath(path: string): string | undefined {
	const trimmed = path.trim();
	if (!trimmed.toLowerCase().startsWith("xd://")) return undefined;
	return trimmed.slice(5).split(/[/?#:]/)[0].toLowerCase() || undefined;
}

function unwrapHashlinePath(path: string): string {
	const match = /^\[(.+?)(?:#[^\]]*)?\]$/.exec(path.trim());
	return match ? match[1] : path;
}

function internalScheme(path: string): string | undefined {
	const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(path.trim());
	return match ? match[1].toLowerCase() : undefined;
}

function parseDeviceArgs(input: Record<string, unknown>): Record<string, unknown> {
	const content = input.content;
	if (typeof content !== "string") return {};
	try {
		return asRecord(JSON.parse(content));
	} catch {
		return {};
	}
}

function collectTargets(tool: string, input: Record<string, unknown>): { paths: string[]; undetermined: boolean } {
	const paths: string[] = [];
	const add = (value: unknown): void => {
		if (typeof value === "string" && value.trim().length > 0) paths.push(value.trim());
	};
	if (tool === "write") {
		add(input.path);
	} else if (tool === "edit" || tool === "apply_patch" || tool === "ast_edit") {
		add(input.path);
		if (Array.isArray(input.paths)) for (const value of input.paths) add(value);
		if (Array.isArray(input.edits)) {
			for (const entry of input.edits) {
				const record = asRecord(entry);
				add(record.path);
				add(record.rename);
				add(record.to);
			}
		}
	}
	const unique = [...new Set(paths)];
	return { paths: unique, undetermined: unique.length === 0 };
}

function isReadOnlyLspAction(action: string): boolean {
	return READ_ONLY_LSP_ACTIONS[action.trim().toLowerCase()] === true;
}

function classifyDevice(device: string, input: Record<string, unknown>, path: string): ToolInfoBase {
	const args = parseDeviceArgs(input);
	const targets = collectTargets(device, args).paths;
	const effectiveTool = device;
	const ugc = ugcCanonical(device);
	if (ugc) return { ...ugcInfo(ugc, args), device, targets: [], undetermined: false, targetSummary: `xd://${device} ${oneLine(args.action ?? args.queries ?? "-", 120)}` };
	if (device === VISUAL_IMAGE_TRANSFORM_TOOL) {
		return {
			tool: VISUAL_IMAGE_TRANSFORM_TOOL,
			kind: "visual",
			device,
			targets: [],
			undetermined: false,
			targetSummary: `xd://${device} 拒绝设备包装`,
		};
	}
	if (device === "report_issue") {
		const keys = Object.keys(args);
		const report = args.report;
		const valid = keys.length === 1 && typeof report === "string" && report.trim().length > 0;
		return {
			tool: "report_issue",
			kind: "qa",
			device,
			targets,
			undetermined: false,
			command: valid ? "ok" : "invalid",
			targetSummary: oneLine(`xd://report_issue ${report ?? "-"}`, 160),
		};
	}
	if (device === "proc") {
		return {
			tool: "proc",
			kind: "coord",
			device,
			targets: [path],
			undetermined: false,
			command: path,
			targetSummary: oneLine(path),
		};
	}
	if (device === UI_MCP_VERIFY_TOOL) {
		return {
			tool: UI_MCP_VERIFY_TOOL,
			kind: "ui-verify",
			device,
			targets: [],
			undetermined: false,
			targetSummary: `xd://${device} 拒绝设备包装`,
		};
	}
	let kind: ToolKind = "unknown";
	if (READ_TOOL_NAMES[device] === true) kind = "read";
	else if (WRITE_TOOL_NAMES[device] === true) kind = "write";
	else if (EXEC_TOOL_NAMES[device] === true) kind = "exec";
	else if (device === "task") kind = "task";
	else if (IMAGE_TOOL_NAMES[device] === true) kind = "image";
	else if (device === UI_MCP_TOOL) kind = "ui";
	else if (device === "kb_reuse") kind = "kb";
	else if (device === "lsp") {
		const action = typeof args.action === "string" ? args.action : "";
		kind = isReadOnlyLspAction(action) ? "read" : "write";
	}
	const command =
		typeof args.command === "string"
			? args.command
			: kind === "kb" && typeof args.op === "string"
				? args.op
				: undefined;
	return {
		tool: effectiveTool,
		kind,
		device,
		targets,
		undetermined: targets.length === 0,
		command,
		targetSummary: `xd://${device} ${path.slice(5 + device.length)}`.trim(),
	};
}

function classifyToolBase(rawName: string, rawInput: unknown): ToolInfoBase {
	const input = asRecord(rawInput);
	const name = bareTool(rawName);

	if (name === UI_MCP_VERIFY_TOOL) {
		return {
			tool: UI_MCP_VERIFY_TOOL,
			kind: "ui-verify",
			targets: [],
			undetermined: false,
			invalid: uiMcpVerifyParamsError(input) ?? undefined,
			targetSummary: oneLine(`scenario=${input.scenario ?? "-"}`),
		};
	}

	if (name === UI_MCP_TOOL) {
		return {
			tool: UI_MCP_TOOL,
			kind: "ui",
			targets: [],
			undetermined: false,
			targetSummary: oneLine(`action=${input.action ?? "-"} asset=${input.asset_path ?? "-"}`),
		};
	}

	if (name === VOUCHER_ICON_TOOL) {
		return {
			tool: VOUCHER_ICON_TOOL,
			kind: "voucher",
			targets: [],
			undetermined: false,
			targetSummary: oneLine(`action=${input.action ?? "-"}`),
		};
	}

	if (name === VISUAL_IMAGE_TRANSFORM_TOOL) {
		return {
			tool: VISUAL_IMAGE_TRANSFORM_TOOL,
			kind: "visual",
			targets: [],
			undetermined: false,
			targetSummary: oneLine(
				`source=${input.source_path ?? "-"} output=${input.output_path ?? "-"} size=${oneLine(input.size)}`,
			),
		};
	}

	if (name === "kb_reuse") {
		const op = typeof input.op === "string" ? input.op.trim().toLowerCase() : "";
		return {
			tool: "kb_reuse",
			kind: "kb",
			targets: [],
			undetermined: false,
			command: op,
			targetSummary: oneLine(`op=${op || "-"}`),
		};
	}

	const ugc = ugcCanonical(name);
	if (ugc) return ugcInfo(ugc, input, name);

	if (name === "report_issue") {
		const keys = Object.keys(input);
		const report = input.report;
		const valid = keys.length === 1 && typeof report === "string" && report.trim().length > 0;
		return {
			tool: "report_issue",
			kind: "qa",
			targets: [],
			undetermined: false,
			command: valid ? "ok" : "invalid",
			targetSummary: oneLine(report, 160),
		};
	}

	if (name === "write") {
		const path = typeof input.path === "string" ? unwrapHashlinePath(input.path) : "";
		const device = deviceFromPath(path);
		if (device) return classifyDevice(device, input, path);
		// proc 取消属于协调控制，不是普通文件写；当前无法证明作业所有权，单独分类并一律拒绝。
		if (internalScheme(path) === "proc") {
			return {
				tool: "write",
				kind: "coord",
				targets: [path],
				undetermined: false,
				command: path,
				targetSummary: oneLine(path),
			};
		}
		const collected = collectTargets("write", input);
		const message =
			collected.paths.length > 0 &&
			collected.paths.every((target) => internalScheme(unwrapHashlinePath(target)) === "agent");
		return {
			tool: "write",
			kind: message ? "message" : "write",
			targets: collected.paths,
			undetermined: collected.undetermined,
			targetSummary: oneLine(collected.paths.join(",") || "undetermined"),
		};
	}

	if (name === "edit" || name === "apply_patch" || name === "ast_edit") {
		const collected = collectTargets(name, input);
		return {
			tool: name,
			kind: "write",
			targets: collected.paths,
			undetermined: collected.undetermined,
			targetSummary: oneLine(collected.paths.join(",") || "undetermined"),
		};
	}

	if (name === "lsp") {
		const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
		const targets = [input.file, input.new_name].filter(
			(value): value is string => typeof value === "string" && value.trim().length > 0,
		);
		return {
			tool: "lsp",
			kind: isReadOnlyLspAction(action) ? "read" : "write",
			targets,
			undetermined: targets.length === 0,
			targetSummary: oneLine(`action=${action || "-"} file=${targets[0] ?? "-"}`),
		};
	}

	if (name === "bash") {
		const command = typeof input.command === "string" ? input.command : "";
		return {
			tool: "bash",
			kind: "exec",
			targets: [],
			undetermined: false,
			command,
			targetSummary: oneLine(command),
		};
	}

	if (name === "eval") {
		const code = typeof input.code === "string" ? input.code : "";
		return {
			tool: "eval",
			kind: "exec",
			targets: [],
			undetermined: false,
			command: code,
			targetSummary: oneLine(code),
		};
	}

	if (name === "task") {
		return {
			tool: "task",
			kind: "task",
			targets: [],
			undetermined: false,
			targetSummary: oneLine(
				`agent=${input.agent ?? "-"} name=${input.name ?? "-"} model=${input.model ?? "-"}`,
			),
		};
	}

	if (IMAGE_TOOL_NAMES[name] === true) {
		return {
			tool: name,
			kind: "image",
			targets: [],
			undetermined: false,
			targetSummary: oneLine(input.prompt),
		};
	}

	if (name === "read") {
		const path = typeof input.path === "string" ? unwrapHashlinePath(input.path) : "";
		if (internalScheme(path) === "proc" || deviceFromPath(path) === "proc") {
			return {
				tool: "read",
				kind: "coord",
				targets: [path],
				undetermined: false,
				command: path,
				targetSummary: oneLine(path),
			};
		}
	}
	if (READ_TOOL_NAMES[name] === true) {
		return { tool: name, kind: "read", targets: [], undetermined: false, targetSummary: "-" };
	}
	if (WRITE_TOOL_NAMES[name] === true) {
		const collected = collectTargets(name, input);
		return {
			tool: scopeName(name),
			kind: "write",
			targets: collected.paths,
			undetermined: collected.undetermined,
			targetSummary: oneLine(collected.paths.join(",") || "-"),
		};
	}
	if (EXEC_TOOL_NAMES[name] === true) {
		return {
			tool: name,
			kind: "exec",
			targets: [],
			undetermined: false,
			command: typeof input.command === "string" ? input.command : undefined,
			targetSummary: oneLine(input.command ?? input.code ?? "-"),
		};
	}
	return { tool: name, kind: "unknown", targets: [], undetermined: true, targetSummary: "-" };
}

/** 读取宿主真实工具清单；任何异常都降级为“不可证”，不伪造 native/MCP 证据。 */
function readHostToolSnapshot(pi: ExtensionAPI): HostToolSnapshot {
	const snapshot: HostToolSnapshot = { tools: [], registryAvailable: false, active: null };
	try {
		if (typeof pi.getAllTools === "function") {
			const tools = pi.getAllTools();
			if (Array.isArray(tools)) {
				snapshot.tools = tools as HostToolInfo[];
				snapshot.registryAvailable = true;
			}
		}
	} catch {
		// 宿主清单读取失败：保留 registryAvailable=false，backend 记 unknown。
	}
	try {
		if (typeof pi.getActiveTools === "function") {
			const active = pi.getActiveTools();
			if (Array.isArray(active)) {
				const names = active.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
				snapshot.active = new Set(names.map((entry) => entry.toLowerCase()));
			}
		}
	} catch {
		snapshot.active = null;
	}
	return snapshot;
}

/**
 * 生图后端只按调用名与宿主工具清单可证部分标注：
 * - 宿主清单显示 MCP 服务器/来源时标 mcp；
 * - 精确原生名 image_gen.imagegen 只有在宿主注册表确认存在（且 active 时仍可用）时才标 native；
 * - 通用 generate_image/image_gen 等名称不得谎报 native；无法证明时标 unknown。
 */
function imageBackend(
	name: string,
	snapshot: HostToolSnapshot | null,
): { backend: "native" | "mcp" | "unknown"; backendBasis: string } {
	const bare = bareTool(name).toLowerCase();
	const entry = snapshot?.tools.find(
		(tool) => typeof tool.name === "string" && tool.name.toLowerCase() === bare,
	);
	if (
		entry &&
		(typeof entry.mcpServerName === "string" ||
			(typeof entry.sourceInfo?.source === "string" && entry.sourceInfo.source.toLowerCase() === "mcp"))
	) {
		return { backend: "mcp", backendBasis: "host-tool-registry:mcp" };
	}
	if (bare.startsWith("mcp__")) return { backend: "mcp", backendBasis: "mcp-name-prefix" };
	if (bare === "image_relay_generate") {
		return { backend: "mcp", backendBasis: "image-relay-server-tool" };
	}
	if (bare === "image_gen.imagegen") {
		if (!snapshot || !snapshot.registryAvailable) {
			return { backend: "unknown", backendBasis: "host-tool-registry-unavailable" };
		}
		if (!entry) return { backend: "unknown", backendBasis: "host-tool-registry-missing" };
		if (snapshot.active !== null && !snapshot.active.has(bare)) {
			return { backend: "unknown", backendBasis: "host-tool-inactive" };
		}
		const source = typeof entry.sourceInfo?.source === "string" ? entry.sourceInfo.source : "unknown";
		return { backend: "native", backendBasis: `host-tool-registry:${source}` };
	}
	return { backend: "unknown", backendBasis: "not-observable-in-tool-call" };
}

function classifyTool(
	rawName: string,
	rawInput: unknown,
	hostSnapshot?: () => HostToolSnapshot,
): ToolInfo {
	const info = classifyToolBase(rawName, rawInput);
	if (info.kind !== "image") return info;
	return { ...info, ...imageBackend(info.tool, hostSnapshot ? hostSnapshot() : null) };
}

function contractAllows(contract: TaskContract, tool: string): boolean {
	const target = scopeName(tool);
	return contract.tools.some((entry) => scopeName(entry) === target);
}

function normalizeSlashes(value: string): string {
	return value.replace(/\\/g, "/").replace(/\/+/g, "/");
}

function globToRegExp(pattern: string): RegExp {
	let out = "^";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "*") {
			if (pattern[index + 1] === "*") {
				out += ".*";
				index += 1;
				if (pattern[index + 1] === "/") index += 1;
			} else {
				out += "[^/]*";
			}
		} else if (char === "?") {
			out += "[^/]";
		} else {
			out += /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
		}
	}
	return new RegExp(`${out}$`);
}

function inScope(absTarget: string, roots: string[], cwd: string): boolean {
	const target = normalizeSlashes(absTarget);
	for (const raw of roots) {
		const root = normalizeSlashes(raw.trim());
		if (!root) continue;
		const absolute =
			isAbsolute(root) || /^[a-z]:\//i.test(root) ? root : normalizeSlashes(resolve(cwd, root));
		if (/[*?]/.test(absolute)) {
			if (globToRegExp(absolute).test(target)) return true;
			continue;
		}
		const directory = absolute.endsWith("/") ? absolute : `${absolute}/`;
		if (target === absolute.replace(/\/$/, "") || target.startsWith(directory)) return true;
	}
	return false;
}

/** ui_mcp_verify 参数必须是唯一字段 scenario=positive|rollback；其余字段一律拒绝。 */
function uiMcpVerifyParamsError(input: Record<string, unknown>): string | null {
	const keys = Object.keys(input);
	if (keys.length !== 1 || keys[0] !== "scenario") {
		return "只接受 scenario（positive|rollback），不接受 asset_path/code/transport/fault/cleanup 等其他字段。";
	}
	const scenario = input.scenario;
	if (typeof scenario !== "string" || UI_MCP_VERIFY_SCENARIOS[scenario] !== true) {
		return "scenario 只能是 positive 或 rollback。";
	}
	return null;
}

/** 契约 files 必须同时覆盖两套固定 WBP/纹理与固定源 PNG；不接受调用方另给路径。 */
function uiMcpVerifyFilesError(contract: TaskContract, cwd: string): string | null {
	const required: Array<{ label: string; value: string }> = [
		{ label: "positive WBP", value: UI_MCP_INTEGRATION_FIXTURES.positive.wbp },
		{ label: "positive 纹理", value: UI_MCP_INTEGRATION_FIXTURES.positive.texture },
		{ label: "rollback WBP", value: UI_MCP_INTEGRATION_FIXTURES.rollback.wbp },
		{ label: "rollback 纹理", value: UI_MCP_INTEGRATION_FIXTURES.rollback.texture },
		{ label: "固定源 PNG", value: UI_MCP_INTEGRATION_SOURCE_PNG },
	];
	for (const entry of required) {
		if (!inScope(entry.value, contract.files, cwd)) {
			return `task.files 未覆盖固定 ${entry.label}：${entry.value}`;
		}
	}
	return null;
}

function uiMcpVerifyAccessError(
	access: { isSub: boolean; role: Role | null; contract: TaskContract | null },
	cwd: string,
): string | null {
	if (!access.isSub) return "ui_mcp_verify 只能由 task 派发的 aesthetic 子代理调用；主控不直接执行。";
	if (access.role !== "aesthetic") {
		return `当前子代理固定角色 @${access.role ?? "unknown"}，ui_mcp_verify 仅 aesthetic。`;
	}
	if (!access.contract) {
		return "aesthetic 未收到可信 DISPATCH_CONTRACT；ui_mcp_verify 失败关闭，请主控重新派发。";
	}
	if (access.contract.role !== "aesthetic") {
		return `契约角色 @${access.contract.role} 与 aesthetic 不一致。`;
	}
	if (!contractAllows(access.contract, UI_MCP_VERIFY_TOOL)) {
		return `task.tools 未精确声明 ${UI_MCP_VERIFY_TOOL}。`;
	}
	return uiMcpVerifyFilesError(access.contract, cwd);
}

function block(reason: string): Decision {
	return { block: true, reason };
}

function allow(): Decision {
	return { block: false };
}

function checkReadOnlyBash(command: string, role: Role | null): Decision {
	if (role === "vision") {
		return block("当前 @vision 只做识图，不运行命令。请把需要读取的证据交主控或 @PLAN 处理。");
	}
	const trimmed = command.trim();
	if (!trimmed) return block("空命令不允许执行。");
	if (/[\u0000-\u001f]/.test(trimmed)) return block("命令包含控制字符/换行，不能按只读命令校验。");
	if (/[;&|<>`$]/.test(trimmed)) {
		return block("只读角色不允许 shell 控制符、管道、重定向、变量/命令替换。请改用 read/grep/glob 或拆成单条只读命令。");
	}
	const tokens = trimmed.split(/\s+/);
	if (tokens.some((token) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token))) {
		return block("只读角色不允许环境变量赋值式命令。");
	}
	const executable = tokens[0].replace(/^.*[\\/]/, "").toLowerCase();
	if (SAFE_BASH_COMMANDS[executable] !== true) {
		return block(`命令 ${executable || "(空)"} 不在只读白名单内。未知命令一律拒绝；需要执行请交 @mid。`);
	}
	const args = tokens.slice(1);
	if (executable === "find" && args.some((arg) => FIND_WRITE_FLAGS.test(arg.split("=")[0]))) {
		return block("find 的 -exec/-delete/-fprint 等参数可以写文件或执行命令，已拒绝。");
	}
	if (
		executable === "rg" &&
		args.some(
			(arg) =>
				arg === "--pre" ||
				arg.startsWith("--pre=") ||
				arg === "--pre-glob" ||
				arg.startsWith("--pre-glob=") ||
				arg === "--search-zip" ||
				arg === "-z",
		)
	) {
		return block("rg 的 --pre/--search-zip 可以调用外部程序，已拒绝。");
	}
	if (executable === "git") {
		const subcommand = args[0]?.toLowerCase();
		if (!subcommand || GIT_READ_SUBCOMMANDS[subcommand] !== true) {
			return block("git 只允许 status/log/show/diff/rev-parse/ls-files/grep 等只读子命令。");
		}
		if (
			args.some((arg) =>
				/^--(output|ext-diff|textconv|open-files-in-pager|paginate)(=|$)/.test(arg),
			)
		) {
			return block("git 该参数可写文件或调用外部程序，已拒绝。");
		}
	}
	return allow();
}

function aestheticWrite(
	info: ToolInfo,
	contract: TaskContract | null,
	cwd: string,
): Decision {
	if (info.device) {
		return block("aesthetic 不允许通过 xd:// 写设备执行修改；只允许视觉文件 write/edit。");
	}
	if (info.tool === "ast_edit" || info.tool === "apply_patch" || info.tool === "lsp") {
		return block("aesthetic 不允许 ast_edit/apply_patch/lsp 写入；它们可以改逻辑代码，范围无法保守证明。");
	}
	if (!contract) {
		return block(
			"aesthetic 修改文件需要 switch_model 携带结构化 task：phase/role/tools/files/acceptance。" +
				"未声明文件范围时交主控处理；生成图片同样需要 task 契约并在 tools 精确声明后端组。",
		);
	}
	if (!contractAllows(contract, info.tool)) {
		return block(`工具 ${info.tool} 不在 task.tools 内。`);
	}
	if (contract.files.length === 0) {
		return block("aesthetic 的 task.files 为空；无法证明视觉修改范围，交主控处理。");
	}
	if (info.undetermined || info.targets.length === 0) {
		return block("无法从 edit/write 参数确定目标文件（例如 patch/input 形式），aesthetic 保守拒绝。");
	}
	for (const target of info.targets) {
		const scheme = internalScheme(unwrapHashlinePath(target));
		if (scheme) {
			return block(`aesthetic 只改工程内视觉文件，不允许内部路径：${target}`);
		}
		const absolute = resolve(cwd, unwrapHashlinePath(target));
		if (!inScope(absolute, contract.files, cwd)) {
			return block(`目标 ${target} 不在 task.files 范围内。`);
		}
		if (VISUAL_EXTENSIONS[extname(absolute).toLowerCase()] !== true) {
			return block(
				`目标 ${target} 不在视觉文件后缀范围（图片/样式/字体）。` +
					"后缀只是保守范围，不证明语义；逻辑与配置一律拒绝。",
			);
		}
	}
	return allow();
}

function authorizeUgc(
	role: Role | null,
	isSub: boolean,
	info: ToolInfo,
	contract: TaskContract | null,
): Decision {
	if (!isSub) {
		return block("主控不直接调用 UGCAskQ 编辑器工具；请用 task 派发 mid-worker 或 aesthetic，并在 task.tools 精确声明。");
	}
	if (role === "aesthetic") {
		if (info.kind !== "ugc-read") {
			return block(`@aesthetic 不允许 UGC 执行/写入工具 ${info.tool}；仅允许受限 ue_read/list_toolsets/describe_toolset。`);
		}
		if (info.command === undefined || UGC_AESTHETIC_READ_TOOLS[info.command] !== true) {
			return block(`@aesthetic 不允许 UGC 工具 ${info.tool}；只读集合仅 ue_read/list_toolsets/describe_toolset。`);
		}
		if (info.device) {
			return block("@aesthetic 只接受直接工具调用，不接受 xd:// 设备包装。");
		}
		if (info.invalid) return block(`UGC 只读参数拒绝：${info.invalid}`);
		if (!contract) {
			return block("aesthetic 读取编辑器信息需要 DISPATCH_CONTRACT，并在 task.tools 精确声明该工具。");
		}
		if (!contractAllows(contract, info.tool)) {
			return block(`工具 ${info.tool} 不在 task.tools 内。`);
		}
		return allow();
	}
	if (role === "mid" || role === "cheap") {
		// UGC 工具一律先要求有效契约；读通道不是绕过 task 授权的例外。
		if (!contract) {
			return block(
				"调用 UGCAskQ 编辑器工具需要可信 DISPATCH_CONTRACT（phase/role/tools/acceptance）。" +
					"请在真实 task 文本携带契约并精确声明该工具。",
			);
		}
		if (contract.role !== role) {
			return block(`契约角色 @${contract.role} 与当前子代理角色 @${role} 不一致。`);
		}
		if (!contractAllows(contract, info.tool)) {
			return block(`工具 ${info.tool} 不在 task.tools 内。`);
		}
		if (info.invalid) return block(`UGC 参数拒绝：${info.invalid}`);
		if (role === "cheap" && info.kind !== "ugc-read") {
			return block("@cheap 只允许 UGC 只读查询；ue_py/call_toolset/ue_plan_submit/ue_pie 等执行或写入交 @mid。");
		}
		return allow();
	}
	if (role === null) {
		return block("未声明角色不允许调用编辑器工具；请先声明角色或派发专职子代理。");
	}
	return block(
		`当前角色 @${role} 不允许调用编辑器工具 ${info.tool}；请把读取或修改交 mid-worker/aesthetic 执行。`,
	);
}

function authorize(
	role: Role | null,
	isSub: boolean,
	info: ToolInfo,
	contract: TaskContract | null,
	cwd: string,
): Decision {
	// report_issue 只读文本报告，不写工程；仅接受原生命名与非空 report。
	if (info.kind === "qa") {
		if (info.device) return block("report_issue 只接受原生命名；xd://report_issue 不开放。");
		if (info.command !== "ok") return block("report_issue 只接受非空 report 文本，不接受其他字段。");
		return allow();
	}

	// proc 取消需要可信作业所有权快照；宿主未向扩展暴露该 API，保持拒绝并记录缺口。
	if (info.kind === "coord") {
		return block(
			"proc 取消暂不放行：宿主未向扩展暴露可信作业所有权快照，无法证明目标属于当前会话；" +
				"请由用户手动停止或经宿主自身界面处理。",
		);
	}

	if (info.kind === "ugc-read" || info.kind === "ugc-write" || info.kind === "ugc-exec") {
		return authorizeUgc(role, isSub, info, contract);
	}
	// 带 UGCAskQ 前缀但不在精确映射内的工具一律失败关闭，不因契约里写了名字而放行。
	if (info.kind === "unknown" && info.tool.trim().toLowerCase().startsWith(UGC_PREFIX)) {
		return block(`未知 UGCAskQ 工具 ${info.tool}；不在精确允许清单内，失败关闭。`);
	}

	// 固定验证入口在 ui_mcp 与通用 read/mid 分支之前判定。这里只放行到真实注册 handler；
	// handler 会再检查任务纪元、签发一次性私有票据，并由运行器核对票据与批次状态。
	if (info.kind === "ui-verify") {
		if (info.device) {
			return block("ui_mcp_verify 只接受直接工具调用，不接受 xd:// 设备包装。");
		}
		if (info.invalid) return block(`ui_mcp_verify 参数拒绝：${info.invalid}`);
		const reason = uiMcpVerifyAccessError({ isSub, role, contract }, cwd);
		if (reason) return block(reason);
		return allow();
	}

	// ui_mcp 必须在 read/message 的通用快速放行之前判定，避免借 read 通道绕过资产 scope。
	if (info.kind === "ui") {
		const reason = uiMcpAccessError({
			isSub,
			role,
			agentId: "",
			contract,
			cwd,
		});
		return reason ? block(reason) : allow();
	}

	if (info.kind === "voucher") {
		const reason = voucherIconAccessError({
			isSub,
			role,
			agentId: "",
			contract,
		});
		return reason ? block(reason) : allow();
	}

	// visual_image_transform 在 read/message 快速放行与 mid 通用分支之前专属判定；
	// 路径与两端 files scope 由 tool_call 专属块和 runtime 再校验，这里先守住身份/tools。
	if (info.kind === "visual") {
		if (info.device) {
			return block("visual_image_transform 只接受直接工具调用，不接受 xd:// 设备包装。");
		}
		const reason = visualImageTransformAccessError(
			{
				isSub,
				role,
				agentId: "",
				contract,
				cwd,
			},
			null,
		);
		return reason ? block(reason) : allow();
	}

	if (info.kind === "read" || info.kind === "message") return allow();

	if (info.kind === "task") {
		if (info.device) {
			return block("请使用 task 工具派发，不要用 xd://task；否则无法校验派发契约与身份。");
		}
		if (isSub) return block("子代理不再派生任务；请把结论与本轮角色回报主控。");
		if (role === null || role === "plan" || role === "default") {
			if (contract && !contractAllows(contract, "task")) return block("task 不在 task.tools 的声明范围内。");
			return allow();
		}
		return block(`主控当前角色 @${role} 不派发任务；主控只在 plan/default/未声明时协调，业务执行由专职子代理完成。`);
	}

	if (isSub && role === null) {
		return block(
			"未知子代理身份：未在 plan/vision/aesthetic/mid-worker/reason/deep-reason/bulk-worker/" +
				"scout/reviewer/security-reviewer 映射表中。禁止写入与执行，只能只读或回报主控。",
		);
	}

	if (role === null) {
		return block(
			"当前会话尚未声明角色：文件变更与命令执行已失败关闭。" +
				"请先 switch_model 到明确角色；只读检索与 task 协调仍可用。",
		);
	}

	if (info.kind === "kb") {
		const op = (info.command ?? "").trim().toLowerCase();
		if (op !== "recall" && op !== "record" && op !== "upsert") {
			return block("kb_reuse 只允许 recall / record / upsert。");
		}
		if (role === "plan" || role === "default") {
			if (op === "upsert") {
				return block(
					`@${role} 只允许 kb_reuse recall/record（记本会话收据）；经验卡 upsert 交 mid-worker/bulk-worker。`,
				);
			}
			return allow();
		}
		if (role === "mid" || role === "cheap") {
			if (!isSub) {
				return block("主控不直接调用 kb_reuse；请用 task 派发 mid-worker/bulk-worker 并携带契约。");
			}
			if (isSub && contract === null) {
				return block("kb_reuse 需要 DISPATCH_CONTRACT 且 tools 含 kb_reuse。");
			}
			if (op === "upsert" && contract === null) {
				return block("kb_reuse upsert 需要 DISPATCH_CONTRACT 且 tools 含 kb_reuse。");
			}
			if (contract && !contractAllows(contract, info.tool)) {
				return block(`工具 ${info.tool} 不在 task.tools 内。`);
			}
			return allow();
		}
		return block(
			`@${role} 不允许 kb_reuse（${op}）；只读代理交主控记录会话收据，经验卡交 mid-worker/bulk-worker。`,
		);
	}

	if (isSub && (role === "mid" || role === "cheap") && contract === null) {
		return block(
			"子代理未收到可信 DISPATCH_CONTRACT（phase/role/tools/acceptance）；写入与执行失败关闭。" +
				"请主控在真实 task 文本中携带契约后重新派发。",
		);
	}

	if (!isSub && (role === "mid" || role === "cheap")) {
		return block(
			"主控不直接执行业务写/执行；请用 task 派发 mid-worker/bulk-worker，并携带 DISPATCH_CONTRACT。" +
				"主控只保留只读检索与 plan 协调。",
		);
	}

	if (!isSub && role === "aesthetic" && info.kind === "write") {
		return block("主控不直接改视觉文件；请 task 派发 aesthetic，并在派发文本携带 DISPATCH_CONTRACT（含 files）。");
	}

	if (role === "mid" || role === "cheap") {
		if (role === "cheap") {
			if (info.kind === "image") return block("@cheap 不做图片生成；交 @aesthetic。");
			if (info.kind === "unknown") return block("@cheap 不执行未知工具。");
			if (info.kind === "exec" && info.tool !== "bash") {
				return block(`@cheap 只允许 bash 执行，不允许 ${info.tool}。`);
			}
			if (info.kind === "write" && (info.tool === "ast_edit" || info.tool === "apply_patch")) {
				return block("@cheap 不允许 ast_edit/apply_patch；请用 edit/write 做机械改动。");
			}
		}
		if (contract && !contractAllows(contract, info.tool)) {
			return block(`工具 ${info.tool} 不在 task.tools 内。`);
		}
		return allow();
	}

	if (role === "aesthetic") {
		if (info.kind === "image") {
			// 主控与子代理的纯生图都不豁免契约：没有 task 授权就不能借 native 工具绕开派发。
			// 契约只证明声明范围，不证明后端已注册或已注入；原生/MCP/未知按调用名分组精确匹配。
			if (!contract) {
				return block(
					"aesthetic 生成图片需要 DISPATCH_CONTRACT，并在 task.tools 精确声明生图工具；" +
						"主控纯生图也不豁免契约，契约声明本身不证明工具已注入。",
				);
			}
			if (contract.role !== "aesthetic") {
				return block(`契约角色 @${contract.role} 与 aesthetic 生图不一致。`);
			}
			if (!contractAllows(contract, info.tool)) {
				return block(
					`生图工具 ${info.tool} 不在 task.tools 的声明范围内；` +
						"原生/MCP/未知后端按精确工具组匹配，relay 不能替代原生约束。",
				);
			}
			return allow();
		}
		if (info.kind === "write") {
			return aestheticWrite(info, contract, cwd);
		}
		if (info.kind === "exec" && info.tool === "bash") {
			if (contract && !contractAllows(contract, "bash")) return block("bash 不在 task.tools 内。");
			return checkReadOnlyBash(info.command ?? "", role);
		}
		return block(`@aesthetic 不允许 ${info.tool}（${info.kind}）；只允许视觉文件与图片生成。`);
	}

	if (READ_ONLY_ROLES[role] === true) {
		if (info.kind === "write" && info.device) {
			return block(`当前角色 @${role} 只读，不允许执行 xd://${info.device} 写设备。`);
		}
		if (info.kind === "exec" && info.tool === "bash") {
			return checkReadOnlyBash(info.command ?? "", role);
		}
		return block(
			`当前角色 @${role} 只做${ROLE_LABEL[role]}，禁止修改文件、执行命令或调用 ${info.tool}。` +
				"请把修改点、证据与验收标准回报主控，由 @mid 执行。",
		);
	}

	return block(`未知角色 @${role}，已失败关闭。`);
}

export default function modelDispatch(pi: ExtensionAPI, options?: DispatchOptions) {
	const z = pi.zod;
	const auditLog = options?.auditLog ?? join(homedir(), ".omp", "agent", "dispatch.log");
	const processInstanceId = randomUUID();

	const audit = (line: string): void => {
		try {
			appendFileSync(auditLog, `${new Date().toISOString()}\t${line}\n`, "utf8");
		} catch {
			// 审计失败不影响切换本身
		}
	};

	audit(
		`extension-load\tmodel-dispatch\tpid=${process.pid}\tinstance=${processInstanceId}` +
			`\troot=${AGENT_ROOT}\tsource=${EXTENSION_SOURCE_PATH}` +
			`\trevision=${MODEL_DISPATCH_REVISION}\tschema=${UI_MCP_PARAM_SCHEMA_REVISION}` +
			`\tuiRevision=${UI_MCP_REVISION}\tverifyRevision=${UI_MCP_VERIFY_REVISION}` +
			`\tvisualRevision=${VISUAL_IMAGE_TRANSFORM_REVISION}` +
			`\tboundary=new-process-only`,
	);

	const uiMcpRuntime = createUiMcpRuntime({
		transport: options?.uiMcp?.transport,
		backupDir: options?.uiMcp?.backupDir,
		stateDir: options?.uiMcp?.stateDir,
		now: options?.uiMcp?.now,
		audit,
	});

	const voucherRuntime = createVoucherIconRuntime({
		transport: options?.voucherIcon?.transport,
		pythonPath: options?.voucherIcon?.pythonPath,
		tempRoot: options?.voucherIcon?.tempRoot,
		now: options?.voucherIcon?.now,
		audit,
	});

	const visualImageTransformRuntime = createVisualImageTransformRuntime({
		pythonPath: options?.visualImageTransform?.pythonPath,
		timeoutMs: options?.visualImageTransform?.timeoutMs,
		audit,
	});

	let role: Role | null = null;
	let contract: TaskContract | null = null;
	/** 子代理从真实 task 文本收到的契约，按可信 ctx.agent.id 隔离。 */
	const subContracts = new Map<string, TaskContract>();
	/**
	 * 每份被接受的新契约生成独立任务纪元；同一 agent 的旧 plan 在新任务或 session 边界后失效。
	 * 表只存在于扩展私有闭包，不接受任何用户 JSON 或工具参数写入。
	 */
	const subTaskEpochs = new Map<string, string>();
	/**
	 * 宿主私有 session 绑定：按可信 ctx.agent.id 记录最近一次由真实 ctx 观察到的非空
	 * session id。只由 before_agent_start 与 session 边界更新，工具参数、用户 JSON 与
	 * 环境变量不能写入；与任务纪元同生命周期，切换 session 或删除绑定后一律失败关闭。
	 */
	const agentSessions = new Map<string, string>();
	const dropSubBinding = (agentId: string): void => {
		subContracts.delete(agentId);
		subTaskEpochs.delete(agentId);
		agentSessions.delete(agentId);
	};
	/**
	 * ui_mcp_verify 的一次性票据：对象带 Symbol 键（JSON 化后为空对象），数据只存在
	 * 扩展私有 WeakMap。issuer 不导出；普通对象、用户 JSON、环境变量或 runner 伪造
	 * 都拿不到条目。票据绑定真实 process/session/agent/任务纪元/revision/固定场景。
	 */
	const VERIFICATION_TICKET_BRAND = Symbol("ui-mcp-verify-ticket");
	const verificationTickets = new WeakMap<object, VerificationTicketData>();
	const verificationTicketTtlMs = 5 * 60 * 1000;
	const issueVerificationTicket = (input: VerificationTicketData & { sessionId: string }): object | null => {
		// 签发层独立再校验一次：null、空串或纯空白不是有效 session，直接拒绝签发。
		if (typeof input.sessionId !== "string" || input.sessionId.trim().length === 0) return null;
		const ticket = Object.freeze({ [VERIFICATION_TICKET_BRAND]: true });
		verificationTickets.set(ticket, input);
		return ticket;
	};
	const consumeVerificationTicket = (
		ticket: unknown,
		scenario: UiIntegrationScenario,
	): UiMcpVerificationTicketBinding | null => {
		if (ticket === null || typeof ticket !== "object") return null;
		const data = verificationTickets.get(ticket as object);
		if (!data) return null;
		// 一次性消费：无论后续校验是否通过都先移除，重放必然失败。
		verificationTickets.delete(ticket as object);
		const reject = (reason: string): null => {
			audit(`ui_mcp_verify\tticket-rejected\treason=${reason}`);
			return null;
		};
		if (data.scenario !== scenario) return reject("scenario");
		if (data.revision !== MODEL_DISPATCH_REVISION) return reject("revision");
		if (data.expiresAt <= Date.now()) return reject("expired");
		// 先用票据字段做形状校验，再用其中可信字段查宿主私有表；票据自带值本身不构成授权。
		if (
			typeof data.processInstanceId !== "string" ||
			data.processInstanceId.length === 0 ||
			typeof data.agentId !== "string" ||
			data.agentId.length === 0 ||
			typeof data.taskEpoch !== "string" ||
			data.taskEpoch.length === 0 ||
			typeof data.sessionId !== "string" ||
			data.sessionId.length === 0
		) {
			return reject("fields");
		}
		// 票据必须仍属于当前扩展实例、当前 agent 的当前任务纪元；任务/session 边界后失效。
		if (data.processInstanceId !== processInstanceId) return reject("process");
		if (subTaskEpochs.get(data.agentId) !== data.taskEpoch) return reject("epoch");
		// 消费时不信票据自带的 session：必须与宿主私有表记录的真实当前 session 完全一致。
		const boundSession = agentSessions.get(data.agentId);
		if (!boundSession) return reject("session-unbound");
		if (boundSession !== data.sessionId) return reject("session-mismatch");
		return {
			processInstanceId: data.processInstanceId,
			sessionId: data.sessionId,
			agentId: data.agentId,
			taskEpoch: data.taskEpoch,
		};
	};
	const verificationRuntime = createUiMcpVerificationRuntime({
		transport: options?.uiMcp?.transport,
		backupDir: options?.uiMcp?.backupDir,
		stateDir: options?.uiMcp?.stateDir,
		now: options?.uiMcp?.now,
		audit,
		consumeTicket: consumeVerificationTicket,
	});
	/** /dispatch 的成功角色声明只对新用户任务有效。 */
	let commandDeclared = false;

	const forget = (): void => {
		role = null;
		contract = null;
		commandDeclared = false;
	};

	const roleOf = (ctx: ExtensionContext): Role | null => {
		if (ctx.agent.kind === "sub") return roleForAgent(ctx.agent.name) ?? null;
		return role;
	};

	/** 只读取宿主真实提供的 session id；缺失或读取失败时不猜、不补占位。 */
	const sessionIdOf = (ctx: ExtensionContext): string | null => {
		try {
			const manager = ctx.sessionManager as unknown as { getSessionId?: () => unknown };
			const id = typeof manager?.getSessionId === "function" ? manager.getSessionId() : undefined;
			return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
		} catch {
			return null;
		}
	};

	/**
	 * 记录/清除当前 agent 的真实宿主 session 绑定；只接受 ctx 的真实值，读取失败即删除
	 * 绑定（失败关闭），返回本次观察到的 session 供 handler 与消费层交叉校验。
	 */
	const bindAgentSession = (ctx: ExtensionContext): string | null => {
		const sessionId = sessionIdOf(ctx);
		if (!sessionId) {
			agentSessions.delete(ctx.agent.id);
			return null;
		}
		const previous = agentSessions.get(ctx.agent.id);
		// 同一 agent 换 session：旧契约与任务纪元立即作废，绝不在新 session 静默沿用。
		if (previous && previous !== sessionId) dropSubBinding(ctx.agent.id);
		agentSessions.set(ctx.agent.id, sessionId);
		return sessionId;
	};

	const actorOf = (ctx: ExtensionContext, active: Role | null): string => {
		const actor = `${ctx.agent.kind}:${ctx.agent.id}/${ctx.agent.name}#${active ?? "none"}`;
		const session = sessionIdOf(ctx);
		return session ? `${actor}\tsession=${session}` : actor;
	};

	const resolveModel = (ctx: ExtensionContext, parsed: ParsedSpec): ModelRef | undefined => {
		const models = ctx.models as unknown as ModelQuery;
		const candidates = new Set<string>();
		if (parsed.roleKey) {
			candidates.add(`@${parsed.roleKey}`);
			candidates.add(parsed.roleKey);
		}
		if (parsed.role) candidates.add(`@${parsed.role}`);
		candidates.add(parsed.modelSpec);
		candidates.add(parsed.raw);
		for (const candidate of candidates) {
			if (!candidate) continue;
			const target = models.resolve(candidate);
			if (target) return target;
		}
		return undefined;
	};

	type SetModelCompat = (
		model: ModelRef,
		mode?: string,
		thinking?: string,
	) => Promise<boolean | undefined>;

	async function declareRoleDeclaration(
		ctx: ExtensionContext,
		rawSpec: string,
		thinking: string | undefined,
		reason: string | undefined,
		rawTask: unknown,
		source: "tool" | "cmd",
		callId?: string,
	): Promise<DeclareOutcome> {
		const parsed = parseSpec(rawSpec);
		const stage = parsed.roleAttempt ? "role-declaration" : "model-switch";
		/** 声明审计只关联真实 call id；缺失时不补占位。 */
		const auditDeclare = (line: string): void =>
			audit(`${line}\tstage=${stage}\tspawned=false${callId ? `\tcall=${callId}` : ""}`);
		if (!parsed.modelSpec) return { ok: false, text: "spec 为空。" };

		if (parsed.roleAttempt && !parsed.role) {
			forget();
			auditDeclare(
				`blocked-switch\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, null)}\treason=未知角色，已清空执行权限`,
			);
			return {
				ok: false,
				text: `未知角色：${rawSpec}。支持 ${ROLE_ALIASES}。为防止保留旧权限，本次已清空角色。`,
			};
		}

		if (!parsed.role) {
			if (rawTask !== undefined && rawTask !== null) {
				return { ok: false, text: "task 契约只用于角色切换；provider/model 切换不改变角色，不能携带 task。" };
			}
			const target = resolveModel(ctx, parsed);
			if (!target) return { ok: false, text: `未找到模型或角色：${rawSpec}` };
			const switched = await (pi.setModel as unknown as SetModelCompat)(
				target,
				"default",
				thinking ?? parsed.level,
			);
			if (switched === false) return { ok: false, text: `模型切换失败：${rawSpec}` };
			const label = describe(ctx.models.current() ?? target);
			auditDeclare(
				`${source}\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, role)}\trole=${role ?? "unchanged"}` +
					`\t-> ${label}\tthinking=${thinking ?? parsed.level ?? "-"}\t${oneLine(reason ?? "-")}`,
			);
			return {
				ok: true,
				text:
					`已切换到 ${label}${thinking ?? parsed.level ? ` (thinking=${thinking ?? parsed.level})` : ""}；` +
					`角色保持 ${role ?? "未声明"}；仅模型切换，未派发任务`,
				role,
			};
		}

		const validated = validateTask(rawTask, parsed.role);
		if (!validated.ok) {
			forget();
			auditDeclare(
				`blocked-switch\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, null)}\treason=${oneLine(validated.error)}`,
			);
			return { ok: false, text: `任务契约无效：${validated.error}。本次已清空角色。` };
		}
		if ((parsed.role === "mid" || parsed.role === "cheap") && !validated.contract) {
			forget();
			auditDeclare(
				`blocked-switch\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, null)}\treason=写入角色缺少结构化 task`,
			);
			return {
				ok: false,
				text: `@${parsed.role} 会获得写入/执行权限，必须携带 task：{ phase, role, tools, acceptance, files? }。本次已清空角色。`,
			};
		}

		const target = resolveModel(ctx, parsed);
		if (!target) {
			forget();
			auditDeclare(`blocked-switch\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, null)}\treason=模型解析失败`);
			return { ok: false, text: `未找到模型或角色：${rawSpec}。本次已清空角色。` };
		}
		const switched = await (pi.setModel as unknown as SetModelCompat)(
			target,
			"default",
			thinking ?? parsed.level,
		);
		if (switched === false) {
			forget();
			auditDeclare(`blocked-switch\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, null)}\treason=模型切换失败`);
			return { ok: false, text: `模型切换失败：${rawSpec}。本次已清空角色。` };
		}

		role = parsed.role;
		contract = validated.contract;
		const label = describe(ctx.models.current() ?? target);
		try {
			pi.appendEntry("dispatch_role", {
				role,
				thinking: thinking ?? parsed.level ?? null,
				task: contract,
				agent: ctx.agent.id,
			});
		} catch {
			// 会话记录失败不回滚已生效的内存权限，但审计仍会留下
		}
		auditDeclare(
			`${source}\t${oneLine(rawSpec)}\tactor=${actorOf(ctx, role)}\trole=${role}` +
				`\t-> ${label}\tthinking=${thinking ?? parsed.level ?? "-"}\t${oneLine(reason ?? "-")}` +
				`\ttask=${contract ? oneLine(contract, 240) : "none"}`,
		);
		return {
			ok: true,
			text:
				`已切换到 ${label}，角色 @${role}` +
				(contract
					? `；task=${contract.phase} tools=${contract.tools.join(",")} files=${contract.files.join(",") || "-"}`
					: "") +
				"；仅角色声明与权限生效，未派发任务",
			role,
		};
	}

	/** 声明回执只证明角色/模型切换；真正任务 spawn 由 before_subagent_spawn 审计单独记录。 */
	async function declareRole(
		ctx: ExtensionContext,
		rawSpec: string,
		thinking: string | undefined,
		reason: string | undefined,
		rawTask: unknown,
		source: "tool" | "cmd",
		callId?: string,
	): Promise<DeclareResult> {
		const outcome = await declareRoleDeclaration(ctx, rawSpec, thinking, reason, rawTask, source, callId);
		const stage = parseSpec(rawSpec).roleAttempt ? "role-declaration" : "model-switch";
		return { ...outcome, stage, spawned: false };
	}

	/** 新用户任务或会话切换时，旧执行权限不能静默沿用。 */
	const resetForNewTask = (ctx: ExtensionContext, reason: string): void => {
		if (role === null && contract === null) return;
		audit(`reset\t${reason}\tactor=${actorOf(ctx, role)}`);
		forget();
	};

	pi.registerTool({
		name: "switch_model",
		label: "Switch Model",
		description:
			"任务分诊工具，切换当前主控会话模型并声明当前角色。允许先做知识库只读预检；任何变更（新建/修改/删除文件）" +
			"或命令执行前必须先声明角色；纯读取任务可跳过。spec 用角色别名（" +
			ROLE_ALIASES +
			"）或 provider/model。主控切换 @mid/@cheap 必须携带 task：{ phase, role, tools, acceptance, files? }，" +
			"但主控不会因此获得业务写权；业务写/执行由 task 派发的 mid-worker/bulk-worker 完成。" +
			"主控 @aesthetic 只生成图片；子代理 aesthetic 修改视觉文件必须携带 task.files。未声明或未知角色会失败关闭。" +
			"子代理会话调用会被拒绝：角色由身份固定。派发写型子代理时，在 task 文本/context 中携带 " +
			"DISPATCH_CONTRACT:{phase,role,tools,files?,acceptance} JSON。" +
			"切换成功只代表角色声明/权限生效，不是任务派发；真正派发以 task 与 spawn 事件审计为准。",
		loadMode: "essential",
		parameters: z.object({
			spec: z.string().describe("角色别名（@plan/@vision/@aesthetic/@mid/@reason/@slow/@deep/@cheap 等）或 provider/model"),
			thinking: z.string().optional().describe("思考档位：minimal/low/medium/high/xhigh/max"),
			reason: z.string().optional().describe("切换理由，写入审计与会话记录"),
			task: z
				.object({
					phase: z.string().describe("所属阶段，例如 plan/implement/diagnose/decide/aesthetic"),
					role: z.string().describe("必须与 spec 角色一致"),
					tools: z.array(z.string()).describe("声明的工具/设备范围"),
					files: z.array(z.string()).optional().describe("可写路径前缀或 glob（aesthetic 必填）"),
					acceptance: z.array(z.string()).describe("验收命令或场景"),
				})
				.optional()
				.describe("结构化任务契约；写入/执行角色必填"),
		}),
		async execute(
			toolCallId: string,
			rawParams: unknown,
			_signal: unknown,
			_onUpdate: unknown,
			rawCtx: unknown,
		) {
			const params = rawParams as SwitchParams;
			const ctx = rawCtx as ExtensionContext;
			const callId = typeof toolCallId === "string" && toolCallId.trim().length > 0 ? toolCallId.trim() : undefined;
			if (ctx.agent.kind === "sub") {
				const fixed = roleForAgent(ctx.agent.name);
				audit(
					`blocked-subagent-switch\t${oneLine(params.spec)}\tagent=${ctx.agent.name}` +
						`\trole=${fixed ?? "unknown"}\tstage=role-declaration\tspawned=false` +
						(callId ? `\tcall=${callId}` : ""),
				);
				return {
					content: [
						{
							type: "text",
							text:
								"子代理不得自行切换角色或模型。你的角色由派发身份固定为 " +
								(fixed ? `@${fixed}` : "未知（失败关闭）") +
								"；确需换角色时，把结论与建议角色回报主控，由主控重新派发。",
						},
					],
					details: {
						ok: false,
						blocked: true,
						role: fixed ?? null,
						task: null,
						stage: "role-declaration",
						spawned: false,
					},
					isError: true,
				};
			}
			const result = await declareRole(
				ctx,
				typeof params.spec === "string" ? params.spec : "",
				typeof params.thinking === "string" ? params.thinking : undefined,
				typeof params.reason === "string" ? params.reason : undefined,
				params.task,
				"tool",
				callId,
			);
			if (!result.ok) {
				return {
					content: [{ type: "text", text: result.text }],
					details: {
						ok: false,
						blocked: false,
						role: null,
						task: null,
						stage: result.stage,
						spawned: result.spawned,
					},
					isError: true,
				};
			}
			commandDeclared = false;
			return {
				content: [{ type: "text", text: result.text }],
				details: {
					ok: true,
					blocked: false,
					role: role ?? null,
					task: contract,
					stage: result.stage,
					spawned: result.spawned,
				},
			};
		},
	});

	// 注册 schema 与 ui-mcp.ts 的 validateUiMcpParams 结构对齐：
	// - 顶层与每个 operation 都 strict，未知字段在宿主层就拒绝；
	// - operations 用 union of strict objects 判别 op，不使用 z.unknown 绕过结构门槛；
	// - superRefine 直接复用 ui-mcp 导出的 validateOperations，避免只靠双份结构漂移。
	// 宿主 19.1.0 的 pi.zod 是 @oh-my-pi/omptype/zod 兼容 builder（不是全功能 zod）：
	// 没有 z.tuple / z.discriminatedUnion；定长数值元组改用 array + min/max 长度表达，
	// 语义仍是「恰好 N 个 number」，错长度在宿主层拒绝；不得用 z.any/unknown 绕过。
	// ui-mcp.ts 没有导出 zod schema，本批不能修改该文件；因此结构仍在此处显式声明，
	// 但语义由同一个导出校验器复核，并由测试锁住真实注册入口。
	const numberTuple = (length: number) => z.array(z.number()).min(length).max(length);
	const canvasLayoutSchema = z
		.object({
			auto_size: z.literal(false),
			anchors: numberTuple(4),
			offsets: numberTuple(4),
			alignment: numberTuple(2),
		})
		.strict();
	const uiOperationEntrySchema = z.union([
		z
			.object({
				op: z.literal("create_widget"),
				class: z.string(),
				name: z.string(),
				parent: z.string(),
				layout: canvasLayoutSchema.optional(),
			})
			.strict(),
		z
			.object({
				op: z.literal("set_layout"),
				widget: z.string(),
				layout: canvasLayoutSchema,
			})
			.strict(),
		z
			.object({
				op: z.literal("set_visual"),
				widget: z.string(),
				property: z.union([
					z.literal("FontSize"),
					z.literal("ColorAndOpacity"),
					z.literal("Visibility"),
					z.literal("Text"),
				]),
				value: z.union([
					z.number(),
					z.string(),
					numberTuple(4),
				]),
			})
			.strict(),
		z
			.object({
				op: z.literal("bind_brush_resource"),
				widget: z.string(),
				slot: z.union([
					z.literal("Brush"),
					z.literal("WidgetStyle.Normal"),
					z.literal("WidgetStyle.Hovered"),
					z.literal("WidgetStyle.Pressed"),
					z.literal("WidgetStyle.Disabled"),
				]),
				texture: z.string(),
			})
			.strict(),
		z
			.object({
				op: z.literal("import_texture"),
				source_path: z.string(),
				asset_path: z.string(),
			})
			.strict(),
	]);
	const uiOperationsSchema = z
		.array(uiOperationEntrySchema)
		.min(1)
		.max(UI_MCP_MAX_OPERATIONS)
		.superRefine((value, ctx) => {
			const parsed = validateOperations(value);
			if (!parsed.ok) ctx.addIssue({ code: "custom", message: parsed.error });
		});
	const uiMcpParameters = z
		.object({
			action: z.string().describe("inspect | plan | execute"),
			asset_path: z.string().describe("UE 资产路径，例如 /GSZW/Asset/Blueprint/Prefabs/UI/BattleHUD"),
			widget_names: z.array(z.string()).min(1).max(100).optional().describe("inspect 时可限定控件名"),
			changes: z
				.array(
					z
						.object({
							widget: z.string().describe("控件名"),
							property: z.union([z.literal("DrawAs"), z.literal("Margin"), z.literal("ZOrder")]),
							value: z
								.union([z.number(), numberTuple(4)])
								.describe("DrawAs 整数 0..4；Margin 四元非负数组；ZOrder 有界整数"),
						})
						.strict(),
				)
				.min(1)
				.max(UI_MCP_MAX_CHANGES)
				.optional()
				.describe("plan 时必须提供；execute 不接受"),
			operations: uiOperationsSchema
				.optional()
				.describe(
					"plan 时可选；白名单 op=create_widget/set_layout/set_visual/bind_brush_resource/import_texture。" +
						"本版本 execute 对新 operations 仍主动拒绝，等待真实 UE API 核验。",
				),
			plan_id: z.string().optional().describe("execute 时使用 plan 返回的 token"),
		})
		.strict();

	pi.registerTool({
		name: UI_MCP_TOOL,
		label: "UI MCP (restricted)",
		description:
			"aesthetic 子代理专用的受限 UMG 设计态桥，固定走 12463 直连；12463 无全局串行门，跨进程串行由调用方保证。" +
			"只接受结构化参数：action(inspect/plan/execute)、asset_path(/Project/Asset/.../UI/...)、" +
			"widget_names、changes[{widget,property(DrawAs/Margin/ZOrder),value}]、plan_id；" +
			"plan 另支持 operations 白名单 create_widget/set_layout/set_visual/bind_brush_resource/import_texture" +
			"（每个 op strict，未知字段拒绝；本版本 execute 对新 operations 仍主动拒绝，等待真实 UE API 核验）。" +
			"不接受 code/python/url/transaction，不支持任意属性或 widget_remove。" +
			"plan 返回不可猜 token；execute 只消费本 agent 的 token，并绑定宿主实例/session/任务纪元严格匹配；" +
			"写前备份、预验证旧值、编译保存后回读。" +
			"调用前必须由 task 派发 aesthetic，DISPATCH_CONTRACT 的 tools 含 ui_mcp 且 files 声明目标资产。",
		loadMode: "essential",
		parameters: uiMcpParameters,
		async execute(_toolCallId: string, rawParams: unknown, _signal: unknown, _onUpdate: unknown, rawCtx: unknown) {
			const ctx = rawCtx as ExtensionContext;
			const isSub = ctx.agent.kind === "sub";
			const access = {
				isSub,
				role: roleOf(ctx),
				agentId: ctx.agent.id,
				// 宿主私有绑定：进程实例 + 真实 session + 本契约任务纪元。
				// 缺任一字段时 ui-mcp 的 plan/execute 必须失败关闭；不使用用户 JSON 或普通标志。
				processInstanceId,
				sessionId: isSub ? sessionIdOf(ctx) : null,
				taskEpoch: isSub ? subTaskEpochs.get(ctx.agent.id) ?? "" : "",
				contract: isSub ? subContracts.get(ctx.agent.id) ?? null : contract,
				cwd: ctx.cwd,
			};
			const result = await uiMcpRuntime.run(rawParams, access);
			return {
				content: [{ type: "text", text: result.text }],
				details: result.details,
				isError: !result.ok,
			};
		},
	});
	audit(
		`register-tool\t${UI_MCP_TOOL}\tpid=${process.pid}\tinstance=${processInstanceId}` +
			`\tschema=${UI_MCP_PARAM_SCHEMA_REVISION}\tfields=${UI_MCP_PARAM_FIELDS}` +
			`\toperations=${UI_MCP_OPERATION_KINDS}\trevision=${UI_MCP_REVISION}`,
	);
	// 固定验证入口：真实 handler 只接受 scenario，身份/契约/files/任务纪元全部通过后
	// 签发一次性私有票据；运行器再消费票据并执行固定 fixture。没有 allow_unverified 开关。
	pi.registerTool({
		name: UI_MCP_VERIFY_TOOL,
		label: "UI MCP Verify (fixed fixtures)",
		description:
			"aesthetic 子代理专用的固定 UMG 集成验证入口：只接受 scenario=positive|rollback；" +
			"固定使用 PermissionBridgeVerification 两套 WBP/纹理与 70 字节源 PNG，" +
			"不接受 asset_path/code/transport/fault/cleanup 等其他字段。" +
			"真实 handler 校验 ctx.agent=sub、角色 aesthetic、契约 role=aesthetic、" +
			"task.tools 精确含 ui_mcp_verify、files 覆盖固定五项与任务纪元后签发一次性私有票据。" +
			"positive 完整成功并清理后才允许 rollback；任一 unknown 整批持久停止。",
		loadMode: "essential",
		parameters: z
			.object({
				scenario: z
					.union([z.literal("positive"), z.literal("rollback")])
					.describe("固定场景：先 positive，完整成功后 rollback"),
			})
			.strict(),
		async execute(_toolCallId: string, rawParams: unknown, _signal: unknown, _onUpdate: unknown, rawCtx: unknown) {
			const ctx = rawCtx as ExtensionContext;
			const isSub = ctx.agent.kind === "sub";
			const activeRole = roleOf(ctx);
			const activeContract = isSub ? subContracts.get(ctx.agent.id) ?? null : contract;
			const params = asRecord(rawParams);
			const paramError = uiMcpVerifyParamsError(params);
			if (paramError) {
				audit(
					`ui_mcp_verify\tblocked-params\tactor=${actorOf(ctx, activeRole)}` +
						`\treason=${oneLine(paramError, 200)}`,
				);
				return {
					content: [{ type: "text", text: `ui_mcp_verify 参数拒绝：${paramError}` }],
					details: { ok: false, blocked: true, error: paramError },
					isError: true,
				};
			}
			const accessError = uiMcpVerifyAccessError(
				{ isSub, role: activeRole, contract: activeContract },
				ctx.cwd,
			);
			if (accessError) {
				audit(
					`ui_mcp_verify\tblocked-access\tactor=${actorOf(ctx, activeRole)}` +
						`\treason=${oneLine(accessError, 200)}`,
				);
				return {
					content: [{ type: "text", text: `ui_mcp_verify 拒绝：${accessError}` }],
					details: { ok: false, blocked: true, error: accessError },
					isError: true,
				};
			}
			const taskEpoch = isSub ? subTaskEpochs.get(ctx.agent.id) ?? "" : "";
			if (!taskEpoch) {
				const reason = "当前调用没有可信任务纪元；请主控重新派发并携带 DISPATCH_CONTRACT。";
				audit(`ui_mcp_verify\tblocked-epoch\tactor=${actorOf(ctx, activeRole)}`);
				return {
					content: [{ type: "text", text: `ui_mcp_verify 拒绝：${reason}` }],
					details: { ok: false, blocked: true, error: reason },
					isError: true,
				};
			}
			const verifySessionId = sessionIdOf(ctx);
			const boundSession = verifySessionId === null ? null : agentSessions.get(ctx.agent.id) ?? null;
			if (verifySessionId === null || boundSession !== verifySessionId) {
				const reason =
					verifySessionId === null
						? "宿主未提供真实 session id（缺失或空字符串）；ui_mcp_verify 失败关闭，请确认会话状态后重新派发。"
						: "宿主 session 与当前任务绑定不一致（疑似已切换会话）；ui_mcp_verify 失败关闭，请主控重新派发。";
				audit(
					`ui_mcp_verify\tblocked-session\tactor=${actorOf(ctx, activeRole)}` +
						`\treason=${verifySessionId === null ? "session-missing" : "session-mismatch"}`,
				);
				return {
					content: [{ type: "text", text: `ui_mcp_verify 拒绝：${reason}` }],
					details: { ok: false, blocked: true, error: reason },
					isError: true,
				};
			}
			const scenario = params.scenario as UiIntegrationScenario;
			const ticket = issueVerificationTicket({
				scenario,
				processInstanceId,
				sessionId: verifySessionId,
				agentId: ctx.agent.id,
				taskEpoch,
				revision: MODEL_DISPATCH_REVISION,
				expiresAt: Date.now() + verificationTicketTtlMs,
			});
			if (!ticket) {
				const reason = "签发层拒绝了非空 session 校验；ui_mcp_verify 失败关闭。";
				audit(
					`ui_mcp_verify\tblocked-session\tactor=${actorOf(ctx, activeRole)}\treason=session-invalid`,
				);
				return {
					content: [{ type: "text", text: `ui_mcp_verify 拒绝：${reason}` }],
					details: { ok: false, blocked: true, error: reason },
					isError: true,
				};
			}
			audit(
				`ui_mcp_verify\tissued\tscenario=${scenario}\tactor=${actorOf(ctx, activeRole)}` +
					`\tage=${oneLine(ctx.agent.id)}\tepoch=${taskEpoch}\tsession=host-bound\tticket=host-private-single-use`,
			);
			const result = await verificationRuntime.run(ticket, scenario);
			audit(
				`ui_mcp_verify\t${result.ok ? "completed" : "stopped"}\tscenario=${scenario}` +
					`\tactor=${actorOf(ctx, activeRole)}` +
					`\tstatus=${oneLine(result.details.batchStatus ?? result.details.status ?? "unknown")}`,
			);
			return {
				content: [{ type: "text", text: result.text }],
				details: result.details,
				isError: !result.ok,
			};
		},
	});
	audit(
		`register-tool\t${UI_MCP_VERIFY_TOOL}\tpid=${process.pid}\tinstance=${processInstanceId}` +
			`\tverifyRevision=${UI_MCP_VERIFY_REVISION}\tscenarios=positive,rollback` +
			`\tbinding=process,session,agent,task-epoch\tticket=host-private-single-use` +
			`\tuiRevision=${UI_MCP_REVISION}`,
	);

	pi.registerTool({
		name: VOUCHER_ICON_TOOL,
		label: "Voucher Icon (fixed bridge)",
		description:
			"aesthetic 子代理专用的固定券图标桥：prepare 把固定源 PNG 做白底 matting 并输出固定派生 PNG" +
			"（不覆盖源图）；import 在本地门禁复验后经固定 12463 会话把派生图导入唯一纹理 " +
			"/pet_paradise/Asset/TuPian/ShanDian/DaoJu/OasisPetVoucher 并写 UI 纹理参数；inspect 只读回读。" +
			"只接受 action=prepare/import/inspect，没有路径/code/command/url/transaction 参数。" +
			"只能由 task 派发的 aesthetic 调用，DISPATCH_CONTRACT 的 tools 含 voucher_icon，" +
			"files 必须同时声明派生 PNG 与唯一纹理两个输出目标。",
		loadMode: "essential",
		parameters: z.object({
			action: z.string().describe("prepare | import | inspect"),
		}),
		async execute(_toolCallId: string, rawParams: unknown, _signal: unknown, _onUpdate: unknown, rawCtx: unknown) {
			const ctx = rawCtx as ExtensionContext;
			const isSub = ctx.agent.kind === "sub";
			const result = await voucherRuntime.run(rawParams, {
				isSub,
				role: roleOf(ctx),
				agentId: ctx.agent.id,
				contract: isSub ? subContracts.get(ctx.agent.id) ?? null : contract,
			});
			return {
				content: [{ type: "text", text: result.text }],
				details: result.details,
				isError: !result.ok,
			};
		},
	});

	// 严格注册 schema：只允许五个字段；宿主 pi.zod 无 z.tuple，定长几何仍用
	// array+min/max 表达，整数/范围/crop 顺序/circle 方形由参数校验器 superRefine 复核。
	const visualImageTransformParameters = z
		.object({
			source_path: z.string().describe("源 PNG 本地路径"),
			output_path: z.string().describe("全新输出 PNG 本地路径；父目录必须已存在"),
			size: z.array(z.number().int()).min(2).max(2).describe("[width, height]，1..2048"),
			crop: z
				.array(z.number().int())
				.min(4)
				.max(4)
				.optional()
				.describe("[left, top, right, bottom]，右下开区间"),
			circle_mask: z.boolean().optional().describe("true 时 size 必须正方形；圆外 alpha=0"),
		})
		.strict()
		.superRefine((value, ctx) => {
			const parsed = validateVisualImageTransformParams(value);
			if (!parsed.ok) ctx.addIssue({ code: "custom", message: parsed.error ?? "参数无效" });
		});

	pi.registerTool({
		name: VISUAL_IMAGE_TRANSFORM_TOOL,
		label: "Visual Image Transform (fixed PNG)",
		description:
			"aesthetic 子代理专用的窄 PNG 后处理桥：固定 RGBA → crop → LANCZOS resize → 可选圆形 alpha；" +
			"只接受 source_path/output_path/size/crop/circle_mask，不接受 code/command/python/url/script/transaction，" +
			"也不接受调用方解释器。输入 ≤20MiB、长边 ≤4096、像素 ≤16,777,216；输出必须是全新 PNG，" +
			"父目录已存在，不创建目录树。只能由 task 派发的 aesthetic 调用，DISPATCH_CONTRACT 的 tools 含 " +
			"visual_image_transform，输入与输出两端都必须命中 task.files；逻辑路径与真实路径双检，拒绝链接逃逸。",
		loadMode: "essential",
		parameters: visualImageTransformParameters,
		async execute(_toolCallId: string, rawParams: unknown, _signal: unknown, _onUpdate: unknown, rawCtx: unknown) {
			const ctx = rawCtx as ExtensionContext;
			const isSub = ctx.agent.kind === "sub";
			const result = await visualImageTransformRuntime.run(rawParams, {
				isSub,
				role: roleOf(ctx),
				agentId: ctx.agent.id,
				contract: isSub ? subContracts.get(ctx.agent.id) ?? null : contract,
				cwd: ctx.cwd,
			});
			return {
				content: [{ type: "text", text: result.text }],
				details: result.details,
				isError: !result.ok,
			};
		},
	});
	audit(
		`register-tool\t${VISUAL_IMAGE_TRANSFORM_TOOL}\tpid=${process.pid}\tinstance=${processInstanceId}` +
			`\tschema=${VISUAL_IMAGE_TRANSFORM_REVISION}\tfields=${VISUAL_IMAGE_TRANSFORM_FIELDS}` +
			`\tbackend=python312-pillow-fixed-template\tboundary=new-process-only`,
	);

	pi.on("tool_call", (event, ctx) => {
		const input = asRecord(event.input);
		const info = classifyTool(event.toolName, input, () => readHostToolSnapshot(pi));
		if (info.tool === "switch_model" || bareTool(event.toolName) === "switch_model") return;
		if (bareTool(event.toolName) === "bash" && isSwitchModelToolCommand(input.command)) return;

		const active = roleOf(ctx);
		const isSub = ctx.agent.kind === "sub";
		const activeContract = isSub ? subContracts.get(ctx.agent.id) ?? null : contract;
		const actor = actorOf(ctx, active);
		const callId =
			typeof event.toolCallId === "string" && event.toolCallId.trim().length > 0
				? event.toolCallId.trim()
				: null;
		const callSuffix = callId ? `\tcall=${callId}` : "";
		const backendFields =
			info.kind === "image" && info.backend
				? `\tbackend=${info.backend}\tbasis=${info.backendBasis ?? "-"}`
				: "";
		const permissionFields = info.kind === "task" ? "\tstage=permission\tspawned=false" : "";

		if (info.kind === "ui") {
			const uiParams = info.device ? parseDeviceArgs(input) : input;
			const parsed = validateUiMcpParams(uiParams);
			if (!parsed.ok) {
				audit(
					`blocked-ui-mcp-params\tactor=${actor}\treason=${oneLine(parsed.error, 200)}${callSuffix}`,
				);
				return { block: true, reason: `ui_mcp 参数拒绝：${parsed.error}` };
			}
		}

		if (info.kind === "voucher") {
			const parsed = validateVoucherIconParams(input);
			if (!parsed.ok) {
				audit(
					`blocked-voucher-icon-params\tactor=${actor}\treason=${oneLine(parsed.error, 200)}${callSuffix}`,
				);
				return { block: true, reason: `voucher_icon 参数拒绝：${parsed.error}` };
			}
		}

		// visual_image_transform 必须先过身份/契约，再做参数与路径复核，最后才进入通用授权；
		// 这样主控/mid/缺契约在读取任何源文件之前就被拒绝，且不会到达 runtime/后端。
		if (info.kind === "visual" && !info.device) {
			const visualAccess = {
				isSub,
				role: active,
				agentId: ctx.agent.id,
				contract: activeContract,
				cwd: ctx.cwd,
			};
			const identityError = visualImageTransformAccessError(visualAccess, null);
			if (identityError) {
				audit(
					`blocked-visual-image-transform\tactor=${actor}\treason=${oneLine(identityError, 200)}${callSuffix}`,
				);
				return { block: true, reason: identityError };
			}
			const parsed = validateVisualImageTransformParams(input);
			if (!parsed.ok) {
				audit(
					`blocked-visual-image-transform-params\tactor=${actor}\treason=${oneLine(parsed.error, 200)}${callSuffix}`,
				);
				return { block: true, reason: `visual_image_transform 参数拒绝：${parsed.error}` };
			}
			try {
				const logicalError = visualImageTransformLogicalScopeError(
					visualAccess,
					parsed.value,
					ctx.cwd,
				);
				if (logicalError) {
					audit(
						`blocked-visual-image-transform-scope\tactor=${actor}\treason=${oneLine(logicalError, 200)}${callSuffix}`,
					);
					return { block: true, reason: logicalError };
				}
				const paths = resolveVisualImageTransformPaths(input, ctx.cwd);
				const scopeError = visualImageTransformAccessError(visualAccess, paths);
				if (scopeError) {
					audit(
						`blocked-visual-image-transform-scope\tactor=${actor}\treason=${oneLine(scopeError, 200)}${callSuffix}`,
					);
					return { block: true, reason: scopeError };
				}
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				audit(
					`blocked-visual-image-transform-paths\tactor=${actor}\treason=${oneLine(reason, 200)}${callSuffix}`,
				);
				return { block: true, reason: `visual_image_transform 路径/参数拒绝：${reason}` };
			}
		}

		const decision = authorize(active, isSub, info, activeContract, ctx.cwd);
		if (decision.block) {
			audit(
				`blocked-tool\t${info.tool}\tactor=${actor}\tkind=${info.kind}` +
					backendFields +
					`\ttarget=${oneLine(info.targetSummary, 120)}\treason=${oneLine(decision.reason ?? "-")}` +
					callSuffix,
			);
			return { block: true, reason: decision.reason ?? "角色工具边界拒绝执行。" };
		}

		let dispatchContracts: TaskContract[] = [];
		if (info.kind === "task" && !isSub) {
			const validated = validateDispatchContracts(input);
			if (!validated.ok) {
				audit(`blocked-task-contract\tactor=${actor}\treason=${oneLine(validated.error, 200)}${callSuffix}`);
				return { block: true, reason: validated.error };
			}
			dispatchContracts = validated.contracts;
		}

		if (info.kind === "task") {
			const tasks = Array.isArray(input.tasks) ? input.tasks : [];
			const batchAgents = tasks
				.map((item) => {
					const record = asRecord(item);
					const agent = typeof record.agent === "string" ? record.agent : typeof input.agent === "string" ? input.agent : "-";
					return `${agent}${typeof record.model === "string" ? `:${record.model}` : ""}`;
				})
				.filter(Boolean);
			const contractSummary = dispatchContracts
				.map(
					(entry) =>
						`${entry.phase}:${entry.role}:${entry.tools.join("|")}:${entry.files.join("|") || "-"}:${entry.acceptance.length}`,
				)
				.join(";");
			audit(
				`task\tactor=${actor}\tagent=${oneLine(input.agent ?? "-")}\tname=${oneLine(input.name ?? "-")}` +
					`\tmodel=${oneLine(input.model ?? "-")}\tbatch=${tasks.length}` +
					`\tbatchAgents=${oneLine(batchAgents.join(",") || "-")}` +
					`\tphase=${oneLine(activeContract?.phase ?? "-")}\ttools=${oneLine(activeContract?.tools.join(",") ?? "-")}` +
					`\tcontracts=${oneLine(contractSummary || "-", 240)}` +
					`\ttask=${oneLine(input.task ?? input.context ?? "-", 200)}` +
					permissionFields +
					callSuffix,
			);
		}

		if (info.kind !== "read" && info.kind !== "message") {
			audit(
				`allow-tool\t${info.tool}\tactor=${actor}\tkind=${info.kind}` +
					backendFields +
					`\ttarget=${oneLine(info.targetSummary, 120)}` +
					permissionFields +
					callSuffix,
			);
		}
		return undefined;
	});

	pi.on("before_subagent_spawn", (event, ctx) => {
		const active = roleOf(ctx);
		const spawnKey =
			typeof event.spawnKey === "string" && event.spawnKey.trim().length > 0
				? event.spawnKey.trim()
				: null;
		audit(
			`spawn\tactor=${actorOf(ctx, active)}\tagent=${oneLine(event.agent)}\tkind=${event.invocationKind}` +
				`\tmodelRole=${oneLine(event.modelRole ?? "-")}\tpatterns=${oneLine(event.patterns.join(","))}` +
				`\tstage=spawn\tspawned=true` +
				(spawnKey ? `\tspawnKey=${oneLine(spawnKey)}` : ""),
		);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.agent.kind === "sub") {
			if (event.reason !== "prompt") return;
			// 先记录真实宿主 session；同一 agent 换 session 时旧契约/纪元立即作废。
			bindAgentSession(ctx);
			const subRole = roleForAgent(ctx.agent.name);
			const marker = extractContractMarker(event.prompt);
			if (!subRole || marker === undefined) {
				dropSubBinding(ctx.agent.id);
				return;
			}
			const validated = validateTask(marker, subRole);
			if (validated.ok && validated.contract) {
				// 新契约视为新任务：旧 epoch 立即失效，旧 plan token 不能再执行。
				const epoch = randomUUID();
				subContracts.set(ctx.agent.id, validated.contract);
				subTaskEpochs.set(ctx.agent.id, epoch);
				audit(
					`sub-contract\taccepted\tactor=${actorOf(ctx, subRole)}` +
						`\tphase=${oneLine(validated.contract.phase)}\ttools=${oneLine(validated.contract.tools.join(","))}` +
						`\tfiles=${oneLine(validated.contract.files.join(",") || "-")}` +
						`\tacceptance=${validated.contract.acceptance.length}\tepoch=${epoch}`,
				);
			} else {
				dropSubBinding(ctx.agent.id);
				audit(
					`sub-contract\trejected\tactor=${actorOf(ctx, subRole)}` +
						`\treason=${oneLine(validated.ok ? "契约缺少字段" : validated.error)}`,
				);
			}
			return;
		}
		if (event.reason !== "prompt") return;
		if (commandDeclared) {
			commandDeclared = false;
			audit(`task-boundary\tkept-command-declaration\tactor=${actorOf(ctx, role)}`);
			return;
		}
		resetForNewTask(ctx, "new-user-task");
	});

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind === "sub") {
			dropSubBinding(ctx.agent.id);
			return;
		}
		audit(`reset\tsession_start\tactor=${actorOf(ctx, role)}`);
		forget();
	});
	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent.kind === "sub") {
			dropSubBinding(ctx.agent.id);
			return;
		}
		audit(`reset\tsession_switch\tactor=${actorOf(ctx, role)}`);
		forget();
	});
	pi.on("session_branch", (_event, ctx) => {
		if (ctx.agent.kind === "sub") {
			dropSubBinding(ctx.agent.id);
			return;
		}
		audit(`reset\tsession_branch\tactor=${actorOf(ctx, role)}`);
		forget();
	});

	pi.registerCommand("dispatch", {
		description:
			"切换当前主控模型/角色：/dispatch @deep 或 /dispatch @mid {\"phase\":\"implement\",\"role\":\"mid\",\"tools\":[\"edit\",\"bash\"],\"acceptance\":[\"bun test\"]}",
		handler: async (args: string, rawCtx: unknown) => {
			const ctx = rawCtx as ExtensionContext;
			if (ctx.agent.kind === "sub") {
				audit(`blocked-subagent-cmd\t${oneLine(args)}\tagent=${ctx.agent.name}`);
				ctx.ui.notify("子代理不得自行切换角色；角色由派发身份固定。", "error");
				return;
			}
			const raw = String(args ?? "").trim();
			if (!raw) {
				ctx.ui.notify(
					`当前模型：${describe(ctx.models.current())}；当前角色：${role ?? "未声明"}` +
						(contract ? `；task=${contract.phase}` : ""),
					"info",
				);
				return;
			}
			const brace = raw.indexOf("{");
			const specText = (brace >= 0 ? raw.slice(0, brace) : raw).trim();
			let taskRaw: unknown;
			if (brace >= 0) {
				try {
					taskRaw = JSON.parse(raw.slice(brace));
				} catch {
					ctx.ui.notify("task JSON 解析失败；示例：/dispatch @mid {\"phase\":\"implement\",\"role\":\"mid\",\"tools\":[\"edit\"],\"acceptance\":[\"bun test\"]}", "error");
					return;
				}
			}
			const result = await declareRole(ctx, specText, undefined, "command", taskRaw, "cmd");
			if (result.ok) {
				if (result.role) commandDeclared = true;
				ctx.ui.notify(result.text, "info");
			} else {
				ctx.ui.notify(result.text, "error");
			}
		},
	});
}
