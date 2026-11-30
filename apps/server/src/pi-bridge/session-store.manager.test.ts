import { test } from "node:test";
import assert from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Type } from "typebox";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { TeamsStore } from "../store/teams.js";
import { CredentialsStore } from "../store/credentials.js";
import { McpServerStore } from "../store/mcp-servers.js";
import { AgentRuntime } from "../agent-runtime/runtime.js";
import { DelegationStore } from "../agent-runtime/delegation-store.js";
import { InteractionSecretStore } from "../agent-runtime/interaction-secret-store.js";
import { DriverRegistry } from "../agent-runtime/driver-registry.js";
import { AgentInvoker } from "../agent-runtime/invoker.js";
import { ExtensionCatalog, delegateToolName, extensionToolName, type CapabilityExtensionModule } from "../agent-runtime/extensions.js";
import { PiSessionStore } from "./session-store.js";
import { RoomActivityProjector } from "../routes/room-activity.js";
import type { AgentDriver, AgentEvent, InvocationContext } from "../agent-runtime/types.js";

/**
 * Phase 5（§10.5）：pinned manager 配置驱动会话装配——Window collaboration
 * 分层（solo 无协作段；direct 固定 relay 不可编辑；group 可自定义协作提示词）、
 * thinking level 新建即生效且运行中即改、受影响会话统计。
 */

