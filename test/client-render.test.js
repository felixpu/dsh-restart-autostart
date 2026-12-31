/**
 * 客户端渲染冒烟测试 —— 只验「组件能跑出树、文案不缺、回调不炸」这三件事。
 *
 * 为什么要它：客户端 bundle 是 `window.__ModuleLoader__.load(...)` 包起来的工厂函数，
 * 在 Node 里既不能 import 也不能跑 JSX；以前那类 bug（`setOpen` 写成未定义变量、
 * 文案键删了但没删引用）在**只有真机点击**时才会暴露 —— 而真机验证要开浏览器、
 * 输 token、点进设置，重得没人愿意每次跑。这里用一套极简 React 桩把组件**真正执行**一遍，
 * 把「点了没反应 / 控制台报错」压到一次 `node test/client-render.test.js`。
 *
 * 不验什么：样式、布局、真实 hook 语义（桩里 useEffect 不跑、setState 不重渲染）。
 * 它只能证明「没有运行时异常、没有裸文案键」，这恰好是历史故障的全部成因。
 *
 * 跑法： node test/client-render.test.js
 */
import fs from "node:fs";
import path from "node:path";

/** 用极简桩把客户端 bundle 装载起来，返回它的导出与「最后一次注册的组件」。 */
function loadBundle() {
	const source = fs.readFileSync(path.join(import.meta.dirname, "..", "client", "client.js"), "utf8");
	let loaded = null;

	/**
	 * 桩的控制器。
	 *
	 * - `state`：注入 useUpgrade 的状态对象（第一个对象型 useState）。
	 * - `overrides`：按 **hook 调用序号** 覆盖某个 useState 的当前值（用来模拟
	 *   `busyUi === true`）。
	 * - `setCalls`：记录组件里每次 setXxx 的调用，用来验证「某个状态被主动清了」——
	 *   这类行为在渲染结果上看不出来（桩不会真的重渲染），只能看调用。
	 * - `refs`：按 hook 序号复用 ref 对象，跨多次渲染保持，模拟同一组件实例。
	 * - `headStyles` / `injected`：head 里的 style 标签与注入记录。
	 */
	const noop = () => {};
	const control = {
		state: null, overrides: {}, setCalls: [], refs: [],
		// 模拟 document.head 里的 style 标签：tagId → textContent。
		// 「隐藏平台版本行」要靠它读到官方 CSS Modules 的真实类名，故必须可注入。
		headStyles: new Map(),
		// 记录所有被插进 head 的 style，供断言「注入了什么」。
		injected: [],
	};

	const fakeHead = {
		appendChild: (tag) => {
			const id = tag !== null && tag.dataset ? tag.dataset.pluginCss : undefined;
			if (typeof id !== "string") return;
			const text = String(tag.textContent ?? "");
			control.headStyles.set(id, text);
			control.injected.push({ id, text });
		},
	};
	const fakeDocument = {
		// 只支持本插件用到的那一种选择器：style[data-plugin-css="<tagId>"]
		querySelector: (selector) => {
			const hit = /^style\[data-plugin-css="(.+)"\]$/.exec(String(selector));
			if (hit === null || !control.headStyles.has(hit[1])) return null;
			return { textContent: control.headStyles.get(hit[1]) };
		},
		createElement: () => ({ setAttribute: noop, appendChild: noop, textContent: "", dataset: {} }),
		head: fakeHead,
	};
	const fakeWindow = { __ModuleLoader__: { load: (options) => { loaded = options; } } };

	// 客户端 bundle 是普通脚本（非 ESM），直接用 Function 求值即可，无需打包器。
	new Function("window", "document", source)(fakeWindow, fakeDocument);
	if (loaded === null || typeof loaded.factory !== "function") {
		throw new Error("bundle 没有调用 window.__ModuleLoader__.load");
	}

	/**
	 * hook 调用序号。每次 render 前归零 —— `overrides` 里的序号据此稳定指向同一个 hook。
	 */
	let hookIndex = 0;

	const react = {
		createElement: (type, props, ...children) => ({
			type,
			props: props || {},
			children: children.length === 0 ? [] : (children.length === 1 ? children[0] : children),
		}),
		useState: (initial) => {
			const index = hookIndex++;
			const record = (value) => control.setCalls.push({ index, value });
			// useUpgrade 的状态对象是唯一「对象型初值」—— 其余都是 boolean/number/string/null。
			if (initial !== null && typeof initial === "object" && initial.loading === true) {
				return [control.state !== null ? control.state : initial, record];
			}
			const value = Object.prototype.hasOwnProperty.call(control.overrides, index)
				? control.overrides[index]
				: initial;
			return [value, record];
		},
		useEffect: (fn) => { fn(); },
		useCallback: (fn) => fn,
		useRef: (value) => {
			const index = hookIndex++;
			if (control.refs[index] === undefined) control.refs[index] = { current: value };
			return control.refs[index];
		},
		useMemo: (fn) => fn(),
	};

	const module = loaded.factory((name) => {
		if (name === "react") return react;
		// 平台基础件取不到时应优雅退化（插件里已 try/catch），这里故意抛以覆盖该分支。
		throw new Error(`unexpected require: ${name}`);
	});

	/** 渲染一次：重置 hook 序号，让 overrides 的序号每次都指向同一个 hook。 */
	const render = (component, t) => {
		hookIndex = 0;
		return component({ t });
	};

	return { module, control, render };
}

/** 收集树里所有字符串节点。 */
function texts(node, out = []) {
	if (node === null || node === undefined || node === false) return out;
	if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
	if (Array.isArray(node)) { for (const child of node) texts(child, out); return out; }
	if (typeof node === "object") texts(node.children, out);
	return out;
}

/** 找到第一个文本匹配的按钮。 */
function findButton(node, label) {
	if (node === null || typeof node !== "object") return null;
	if (Array.isArray(node)) {
		for (const child of node) {
			const hit = findButton(child, label);
			if (hit !== null) return hit;
		}
		return null;
	}
	if (node.type === "button" && texts(node.children).join("") === label) return node;
	return findButton(node.children, label);
}

/** 把 createElement 的 children（可能是单对象、数组或 undefined）统一成数组。 */
function childList(node) {
	if (node === null || node === undefined) return [];
	const children = node.children;
	if (children === undefined || children === null || children === false) return [];
	return Array.isArray(children) ? children.filter((c) => c !== null && c !== undefined) : [children];
}

/** 找到第一个指定 type 的元素。 */
function findByType(node, type) {
	if (node === null || typeof node !== "object") return null;
	if (Array.isArray(node)) {
		for (const child of node) {
			const hit = findByType(child, type);
			if (hit !== null) return hit;
		}
		return null;
	}
	if (node.type === type) return node;
	return findByType(node.children, type);
}

/** 找到第一个指定 type 的 input（password / checkbox 等）。 */
function findInputByType(node, type) {
	if (node === null || typeof node !== "object") return null;
	if (Array.isArray(node)) {
		for (const child of node) {
			const hit = findInputByType(child, type);
			if (hit !== null) return hit;
		}
		return null;
	}
	if (node.type === "input" && (node.props.type || "text") === type) return node;
	return findInputByType(node.children, type);
}

/** 树里是否有某个 class 名（进度条等只靠 className 区分）。 */
function hasClass(node, className) {
	if (node === null || typeof node !== "object") return false;
	if (Array.isArray(node)) return node.some((child) => hasClass(child, className));
	if (typeof node.props?.className === "string" && node.props.className.split(/\s+/).includes(className)) return true;
	return hasClass(node.children, className);
}

