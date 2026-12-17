// lib/dialect-links.js - 「说方言」应用方言联动（分享版）
//
// 前提：用户装了独立的「说方言」应用（shuo-fangyan） → 提个醒动态挂上它的方言风格 + 学我说话风格。
// 机制：
//   - 方言风格 = 规则版（标题方言模板点味，正文原文照显）+ 润色版（精修文案全量注入，标题正文全方言化）
//   - 学我说话 = 只有润色版有效（用户风格只能靠模型模仿），规则版回归默认标题
//   - 全部依赖仅发生在「检测到应用」之后：没装就直接空注册，分享版其他用户不受影响
//
// 实现：onload 时调用 setupExtraStyles() 一次性注册；注册失败静默降级。
// 数据来源（都是只读）：
//   - 方言库：<HANA_HOME>/apps/shuo-fangyan/lib/dialect-data.js 导出的 DIALECTS
//   - 学我说话模板：<HANA_HOME>/app-data/shuo-fangyan/style-template.json 的 current
// 方言已经不在表情包应用里了，别再去 plugins/biaoqingbao 或 plugin-data/biaoqingbao 找。
//
// ⚠ App 跑在受限进程里，裸 fs 读 HANA_HOME 会被拒（ERR_ACCESS_DENIED）；
//   正式运行时必须由宿主 ResourceIO（ctx.resources）读。传了 resources 就走它，没传才退回裸 fs（测试/命令行）。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

import { registerStyle, withSessionTitle, clip } from "./style.js";
import { registerRefineInstruction } from "./refine.js";

// ── 方言展示顺序（跟随说方言应用方言库对象键序；新增方言自动跟随）──
// 不再写死九种：说方言加新款，提个醒重启后自动挂载。
// 内置规则版方言标题模板（不开润色时靠标题点味；语气词取自各方言库），
// 新增方言没有内置模板时自动回退默认标题（照样挂上，不缺席）。

// ── 规则版方言标题模板（不开润色时靠标题点味；语气词取自各方言库）──
const TITLE_TEMPLATES = {
  dongbei: { first: (name) => `${name} 回你了哈！`, append: (name, n) => `${name} 又回 ${n} 条，麻溜儿看！` },
  henan: { first: (name) => `中！${name} 回你了`, append: (name, n) => `${name} 又回 ${n} 条嘞，得劲儿` },
  shanghai: { first: (name) => `侬看，${name} 回你了呀`, append: (name, n) => `${name} 又回 ${n} 条啦` },
  cantonese: { first: (name) => `${name} 回你喇！`, append: (name, n) => `${name} 又回 ${n} 条啦！` },
  taiwan: { first: (name) => `${name} 回你惹～`, append: (name, n) => `${name} 又回 ${n} 条惹～` },
  sichuan: { first: (name) => `${name} 回你了噻`, append: (name, n) => `${name} 又回 ${n} 条咯` },
  shaanxi: { first: (name) => `${name} 回你了么`, append: (name, n) => `${name} 又回 ${n} 条了么` },
  beijing: { first: (name) => `您呐，${name} 回你了`, append: (name, n) => `${name} 又回 ${n} 条，得嘞` },
  xinjiang: { first: (name) => `${name} 回你了撒`, append: (name, n) => `${name} 又回 ${n} 条撒` },
};

const SHUO_FANGYAN_ID = "shuo-fangyan";
const DIALECT_LIBRARY_REL = path.join("apps", SHUO_FANGYAN_ID, "lib", "dialect-data.js");

/** 默认 Hana 根目录（环境变量可覆盖，测试用） */
export function resolveHanaHome() {
  return process.env.HANA_HOME || path.join(os.homedir(), ".hanako");
}