function freshDir(prefix: string): string {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

test("Manager 会话装配期间 MCP 更新后必须重建到同一配置代次", async () => {
	process.env.PI_CODING_AGENT_DIR = freshDir("pt-mgr-mcp-agentdir-");
	const dir = freshDir("pt-mgr-mcp-epoch-");
	const teams = new TeamsStore({ state: path.join(dir, "teams"), assets: path.join(dir, "teams"), managedWorkspaces: path.join(dir, "managed") }, dir);
	await teams.init();
	const credentials = new CredentialsStore(path.join(dir, "mcp-secrets"));
	await credentials.init();
	const mcp = new McpServerStore(path.join(dir, "config"), credentials);
	await mcp.create({ id: "docs", displayName: "Docs", definition: { command: "echo", env: { API_TOKEN: "${API_TOKEN}" } }, secrets: { API_TOKEN: "old-token" } });
	const manager = (await teams.getManager())!;
	await teams.setMcpServerIds("manager", ["docs"], manager.extensionRevision ?? 0);
	const sessions = new PiSessionStore(dir, path.join(dir, "sessions"), teams, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, mcp);
	const originalDefinitionsFor = mcp.definitionsFor.bind(mcp);
	const observed: string[] = [];
	let entered!: () => void;
	const reached = new Promise<void>((resolve) => { entered = resolve; });
	let release!: () => void;
	const hold = new Promise<void>((resolve) => { release = resolve; });
	let releaseOpen: () => void = () => {};
	mcp.definitionsFor = async (ids) => {
		const definitions = await originalDefinitionsFor(ids);
		observed.push(definitions.docs?.env?.API_TOKEN ?? "missing");
		if (observed.length === 1) { entered(); await hold; }
		return {};
	};
	try {
		const creating = sessions.create(undefined, { type: "solo", members: [], cwd: dir });
		await reached;
		await mcp.update("docs", { displayName: "Docs", definition: { command: "echo", env: { API_TOKEN: "${API_TOKEN}" } }, secrets: { API_TOKEN: "new-token" } });
		await teams.bumpAgentRevision("manager");
		await sessions.syncAgentConfigChange();
		release();
		const summary = await creating;
		assert.deepEqual(observed, ["old-token", "new-token"]);
		await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
		await sessions.open(summary.id);
		assert.deepEqual(observed, ["old-token", "new-token"], "稳定装配不应在首次 open 时再次漂移");
		await sessions.dispose(summary.id);
		const reopened: string[] = [];
		let enteredOpen!: () => void;
		const reachedOpen = new Promise<void>((resolve) => { enteredOpen = resolve; });
		const holdOpen = new Promise<void>((resolve) => { releaseOpen = resolve; });
		mcp.definitionsFor = async (ids) => {
			const definitions = await originalDefinitionsFor(ids);
			reopened.push(definitions.docs?.env?.API_TOKEN ?? "missing");
			if (reopened.length === 1) { enteredOpen(); await holdOpen; }
			return {};
		};
		const opening = sessions.open(summary.id);
		await reachedOpen;
		await mcp.update("docs", { displayName: "Docs", definition: { command: "echo", env: { API_TOKEN: "${API_TOKEN}" } }, secrets: { API_TOKEN: "third-token" } });
		await teams.bumpAgentRevision("manager");
		await sessions.syncAgentConfigChange();
		releaseOpen();
		await opening;
		assert.deepEqual(reopened, ["new-token", "third-token"]);
	} finally {
		release();
		releaseOpen();
		await sessions.disposeAll();
	}
});

async function makeStack(catalog?: ExtensionCatalog) {
	process.env.PI_CODING_AGENT_DIR = freshDir("pt-mgr-agentdir-");
	const dir = freshDir("pt-mgr-");
	const teams = new TeamsStore({ state: path.join(dir, "teams"), assets: path.join(dir, "teams"), managedWorkspaces: path.join(dir, "managed") }, dir);
	await teams.init();
	await teams.upsertAgent({ name: "puddingclaw", description: "", connector: { extensionId: "puddingclaw", connectorId: "puddingclaw", transport: "spawn", config: { command: "puddingclaw" } }, enabled: true });
	const delegations = new DelegationStore(path.join(dir, "rt"));
	await delegations.init();
	const secrets = new InteractionSecretStore(path.join(dir, "sec"));
	await secrets.init();
	const drivers = new DriverRegistry();
	const runtime = new AgentRuntime(delegations, secrets, (agentId) => drivers.get(agentId), {
		ttlMs: 24 * 60 * 60 * 1000,
	});
	const invoker = new AgentInvoker(teams, runtime, drivers, undefined, dir);
	const sessions = new PiSessionStore(
		dir,
		path.join(dir, "sessions"),
		teams,
		invoker,
		catalog,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		path.join(dir, "fff"),
	);
	return { teams, sessions, invoker, drivers, runtime, dir };
}

/** 测试里直接 create 的 Session 没有窗口归属；open 需要 Window context。 */
async function attachSolo(teams: TeamsStore, id: string): Promise<void> {
	const window = await teams.ensureSoloWindow(async () => ({ id }), async () => true);
	if (!window.sessions.includes(id)) await teams.addWindowSession(window.id, id);
}

test("P3-R: Agent 运行指令与 Window collaboration 分层；Direct 固定 relay 不可覆盖", async () => {
	// solo 不注入 collaboration guidance；Agent 运行指令由 ResourceLoader 独立追加。
	assert.equal(PiSessionStore.resolveGuidance(undefined, undefined), undefined);
	// direct（§5.2）：平台固定 relay，ctx.prompt 一律不生效（防御历史数据）。
	const ctx = { type: "direct" as const, members: ["alpha"], prompt: "窗口规则" };
	const direct = PiSessionStore.resolveGuidance(ctx);
	assert.ok(direct!.includes("单聊窗口"), "direct 必须用内置固定 relay");
	assert.ok(!direct!.includes("窗口规则"), "direct 不接受自定义协作提示词");
	// group（§5.3）：window.prompt 覆盖内置 collaboration guidance。
	const groupCustom = PiSessionStore.resolveGuidance({ type: "group", members: ["a", "b"], prompt: "群规" }, undefined);
	assert.equal(groupCustom, "群规");
	const group = PiSessionStore.resolveGuidance({ type: "group", members: ["a", "b"] }, undefined);
	assert.ok(group!.includes("群聊窗口"));
});

test("Phase5: thinking level 新建会话即生效，运行中会话即时 setThinkingLevel", async () => {
	const { teams, sessions } = await makeStack();
	await teams.updateManager({ manager: { thinkingLevel: "high" } });
	// 显式选用支持 high/max 的目录模型，避免测试结果依赖运行机器是否
	// 配置了 provider 凭据；无可用默认模型时 SDK 会按设计钳制为 off。
	const summary = await sessions.create("openai/gpt-5.6-sol");
	const session = await sessions.open(summary.id);
	assert.equal(session.thinkingLevel, "high", "manager 配置的 thinking level 必须应用到新会话");

	// 运行中即改（§10.5 即时项）：变更后活跃会话立即 setThinkingLevel。
	// 注意 SDK 会把 level 钳制到模型支持范围（本环境默认模型支持 off/high/max）。
	await teams.updateManager({ manager: { thinkingLevel: "max" } });
	await sessions.syncAgentConfigChange();
	assert.equal(session.thinkingLevel, "max");

	// 新会话同样应用最新配置。
	const s2 = await sessions.create("openai/gpt-5.6-sol");
	assert.equal((await sessions.open(s2.id)).thinkingLevel, "max");
	await sessions.disposeAll();
});

test("Manager solo/group 默认启用 grep/find，显式 off 关闭搜索", async () => {
	const { teams, sessions, dir } = await makeStack();
	const context = { type: "solo" as const, members: [], cwd: dir };
	const disabled = await sessions.create(undefined, context);
	await attachSolo(teams, disabled.id);
	assert.ok((await sessions.open(disabled.id)).getActiveToolNames().includes("grep"));
	await teams.updateManager({ manager: { codeSearch: "off" } });
	const off = await sessions.create(undefined, context);
	await attachSolo(teams, off.id);
	assert.ok(!(await sessions.open(off.id)).getActiveToolNames().includes("grep"));
	await teams.updateManager({ manager: { codeSearch: "builtin" } });
	const enabled = await sessions.create(undefined, context);
	await attachSolo(teams, enabled.id);
	const active = (await sessions.open(enabled.id)).getActiveToolNames();
	assert.ok(active.includes("grep"));
	assert.ok(active.includes("find"));
	await sessions.disposeAll();
});

test("Manager solo/group 恢复原生工具，显式 builtinTools=false 保留禁用边界", async () => {
	const { teams, sessions, dir } = await makeStack();
	const summary = await sessions.create(undefined, { type: "solo", members: [], cwd: dir });
	await attachSolo(teams, summary.id);
	const tools = (await sessions.open(summary.id)).getAllTools().map((tool) => tool.name);
	assert.ok(tools.includes("read") && tools.includes("ls"));
	assert.ok(tools.includes("bash"));
	assert.ok(tools.includes("write"));
	assert.ok(tools.includes("edit"));
	const group = await sessions.create(undefined, { type: "group", members: ["puddingclaw"], cwd: dir }, undefined, { ownerAgentId: "manager" });
	await attachSolo(teams, group.id);
	const groupTools = (await sessions.open(group.id)).getAllTools().map((tool) => tool.name);
	for (const name of ["read", "ls", "grep", "find", "bash", "edit", "write"]) assert.ok(groupTools.includes(name));
	await teams.updateManager({ manager: { builtinTools: false } });
	const restricted = await sessions.create(undefined, { type: "group", members: [], cwd: dir }, undefined, { ownerAgentId: "manager" });
	await attachSolo(teams, restricted.id);
	const restrictedTools = (await sessions.open(restricted.id)).getAllTools().map((tool) => tool.name);
	for (const name of ["read", "ls", "grep", "find", "bash", "edit", "write"]) assert.ok(!restrictedTools.includes(name));
	await sessions.disposeAll();
});

test("Solo Manager 的 FFF 只在 trusted Workspace 装配 override 工具", async () => {
	const { teams, sessions } = await makeStack();
	const workspace = await teams.workspaces.createManaged("fff-project");
	await teams.updateManager({ manager: { codeSearch: "fff" } });
	const summary = await sessions.create(undefined, {
		type: "solo",
		members: [],
		workspaceId: workspace.id,
		cwd: workspace.canonicalPath,
	});
	const tools = (await sessions.open(summary.id)).getAllTools().map((tool) => tool.name);
	assert.ok(tools.includes("grep"));
	assert.ok(tools.includes("find"));
	assert.ok(tools.includes("multi_grep"));
	assert.ok(!tools.includes("ffgrep"), "受控 FFF 必须固定 override 模式");
	await sessions.disposeAll();
});

test("Phase5: 受影响 manager Session 统计（active_now / reload_pending）", async () => {
	const { teams, sessions } = await makeStack();
	// solo 会话：roster 含启用的 puddingclaw（pinned manager 不进 roster）。
	const summary = await sessions.create();
	const session = await sessions.open(summary.id);
	const tools = session.getAllTools().map((t) => t.name);
	assert.ok(tools.includes(delegateToolName("puddingclaw")));
	assert.ok(!(session.getAllTools().find(tool => tool.name === "delegation")!.parameters as { properties: { workerId: { enum: string[] } } }).properties.workerId.enum.includes("manager"));

	// 配置变更前：无受影响标记。
	let stats = sessions.agentSessionStats("puddingclaw");
	assert.equal(stats.affectedSessions, 1);
	assert.equal(stats.reloadPending, 0);

	// 禁用 + 同步后：active_now 立即撤权、reload_pending 标记重建。
	await teams.setEnabled("puddingclaw", false);
	await sessions.syncAgentConfigChange();
	stats = sessions.agentSessionStats("puddingclaw");
	assert.equal(stats.affectedSessions, 1);
	assert.equal(stats.activeNow, 1);
	assert.equal(stats.reloadPending, 1);
	assert.ok(session.getActiveToolNames().includes("delegation"), "还有其他 Worker 可用，统一入口保留；执行期拒绝已停用目标");

	// 无关 Agent 的统计为零。
	assert.equal(sessions.agentSessionStats("nonexistent").affectedSessions, 0);
	await sessions.disposeAll();
});

test("fresh Session 首条消息前配置新增 Worker，下一次 open 重建并暴露委托工具", async () => {
	const { teams, sessions } = await makeStack();
	const summary = await sessions.create();
	await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
	const before = await sessions.open(summary.id);
	assert.ok(summary.sessionFile && existsSync(summary.sessionFile), "新 Session 必须立即落盘，不能等首条 assistant 消息");
	assert.ok(!(before.getAllTools().find(tool => tool.name === "delegation")!.parameters as { properties: { workerId: { enum: string[] } } }).properties.workerId.enum.includes("late-worker"));

	await teams.upsertAgent({
		name: "late-worker",
		displayName: "Late Worker",
		description: "created after manager Session",
		invoke: { type: "command", command: "late-worker", runArgs: [] },
	});
	await sessions.syncAgentConfigChange();
	const rebuilt = await sessions.open(summary.id);
	assert.notEqual(rebuilt, before, "配置变更后的空闲 Session 必须在下一次 open 重建");
	assert.ok((rebuilt.getAllTools().find(tool => tool.name === "delegation")!.parameters as { properties: { workerId: { enum: string[] } } }).properties.workerId.enum.includes("late-worker"));
	await sessions.disposeAll();
});

test("busy Manager 的审批投影以隐藏审计消息立即持久化并广播，不进入 nextTurn", async () => {
	const { sessions } = await makeStack();
	const persisted: Array<{ customType: string; content: string; display: boolean; details?: unknown }> = [];
	const mirrored: Array<{ role: string; customType: string; content: string; display: boolean; details?: unknown }> = [];
	const events: unknown[] = [];
	let sdkSends = 0;
	const fakeSession = {
		isIdle: false,
		sessionManager: {
			appendCustomMessageEntry(customType: string, content: string, display: boolean, details?: unknown) {
				persisted.push({ customType, content, display, details });
				return "entry-1";
			},
			getEntry() { return { timestamp: "2026-08-31T00:00:00.000Z" }; },
		},
		state: { messages: mirrored },
		async sendCustomMessage() { sdkSends += 1; },
	};
	const internals = sessions as unknown as {
		open(id: string): Promise<typeof fakeSession>;
		ensureSessionFile(id: string): Promise<void>;
		forwardEvent(id: string, event: unknown): void;
		deliverCustomMessageUnlocked(
			id: string,
			message: { customType: string; content: string; details?: Record<string, unknown> },
			options: { triggerTurn: boolean },
		): Promise<void>;
	};
	internals.open = async () => fakeSession;
	internals.ensureSessionFile = async () => undefined;
	internals.forwardEvent = (_id, event) => events.push(event);

	await internals.deliverCustomMessageUnlocked(
		"manager-session",
		{ customType: "pudding:interaction_required", content: "approval", details: { interactionId: "i-1" } },
		{ triggerTurn: false },
	);

	assert.equal(sdkSends, 0, "busy session must not queue approval UI as SDK nextTurn");
	assert.deepEqual(persisted, [{
		customType: "pudding:interaction_required",
		content: "approval",
		display: false,
		details: { interactionId: "i-1" },
	}]);
	assert.equal(mirrored[0]?.display, false);
	assert.equal(events.length, 1, "open UI must receive the audit projection immediately");
});

test("Phase5: pinned manager 不能被委托（Invoker 入口拒绝）", async () => {
	const { invoker } = await makeStack();
	await assert.rejects(() => invoker.requireAgent("manager"), /内置 manager/);
});

test("P3-1: manager 与 worker 在显式 Workspace 和未选项目模式都使用同一 cwd", async () => {
	const { teams, sessions, invoker, drivers, dir } = await makeStack();
	const project = await teams.workspaces.createManaged("项目 A");
	await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	let workerCwd = "";
	const driver: AgentDriver = {
		id: "alpha",
		async capabilities() {
			return { operations: ["run"], interactionKinds: [], progress: "none", transport: "spawn" };
		},
		async *run(_input, ctx: InvocationContext): AsyncIterable<AgentEvent> {
			workerCwd = ctx.cwd;
			yield { type: "completed", result: { agentId: "alpha", status: "completed", sessionHandle: "alpha-a", content: "ok" } };
		},
		async *continue(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async *respond(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async probe() {
			return {
				extensionInstalled: true, detected: true, configured: true, authenticated: "unknown" as const,
				enabled: true, compatibility: "supported" as const,
				capabilities: { operations: ["run"] as const, interactionKinds: [] as const, progress: "none" as const, transport: "spawn" as const }, issues: [],
			};
		},
	};
	drivers.register(driver);

	const manager = await sessions.create(undefined, {
		type: "direct",
		members: ["alpha"],
		workspaceId: project.id,
		cwd: project.canonicalPath,
	});
	const window = await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		workspaceId: project.id,
		sessionId: manager.id,
	});
	const managerSession = await sessions.open(manager.id);
	const managerCwd = (managerSession.sessionManager as unknown as { cwd: string }).cwd;
	assert.equal(managerCwd, project.canonicalPath);
	assert.notEqual(managerCwd, dir, "测试必须证明 manager 未落回 server cwd");

	await invoker.delegate({
		windowId: window.id,
		managerSessionId: manager.id,
		agent: (await teams.getAgent("alpha"))!,
		message: "run",
		mode: "run",
	});
	assert.equal(workerCwd, project.canonicalPath);

	workerCwd = "";
	const defaultCwd = realpathSync(dir);
	const plainManager = await sessions.create(undefined, { type: "direct", members: ["alpha"], cwd: defaultCwd });
	const plainWindow = await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		sessionId: plainManager.id,
	});
	const plainManagerSession = await sessions.open(plainManager.id);
	assert.equal((plainManagerSession.sessionManager as unknown as { cwd: string }).cwd, defaultCwd);
	await invoker.delegate({
		windowId: plainWindow.id,
		managerSessionId: plainManager.id,
		agent: (await teams.getAgent("alpha"))!,
		message: "plain run",
		mode: "run",
	});
	assert.equal(workerCwd, defaultCwd);
	await sessions.disposeAll();
});