/** 让挂起的 promise 落地（桩里的 useEffect 是同步执行的，异步回调要等一轮宏任务）。 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

/** 从 ctx 桩里取出指定的插槽组件。 */
function grabComponent(exports, slotName, idSuffix) {
	const registered = new Map();
	const ctx = {
		effect: (fn) => fn(),
		locale: { register: () => {}, bind: () => dictT },
		slots: {
			inject: (_name, fn) => fn(),
			register: (config, component) => { registered.set(config.id, { config, component }); return config; },
		},
	};
	exports.apply(ctx);
	const key = [...registered.keys()].find((id) => id.endsWith(idSuffix));
	if (key === undefined) throw new Error(`没有注册插槽 ${slotName} / ${idSuffix}`);
	return registered.get(key);
}

/** 从已注册的字典里取文案：查不到就原样返回键名（裸键会在断言里被抓出来）。 */
let dictT = (key) => key;
let dictZh = {};
let dictEn = {};

function installDictT(exports, control) {
	// apply() 里会 ctx.locale.register(NS, { zh, en })；借它把 zh 字典捞出来。
	const ctx = {
		effect: (fn) => fn(),
		locale: {
			register: (_ns, dicts) => { dictZh = dicts.zh || {}; dictEn = dicts.en || {}; },
			bind: () => (key) => dictZh[key] !== undefined ? dictZh[key] : key,
		},
		slots: { inject: () => {}, register: () => ({}) },
	};
	exports.apply(ctx);
	dictT = ctx.locale.bind();
}

let pass = 0;
let fail = 0;

function check(name, condition, detail) {
	if (condition) { console.log(`PASS  ${name}`); pass += 1; return; }
	console.log(`FAIL  ${name}${detail ? `\n      ${detail}` : ""}`);
	fail += 1;
}

const baseState = {
	loading: false,
	current: "0.2.1-rc.3",
	latest: "0.2.1-rc.4",
	hasUpdate: true,
	phase: "idle",
	error: "",
	busy: false,
	last: null,
	pending: null,
	safeMode: null,
};

const safeState = {
	...baseState,
	hasUpdate: false,
	safeMode: {
		at: "2026-10-27T04:30:00.000Z",
		from: "0.2.1-rc.2",
		to: "0.2.1-rc.3",
		removed: ["dsh-better-sidebar", "@tr1v3r/dsh-ltm"],
		originalBundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-better-sidebar"],
		suspects: ["dsh-better-sidebar"],
		diagnostic: "simulated",
	},
};

// ── ① 普通状态：能出树、版本号在、无裸文案键 ───────────────────────────────
{
	const { module, control } = loadBundle();
	installDictT(module, control);
	control.state = baseState;
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	let tree = null;
	try {
		tree = entry.component({ t: dictT });
		check("render   普通状态能渲染出元素树", tree !== null && typeof tree === "object");
	} catch (error) {
		check("render   普通状态能渲染出元素树", false, `抛出：${error && error.message}`);
	}
	const flat = texts(tree).join("|");
	// 版本号**并进状态那一行**：单独占一行时，它和平台上方的「当前版本：x.y.z」
	// 紧挨着写同样的数字，看着像渲染错了（用户就是在截图里指的这一处）；
	// 完全去掉又不行 —— 回滚、对比新版都要拿它对。所以「当前版本 x · 说明」合成一行。
	check("no-dup   当前版本只印一次（不再另起一行重复）",
		flat.split("0.2.1-rc.3").length - 1 === 1, flat);
	check("status   版本号与状态说明在同一行",
		flat.includes("当前版本 0.2.1-rc.3 · 有新版本 0.2.1-rc.4，可一键升级。"), flat);
	const rawKeys = texts(tree).filter((text) => /^upgrade[A-Z]/.test(text));
	check("keys     没有裸文案键（字典不缺键）", rawKeys.length === 0, rawKeys.join("、"));

	// 用户的原话是「上面的当前版本就放到已是最新版本这个说明这里」——
	// 没有新版时，版本号必须和「已是最新版本」合并成一句，而不是两行。
	control.state = { ...baseState, latest: "0.2.1-rc.3", hasUpdate: false };
	const upToDate = texts(entry.component({ t: dictT })).join("|");
	check("status   「已是最新版本」那行带着当前版本",
		upToDate.includes("当前版本 0.2.1-rc.3 · 已是最新版本。"), upToDate);
}

// ── ② 安全模式：告警块、被摘插件、恢复按钮 ──────────────────────────────────
{
	const { module, control } = loadBundle();
	installDictT(module, control);
	control.state = safeState;
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	let tree = null;
	try {
		tree = entry.component({ t: dictT });
		check("safe     安全模式状态能渲染出元素树", tree !== null && typeof tree === "object");
	} catch (error) {
		check("safe     安全模式状态能渲染出元素树", false, `抛出：${error && error.message}`);
	}
	const flat = texts(tree).join("|");
	check("safe     显示了安全模式标题", flat.includes("已进入安全模式"), flat.slice(0, 200));
	check("safe     列出了被摘掉的插件", flat.includes("dsh-better-sidebar") && flat.includes("@tr1v3r/dsh-ltm"));
	check("safe     标出了疑似肇事插件", flat.includes("疑似涉事插件"));
	check("safe     给了恢复入口", findButton(tree, "恢复插件") !== null);
	const rawKeys = texts(tree).filter((text) => /^upgrade[A-Z]/.test(text));
	check("safe     没有裸文案键", rawKeys.length === 0, rawKeys.join("、"));

	// 这一条针对历史 bug：按钮 onClick 里引用了作用域外的变量，点下去抛 ReferenceError，
	// React 随即中断更新 —— 用户看到的就是「点了没反应」。
	const button = findButton(tree, "恢复插件");
	let clickError = null;
	try { button.props.onClick(); } catch (error) { clickError = error; }
	check("click    点「恢复插件」不抛异常", clickError === null, clickError && clickError.message);

	// 点了之后应出现确认弹窗（setConfirming("restore") 被桩吞掉，故只验不抛）。
	check("click    按钮是可用状态", button.props.disabled !== true);
}

// ── ③ 升级中：不能出现「可点的升级按钮」，进度条要在 ───────────────────────
{
	const { module, control } = loadBundle();
	installDictT(module, control);
	control.state = { ...baseState, phase: "install", busy: true, startedAt: Date.now() - 12000 };
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	const tree = entry.component({ t: dictT });
	const flat = texts(tree).join("|");
	check("busy    升级中显示了阶段文案", flat.includes("正在安装新版本"));
	check("busy    阶段文案只出现一次（不再重复印）",
		flat.split("正在安装新版本").length - 1 === 1, flat);
	check("busy    带上了服务端起算的已等待秒数", /已等待 \d+s/.test(flat), flat);
	const button = findButton(tree, "升级中…");
	check("busy    升级中按钮禁用并改文案", button !== null && button.props.disabled === true);
}