/** 从宿主 ResourceIO 读文本；读不到返回空串（不抛） */
async function readResourceText(resources, absPath, onWarn) {
  try {
    const result = await resources.read({ kind: "local-file", path: absPath });
    const content = result?.content ?? result;
    if (typeof content === "string") return content;
    if (typeof content?.text === "string") return content.text;
    if (content?.type === "Buffer" && Array.isArray(content.data)) return Buffer.from(content.data).toString("utf-8");
    if (content instanceof Uint8Array) return Buffer.from(content).toString("utf-8");
    return "";
  } catch (error) {
    onWarn?.(`读不到 ${absPath}：${error?.message || error}`);
    return "";
  }
}

/** 「说方言」应用是否安装（安装目录 + 方言库文件都在才算） */
export async function shuoFangyanInstalled(hanaHome = resolveHanaHome(), { resources = null, onWarn = null } = {}) {
  const file = path.join(hanaHome, DIALECT_LIBRARY_REL);
  if (resources?.stat) {
    try {
      const stat = await resources.stat({ kind: "local-file", path: file });
      return !!stat?.exists && !stat.isDirectory;
    } catch (error) {
      onWarn?.(`探测说方言安装目录失败：${error?.message || error}`);
      return false;
    }
  }
  return fs.existsSync(file);
}

/** 「说方言」的数据目录（学我说话模板存在这里） */
export function shuoFangyanDataDir(hanaHome = resolveHanaHome()) {
  return path.join(hanaHome, "app-data", SHUO_FANGYAN_ID);
}

/** 读「学我说话」模板（style-template.json 的 current）；无模板返回空串 */
export async function readUserStyleTemplate(dataDir, { resources = null, onWarn = null } = {}) {
  try {
    const file = path.join(dataDir, "style-template.json");
    const text = resources?.read
      ? await readResourceText(resources, file, onWarn)
      : fs.readFileSync(file, "utf-8");
    const raw = JSON.parse(text);
    return typeof raw?.current === "string" && raw.current.trim() ? raw.current.trim() : "";
  } catch (error) {
    onWarn?.(`读学我说话模板失败：${error?.message || error}`);
    return "";
  }
}

/**
 * 从说方言的 dialect-data.js 源码里取出 DIALECTS 对象（不执行整个模块）。
 *
 * 为什么不等 import：App 沙箱里不能 import 盘外文件，data: URL 也会被宿主的模块解析拒掉。
 * 方言库是纯数据 ESM，`export const DIALECTS = { ... }` 就是一份对象字面量，
 * 截出这一段求值就够，后面追加 userstyle、权重表之类的不需要。
 * 只用 Function 求值字面量，不碰宿主环境。
 */
