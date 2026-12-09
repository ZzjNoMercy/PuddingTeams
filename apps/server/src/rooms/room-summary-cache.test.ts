import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAdaptiveRoomContext, RoomContextTooLargeError, GROUP_TOOL_BOUNDARY_LINE } from "./room-context.js";
import type { RoomEvent } from "./room-event-store.js";
import { RoomSummaryCache } from "./room-summary-cache.js";

const ROOM = "room-summary-test-1";

function ev(seq: number, overrides: Partial<RoomEvent> = {}): RoomEvent {
	return {
		id: `event-${seq}`,
		roomSessionId: ROOM,
		seq,
		kind: "message",
		actor: seq % 2 === 1 ? { kind: "user" } : { kind: "agent", agentId: "manager" },
		content: `第 ${seq} 条长消息：${"方案讨论内容".repeat(40)}`,
		mentions: [],
		createdAt: `2026-11-30T00:00:${String(seq).padStart(2, "0")}.000Z`,
		...overrides,
	};
}

test("buildAdaptiveRoomContext: 超舒适阈值时自动启用房间共享滚动摘要 + 近期原文 + session_read 提示，且多次复用缓存", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "room-summary-"));
	try {
		let calls = 0;
		const cache = new RoomSummaryCache(root, {
			summarizer: ({ events }) => {
				calls += 1;
				return `已总结 ${events.length} 条早期事件（保留核心结论与产物路径）。`;
			},
		});
		const events: RoomEvent[] = Array.from({ length: 12 }, (_, idx) => ev(idx + 1, {
			...(idx === 2 ? { artifactRefs: [{ name: "report.md", path: "/workspace/report.md", kind: "markdown" }] } : {}),
		}));

		const first = await buildAdaptiveRoomContext({
			roomSessionId: ROOM,
			events,
			current: { eventId: "event-13", content: "请基于前面的结论继续", mentions: ["worker-c"], targetAgentName: "WorkerC" },
			comfortChars: 1200,
			recentTailChars: 900,
			maxChars: 5000,
			summaryCache: cache,
			agentNames: { manager: "Manager", "worker-c": "WorkerC" },
		});
		assert.ok(first.summarizedThroughSeq && first.summarizedThroughSeq >= 1);
		assert.match(first.text, /\[房间早期公共摘要/);
		assert.match(first.text, /更早期的公共发言已压缩为摘要/);
		assert.match(first.text, new RegExp(GROUP_TOOL_BOUNDARY_LINE.slice(0, 16)));
		assert.equal(calls, 1);

		// 另一个晚加入的 WorkerD 复用同一份缓存摘要，不重复生成
		const second = await buildAdaptiveRoomContext({
			roomSessionId: ROOM,
			events,
			current: { eventId: "event-13", content: "请基于前面的结论继续", mentions: ["worker-d"], targetAgentName: "WorkerD" },
			comfortChars: 1200,
			recentTailChars: 900,
			maxChars: 5000,
			summaryCache: cache,
			agentNames: { manager: "Manager", "worker-d": "WorkerD" },
		});
		assert.equal(second.summarizedThroughSeq, first.summarizedThroughSeq);
		assert.equal(calls, 1, "同一 throughSeq 应直接命中房间共享摘要缓存");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("buildAdaptiveRoomContext: 连摘要 + 当前消息仍超硬预算时抛 RoomContextTooLargeError", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "room-summary-overflow-"));
	try {
		const cache = new RoomSummaryCache(root);
		const events = [ev(1), ev(2), ev(3)];
		await assert.rejects(
			() => buildAdaptiveRoomContext({
				roomSessionId: ROOM,
				events,
				current: { eventId: "event-4", content: "超大当前消息".repeat(100), mentions: ["worker-a"] },
				comfortChars: 50,
				maxChars: 120,
				summaryCache: cache,
			}),
			RoomContextTooLargeError,
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