// ── ④ 回滚可以选版本：入口、弹窗、本地 / 已发布两个分组 ──────────────────────
//
// 旧实现把目标版本写死在按钮文案里（「回滚到 0.2.1-rc.2」）—— 只能退最近一档，
// 想再退一档就没有路。现在点「回滚…」打开版本选择：本地备份里的任意一版（免下载）
// 加上联网查到的已发布版本。同时「上次升级成功：x → y」那条播报已按用户要求删掉。
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	const entry = grabComponent(module, "settings.general.item", "/upgrade");

	const rollbacks = [
		{ version: "0.2.1-rc.2", source: "backup", backupDir: "/tmp/backups/rc2" },
		{ version: "0.2.1-rc.1", source: "record", backupDir: null },
	];
	const last = {
		phase: "done", from: "0.2.1-rc.2", to: "0.2.1-rc.3",
		at: new Date(Date.now() - 3600 * 1000).toISOString(),
	};
	control.state = { ...baseState, latest: "0.2.1-rc.3", hasUpdate: false, rollbacks, last };

	let tree = render(entry.component, dictT);
	check("rollback 有可回滚版本时给出「回滚…」入口", findButton(tree, "回滚…") !== null);
	check("rollback 入口不再把目标版本写死在文案里",
		findButton(tree, "回滚到 0.2.1-rc.2") === null);

	// 这一条对应用户「这个提示我认为没有必要」那一句：无论 last 多新，都不该再播报。
	check("rollback 「上次升级成功」播报已移除",
		!texts(tree).join("|").includes("上次升级"), texts(tree).join("|"));

	// 点开 → 默认选中最近的一版（rollbacks[0]，已按版本号倒序）
	const mark = control.setCalls.length;
	let clickError = null;
	try { findButton(tree, "回滚…").props.onClick(); } catch (error) { clickError = error; }
	check("rollback 点「回滚…」不抛异常", clickError === null, clickError && clickError.message);
	const opened = control.setCalls.slice(mark);
	check("rollback 打开时默认选中最近的一版",
		opened.some((call) => call.value === "0.2.1-rc.2"), JSON.stringify(opened));

	// 桩不会重渲染，所以把三个状态按 hook 序号覆盖回去，再渲染一次得到弹窗本体。
	// 序号从 setCalls 里反查，不写死 —— 写死会随组件里 hook 增减而悄悄失效。
	const idxOf = (predicate) => opened.find(predicate)?.index;
	const pickingHook = idxOf((call) => call.value === true);
	const pickHook = idxOf((call) => call.value === "0.2.1-rc.2");
	const publishedHook = idxOf((call) => call.value === null);
	check("rollback 三个状态钩子都定位到了",
		[pickingHook, pickHook, publishedHook].every((i) => typeof i === "number"),
		JSON.stringify(opened));

	// 弹窗第一态：只有本地备份，published 仍是 null（还没联网查过）。
	control.overrides[pickingHook] = true;
	control.overrides[pickHook] = "0.2.1-rc.2";
	const panel = render(entry.component, dictT);
	const select = findByType(panel, "select");
	check("rollback 弹窗里有版本下拉", select !== null);
	const localOnly = select === null ? [] : childList(select).filter((child) => child.type === "optgroup");
	check("rollback 默认只给出「本地备份」分组（联网那份按需再查）",
		localOnly.length === 1 && localOnly[0].props.label === "本地备份（免下载，秒级）",
		localOnly.map((group) => group.props.label).join("、"));
	if (select !== null) {
		check("rollback 下拉默认值就是刚才选中的版本", select.props.value === "0.2.1-rc.2",
			String(select.props.value));
	}
	const go = findButton(panel, "回滚到此版本");
	check("rollback 选中版本后「回滚到此版本」可用", go !== null && go.props.disabled !== true);

	// 「查看更多已发布版本」要真的打到 /upgrade/versions（那是联网路由，默认不查）
	const realFetch = globalThis.fetch;
	const hits = [];
	globalThis.fetch = async (url) => {
		hits.push(String(url));
		return { ok: true, json: async () => ({ ok: true, versions: [{ version: "0.2.1-alpha.4" }] }) };
	};
	try {
		const load = findButton(panel, "查看更多已发布版本");
		check("rollback 弹窗里有「联网查更多版本」入口", load !== null);
		const tick = control.setCalls.length;
		if (load !== null) load.props.onClick();
		await flush();
		check("rollback 查版本打的是 /upgrade/versions",
			hits.some((url) => url.endsWith("/upgrade/versions")), hits.join(","));
		check("rollback 查回来的版本进了下拉",
			control.setCalls.slice(tick).some((call) => Array.isArray(call.value)
				&& call.value.some((item) => item.version === "0.2.1-alpha.4")),
			JSON.stringify(control.setCalls.slice(tick)));
	} finally {
		globalThis.fetch = realFetch;
	}

	// 弹窗第二态：已发布清单到位。本地已有 / 当前运行中的版本必须被滤掉，否则
	// 同一个版本号会在下拉里出现两次（分属两个分组），选哪个都说不清。
	control.overrides[publishedHook] = [
		{ version: "0.2.1-rc.3", current: true },
		{ version: "0.2.1-rc.2" },
		{ version: "0.2.1-alpha.5", publishedAt: "2026-10-01T08:00:00Z" },
	];
	const loaded = findByType(render(entry.component, dictT), "select");
	const groups = loaded === null ? [] : childList(loaded).filter((child) => child.type === "optgroup");
	const labels = groups.map((group) => group.props.label);
	check("rollback 两个分组都在", labels.includes("本地备份（免下载，秒级）")
		&& labels.includes("已发布版本（需联网下载）"), labels.join("、"));
	const values = groups.flatMap((group) => childList(group)).map((option) => option.props.value);
	check("rollback 本地已有和当前版本不会重复列出",
		values.filter((value) => value === "0.2.1-rc.2").length === 1 && !values.includes("0.2.1-rc.3"),
		values.join(","));
	check("rollback 能选到本地已没有的旧版本", values.includes("0.2.1-alpha.5"), values.join(","));
	check("rollback 查到清单后「联网查更多」入口收起",
		findButton(loaded, "查看更多已发布版本") === null);
	check("rollback 弹窗关闭后不留遮罩",
		findByType(tree, "select") === null && texts(tree).join("|").includes("已是最新版本"));
}

// ── ④b 旧式纯代码备份（full:false）要标注「需联网重装」 ──────────────────────
//
// 新流程的备份含完整 node_modules（full:true），回滚可离线直接换回；
// 旧式备份只有代码，必须联网重装依赖；旧服务端没有 full 字段时按新式处理，不加提示。
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	const rollbacks = [
		{ version: "0.3.0-rc.3", source: "backup", full: false },
		{ version: "0.3.0-rc.2", source: "backup", full: true },
		{ version: "0.3.0-rc.1", source: "backup" },
		{ version: "0.2.1", source: "record", backupDir: null },
	];
	control.state = { ...baseState, latest: "0.3.0-rc.3", hasUpdate: false, rollbacks, last: null };

	const tree = render(entry.component, dictT);
	const mark = control.setCalls.length;
	findButton(tree, "回滚…").props.onClick();
	const opened = control.setCalls.slice(mark);
	const pickingHook = opened.find((call) => call.value === true)?.index;
	const pickHook = opened.find((call) => call.value === "0.3.0-rc.3")?.index;
	check("rollback-full 两个钩子都定位到了",
		typeof pickingHook === "number" && typeof pickHook === "number", JSON.stringify(opened));
	control.overrides[pickingHook] = true;
	control.overrides[pickHook] = "0.3.0-rc.3";

	const panel = render(entry.component, dictT);
	const select = findByType(panel, "select");
	const localGroup = select === null
		? null
		: childList(select).find((child) => child.type === "optgroup" && child.props.label === "本地备份（免下载，秒级）");
	const optionTexts = new Map();
	if (localGroup !== null && localGroup !== undefined) {
		for (const option of childList(localGroup)) {
			if (option.type === "option") optionTexts.set(option.props.value, texts(option.children).join(""));
		}
	}
	check("rollback-full full:false 显示「需联网重装」后缀",
		(optionTexts.get("0.3.0-rc.3") || "").includes("需联网重装"),
		JSON.stringify([...optionTexts.entries()]));
	check("rollback-full full:true 不显示「需联网重装」后缀",
		optionTexts.get("0.3.0-rc.2") === "0.3.0-rc.2",
		JSON.stringify([...optionTexts.entries()]));
	check("rollback-full 缺少 full 字段（旧服务端）不显示「需联网重装」后缀",
		optionTexts.get("0.3.0-rc.1") === "0.3.0-rc.1",
		JSON.stringify([...optionTexts.entries()]));
}