test("产品验收冻结: 共享 sessionDir 可发现并恢复不同 Workspace 的 manager Session", async () => {
	const { teams, sessions, dir } = await makeStack();
	await teams.upsertAgent({ name: "beta", description: "", invoke: { type: "command", command: "echo", runArgs: [] }, enabled: true });
	await teams.upsertAgent({ name: "alpha", description: "", invoke: { type: "command", command: "echo", runArgs: [] }, enabled: true });
	const workspaceA = await teams.workspaces.createManaged("A");
	const workspaceB = await teams.workspaces.createManaged("B");
	const sessionDir = path.join(dir, "sessions");
	mkdirSync(sessionDir, { recursive: true });

	const persisted = [
		{ id: "acceptance-workspace-a", cwd: workspaceA.canonicalPath },
		{ id: "acceptance-workspace-b", cwd: workspaceB.canonicalPath },
	];
	for (const [index, entry] of persisted.entries()) {
		writeFileSync(
			path.join(sessionDir, `2026-08-10T00-00-0${index}-000Z_${entry.id}.jsonl`),
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: entry.id,
				timestamp: `2026-08-10T00:00:0${index}.000Z`,
				cwd: entry.cwd,
			})}\n`,
		);
	}
	await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		workspaceId: workspaceA.id,
		sessionId: persisted[0]!.id,
	});
	await teams.createWindow({
		type: "direct",
		members: ["beta"],
		workspaceId: workspaceB.id,
		sessionId: persisted[1]!.id,
	});

	const listed = await sessions.list();
	assert.deepEqual(
		new Set(listed.map((session) => session.id)),
		new Set(persisted.map((session) => session.id)),
		"共享目录的发现不能按默认 cwd 丢掉其他 Workspace",
	);
	assert.equal((await sessions.open(persisted[0]!.id)).sessionManager.getCwd(), workspaceA.canonicalPath);
	assert.equal((await sessions.open(persisted[1]!.id)).sessionManager.getCwd(), workspaceB.canonicalPath);
	await sessions.disposeAll();
});

test("项目会话恢复时拒绝 JSONL 记录 cwd 与绑定 Workspace 不一致", async () => {
	const { teams, sessions, dir } = await makeStack();
	const plain = await sessions.create();
	const solo = await teams.ensureSoloWindow(async () => ({ id: plain.id }), async () => true);
	await sessions.ensureSessionFile(plain.id);
	const workspace = await teams.workspaces.createManaged("cwd-guard");
	const project = await sessions.create(undefined, {
		type: "solo",
		members: [],
		workspaceId: workspace.id,
		cwd: workspace.canonicalPath,
	});
	await teams.replaceWindowWorkspace(solo.id, workspace.id, project.id, solo);
	await sessions.ensureSessionFile(project.id);
	await sessions.dispose(project.id);
	await teams.replaceWindowWorkspace(solo.id, undefined, undefined, await teams.getWindow(solo.id));

	const info = (await sessions.list()).find((session) => session.id === project.id)!;
	const lines = readFileSync(info.sessionFile, "utf8").trimEnd().split("\n");
	const header = JSON.parse(lines[0]!) as { cwd: string };
	header.cwd = dir;
	lines[0] = JSON.stringify(header);
	writeFileSync(info.sessionFile, `${lines.join("\n")}\n`, "utf8");

	await teams.replaceWindowWorkspace(solo.id, workspace.id, undefined, await teams.getWindow(solo.id));
	await assert.rejects(() => sessions.open(project.id), /Session cwd does not match its Window context/);
	await sessions.disposeAll();
});

test("P3-1: worker Session 只在相同 Workspace 与 Agent 配置修订下续接", async () => {
	const { teams, invoker } = await makeStack();
	const project = await teams.workspaces.createManaged("项目 A");
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "v1",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	const window = await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		workspaceId: project.id,
		sessionId: "manager-a",
	});
	await teams.rememberWorkerSession(window.id, "manager-a", agent.name, "worker-a", project.id, project.canonicalPath, agent.extensionRevision ?? 0);
	assert.equal(await invoker.sessionHandleFor(window.id, "manager-a", agent), "worker-a");

	const revised = await teams.upsertAgent({ ...agent, description: "v2" });
	assert.equal(await invoker.sessionHandleFor(window.id, "manager-a", revised), undefined, "Agent 配置变化必须新建 worker Session");
	await teams.rememberWorkerSession(window.id, "manager-a", agent.name, "stale-project", "another-workspace", project.canonicalPath, revised.extensionRevision ?? 0);
	assert.equal(await invoker.sessionHandleFor(window.id, "manager-a", revised), undefined, "其他项目的 Session handle 不得续接");
});

test("房间 Session 隔离 Worker handle：新 Session 为空，切回旧 Session 恢复各自上下文", async () => {
	const { teams, invoker } = await makeStack();
	const project = await teams.workspaces.createManaged("隔离项目");
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	const window = await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		workspaceId: project.id,
		sessionId: "room-a",
	});
	await teams.rememberWorkerSession(window.id, "room-a", agent.name, "worker-a", project.id, project.canonicalPath, agent.extensionRevision ?? 0);
	await teams.addWindowSession(window.id, "room-b");
	assert.equal(await invoker.sessionHandleFor(window.id, "room-b", agent), undefined, "新建房间 Session 不得继承旧 Worker 上下文");
	await teams.rememberWorkerSession(window.id, "room-b", agent.name, "worker-b", project.id, project.canonicalPath, agent.extensionRevision ?? 0);
	assert.equal(await invoker.sessionHandleFor(window.id, "room-a", agent), "worker-a");
	assert.equal(await invoker.sessionHandleFor(window.id, "room-b", agent), "worker-b");
	await teams.removeWindowSession(window.id, "room-b");
	assert.equal((await teams.getWindow(window.id))?.workerBindings?.["room-b"], undefined, "删除房间 Session 必须清理其 Worker binding");
});

test("continue 端到端按房间 Session 选择 Worker：新会话 run，切回旧会话 continue", async () => {
	const { teams, invoker, drivers } = await makeStack();
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	const calls: string[] = [];
	let sequence = 0;
	const driver: AgentDriver = {
		id: "alpha",
		async capabilities() {
			return { operations: ["run", "continue"], interactionKinds: [], progress: "none", transport: "spawn" };
		},
		async *run(): AsyncIterable<AgentEvent> {
			const handle = `worker-${++sequence}`;
			calls.push(`run:${handle}`);
			yield { type: "completed", result: { agentId: "alpha", status: "completed", sessionHandle: handle, content: "ok" } };
		},
		async *continue(input): AsyncIterable<AgentEvent> {
			calls.push(`continue:${input.sessionHandle}`);
			yield { type: "completed", result: { agentId: "alpha", status: "completed", sessionHandle: input.sessionHandle, content: "ok" } };
		},
		async *respond(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async probe() {
			return {
				extensionInstalled: true, detected: true, configured: true, authenticated: "unknown" as const,
				enabled: true, compatibility: "supported" as const,
				capabilities: { operations: ["run", "continue"] as const, interactionKinds: [] as const, progress: "none" as const, transport: "spawn" as const }, issues: [],
			};
		},
	};
	drivers.register(driver);
	const window = await teams.createWindow({ type: "direct", members: ["alpha"], sessionId: "room-a" });

	await invoker.delegate({ windowId: window.id, managerSessionId: "room-a", agent, message: "a1", mode: "continue" });
	for (let i = 0; i < 20 && !(await invoker.sessionHandleFor(window.id, "room-a", agent)); i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await teams.addWindowSession(window.id, "room-b");
	await invoker.delegate({ windowId: window.id, managerSessionId: "room-b", agent, message: "b1", mode: "continue" });
	for (let i = 0; i < 20 && !(await invoker.sessionHandleFor(window.id, "room-b", agent)); i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	await invoker.delegate({ windowId: window.id, managerSessionId: "room-a", agent, message: "a2", mode: "continue" });

	assert.deepEqual(calls, ["run:worker-1", "run:worker-2", "continue:worker-1"]);
});

test("solo 委托到 direct 执行窗口时，Worker handle 归属来源房间 Session", async () => {
	const { teams, invoker, dir } = await makeStack();
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	const solo = await teams.ensureSoloWindow(async () => ({ id: "solo-room-a" }), async () => true);
	const direct = await teams.createWindow({
		type: "direct",
		members: ["alpha"],
		sessionId: "direct-mirror",
	});

	await teams.rememberWorkerSession(
		direct.id,
		solo.activeSession,
		agent.name,
		"worker-from-solo-a",
		undefined,
		realpathSync(dir),
		agent.extensionRevision ?? 0,
	);
	assert.equal(await invoker.sessionHandleFor(direct.id, solo.activeSession, agent), "worker-from-solo-a");
	assert.equal(
		(await teams.getWindow(solo.id))?.workerBindings?.[solo.activeSession]?.alpha?.sessionHandle,
		"worker-from-solo-a",
		"binding 必须写入 manager Session 的属主窗口",
	);
	assert.equal((await teams.getWindow(direct.id))?.workerBindings?.["direct-mirror"], undefined, "镜像 direct Session 不得吸收来源上下文");

	await teams.addWindowSession(solo.id, "solo-room-b");
	assert.equal(await invoker.sessionHandleFor(direct.id, "solo-room-b", agent), undefined, "同一执行窗口也不得跨房间 Session 续接");

	await teams.upsertAgent({ ...agent, name: "beta" });
	const group = await teams.createWindow({ type: "group", members: ["alpha", "beta"], sessionId: "group-room" });
	await teams.rememberWorkerSession(
		direct.id,
		"group-room",
		agent.name,
		"illegal-cross-window",
		undefined,
		realpathSync(dir),
		agent.extensionRevision ?? 0,
	);
	assert.equal(await invoker.sessionHandleFor(direct.id, "group-room", agent), undefined, "非 solo 房间不得借用其他执行窗口的 handle");
	assert.equal((await teams.getWindow(group.id))?.workerBindings?.["group-room"], undefined);
});

test("删除房间 Session 在生命周期闸门内先取消 Run；最后一个 Session 拒绝删除", async () => {
	const { teams, invoker, drivers, runtime } = await makeStack();
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	let sequence = 0;
	const driver: AgentDriver = {
		id: "alpha",
		async capabilities() {
			return { operations: ["run", "cancel"], interactionKinds: ["permission"], progress: "none", transport: "spawn" };
		},
		async *run(): AsyncIterable<AgentEvent> {
			const suffix = ++sequence;
			yield { type: "started", sessionHandle: `worker-${suffix}`, runHandle: `run-${suffix}` };
			yield {
				type: "input_required",
				result: {
					agentId: "alpha",
					status: "needs_input",
					sessionHandle: `worker-${suffix}`,
					runHandle: `run-${suffix}`,
					interaction: { id: `provider-${suffix}`, kind: "permission", requests: [{ requestId: `perm-${suffix}`, prompt: "允许？", options: ["once", "reject"] }] },
				},
			};
		},
		async *continue(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async *respond(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async cancel() {},
		async probe() {
			return {
				extensionInstalled: true, detected: true, configured: true, authenticated: "unknown" as const,
				enabled: true, compatibility: "supported" as const,
				capabilities: { operations: ["run", "cancel"] as const, interactionKinds: ["permission"] as const, progress: "none" as const, transport: "spawn" as const }, issues: [],
			};
		},
	};
	drivers.register(driver);
	const window = await teams.createWindow({ type: "direct", members: ["alpha"], sessionId: "room-a" });
	await teams.addWindowSession(window.id, "room-b");

	const first = await invoker.delegate({ windowId: window.id, managerSessionId: "room-a", agent, message: "a", mode: "run" });
	assert.equal(first.status, "needs_input");
	await invoker.closeManagerSession(
		"room-a",
		async () => {
			const current = await teams.getWindow(window.id);
			if (!current || current.sessions.length <= 1) throw new Error("blocked");
		},
		async () => {
			const removed = await teams.removeWindowSession(window.id, "room-a");
			assert.equal(removed.removed, true);
		},
	);
	assert.equal((await runtime.getDelegation(first.delegationId!))?.executionState, "observation_lost", "未声明取消确认能力时不能伪装成 cancelled");
	assert.equal((await teams.getWindow(window.id))?.sessions.includes("room-a"), false);

	const last = await invoker.delegate({ windowId: window.id, managerSessionId: "room-b", agent, message: "b", mode: "run" });
	await assert.rejects(
		() => invoker.closeManagerSession("room-b", async () => { throw new Error("窗口至少要保留一个会话"); }, async () => undefined),
		/窗口至少要保留一个会话/,
	);
	assert.equal((await runtime.getDelegation(last.delegationId!))?.executionState, "waiting_input", "preflight 失败不得误取消最后会话的 Run");
	await invoker.cancel(last.delegationId!);
});

test("P3-1: 无项目 Window 的 cwdSnapshot 变化后拒绝恢复旧 Interaction", async () => {
	const { teams, invoker, drivers, dir } = await makeStack();
	const agent = await teams.upsertAgent({
		name: "alpha",
		description: "alpha",
		invoke: { type: "command", command: "alpha", runArgs: [] },
	});
	const driver: AgentDriver = {
		id: "alpha",
		async capabilities() {
			return { operations: ["run", "respond"], interactionKinds: ["permission"], progress: "none", transport: "spawn" };
		},
		async *run(): AsyncIterable<AgentEvent> {
			yield { type: "started", sessionHandle: "worker-a", runHandle: "run-a" };
			yield {
				type: "input_required",
				result: {
					agentId: "alpha",
					status: "needs_input",
					sessionHandle: "worker-a",
					runHandle: "run-a",
					interaction: {
						id: "provider-interaction",
						kind: "permission",
						requests: [{ requestId: "perm-1", prompt: "允许？", options: ["once", "reject"] }],
					},
				},
			};
		},
		async *continue(): AsyncIterable<AgentEvent> { throw new Error("unused"); },
		async *respond(): AsyncIterable<AgentEvent> { throw new Error("must not reach driver"); },
		async probe() {
			return {
				extensionInstalled: true, detected: true, configured: true, authenticated: "unknown" as const,
				enabled: true, compatibility: "supported" as const,
				capabilities: { operations: ["run", "respond"] as const, interactionKinds: ["permission"] as const, progress: "none" as const, transport: "spawn" as const }, issues: [],
			};
		},
	};
	drivers.register(driver);
	const manager = await teams.ensureSoloWindow(async () => ({ id: "manager-a" }), async () => true);
	const direct = await teams.createWindow({ type: "direct", members: ["alpha"], sessionId: "direct-manager" });
	const outcome = await invoker.delegate({
		windowId: direct.id,
		managerSessionId: manager.activeSession,
		agent,
		message: "run",
		mode: "run",
	});
	assert.equal(outcome.status, "needs_input");

	const other = path.join(dir, "other-cwd");
	mkdirSync(other);
	const mutable = (await teams.getWindow(direct.id))!;
	mutable.cwdSnapshot = other;
	await assert.rejects(
		() => invoker.respond(outcome.interactionId!, {
			requestId: "response-1",
			revision: 0,
			responses: [{ requestId: "perm-1", action: "approve" }],
		}),
		/窗口项目已变化/,
	);
});

test("§3.3.7: 重启/重建从 JSONL 历史回放已激活的受管工具", async () => {
	// searchable capability 工具是唯一「受管但默认 inactive」的类别（委托工具
	// 已全窗口默认激活），回放语义用它验证。
	const module: CapabilityExtensionModule = {
		manifest: {
			id: "test-ext",
			kind: "capability",
			name: "测试扩展",
			version: "1",
			tools: [{ name: "deep_query", activation: "searchable", description: "深度查询" }],
		},
		register(ctx) {
			ctx.registerTool({
				name: "deep_query",
				label: "Deep Query",
				description: "深度查询",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "q" }], details: {} };
				},
			});
		},
	};
	const catalog = new ExtensionCatalog();
	catalog.register(module);
	const { teams, sessions } = await makeStack(catalog);
	const summary = await sessions.create();
	await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
	const name = delegateToolName("puddingclaw");
	const seeded = (await teams.getAgent("puddingclaw"))!;
	await teams.upsertAgent({
		...seeded,
		capabilityExtensions: [{ id: "b1", extensionId: "test-ext", capabilityId: "test-ext", enabled: true, config: {} }],
	});
	const extTool = extensionToolName("puddingclaw", "test-ext", "deep_query");

	const session = await sessions.open(summary.id);
	assert.ok(session.getActiveToolNames().includes(name), "委托工具默认激活，无需 search");
	assert.ok(!session.getActiveToolNames().includes(extTool), "searchable 扩展工具默认保持 inactive");

	// SDK 落盘门槛：文件要出现过 assistant 消息才开始持久化，先补一条。
	session.sessionManager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "好的" }],
		api: "openai",
		provider: "openai",
		model: "fake",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as never);
	// 模拟上一轮 search_agent_tools 激活：激活会以下一条 run 的 system
	// 消息 toolsAdded 增量落盘，回放按 transcript 声明还原（SDK 自带的
	// 恢复分支在 createAgentSession 下不会执行，由平台负责）。
	session.sessionManager.appendMessage({
		role: "system",
		content: "",
		toolsAdded: [
			{ name: extTool, description: "deep query", parameters: { type: "object", properties: {} } },
			{ name: "agent_ghost__delegate", description: "ghost", parameters: { type: "object", properties: {} } },
		],
		timestamp: Date.now(),
	} as never);

	// 模拟重启：释放内存会话，从 JSONL 重新物化。
	await sessions.disposeAll();
	const rebuilt = await sessions.open(summary.id);
	assert.ok(rebuilt.getActiveToolNames().includes(extTool), "重建后必须恢复历史里已激活的扩展工具");
	assert.ok(
		!rebuilt.getActiveToolNames().includes("agent_ghost__delegate"),
		"不在当前装配计划（plan.managed）里的工具不得被回放激活",
	);
	await sessions.disposeAll();
});

test("store 级事件订阅跨 runtimeDirty 重建存活（WS 推送不断流）", async () => {
	const { teams, sessions } = await makeStack();
	const summary = await sessions.create();
	await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
	const seen: string[] = [];
	const unsubscribe = sessions.subscribe(summary.id, (event) => {
		if (event.type === "message_start") {
			const m = event.message as { customType?: string };
			if (m.customType === "pudding:probe") seen.push(event.type);
		}
	});

	const probe = () =>
		sessions.sendCustomMessage(
			summary.id,
			{ customType: "pudding:probe", content: "ping" },
			{ triggerTurn: false },
		);
	await probe();
	assert.equal(seen.length, 1, "订阅基线：实例正常时必须收到事件");

	// 触发空闲重建（§3.3.6）：配置变更标记 runtimeDirty，下次 open 换实例。
	await sessions.ensureSessionFile(summary.id);
	const before = await sessions.open(summary.id);
	await teams.updateManager({ manager: { thinkingLevel: "high" } });
	await sessions.syncAgentConfigChange();
	const after = await sessions.open(summary.id);
	assert.notEqual(after, before, "重建必须产生新的 AgentSession 实例");

	// 重建前订阅的 listener 必须继续收到新实例的事件（不断流、不重复）。
	await probe();
	assert.equal(seen.length, 2, "runtimeDirty 重建后订阅必须接力到新实例");
	unsubscribe();
	await sessions.disposeAll();
});

test("first user message and completed assistant reply advance durable activity, stream updates do not", async () => {
	const { teams, sessions, dir } = await makeStack();
	const summary = await sessions.create();
	await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
	const session = await sessions.open(summary.id);
	assert.equal(existsSync(summary.sessionFile), true, "platform materializes the header when it creates the Session");
	const userMessage = { role: "user", content: [{ type: "text", text: "等待模型时也要保留我的工作" }], timestamp: Date.now() };
	const handleEvent = (session as unknown as { _handleAgentEvent: (event: AgentSessionEvent) => Promise<void> })._handleAgentEvent;
	await handleEvent({
		type: "message_end", message: userMessage,
	} as AgentSessionEvent);
	const entries = readFileSync(summary.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; message?: { role?: string } });
	assert.equal(entries.filter((entry) => entry.type === "message" && entry.message?.role === "user").length, 1);
	assert.equal(entries.some((entry) => entry.type === "message" && entry.message?.role === "assistant"), false);
	const statePath = path.join(dir, "activity.json");
	const projector = new RoomActivityProjector(statePath);
	const source = [{ id: summary.id, sessionFile: summary.sessionFile }];
	const outgoing = await projector.project("solo", source);
	assert.equal(outgoing.lastMessagePreview, "等待模型时也要保留我的工作");
	assert.equal(outgoing.activityRevision, 1);
	const assistant = {
		role: "assistant", content: [{ type: "text", text: "已收到，正在处理" }],
		api: "openai", provider: "openai", model: "fake",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop", timestamp: Date.now(),
	};
	await handleEvent({ type: "message_start", message: { ...assistant, content: [] } } as AgentSessionEvent);
	await handleEvent({ type: "message_update", message: assistant, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "已收到" } } as AgentSessionEvent);
	assert.deepEqual(await projector.project("solo", source), outgoing, "visible stream chunks are not yet durable activity");
	await handleEvent({ type: "message_end", message: assistant } as AgentSessionEvent);
	const replied = await projector.project("solo", source);
	assert.equal(replied.lastMessagePreview, "已收到，正在处理");
	assert.equal(replied.activityRevision, 2);
	await sessions.disposeAll();
	assert.deepEqual(await new RoomActivityProjector(statePath).project("solo", source), replied);
});

test("group running 投影直接追加为隐藏 custom entry，不进入展示消息流", async () => {
	const { teams, sessions } = await makeStack();
	const summary = await sessions.create();
	await teams.upsertAgent({ ...(await teams.getAgent("puddingclaw"))!, name: "beta" });
	await teams.createWindow({ type: "group", members: ["puddingclaw", "beta"], sessionId: summary.id });
	const liveEvents: AgentSessionEvent[] = [];
	const unsubscribe = sessions.subscribe(summary.id, (event) => liveEvents.push(event));

	await sessions.appendCustomMessageProjection(summary.id, {
		customType: "pudding:task_assign",
		content: "生成页面",
		details: {
			taskId: "call-1",
			delegationId: "delegation-1",
			worker: "puddingclaw",
			from: "group",
			status: "running",
		},
	});

	const session = await sessions.open(summary.id);
	const projection = session.sessionManager.getBranch().find((entry) =>
		entry.type === "custom_message" && entry.customType === "pudding:task_assign",
	);
	assert.ok(projection && projection.type === "custom_message");
	assert.equal(projection.display, false);
	assert.equal((projection.details as { delegationId?: string }).delegationId, "delegation-1");
	const displayProjection = session.messages.find((message) =>
		message.role === "custom" && message.customType === "pudding:task_assign",
	);
	assert.ok(displayProjection && displayProjection.role === "custom");
	assert.equal(displayProjection.display, false);
	assert.equal((displayProjection.details as { delegationId?: string }).delegationId, "delegation-1");
	assert.ok(session.sessionFile, "隐藏投影也必须立即刷出 manager Session JSONL");
	const liveProjection = liveEvents.find((event) => event.type === "message_start") as
		| { type: "message_start"; message: { role?: string; customType?: string; display?: boolean; details?: unknown } }
		| undefined;
	assert.ok(liveProjection, "隐藏投影必须通过 store 订阅实时广播给已打开的 manager 页面");
	assert.equal(liveProjection.message.role, "custom");
	assert.equal(liveProjection.message.customType, "pudding:task_assign");
	assert.equal(liveProjection.message.display, false);
	assert.equal((liveProjection.message.details as { delegationId?: string }).delegationId, "delegation-1");
	unsubscribe();
	await sessions.disposeAll();
});

test("平台联网只装入 Manager Solo，Direct/Group relay 不获得联网工具", async () => {
 const { sessions, dir } = await makeStack();
 sessions.setWebResearchExtension((_agentId, opts) => ({ name: "web-fixture", factory: (pi) => {
  pi.registerTool({ name: "web_search", label: "Search", description: "search", parameters: Type.Object({}), ...(opts?.exposure ? { exposure: opts.exposure } : {}), async execute() { return { content: [{ type: "text", text: "source" }], details: {} }; } });
 } }));
 try {
  for (const type of ["solo", "direct", "group"] as const) {
   const summary = await sessions.create(undefined, { type, members: type === "solo" ? [] : ["puddingclaw"], cwd: dir }, undefined, type === "group" ? { ownerAgentId: "manager" } : type === "direct" ? { ownerAgentId: "puddingclaw" } : undefined);
   const session = await sessions.open(summary.id);
   const registered = session.getAllTools().find((tool) => tool.name === "web_search");
   if (type === "solo") {
    // Manager 联网为渐进式：注册但不在默认声明集，经 tool_search 激活。
    assert.equal(registered?.exposure, "deferred");
    assert.ok(!session.getActiveToolNames().includes("web_search"), "deferred 工具不应默认激活");
   } else {
    assert.equal(registered, undefined, type);
   }
  }
 } finally { await sessions.disposeAll(); }
});

test("Manager 日历工具以 deferred 注册，Worker 委派路径不受影响", async () => {
 const { sessions, dir } = await makeStack();
 sessions.setCalendarExtension((_getSessionId, opts) => ({ name: "calendar-fixture", factory: (pi) => {
  pi.registerTool({ name: "calendar_list_events", label: "Calendar", description: "list", parameters: Type.Object({}), ...(opts?.exposure ? { exposure: opts.exposure } : {}), async execute() { return { content: [{ type: "text", text: "[]" }], details: {} }; } });
 } }));
 try {
  const summary = await sessions.create(undefined, { type: "solo", members: [], cwd: dir });
  const session = await sessions.open(summary.id);
  const registered = session.getAllTools().find((tool) => tool.name === "calendar_list_events");
  assert.equal(registered?.exposure, "deferred");
  assert.ok(!session.getActiveToolNames().includes("calendar_list_events"), "deferred 工具不应默认激活");
 } finally { await sessions.disposeAll(); }
});

test("重建后从 transcript system 增量回放渐进激活的工具（§3.3.7）", async () => {
 const { teams, sessions } = await makeStack();
 sessions.setWebResearchExtension((_agentId, opts) => ({ name: "web-fixture", factory: (pi) => {
  pi.registerTool({ name: "web_search", label: "Search", description: "search", parameters: Type.Object({}), ...(opts?.exposure ? { exposure: opts.exposure } : {}), async execute() { return { content: [{ type: "text", text: "source" }], details: {} }; } });
 } }));
 try {
  const summary = await sessions.create();
  await teams.ensureSoloWindow(async () => ({ id: summary.id }), async () => true);
  const session = await sessions.open(summary.id);
  assert.ok(!session.getActiveToolNames().includes("web_search"), "deferred 工具不应默认激活");
  // tool_search 激活本身不落盘，SDK 在下一条 run 把 loadout 记为 system
  // 消息的 toolsAdded 增量；这里直接落等价的 transcript 记录。
  session.sessionManager.appendMessage({
   role: "system",
   content: "",
   toolsAdded: [
    { name: "web_search", description: "search", parameters: { type: "object", properties: {} } },
    { name: "deleted_tool", description: "gone", parameters: { type: "object", properties: {} } },
   ],
   timestamp: Date.now(),
  } as never);
  await sessions.disposeAll();
  const rebuilt = await sessions.open(summary.id);
  assert.notEqual(rebuilt, session, "dispose 后 open 必须重建实例");
  assert.ok(rebuilt.getActiveToolNames().includes("web_search"), "重建后应回放激活态，模型模仿历史调用不该再 Tool not found");
  assert.ok(!rebuilt.getActiveToolNames().includes("deleted_tool"), "本次未注册（已删除/撤权）的工具不进回放");
 } finally { await sessions.disposeAll(); }
});

test("started已持久但房间绑定未更新时，重启续聊从执行账本恢复最新合法Worker", async () => {
	const { teams, drivers, runtime, dir, sessions } = await makeStack();
	const agent = await teams.upsertAgent({ name: "resume-worker", description: "resume", invoke: { type: "command", command: "echo", runArgs: [] } });
	await teams.upsertAgent({ name: "pi-b", description: "Pi fixture", connector: { extensionId: "pi", connectorId: "pi", transport: "sdk", config: {} }, enabled: true });
	const window = await teams.createWindow({ type: "direct", members: [agent.name], sessionId: "resume-chat" });
	let handle = "worker-first";
	const driver: AgentDriver = {
		id: agent.name,
		async capabilities() { return { operations: ["run", "continue", "cancel"], interactionKinds: [], progress: "none", transport: "spawn" }; },
		async *run() { yield { type: "started", sessionHandle: handle, runHandle: `run-${handle}` }; yield { type: "failed", result: { agentId: agent.name, status: "failed", sessionHandle: handle, errorCode: "server_restart", error: "服务重启", recoverable: true } }; },
		async *continue(input) { yield { type: "completed", result: { agentId: agent.name, status: "completed", sessionHandle: input.sessionHandle, content: "恢复上下文" } }; },
		async *respond() { throw new Error("unused"); },
		async cancel() {},
		async probe() { return { extensionInstalled: true, detected: true, configured: true, authenticated: "unknown" as const, enabled: true, compatibility: "supported" as const, capabilities: await this.capabilities(), issues: [] }; },
	};
	drivers.register(driver);
	const cwd = await teams.workspaceFor(window.id);
	const run = () => runtime.delegate({ windowId: window.id, managerSessionId: "resume-chat", agentId: agent.name, agentRevision: agent.extensionRevision ?? 0, cwdSnapshot: cwd, message: "原目标", mode: "run", driver }, { cwd, env: {} });
	try {
		await run(); // Runtime had a handle, but the crashed Invoker never returned to rememberSession.
		const restartedTeams = new TeamsStore({ state: path.join(dir, "teams"), assets: path.join(dir, "teams"), managedWorkspaces: path.join(dir, "managed") }, dir); await restartedTeams.init();
		const records = new DelegationStore(path.join(dir, "rt")); await records.init();
		const secrets = new InteractionSecretStore(path.join(dir, "sec")); await secrets.init();
		const restartedRuntime = new AgentRuntime(records, secrets, id => drivers.get(id));
		const restored = new AgentInvoker(restartedTeams, restartedRuntime, drivers, undefined, dir);
		assert.equal(await restored.sessionHandleFor(window.id, "resume-chat", agent), "worker-first");
		await teams.rememberWorkerSession(window.id, "resume-chat", agent.name, "worker-first", undefined, cwd, agent.extensionRevision ?? 0);
		await new Promise(resolve => setTimeout(resolve, 5)); handle = "worker-second"; await run();
		const newer = new AgentInvoker(teams, runtime, drivers, undefined, dir);
		assert.equal(await newer.sessionHandleFor(window.id, "resume-chat", agent), "worker-second", "旧房间绑定不能遮住较新的started记录");
		await teams.rememberWorkerSession(window.id, "resume-chat", agent.name, "worker-first", undefined, cwd, agent.extensionRevision ?? 0);
		assert.equal(await newer.sessionHandleFor(window.id, "resume-chat", agent), "worker-second", "旧轮次迟到的绑定写入不能遮住实际最新启动");
		const other = await teams.createWindow({ type: "group", members: [agent.name, "pi-b"], sessionId: "other-chat" });
		assert.equal(await newer.sessionHandleFor(other.id, "other-chat", agent), undefined);
		assert.equal(await newer.sessionHandleFor(other.id, "resume-chat", agent), undefined);
		const changed = await teams.upsertAgent({ ...agent, description: "new-config" });
		assert.equal(await newer.sessionHandleFor(window.id, "resume-chat", changed), undefined);
	} finally { await sessions.disposeAll(); }
});