export function extractDialectsFromSource(source) {
  if (typeof source !== "string" || !source) return null;
  const m = /export\s+const\s+DIALECTS\s*=\s*\{/.exec(source);
  if (!m) return null;
  const start = m.index + m[0].length - 1; // 指向开头的 '{'
  let depth = 0;
  let quote = null;
  let i = start;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  if (depth !== 0) return null;
  try {
    const value = new Function(`"use strict"; return (${source.slice(start, i)});`)();
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** 动态加载说方言应用的方言库；失败返回 null（不抛） */
export async function loadDialects(hanaHome = resolveHanaHome(), { resources = null, onWarn = null } = {}) {
  if (!(await shuoFangyanInstalled(hanaHome, { resources, onWarn }))) return null;
  try {
    const file = path.join(hanaHome, DIALECT_LIBRARY_REL);
    if (resources?.read) {
      const source = await readResourceText(resources, file, onWarn);
      if (!source) {
        onWarn?.('说方言的方言库读出来是空的');
        return null;
      }
      const dialects = extractDialectsFromSource(source);
      if (!dialects) onWarn?.('说方言的方言库解析失败（家里人改了结构？）');
      return dialects;
    }
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`); // 防模块缓存：测试多次装载同一临时目录
    return mod?.DIALECTS || null;
  } catch (error) {
    onWarn?.(`加载方言库失败：${error?.message || error}`);
    return null;
  }
}

/**
 * 构造扩展风格集（纯函数，可测）。
 * @param {{ dialects?: object, userTemplate?: string }} env 方言库对象 + 学我说话模板（空串=没有）
 * @returns {{ styles: object[], instructions: Record<string,string> }}
 */
export function buildExtraStyles({ dialects = null, userTemplate = "" } = {}) {
  const styles = [];
  const instructions = {};

  if (dialects && typeof dialects === "object") {
    // 动态跟随：遍历说方言应用的方言表全部键；userstyle（学我说话）走模板流程，单独处理
    for (const id of Object.keys(dialects)) {
      if (id === "userstyle") continue;
      const d = dialects[id];
      if (!d || !d.name) continue;
      const styleId = `dh_${id}`;
      const tpl = TITLE_TEMPLATES[id];
      const n = (kind, count) => Math.max(0, (count || 1) - 1);
      styles.push({
        id: styleId,
        label: d.name,
        desc: d.tagline ? `${d.tagline}，${d.name}味` : `${d.name}味`,
        refinable: true,
        title: withSessionTitle((kind, agentName, count) => {
          // 有内置方言标题模板用模板，没有则回退默认标题（新增方言兜底）
          if (tpl) return kind === "append" ? tpl.append(agentName, n(kind, count)) : tpl.first(agentName);
          return kind === "append" ? `${agentName} 又回了 ${n(kind, count)} 条` : `${agentName} 回你了`;
        }),
        // 规则版正文永远是原话（提个醒铁律），方言感交给标题
        body: (kind, snippet, count) => clip(snippet)
      });
      // 润色指令：精修文案全量注入（方案 B）
      if (d.personaAdvanced) {
        instructions[styleId] =
          `把通知标题和正文改写成${d.name}的口吻：标题一句话含助手名，正文保留核心信息、句尾语气词带出来。参考这个人的说话方式：${d.personaAdvanced}`;
      } else {
        instructions[styleId] = `把通知标题和正文改写成${d.name}的口吻，自然带出方言味`;
      }
    }
  }

  // 学我说话：模板是用户的独家风格；只有润色能模仿，规则版标题回归默认
  if (userTemplate) {
    const styleId = "userstyle";
    styles.push({
      id: styleId,
      label: "学我说话",
      desc: "模仿你的打字风格（需开润色）",
      refinable: true,
      title: withSessionTitle((kind, agentName, count) =>
        kind === "append"
          ? `${agentName} 又回了 ${Math.max(0, (count || 1) - 1)} 条`
          : `${agentName} 回你了`
      ),
      body: (kind, snippet, count) => clip(snippet)
    });
    instructions[styleId] =
      `把通知标题和正文改写成用户本人打字的风格，完全模仿 ta 的习惯（语气词/句式/标点/口头禅），标题一句话含助手名、正文保留核心信息。参考用户风格模板：${userTemplate}`;
  }

  return { styles, instructions };
}

/**
 * 一键接线：检测环境 → 构造 → 注册到提个醒（幂等，重复调用覆盖旧注册）。
 * 没装说方言 / 读取失败 → 空注册，静默返回 null。
 * @param {string} [hanaHome]
 * @param {{ resources?: object, onWarn?: (message: string) => void }} [options] 宿主 ResourceIO（App 里必须传，否则裸 fs 会被沙箱拒）
 * @returns {Promise<{ styles: object[], instructions: Record<string,string> } | null>}
 */
export async function setupExtraStyles(hanaHome = resolveHanaHome(), { resources = null, onWarn = null } = {}) {
  const installed = await shuoFangyanInstalled(hanaHome, { resources, onWarn });
  const userTemplate = installed
    ? await readUserStyleTemplate(shuoFangyanDataDir(hanaHome), { resources, onWarn })
    : "";
  const dialects = installed ? await loadDialects(hanaHome, { resources, onWarn }) : null;
  const extra = buildExtraStyles({ dialects, userTemplate });

  for (const s of extra.styles) registerStyle(s);
  for (const [id, instr] of Object.entries(extra.instructions)) registerRefineInstruction(id, instr);

  return extra.styles.length ? extra : null;
}