// ── ③b 服务端回滚中（rolling-back）是忙碌阶段，不是终态 ──────────────────────
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	control.state = { ...baseState, phase: "rolling-back", busy: true, startedAt: Date.now() - 12000 };
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	const tree = render(entry.component, dictT);
	const flat = texts(tree).join("|");
	check("rolling-back 显示了「正在回滚…」阶段文案", flat.includes("正在回滚…"), flat);
	check("rolling-back 阶段文案只出现一次", flat.split("正在回滚…").length - 1 === 1, flat);
	check("rolling-back 带上了服务端起算的已等待秒数", /已等待 \d+s/.test(flat), flat);
	const button = findButton(tree, "升级中…");
	check("rolling-back 回滚中按钮禁用并改文案",
		button !== null && button.props.disabled === true, JSON.stringify(button));
	// 顶部通栏进度线（shell.overlay 顶层）替代旧的行内扫光条。
	const topEntry = grabComponent(module, "shell.overlay", "/top-status");
	const topTree = topEntry.component({ t: dictT });
	check("rolling-back 顶部进度线已显示且带阶段文案",
		hasClass(topTree, "rstb-topProgress") && hasClass(topTree, "rstb-topBar")
		&& texts(topTree).join("|").includes("正在回滚…"), texts(topTree).join("|"));
	const rawKeys = texts(tree).filter((text) => /^upgrade[A-Z]/.test(text));
	check("rolling-back 没有裸文案键", rawKeys.length === 0, rawKeys.join("、"));

	// 英文文案同步存在。
	const enT = (key) => dictEn[key] !== undefined ? dictEn[key] : key;
	control.state = { ...baseState, phase: "rolling-back", busy: true, startedAt: Date.now() - 3000 };
	const enFlat = texts(render(entry.component, enT)).join("|");
	check("rolling-back 英文文案为 Rolling back…", enFlat.includes("Rolling back…"), enFlat);

	// 即使服务端状态里 busy 漏传为 false，rolling-back 也必须按忙碌渲染。
	control.state = { ...baseState, phase: "rolling-back", busy: false };
	const treeBusyMissing = render(entry.component, dictT);
	const flatBusyMissing = texts(treeBusyMissing).join("|");
	const buttonBusyMissing = findButton(treeBusyMissing, "升级中…");
	const topBusyMissing = topEntry.component({ t: dictT });
	check("rolling-back busy 缺失仍按忙碌禁用按钮并显示回滚进度",
		flatBusyMissing.includes("正在回滚…")
		&& buttonBusyMissing !== null && buttonBusyMissing.props.disabled === true
		&& hasClass(topBusyMissing, "rstb-topProgress"),
		flatBusyMissing);
}

// ── ③c merge 收敛：服务端处于 rolling-back 时不能清掉本地忙碌状态 ────────────
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	const entry = grabComponent(module, "settings.general.item", "/upgrade");
	const STATE_HOOK = 0;
	const BUSY_UI_HOOK = 3;
	const realFetch = globalThis.fetch;
	let scripted = null;
	globalThis.fetch = async () => ({ ok: true, json: async () => scripted });
	try {
		control.state = { ...baseState, phase: "idle", busy: false };
		control.overrides[BUSY_UI_HOOK] = true;
		scripted = {
			ok: true, current: "0.2.1-rc.3", latest: "0.2.1-rc.4", hasUpdate: true,
			phase: "rolling-back", busy: false, startedAt: Date.now(),
			last: null, pending: null, safeMode: null,
		};
		render(entry.component, dictT);
		await flush();
		const cleared = control.setCalls.some((call) => call.index === BUSY_UI_HOOK && call.value === false);
		check("converge 回滚中不会误清本地的「升级中」", !cleared, JSON.stringify(control.setCalls));
		const merged = control.setCalls
			.filter((call) => call.index === STATE_HOOK)
			.map((call) => call.value)
			.find((value) => value && value.phase === "rolling-back");
		check("converge rolling-back 即使 busy=false 也按忙碌合并",
			merged !== undefined && merged.busy === true, JSON.stringify(merged));
	} finally {
		globalThis.fetch = realFetch;
	}
}

// ── ⑦ 重启被服务端 409 拦住：优先展示响应 JSON 的 error 文案 ──────────────────
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	const entry = grabComponent(module, "settings.action", "/restart");
	// useRestart 的 hook 序号：0 confirming, 1 restarting, 2 error, 3 phase, 4 elapsed。
	const CONFIRMING_HOOK = 0;
	const ERROR_HOOK = 2;
	const busyError = "升级或回滚进行中，请等待完成后再重启";
	const realFetch = globalThis.fetch;
	let scripted = null;
	const hits = [];
	globalThis.fetch = async (url, init) => {
		hits.push({ url: String(url), init });
		return scripted;
	};
	try {
		control.overrides[CONFIRMING_HOOK] = true;
		scripted = { ok: false, status: 409, json: async () => ({ ok: false, error: busyError }) };
		let tree = render(entry.component, dictT);
		const confirm = findButton(tree, "确认重启");
		check("restart-409 确认弹窗里有「确认重启」按钮", confirm !== null);
		let mark = control.setCalls.length;
		confirm.props.onClick();
		await flush();
		check("restart-409 打的是 POST /restart",
			hits.some((hit) => hit.url.endsWith("/dsh-restart-autostart/restart") && hit.init && hit.init.method === "POST"),
			JSON.stringify(hits));
		const errors = control.setCalls.slice(mark).filter((call) => call.index === ERROR_HOOK).map((call) => call.value);
		check("restart-409 展示了服务端 error 文案", errors.includes(busyError), JSON.stringify(errors));
		check("restart-409 不再以「HTTP 409」兜底文案覆盖",
			!errors.some((value) => typeof value === "string" && value.includes("HTTP 409")), JSON.stringify(errors));
		// 错误改由顶层错误条呈现；旧浮层已移除（不依赖设置面板组件存活）。
		const topRestart = grabComponent(module, "shell.overlay", "/top-status");
		const topFlat = texts(topRestart.component({ t: dictT })).join("|");
		check("restart-409 顶部错误条里显示这句 error", topFlat.includes(busyError), topFlat);
		const dismiss = findButton(topRestart.component({ t: dictT }), "×");
		check("restart-409 顶部错误条可手动关闭", dismiss !== null);

		// 响应没有 error 字段时保留原来的「重启请求失败：HTTP <status>」。
		control.overrides[CONFIRMING_HOOK] = true;
		scripted = { ok: false, status: 500, json: async () => ({ ok: false }) };
		mark = control.setCalls.length;
		findButton(render(entry.component, dictT), "确认重启").props.onClick();
		await flush();
		const fallbackErrors = control.setCalls.slice(mark).filter((call) => call.index === ERROR_HOOK).map((call) => call.value);
		check("restart-409 无 error 字段时退回「重启请求失败：HTTP 500」",
			fallbackErrors.includes("重启请求失败：HTTP 500"), JSON.stringify(fallbackErrors));
	} finally {
		globalThis.fetch = realFetch;
	}
}

