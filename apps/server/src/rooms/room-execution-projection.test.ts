import assert from "node:assert/strict";
import test from "node:test";
import type { DelegationRecord, InteractionRecord } from "../agent-runtime/delegation-store.js";
import type { ParticipantTurn } from "./participant-turn-store.js";
import { RoomEventBus } from "./room-event-bus.js";
import { deriveRoomExecutionProjections } from "./room-execution-projection.js";
import { PiParticipantRunner } from "./participant-runners.js";

test("deriveRoomExecutionProjections: 投影 Manager 委派卡、待审批 Interaction 与活跃 Goal，过滤 direct_chat 重复卡", async () => {
	const managerTurn: ParticipantTurn = {
		id: "turn-manager-1",
		agentSessionId: "sess-manager",
		roomSessionId: "room-sess-1111",
		sourceRoomEventId: "evt-user-1",
		contextThroughRoomEventId: "evt-user-1",
		inputHash: "h1",
		operationId: "op-1",
		bindingRevision: 1,
		inputs: [],
		delegationIds: ["del-manager-1"],
		status: "running",
		publicProjectionState: "pending",
		createdAt: "2026-11-30T10:00:00.000Z",
		updatedAt: "2026-11-30T10:00:10.000Z",
	};
	const workerTurn: ParticipantTurn = {
		id: "turn-worker-1",
		agentSessionId: "sess-worker-codex",
		roomSessionId: "room-sess-1111",
		sourceRoomEventId: "evt-user-2",
		contextThroughRoomEventId: "evt-user-2",
		inputHash: "h2",
		operationId: "op-2",
		bindingRevision: 1,
		inputs: [],
		execution: { kind: "direct_chat", delegationId: "del-direct-1" },
		delegationIds: ["del-direct-1"],
		status: "waiting_input",
		publicProjectionState: "pending",
		createdAt: "2026-11-30T10:01:00.000Z",
		updatedAt: "2026-11-30T10:01:05.000Z",
	};
	const delegations: DelegationRecord[] = [
		{
			id: "del-manager-1",
			windowId: "room-1",
			cwdSnapshot: "/workspace",
			managerSessionId: "sess-manager",
			agentId: "worker-a",
			agentRevision: 1,
			purpose: "execution",
			workerStarted: true,
			operation: "run",
			revision: 1,
			driverId: "pi",
			invocationKind: "manager_tool",
			task: "检查部署脚本",
			executionState: "running",
			createdAt: "2026-11-30T10:00:02.000Z",
			updatedAt: "2026-11-30T10:00:05.000Z",
		},
		{
			id: "del-direct-1",
			windowId: "room-1",
			cwdSnapshot: "/workspace",
			managerSessionId: "sess-worker-codex",
			agentId: "codex-worker",
			agentRevision: 1,
			purpose: "execution",
			workerStarted: true,
			operation: "run",
			revision: 1,
			driverId: "codex",
			invocationKind: "direct_chat",
			task: "@codex-worker 修复测试",
			executionState: "waiting_input",
			createdAt: "2026-11-30T10:01:01.000Z",
			updatedAt: "2026-11-30T10:01:04.000Z",
		},
	];
	const interactions: InteractionRecord[] = [
		{
			id: "int-1",
			delegationId: "del-direct-1",
			source: "worker",
			kind: "permission",
			status: "pending",
			revision: 1,
			requests: [{ requestId: "req-1", prompt: "允许运行 pnpm test？", command: "pnpm test", options: ["once", "reject"] }],
			createdAt: "2026-11-30T10:01:03.000Z",
			updatedAt: "2026-11-30T10:01:03.000Z",
		},
	];

	const projections = await deriveRoomExecutionProjections(
		{
			delegationsForManagerSession: async (sid) => delegations.filter((d) => d.managerSessionId === sid),
			interactionsForWindow: async () => interactions,
			workStates: {
				getActive: async () => ({
					goalId: "goal-1",
					revision: 2,
					goal: "上线群聊并行功能",
					completionBoundary: "全部验收通过",
					status: "active",
					createdAt: "2026-11-30T09:50:00.000Z",
					updatedAt: "2026-11-30T10:00:00.000Z",
				}) as never,
			},
		},
		{
			roomId: "room-1",
			roomSessionId: "room-sess-1111",
			managerParticipantSessionId: "sess-manager",
			participants: [
				{ agentId: "manager", agentSessionId: "sess-manager", role: "manager" },
				{ agentId: "codex-worker", agentSessionId: "sess-worker-codex", role: "worker" },
			],
			turns: [managerTurn, workerTurn],
		},
	);

	// 1 delegation (manager_tool) + 1 interaction (direct_chat) + 1 goal = 3
	assert.equal(projections.length, 3);
	const delProj = projections.find((p) => p.kind === "delegation");
	assert.equal(delProj?.delegationId, "del-manager-1");
	assert.equal(delProj?.participantTurnId, "turn-manager-1");
	assert.equal(delProj?.sourceRoomEventId, "evt-user-1");

	const intProj = projections.find((p) => p.kind === "interaction");
	assert.equal(intProj?.interactionId, "int-1");
	assert.equal(intProj?.participantTurnId, "turn-worker-1");
	assert.equal(intProj?.interaction?.requests[0]?.prompt, "允许运行 pnpm test？");

	const goalProj = projections.find((p) => p.kind === "goal");
	assert.match(goalProj?.summary ?? "", /上线群聊并行功能/);
});

