import { SerialQueue, readJsonOrDefault, writeAtomicJson } from "./atomic-json.js";

export interface ChatNavigationFlags { pinned: boolean; archived: boolean; }
interface NavigationState { version: 1; revision: number; sessions: Record<string, ChatNavigationFlags>; }

/** Presentation metadata only. This store never changes Sessions or running jobs. */
export class ChatNavigationStore {
	private readonly queue = new SerialQueue();
	constructor(private readonly file: string) {}

	read(): Promise<NavigationState> {
		return readJsonOrDefault(this.file, () => ({ version: 1, revision: 0, sessions: {} }), (raw) => {
			const value = raw as NavigationState;
			if (!value || value.version !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 0 || !value.sessions || typeof value.sessions !== "object" || Array.isArray(value.sessions)
				|| Object.values(value.sessions).some((flags) => !flags || typeof flags.pinned !== "boolean" || typeof flags.archived !== "boolean")) {
				throw new Error("invalid chat navigation state");
			}
			return value;
		});
	}

	update(sessionId: string, patch: Partial<ChatNavigationFlags>): Promise<{ revision: number; flags: ChatNavigationFlags }> {
		return this.queue.run(async () => {
			const state = await this.read();
			const prior = Object.hasOwn(state.sessions, sessionId) ? state.sessions[sessionId]! : { pinned: false, archived: false };
			const flags = { ...prior, ...patch };
			const next: NavigationState = { version: 1, revision: state.revision + 1, sessions: { ...state.sessions, [sessionId]: flags } };
			await writeAtomicJson(this.file, next, { newline: false, dirSync: false });
			return { revision: next.revision, flags };
		});
	}
}