// ── ⑤ 状态收敛：宿主换版本后，「升级中」必须自己让位 ────────────────────────
//
// 这是用户截图里那个「服务早就装完、面板还写着升级中…」的直接回归测试。
// 关键点：升级成功后是**全新宿主进程**，它的状态机从 idle 开始，phase 永远不会
// 变成 done —— 所以判据只能是「宿主版本变了」。桩不重渲染，故直接看 setBusyUi 的调用。
{
	const { module, control, render } = loadBundle();
	installDictT(module, control);
	const entry = grabComponent(module, "settings.general.item", "/upgrade");

	// busyUi 是 useUpgrade 里第 4 个 useState（state / checking / failure / busyUi）。
	const BUSY_UI_HOOK = 3;

	const realFetch = globalThis.fetch;
	let scripted = null;
	globalThis.fetch = async () => ({ ok: true, json: async () => scripted });

	try {
		// ① 宿主还是 rc.2，安装进行中
		scripted = {
			ok: true, current: "0.2.1-rc.2", latest: "0.2.1-rc.3", hasUpdate: true,
			phase: "install", busy: true, startedAt: Date.now(), last: null, pending: null, safeMode: null,
		};
		control.state = {
			...baseState, current: "0.2.1-rc.2", latest: "0.2.1-rc.3", hasUpdate: true,
			phase: "install", busy: true, startedAt: Date.now(),
		};
		control.overrides[BUSY_UI_HOOK] = true; // 本页点过升级
		render(entry.component, dictT);
		await flush();
		const before = control.setCalls.filter((call) => call.index === BUSY_UI_HOOK).length;
		const clearedEarly = control.setCalls.some((c) => c.index === BUSY_UI_HOOK && c.value === false);
		check("converge 同一版本安装中不会误清「升级中」", !clearedEarly, JSON.stringify(control.setCalls));

		// ② 新宿主起来了：rc.3、idle、不忙 —— 版本变了，本地的「升级中」必须作废
		scripted = {
			ok: true, current: "0.2.1-rc.3", latest: "0.2.1-rc.3", hasUpdate: false,
			phase: "idle", busy: false, startedAt: null,
			last: { phase: "done", from: "0.2.1-rc.2", to: "0.2.1-rc.3", at: new Date().toISOString() },
			pending: null, safeMode: null,
		};
		control.state = {
			...baseState, current: "0.2.1-rc.3", latest: "0.2.1-rc.3", hasUpdate: false,
			phase: "idle", busy: false,
		};
		render(entry.component, dictT);
		await flush();
		const cleared = control.setCalls
			.slice(before)
			.some((call) => call.index === BUSY_UI_HOOK && call.value === false);
		check("converge 宿主版本变了就清掉本地的「升级中」", cleared, JSON.stringify(control.setCalls.slice(before)));
	} finally {
		globalThis.fetch = realFetch;
	}
}

// ── ⑥ 让平台的「当前版本」行让位（它和本插件的状态行写着同一个数字）──────────
//
// 平台那行由内置插件 `@deepseek-ai/dsh-client-ui-settings-general` 的 `CurrentVersionRow`
// 渲染，类名是 CSS Modules 的 `<hash>_row`（本轮在真机上看到的是 `yIbyla_row`，但哈希
// 随官方构建而变）。写死哈希等于埋一个「某次 dsh 升级后它又冒出来」的静默失效，
// 所以实现是「读官方自己注入的那张 style 表 → 解析出真实类名 → 补一条 display:none」。
{
	const OFFICIAL = "@deepseek-ai/dsh-client-ui-settings-general/CurrentVersionRow.module.css";

	// ① 正常情形：官方表已在 head 里。故意用一个「不是 yIbyla」的哈希，证明没写死。
	const { module, control } = loadBundle();
	control.headStyles.set(OFFICIAL,
		".q7Zk3p_row{color:var(--dsw-alias-label-primary);padding:16px 0;font-size:14px}");
	installDictT(module, control);
	const hides = () => control.injected.filter((item) => item.id.endsWith("/hide-official-version.css"));
	check("hide     注入了隐藏规则", hides().length === 1,
		JSON.stringify(control.injected.map((item) => item.id)));
	check("hide     用的是官方真实类名（哈希没被写死）",
		hides()[0]?.text === ".q7Zk3p_row{display:none}", hides()[0]?.text);
	check("hide     本插件自己的样式表不受影响",
		control.injected.some((item) => item.id.endsWith("/row.css")));

	// 重复挂载（HMR、来回切设置分页）不能叠加出第二张表
	installDictT(module, control);
	check("hide     重复挂载不会叠加注入", hides().length === 1, String(hides().length));

	// ② 官方改了命名（解析不出 `_row` 结尾的类）：什么都不做 ——
	//    同一个包里还有 DeveloperToolsRow 等 `_row` 类，宁可留着那一行也不能误伤。
	const other = loadBundle();
	other.control.headStyles.set(OFFICIAL, ".v9x_developerRow{display:flex;gap:24px}");
	installDictT(other.module, other.control);
	check("hide     解析不出类名时保持克制",
		other.control.injected.every((item) => !item.id.endsWith("/hide-official-version.css")),
		JSON.stringify(other.control.injected.map((item) => item.id)));

	// ③ 官方 bundle 比本插件晚执行：不抛异常，也不留半截状态
	const late = loadBundle();
	installDictT(late.module, late.control);
	check("hide     官方表还没出现时不抛异常，也不注入",
		late.control.injected.every((item) => !item.id.endsWith("/hide-official-version.css")));
}

