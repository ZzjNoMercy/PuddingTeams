import type { ReactNode } from "react";
import styles from "./page-header.module.css";

/**
 * 模块一级页面的统一页头：页面名 + 一句话说明 + 右侧操作位。
 * 页面用 `--page-header-gutter` 对齐自己的内容边距，其余排版不再各写一套。
 */
export function PageHeader({ title, description, actions, className }: {
	title: ReactNode;
	description?: ReactNode;
	actions?: ReactNode;
	className?: string;
}) {
	return (
		<header className={`${styles.header}${className ? ` ${className}` : ""}`}>
			<div className={styles.copy}>
				<h1 className={styles.title}>{title}</h1>
				{description ? <p className={styles.description}>{description}</p> : null}
			</div>
			{actions ? <div className={styles.actions}>{actions}</div> : null}
		</header>
	);
}
