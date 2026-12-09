import assert from "node:assert/strict";
import test from "node:test";
import { extractMessageFileRefs, isHtmlFilePath, resolveMessageLocalPath } from "./message-file-refs";

test("extracts full file paths from directory tree code blocks and prioritizes html", () => {
	const content = [
		"搞定了 ✅ 数据已补齐，HTML 也出来了。",
		"",
		"## 📦 产出物",
		"",
		"```",
		"/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/",
		"├── index.html               ← 榜单页面（Gemini 风格，双击直接打开）",
		"├── ranking-data.json        ← 结构化数据",
		"├── ranking-2026-11.md       ← 可读版榜单",
		"└── README.md                ← 区块导航",
		"```",
		"",
		"已核验：`index.html` 19.9 KB、零外部依赖。",
	].join("\n");

	const refs = extractMessageFileRefs(content);
	assert.deepEqual(
		refs.map((r) => ({ name: r.name, path: r.path, isHtml: r.isHtml })),
		[
			{ name: "index.html", path: "/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/index.html", isHtml: true },
			{ name: "ranking-data.json", path: "/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/ranking-data.json", isHtml: false },
			{ name: "ranking-2026-11.md", path: "/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/ranking-2026-11.md", isHtml: false },
			{ name: "README.md", path: "/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/README.md", isHtml: false },
		],
	);

	// Bare filename in prose resolves to the tree's full path
	assert.equal(
		resolveMessageLocalPath("index.html", refs),
		"/Users/pet/.puddingteams/workspaces/unscoped/auto-sales-2026-11/index.html",
	);
});

test("extracts relative tree and markdown/inline paths while ignoring web URLs", () => {
	const content = [
		"```",
		"auto-sales-2026-11/",
		"├── sub/",
		"│   └── chart.html # preview",
		"└── summary.md",
		"```",
		"参考 [在线文档](https://example.com/guide.html) 和 `reports/out.json`。",
	].join("\n");

	const refs = extractMessageFileRefs(content);
	assert.deepEqual(refs.map((r) => r.path), [
		"auto-sales-2026-11/sub/chart.html",
		"auto-sales-2026-11/summary.md",
		"reports/out.json",
	]);
	assert.equal(isHtmlFilePath("auto-sales-2026-11/sub/chart.html"), true);
	assert.equal(isHtmlFilePath("reports/out.json"), false);
});