// ── ⑦ 主题配色回归（升级/确认按钮 + 次按钮 + 告警 + 下拉）──────────────
//
// 真实故障：升级行按钮写死 color:#fff，且填充取 button-primary-fill —— 该 token 在
// 浅色解析为近黑、深色解析为近白，于是深色主题白底白字（整颗按钮变空白），浅色主题
// 则是一颗近黑按钮。修复后填充用明暗都为品牌蓝的 button-info-fill 调 color-mix，
// 前景用 label-primary-foreground（浅色白 / 深色黑），两个主题都有对比度。
{
	const { module, control } = loadBundle();
	installDictT(module, control);
	const rowCss = control.injected.find((item) => item.id.endsWith("/row.css"))?.text ?? "";
	check("theme   注入了升级行样式表", rowCss.includes(".rstb-btn{"));
	check("theme   主按钮用蓝色 button-info-fill（浅色不再发黑）",
		rowCss.includes("var(--dsw-alias-button-info-fill,#4f6ef7)"), rowCss.slice(0, 200));
	check("theme   主按钮用 color-mix 调色，不依赖单主题填充",
		rowCss.includes("color-mix(in srgb,var(--dsw-alias-button-info-fill") &&
		rowCss.includes("var(--dsw-alias-label-primary,#000)"));
	check("theme   主按钮前景走 label-primary-foreground，不再写死 #fff",
		rowCss.includes("color:var(--dsw-alias-label-primary-foreground,#fff)") &&
		!rowCss.includes("color:#fff}"),
		rowCss.match(/\.rstb-btn\{[^}]*\}/)?.[0]);
	check("theme   次按钮用主文字色与 border-l3 描边",
		rowCss.includes(".rstb-btnGhost{background:transparent;color:var(--dsw-alias-label-primary,inherit)") &&
		rowCss.includes("var(--dsw-alias-border-l3"));
	check("theme   不再引用不存在的 state-warning token",
		!rowCss.includes("--dsw-alias-state-warning-"));
	check("theme   安全模式告警用 state-warn-primary/tertiary",
		rowCss.includes("var(--dsw-alias-state-warn-primary,#bf8700)") &&
		rowCss.includes("var(--dsw-alias-state-warn-tertiary,#fef5e7)"));
	check("theme   下拉框用 bg-layer-3 + border-l4，深色下与弹窗背景有层次",
		rowCss.includes("background:var(--dsw-alias-bg-layer-3,#fff)") &&
		rowCss.includes("border:.5px solid var(--dsw-alias-border-l4"));
	check("theme   顶部进度线用主题色渐变（不再引用已删除的 .rstb-bar）",
		rowCss.includes(".rstb-topBar{") && rowCss.includes("var(--dsw-alias-button-info-fill,#4f6ef7)")
		&& !rowCss.includes(".rstb-bar{"));
	check("theme   顶部进度层 fixed + 高 z-index 且不拦截点击",
		rowCss.includes(".rstb-topLayer{position:fixed;top:0;left:0;right:0;z-index:2147483000;pointer-events:none}"));
}

