"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";
import { createRoomSession, deleteRoomSession, getRoom, renameRoomSession, setActiveRoomSession } from "@/lib/api";
import type { RoomSession, RoomSummary } from "@/lib/types";

export async function activateRoomSessionAndRefresh(roomId: string, sessionId: string): Promise<RoomSummary> {
	await setActiveRoomSession(roomId, sessionId);
	return getRoom(roomId);
}

export async function createRoomSessionAndRefresh(room: Pick<RoomSummary, "id" | "workspace" | "cwdSnapshot">) {
	const created = await createRoomSession(room.id, undefined, { workspaceId: room.workspace?.id ?? null, cwdSnapshot: room.cwdSnapshot });
	const updated = await getRoom(room.id);
	return { created, updated };
}

export async function deleteRoomSessionAndRefresh(roomId: string, sessionId: string): Promise<RoomSummary> {
	await deleteRoomSession(roomId, sessionId);
	return getRoom(roomId);
}

export function useSessionRenameDialog(roomId: string, onRenamed: (updated: RoomSession) => void | Promise<void>) {
	const [renamingSession, setRenamingSession] = useState<RoomSession | null>(null);
	const [value, setValue] = useState("");

	const openRename = useCallback((session: RoomSession) => {
		setRenamingSession(session);
		setValue(session.name || session.firstMessage || "新对话");
	}, []);

	const closeRename = useCallback(() => setRenamingSession(null), []);

	const submitRename = useCallback(async () => {
		if (!renamingSession || !value.trim()) return;
		try {
			const updated = await renameRoomSession(roomId, renamingSession.id, value.trim());
			setRenamingSession(null);
			await onRenamed(updated);
		} catch (err) {
			toast.error(err instanceof Error ? err.message : String(err));
		}
	}, [onRenamed, renamingSession, roomId, value]);

	return {
		open: renamingSession !== null,
		value,
		setValue,
		openRename,
		closeRename,
		submitRename,
	};
}
