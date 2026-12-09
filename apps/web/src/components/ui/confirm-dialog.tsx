"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isIMEComposing } from "@/lib/ime";

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	children,
	cancelLabel = "取消",
	cancelVariant = "ghost",
	confirmLabel,
	confirmVariant = "default",
	disabled = false,
	confirmDisabled = false,
	onConfirm,
	contentClassName,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	children?: ReactNode;
	cancelLabel?: string;
	cancelVariant?: "ghost" | "outline";
	confirmLabel: ReactNode;
	confirmVariant?: "default" | "destructive" | "outline";
	disabled?: boolean;
	confirmDisabled?: boolean;
	onConfirm: () => void;
	contentClassName?: string;
}) {
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next && disabled) return; onOpenChange(next); }}>
			<DialogContent className={contentClassName}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					{description ? <DialogDescription>{description}</DialogDescription> : null}
				</DialogHeader>
				{children}
				<DialogFooter>
					<Button type="button" variant={cancelVariant} disabled={disabled} onClick={() => onOpenChange(false)}>
						{cancelLabel}
					</Button>
					<Button type="button" variant={confirmVariant} disabled={disabled || confirmDisabled} onClick={onConfirm}>
						{confirmLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

export function TextInputDialog({
	open,
	onOpenChange,
	title,
	description,
	value,
	onChange,
	placeholder,
	maxLength,
	submitLabel = "保存",
	cancelLabel = "取消",
	requireNonEmpty = true,
	disabled = false,
	onSubmit,
	contentClassName = "sm:max-w-sm",
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	value: string;
	onChange: (next: string) => void;
	placeholder?: string;
	maxLength?: number;
	submitLabel?: ReactNode;
	cancelLabel?: string;
	requireNonEmpty?: boolean;
	disabled?: boolean;
	onSubmit: () => void;
	contentClassName?: string;
}) {
	const submitDisabled = disabled || (requireNonEmpty && !value.trim());
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next && disabled) return; onOpenChange(next); }}>
			<DialogContent className={contentClassName}>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					{description ? <DialogDescription>{description}</DialogDescription> : null}
				</DialogHeader>
				<Input
					value={value}
					onChange={(e) => onChange(e.target.value)}
					placeholder={placeholder}
					maxLength={maxLength}
					autoFocus
					onKeyDown={(e) => {
						if (e.key !== "Enter" || e.repeat || isIMEComposing(e) || submitDisabled) return;
						e.preventDefault();
						onSubmit();
					}}
				/>
				<DialogFooter>
					<Button type="button" variant="ghost" disabled={disabled} onClick={() => onOpenChange(false)}>
						{cancelLabel}
					</Button>
					<Button type="button" disabled={submitDisabled} onClick={onSubmit}>
						{submitLabel}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