// ── ⑧ 微信通知卡片（「设置 → 远程连接」扩展槽）──────────────────────────────
//
// 组件对接宿主契约：GET /wechat/status、POST /wechat/config、POST /wechat/test。
// 这里用 mock fetch 验证挂载读取、保存/清除/测试的请求体与界面反馈，不联网。
{
	const json = (body, status = 200) => ({
		ok: status >= 200 && status < 300,
		status,
		json: async () => body,
	});
	const baseStatus = {
		ok: true,
		configured: false,
		enabled: false,
		webhookMasked: null,
		linkAvailable: false,
		dshVersion: "0.4.0-rc.1",
		lastPush: null,
	};
	const withStatus = (patch) => ({ ...baseStatus, ...patch });
	const enT = (key) => dictEn[key] !== undefined ? dictEn[key] : key;
	const realFetch = globalThis.fetch;
	const setup = () => {
		const bundle = loadBundle();
		installDictT(bundle.module, bundle.control);
		const entry = grabComponent(bundle.module, "settings.remoteConnection.extensions", "/wechat");
		return { ...bundle, entry };
	};
	// hook 序号见组件注释：0 status / 1 loading / 2 webhookInput / 3 enabled / 4 busy / 5 error / 6 hint
	const STATUS = 0;
	const LOADING = 1;
	const INPUT = 2;
	const ENABLED = 3;
	const BUSY = 4;
	const ERROR = 5;
	const HINT = 6;

	let handler = null;
	globalThis.fetch = async (url, init) => handler(url, init);
	const mockFetch = (fn) => {
		const hits = [];
		handler = async (url, init) => {
			const hit = { url: String(url), init: init || {} };
			hits.push(hit);
			return fn(hit);
		};
		return hits;
	};
	const configBody = (hit) => JSON.parse(hit.init.body);
	const isConfig = (hit) => hit.url.endsWith("/dsh-restart-autostart/wechat/config");
	const isTest = (hit) => hit.url.endsWith("/dsh-restart-autostart/wechat/test");

	try {
		// ① 注册位置、挂载 GET、未配置时的禁用态与文案键
		{
			const { module, control, render, entry } = setup();
			check("wechat 注册在远程连接扩展槽（order 100）",
				entry.config.name === "settings.remoteConnection.extensions"
				&& entry.config.id === "dsh-restart-autostart/wechat"
				&& entry.config.order === 100
				&& entry.config.locale === "dsh-restart-autostart",
				JSON.stringify(entry.config));
			check("wechat 英文文案键已同步注册", typeof dictEn.wxTitle === "string" && dictEn.wxTitle !== dictZh.wxTitle);

			const hits = mockFetch(() => json(withStatus({})));
			control.overrides[STATUS] = withStatus({});
			control.overrides[LOADING] = false;
			const tree = render(entry.component, dictT);
			await flush();
			check("wechat 挂载时 GET /wechat/status",
				hits.some((hit) => hit.url.endsWith("/dsh-restart-autostart/wechat/status")
					&& hit.init.method !== "POST"),
				JSON.stringify(hits.map((hit) => hit.url)));
			check("wechat GET 结果写回状态",
				control.setCalls.some((call) => call.index === STATUS && call.value
					&& call.value.configured === false && call.value.dshVersion === "0.4.0-rc.1"),
				JSON.stringify(control.setCalls.filter((call) => call.index === STATUS)));

			const flat = texts(tree).join("|");
			check("wechat 标题与说明正确",
				flat.includes("微信通知")
				&& flat.includes("每次 DSH 重启或更新后，把当前远程连接登录链接推送到企业微信群机器人。"), flat.slice(0, 200));
			check("wechat 显示带 token 链接的安全警示",
				flat.includes("注意：推送内容含带 token 的登录链接，群内成员可直接访问本机 DSH，请只发到可信的群。"),
				flat.slice(0, 400));
			check("wechat 未配置时显示尚未推送、DSH 版本与链接未就绪提示",
				flat.includes("最近一次推送：尚未推送")
				&& flat.includes("当前 DSH 版本：0.4.0-rc.1")
				&& flat.includes("当前登录链接尚未就绪，启动完成后才会发送"), flat);
			const input = findInputByType(tree, "password");
			check("wechat webhook 输入框为密码掩码且 placeholder 是完整示例地址",
				input !== null
				&& input.props.type === "password"
				&& input.props.placeholder === "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."
				&& input.props.value === "",
				JSON.stringify(input && input.props));
			const box = findInputByType(tree, "checkbox");
			check("wechat 未配置时开关禁用且 title 为未启用",
				box !== null && box.props.disabled === true && box.props.title === "未启用",
				JSON.stringify(box && box.props));
			const testBtn = findButton(tree, "发送测试");
			check("wechat 未配置时发送测试禁用、无清除按钮",
				testBtn !== null && testBtn.props.disabled === true && findButton(tree, "清除配置") === null);
			const rawKeys = texts(tree).filter((text) => /^wx[A-Z]/.test(text));
			check("wechat 没有裸文案键", rawKeys.length === 0, rawKeys.join("、"));
			const enFlat = texts(render(entry.component, enT)).join("|");
			check("wechat 英文文案同步渲染",
				enFlat.includes("WeChat notifications") && enFlat.includes("Not pushed yet")
				&& enFlat.includes("Caution: pushed messages contain a login link with a token.")
				&& !texts(render(entry.component, enT)).some((text) => /^wx[A-Z]/.test(text)),
				enFlat.slice(0, 200));
		}

		// ② 已配置时：掩码提示、不回显已保存值、开关只改本地状态、链接就绪
		{
			const { control, render, entry } = setup();
			const hits = mockFetch(() => json(withStatus({ configured: true })));
			const masked = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=****";
			const status = withStatus({
				configured: true,
				enabled: false,
				webhookMasked: masked,
				linkAvailable: true,
			});
			control.overrides[STATUS] = status;
			control.overrides[LOADING] = false;
			control.overrides[ENABLED] = false;
			let tree = render(entry.component, dictT);
			await flush();
			const flat = texts(tree).join("|");
			check("wechat 已配置显示掩码提示",
				flat.includes("已保存：" + masked + "，留空表示不修改"), flat);
			check("wechat 链接就绪时显示就绪", flat.includes("登录链接已就绪") && !flat.includes("当前登录链接尚未就绪"));
			const input = findInputByType(tree, "password");
			check("wechat 输入框不回显已保存 webhook", input !== null && input.props.value === "");
			const box = findInputByType(tree, "checkbox");
			check("wechat 已配置时开关与发送测试可用、清除配置出现",
				box !== null && box.props.disabled !== true
				&& findButton(tree, "发送测试").props.disabled !== true
				&& findButton(tree, "清除配置") !== null);

			const hitsBefore = hits.length;
			const mark = control.setCalls.length;
			box.props.onChange({ target: { checked: true } });
			await flush();
			check("wechat 切换开关只改本地状态不发请求",
				hits.length === hitsBefore
				&& control.setCalls.slice(mark).some((call) => call.index === ENABLED && call.value === true),
				JSON.stringify(control.setCalls.slice(mark)));
			control.overrides[ENABLED] = true;
			tree = render(entry.component, dictT);
			const enabledBox = findInputByType(tree, "checkbox");
			check("wechat 启用状态 checkbox title 为已启用",
				enabledBox !== null && enabledBox.props.title === "已启用" && enabledBox.props.checked === true);
		}

		// ③ 未配置且输入为空：保存只在前端提示，不发 POST
		{
			const { control, render, entry } = setup();
			const hits = mockFetch(() => json(withStatus({})));
			control.overrides[STATUS] = withStatus({});
			control.overrides[LOADING] = false;
			const tree = render(entry.component, dictT);
			await flush();
			const mark = control.setCalls.length;
			findButton(tree, "保存").props.onClick();
			await flush();
			check("wechat 未配置留空保存：前端提示且不发配置请求",
				hits.filter(isConfig).length === 0
				&& control.setCalls.slice(mark).some((call) => call.index === ERROR
					&& call.value === "请先填写企业微信群机器人 Webhook 地址"),
				JSON.stringify(control.setCalls.slice(mark)));
		}

		// ④ 已配置且输入留空：保存不传 webhookUrl，只提交 enabled；成功清空输入并提示
		{
			const { control, render, entry } = setup();
			const hits = mockFetch((hit) => {
				if (hit.url.endsWith("/dsh-restart-autostart/wechat/status")) {
					return json(withStatus({ configured: true, enabled: false, webhookMasked: "masked-old" }));
				}
				if (isConfig(hit)) {
					const body = configBody(hit);
					return json({ ok: true, status: withStatus({
						configured: true,
						enabled: body.enabled === true,
						webhookMasked: "masked-old",
					}) });
				}
				return json({ ok: false }, 404);
			});
			control.overrides[STATUS] = withStatus({ configured: true, enabled: false, webhookMasked: "masked-old" });
			control.overrides[LOADING] = false;
			control.overrides[ENABLED] = true;
			const tree = render(entry.component, dictT);
			await flush();
			const mark = control.setCalls.length;
			findButton(tree, "保存").props.onClick();
			await flush();
			const post = hits.find(isConfig);
			const body = post === undefined ? null : configBody(post);
			check("wechat 留空保存不传 webhookUrl",
				body !== null && !Object.prototype.hasOwnProperty.call(body, "webhookUrl"),
				JSON.stringify(body));
			check("wechat 保存提交 enabled 布尔值、POST 与 JSON 头",
				post !== undefined && body !== null && body.enabled === true
				&& post.init.method === "POST"
				&& post.init.headers && post.init.headers["content-type"] === "application/json",
				JSON.stringify(post));
			const calls = control.setCalls.slice(mark);
			check("wechat 保存成功清空输入框并提示已保存",
				calls.some((call) => call.index === INPUT && call.value === "")
				&& calls.some((call) => call.index === HINT && call.value === "已保存"),
				JSON.stringify(calls));
			check("wechat 保存成功用返回 status 更新界面状态",
				calls.some((call) => call.index === STATUS && call.value
					&& call.value.configured === true && call.value.enabled === true),
				JSON.stringify(calls.filter((call) => call.index === STATUS)));
		}

		// ⑤ 输入新 webhook 保存：提交 webhookUrl + enabled
		{
			const { control, render, entry } = setup();
			const hits = mockFetch((hit) => {
				if (hit.url.endsWith("/dsh-restart-autostart/wechat/status")) {
					return json(withStatus({ configured: true, enabled: true, webhookMasked: "masked-old" }));
				}
				if (isConfig(hit)) {
					return json({ ok: true, status: withStatus({
						configured: true, enabled: false, webhookMasked: "masked-new",
					}) });
				}
				return json({ ok: false }, 404);
			});
			const newUrl = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=new-key";
			control.overrides[STATUS] = withStatus({ configured: true, enabled: true, webhookMasked: "masked-old" });
			control.overrides[LOADING] = false;
			control.overrides[INPUT] = newUrl;
			control.overrides[ENABLED] = false;
			const tree = render(entry.component, dictT);
			await flush();
			findButton(tree, "保存").props.onClick();
			await flush();
			const post = hits.find(isConfig);
			const body = post === undefined ? null : configBody(post);
			check("wechat 输入新地址保存提交 webhookUrl 与 enabled",
				body !== null && body.webhookUrl === newUrl && body.enabled === false,
				JSON.stringify(body));
		}

		// ⑥ 保存失败：卡片内显示「保存失败：服务端 error」
		{
			const { control, render, entry } = setup();
			mockFetch((hit) => {
				if (hit.url.endsWith("/dsh-restart-autostart/wechat/status")) return json(withStatus({ configured: true }));
				if (isConfig(hit)) return json({ ok: false, error: "invalid webhook" }, 400);
				return json({ ok: false }, 404);
			});
			control.overrides[STATUS] = withStatus({ configured: true, enabled: false, webhookMasked: "masked-old" });
			control.overrides[LOADING] = false;
			control.overrides[INPUT] = "bad-url";
			const tree = render(entry.component, dictT);
			await flush();
			const mark = control.setCalls.length;
			findButton(tree, "保存").props.onClick();
			await flush();
			const calls = control.setCalls.slice(mark);
			check("wechat 保存失败显示中文前缀+服务端 error",
				calls.some((call) => call.index === ERROR && call.value === "保存失败：invalid webhook"),
				JSON.stringify(calls));
			control.overrides[ERROR] = "保存失败：invalid webhook";
			const flat = texts(render(entry.component, dictT)).join("|");
			check("wechat 保存失败错误在卡片内可见", flat.includes("保存失败：invalid webhook"));
		}

		// ⑦ 清除配置：仅 configured 时显示，body 为 { webhookUrl: "" }
		{
			const { control, render, entry } = setup();
			const hits = mockFetch((hit) => {
				if (hit.url.endsWith("/dsh-restart-autostart/wechat/status")) {
					return json(withStatus({ configured: true, enabled: true, webhookMasked: "masked-old" }));
				}
				if (isConfig(hit)) {
					return json({ ok: true, status: withStatus({
						configured: false, enabled: false, webhookMasked: null,
					}) });
				}
				return json({ ok: false }, 404);
			});
			control.overrides[STATUS] = withStatus({ configured: true, enabled: true, webhookMasked: "masked-old" });
			control.overrides[LOADING] = false;
			control.overrides[INPUT] = "leftover";
			control.overrides[ENABLED] = true;
			const tree = render(entry.component, dictT);
			await flush();
			const clearBtn = findButton(tree, "清除配置");
			check("wechat 已配置时显示清除配置按钮", clearBtn !== null);
			const mark = control.setCalls.length;
			if (clearBtn !== null) clearBtn.props.onClick();
			await flush();
			const post = hits.find(isConfig);
			const body = post === undefined ? null : configBody(post);
			check("wechat 清除发送 webhookUrl 空串且不带 enabled",
				body !== null && body.webhookUrl === "" && !Object.prototype.hasOwnProperty.call(body, "enabled"),
				JSON.stringify(body));
			const calls = control.setCalls.slice(mark);
			check("wechat 清除成功提示已清除并清空输入框、刷新状态",
				calls.some((call) => call.index === HINT && call.value === "已清除配置")
				&& calls.some((call) => call.index === INPUT && call.value === "")
				&& calls.some((call) => call.index === STATUS && call.value
					&& call.value.configured === false),
				JSON.stringify(calls));
		}

		// ⑧ 发送测试：成功 / 失败 / 400 的提示与 lastPush 刷新
		{
			const { control, render, entry } = setup();
			const okAt = "2026-12-28T04:00:00.000Z";
			const okStatus = withStatus({
				configured: true, enabled: true, webhookMasked: "masked", linkAvailable: true,
				lastPush: { ok: true, at: okAt, trigger: "test", error: null },
			});
			const failAt = "2026-12-28T04:05:00.000Z";
			const failStatus = withStatus({
				configured: true, enabled: true, webhookMasked: "masked", linkAvailable: true,
				lastPush: { ok: false, at: failAt, trigger: "test", error: "webhook unreachable" },
			});
			let testReply = { http: 200, body: { ok: true, error: null, status: okStatus } };
			const hits = mockFetch((hit) => {
				if (hit.url.endsWith("/dsh-restart-autostart/wechat/status")) {
					return json(withStatus({ configured: true, enabled: true, webhookMasked: "masked", linkAvailable: true }));
				}
				if (isTest(hit)) return json(testReply.body, testReply.http);
				return json({ ok: false }, 404);
			});
			const initial = withStatus({
				configured: true, enabled: true, webhookMasked: "masked", linkAvailable: true,
			});
			control.overrides[STATUS] = initial;
			control.overrides[LOADING] = false;
			control.overrides[ENABLED] = true;
			const tree = render(entry.component, dictT);
			await flush();
			const testBtn = findButton(tree, "发送测试");
			check("wechat 已配置非忙碌时发送测试可点", testBtn !== null && testBtn.props.disabled !== true);
			let mark = control.setCalls.length;
			testBtn.props.onClick();
			await flush();
			check("wechat 发送测试 POST /wechat/test",
				hits.some((hit) => isTest(hit) && hit.init.method === "POST"),
				JSON.stringify(hits.filter(isTest)));
			let calls = control.setCalls.slice(mark);
			check("wechat 测试成功提示「测试消息已发送」",
				calls.some((call) => call.index === HINT && call.value === "测试消息已发送"),
				JSON.stringify(calls));
			check("wechat 测试成功用返回 status 刷新 lastPush",
				calls.some((call) => call.index === STATUS && call.value && call.value.lastPush
					&& call.value.lastPush.ok === true && call.value.lastPush.at === okAt
					&& call.value.lastPush.trigger === "test"),
				JSON.stringify(calls.filter((call) => call.index === STATUS)));

			control.overrides[STATUS] = okStatus;
			control.overrides[HINT] = "测试消息已发送";
			const okFlat = texts(render(entry.component, dictT)).join("|");
			check("wechat 状态行显示成功、本地时间与测试发送来源",
				okFlat.includes("最近一次推送：成功 · " + new Date(okAt).toLocaleString() + " · 测试发送"),
				okFlat);

			// 失败（200 + ok:false + error + status）
			testReply = { http: 200, body: { ok: false, error: "webhook unreachable", status: failStatus } };
			control.overrides[HINT] = "";
			mark = control.setCalls.length;
			findButton(tree, "发送测试").props.onClick();
			await flush();
			calls = control.setCalls.slice(mark);
			check("wechat 测试失败显示「发送失败：<error>」",
				calls.some((call) => call.index === ERROR && call.value === "发送失败：webhook unreachable"),
				JSON.stringify(calls));
			check("wechat 测试失败也刷新 lastPush",
				calls.some((call) => call.index === STATUS && call.value && call.value.lastPush
					&& call.value.lastPush.ok === false && call.value.lastPush.error === "webhook unreachable"),
				JSON.stringify(calls.filter((call) => call.index === STATUS)));
			control.overrides[STATUS] = failStatus;
			control.overrides[ERROR] = "发送失败：webhook unreachable";
			const failFlat = texts(render(entry.component, dictT)).join("|");
			check("wechat 状态行显示失败、本地时间、测试发送与失败原因",
				failFlat.includes("最近一次推送：失败 · " + new Date(failAt).toLocaleString() + " · 测试发送")
				&& failFlat.includes("失败原因：webhook unreachable"),
				failFlat);

			// 400 直接返回 { ok:false, error }，没有 status
			testReply = { http: 400, body: { ok: false, error: "not configured" } };
			control.overrides[ERROR] = "";
			mark = control.setCalls.length;
			findButton(tree, "发送测试").props.onClick();
			await flush();
			calls = control.setCalls.slice(mark);
			check("wechat 测试 400 也显示服务端 error",
				calls.some((call) => call.index === ERROR && call.value === "发送失败：not configured"),
				JSON.stringify(calls));
		}

		// ⑨ 启动推送状态行 + 忙碌态按钮禁用文案
		{
			const { control, render, entry } = setup();
			const hits = mockFetch(() => json(withStatus({ configured: true, enabled: true, webhookMasked: "masked" })));
			const startupAt = "2026-12-28T03:00:00.000Z";
			control.overrides[STATUS] = withStatus({
				configured: true, enabled: true, webhookMasked: "masked", linkAvailable: true,
				lastPush: { ok: true, at: startupAt, trigger: "startup", error: null },
			});
			control.overrides[LOADING] = false;
			control.overrides[ENABLED] = true;
			const startupFlat = texts(render(entry.component, dictT)).join("|");
			check("wechat 状态行显示启动推送、成功与本地时间",
				startupFlat.includes("最近一次推送：成功 · " + new Date(startupAt).toLocaleString() + " · 启动推送"),
				startupFlat);

			control.overrides[BUSY] = "test";
			const busyTree = render(entry.component, dictT);
			const busyBtn = findButton(busyTree, "发送中…");
			check("wechat 测试发送中按钮禁用并显示「发送中…」",
				busyBtn !== null && busyBtn.props.disabled === true);
			const busyBox = findInputByType(busyTree, "checkbox");
			check("wechat 忙碌中开关禁用", busyBox !== null && busyBox.props.disabled === true);
			const before = hits.filter(isTest).length;
			if (busyBtn !== null) busyBtn.props.onClick();
			await flush();
			check("wechat 忙碌中不重复发测试请求", hits.filter(isTest).length === before);
		}
	} finally {
		globalThis.fetch = realFetch;
	}
}

console.log("----------------------------------------");
console.log(`${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
