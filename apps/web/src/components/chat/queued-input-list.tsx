"use client";

import { GripVerticalIcon, LoaderCircleIcon, Navigation2Icon, PaperclipIcon, PencilIcon, Trash2Icon } from "lucide-react";
import type { QueuedNativeInput } from "@/lib/types";

export function QueuedInputList({ items, canSteer, busyKey, onAction, onEdit }: {
	items: readonly QueuedNativeInput[];
	canSteer: boolean;
	busyKey: string | null;
	onAction: (key: string, action: "steer" | "cancel") => void;
	onEdit?: (key: string) => void;
}) {
	if (!items.length) return null;
	return (
		<div className="home-queued-list" role="region" aria-label="待处理消息">
			{items.map((item) => {
				const busy = busyKey === item.key;
				const steering = item.delivery === "steer";
				const statusLabel = busy ? "处理中…" : steering ? "等待引导" : "等待发送";
				return (
					<div key={item.key} className="home-queued-message" aria-busy={busy}>
						<span className="home-queued-status" data-delivery={item.delivery} title={statusLabel} aria-label={statusLabel}>
							{busy
								? <LoaderCircleIcon size={14} className="animate-spin" aria-hidden="true" />
								: steering
									? <Navigation2Icon size={13} aria-hidden="true" />
									: <GripVerticalIcon size={14} aria-hidden="true" />}
							{busy || steering ? <span className="home-queued-status-text">{statusLabel}</span> : <span className="sr-only">{statusLabel}</span>}
						</span>
						<div className="home-queued-body">
							{item.text ? <p className="home-queued-text">{item.text}</p> : null}
							{item.attachmentNames.length > 0 ? (
								<p className="home-queued-attachments">
									<PaperclipIcon size={12} aria-hidden="true" />
									<span title={item.attachmentNames.join("、")}>{item.attachmentNames.join("、")}</span>
								</p>
							) : null}
						</div>
						<div className="home-queued-actions">
							{canSteer && !steering && !item.hasImages ? (
								<button
									type="button"
									className="home-queued-action home-queued-steer"
									title="优先引导（立即插入当前步骤）"
									aria-label="优先引导"
									disabled={busy}
									onClick={() => onAction(item.key, "steer")}
								>
									<Navigation2Icon size={14} aria-hidden="true" />
								</button>
							) : null}
							{onEdit ? (
								<button
									type="button"
									className="home-queued-action home-queued-edit"
									title="编辑这条待发消息"
									aria-label="编辑排队消息"
									disabled={busy}
									onClick={() => onEdit(item.key)}
								>
									<PencilIcon size={14} aria-hidden="true" />
								</button>
							) : null}
							<button
								type="button"
								className="home-queued-action home-queued-remove"
								aria-label="删除排队消息"
								title="删除这条待发消息"
								disabled={busy}
								onClick={() => onAction(item.key, "cancel")}
							>
								<Trash2Icon size={14} aria-hidden="true" />
							</button>
						</div>
					</div>
				);
			})}
		</div>
	);
}