test("PiParticipantRunner + RoomEventBus: 活流推送 toolUse 中间旁白清空，仅终稿落定并记录 toolSummary 与 entry 边界", async () => {
	const bus = new RoomEventBus();
	const seenPhases: Array<{ phase: string; text: string; totalCalls: number }> = [];
	bus.subscribe("room-live-1111", (event) => {
		if (event.type === "participant_stream") {
			seenPhases.push({
				phase: event.stream.phase,
				text: event.stream.text,
				totalCalls: event.stream.toolSummary.totalCalls,
			});
		}
	});

	let listener: ((event: unknown) => void) | undefined;
	const branch: Array<{ type: string; id: string; message?: { role: string; content: unknown; stopReason?: string } }> = [];
	const messages: Array<{ role: string; content: unknown; stopReason?: string }> = [];
	const runner = new PiParticipantRunner({
		sessions: {
			open: async () => ({
				messages,
				sessionManager: { getBranch: () => branch },
				prompt: async (text: string, opts?: { preflightResult?: (d: unknown) => void }) => {
					opts?.preflightResult?.("started");
					branch.push({ type: "message", id: "entry-user-1", message: { role: "user", content: text } });
					messages.push({ role: "user", content: text });
					await new Promise((r) => setTimeout(r, 35));
					listener?.({ type: "message_update", message: { role: "assistant", content: "先跑一下命令检查" } });
					listener?.({ type: "message_end", message: { role: "assistant", content: "先跑一下命令检查", stopReason: "toolUse" } });
					listener?.({ type: "tool_execution_start", toolName: "bash" });
					listener?.({ type: "tool_execution_end", toolName: "bash" });
					await new Promise((r) => setTimeout(r, 55));
					listener?.({ type: "message_update", message: { role: "assistant", content: "检查完成：全部通过" } });
					listener?.({ type: "message_end", message: { role: "assistant", content: "检查完成：全部通过", stopReason: "stop" } });
					branch.push({ type: "message", id: "entry-asst-final", message: { role: "assistant", content: "检查完成：全部通过", stopReason: "stop" } });
					messages.push({ role: "assistant", content: "检查完成：全部通过", stopReason: "stop" });
				},
			}) as never,
			subscribe: (_id, fn) => {
				listener = fn as (event: unknown) => void;
				return () => { listener = undefined; };
			},
		},
		onStream: (sid, snap) => bus.publishStream(sid, snap),
		onStreamEnd: (sid, tid) => bus.clearStream(sid, tid),
	});

	const result = await runner.run({
		roomSessionId: "room-live-1111",
		turn: { id: "turn-1", sourceRoomEventId: "evt-1", operationId: "op-1" } as never,
		binding: { agentId: "worker-a", agentSessionId: "sess-a", roomId: "r1", roomSessionId: "room-live-1111", role: "worker", state: "active", cwdSnapshot: "/w", revision: 1, createdAt: "", updatedAt: "" },
		prompt: "请检查",
		context: { text: "请检查", chars: 3, historyCount: 0, throughSeq: 0 },
		markInputDurable: async () => undefined,
	});

	assert.equal(result.status, "completed");
	assert.equal(result.finalContent, "检查完成：全部通过");
	assert.equal(result.fromEntryId, "entry-user-1");
	assert.equal(result.toEntryId, "entry-asst-final");
	assert.equal(result.toolSummary?.totalCalls, 1);
	assert.equal(result.toolSummary?.byCategory.command, 1);
	// 验证 toolUse 后活流正文已清空回到 running 态，且结束后内存活流已清理
	assert.ok(seenPhases.some((p) => p.phase === "running" && p.text === ""));
	assert.ok(seenPhases.some((p) => p.phase === "tool" && p.totalCalls === 1));
	assert.equal(bus.liveStreams("room-live-1111").length, 0);
});
