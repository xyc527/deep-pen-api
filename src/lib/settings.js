// 设置模型（纯函数）：默认值、归一化、迁移

import { defaultParams, PARAM_MAP, clampNumber } from './params.js'
import { normalizeMemory, MEMORY_DEFAULT } from './memory.js'

export const SETTINGS_VERSION = 2

export const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1'

export const DEFAULT_SETTINGS = {
  version: SETTINGS_VERSION,
  apiKey: '',
  baseUrl: DEFAULT_BASE_URL,
  systemPrompt: '',
  // /models 扫到的可用模型（[{id,label}]）。空数组 = 还没扫过，界面用内置清单兜底
  models: [],
  maxHistory: 12, // 最多带多少轮历史（6 轮问答）
  // 主页顶栏是否显示「余额 + 峰谷」芯片。关掉只是不显示、也不再定时查余额，
  // 设置页「账户」里的余额/时段照常可查
  showBalance: true,
  // 展开「N 条来源」后怎么显示：'single' 标题截成一行（默认，正文不被挤走）；
  // 'full' 显示完整标题（长的会自动折行）。搜索结果标题长度差很多，交给用户自己选
  sourceStyle: 'single',
  // 保存方式：'auto' 改一项存一项；'manual' 只在点顶部「保存」时落盘。
  // 两者互斥 —— manual 下所有改动只留在内存，顶部才会出现保存按钮
  saveMode: 'auto',
  // 回答里的图片（markdown 图片块 / 行内图片，含化学结构式）是否显示。
  // 关掉后不下载、不渲染，只留一行占位提示
  showImages: true,
  // 复杂化学结构式是否用「在线渲染成图片」的形式显示。开：注入约定让模型输出
  // SMILES 图片 URL；关：退回文字线性式（H₂SO₄、CH₃CH₂OH 等），不请求图片
  chemImage: true,
  // 白字黑底：纯黑背景 + 纯白正文/标题/公式（原生 latex 的 color 写在 <latex>
  // 自己身上才生效，写在 richtext 上无效 —— 真机实验确认）。默认关，保持原深色皮肤
  whiteOnBlack: false,
  // 上下文压缩与记忆：超出历史窗口的对话折成"摘要记忆"继续带上，默认开。
  // 记忆设置（条数 / 开关）
  memory: normalizeMemory(MEMORY_DEFAULT),
  params: defaultParams(),
  updatedAt: 0
}

export function maskKey(key) {
  const s = String(key || '')
  if (!s) return ''
  if (s.length <= 12) return s.slice(0, 4) + '****'
  return s.slice(0, 7) + '****' + s.slice(-4)
}

export function normalizeBaseUrl(url) {
  let s = String(url || '').trim()
  if (!s) return DEFAULT_BASE_URL
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s
  s = s.replace(/\/+$/, '')
  // 用户可能填到 /chat/completions，统一去掉后缀，保留 base
  s = s.replace(/\/chat\/completions$/i, '')
  if (/^https:\/\/api\.deepseek\.com$/i.test(s)) s += '/v1'
  return s
}

// 老版本（0.2.49 及以前）的 settings.json 是 v2「双槽」结构：
//   { version: 2, mode: 'chat'|'role', chat: {...}, role: { activeId, personas: [...] } }
// 扮演模式已经整体移除，现在只存一份设置。读文件时统一在这里拆槽：
//   · 正常取 chat 槽（聊天模式一直用的就是这一份）；
//   · 但用户可能当时正停在扮演模式，而 chat 槽里 Key 是空的 —— 那就取当时
//     那个人设的设置。否则升级完他看到"还没填 Key"，会以为设置全丢了。
export function unwrapDoc(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  // 没有 chat 槽 = v1 扁平结构（或者已经是新结构），原样返回
  if (!src.chat || typeof src.chat !== 'object') return src
  const chat = src.chat
  if (chat.apiKey) return chat
  const role = src.role
  if (!role || !Array.isArray(role.personas) || !role.personas.length) return chat
  let pick = null
  for (let i = 0; i < role.personas.length; i++) {
    const p = role.personas[i]
    if (p && p.id === role.activeId) pick = p
  }
  if (!pick) pick = role.personas[0]
  if (pick && pick.settings && pick.settings.apiKey) return pick.settings
  return chat
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {
    version: SETTINGS_VERSION,
    apiKey: typeof src.apiKey === 'string' ? src.apiKey.trim() : '',
    baseUrl: normalizeBaseUrl(src.baseUrl),
    systemPrompt: typeof src.systemPrompt === 'string' ? src.systemPrompt : '',
    models: normalizeModels(src.models),
    maxHistory: clampInt(src.maxHistory, 0, 40, DEFAULT_SETTINGS.maxHistory),
    // 只有显式写 false 才关（老配置文件里没这个字段 → 视为开）
    showBalance: src.showBalance === false ? false : true,
    // 只认 'manual'，其它一律按自动保存（老配置没有这个字段 → 自动保存）
    saveMode: src.saveMode === 'manual' ? 'manual' : 'auto',
    // 只有显式写 false 才关（老配置文件里没这个字段 → 视为开）
    showImages: src.showImages === false ? false : true,
    chemImage: src.chemImage === false ? false : true,
    // 只有显式写 true 才开（老配置没有这个字段 → 保持原深色皮肤）
    whiteOnBlack: src.whiteOnBlack === true,
    // 只认 'full'，其它一律单行（老配置没有这个字段 → 单行）
    sourceStyle: src.sourceStyle === 'full' ? 'full' : 'single',
    memory: normalizeMemory(src.memory),
    params: Object.assign({}, defaultParams(), src.params && typeof src.params === 'object' ? src.params : {}),
    updatedAt: Number(src.updatedAt) || 0
  }

  // 逐项类型校正，避免手改文件后崩在运行期
  const keys = Object.keys(PARAM_MAP)
  for (let i = 0; i < keys.length; i++) {
    const def = PARAM_MAP[keys[i]]
    const v = out.params[keys[i]]
    if (def.kind === 'number') out.params[keys[i]] = clampNumber(def, v)
    else if (def.kind === 'bool') out.params[keys[i]] = v === true || v === 'true'
    else if (def.kind === 'enum') {
      let ok = def.options.some((o) => o.value === v)
      // model 是动态字段：除内置清单外，还要接受 /models 扫到的第三方供应商 id。
      // 否则用户切到 gpt-4o / qwen-max 之类模型后，saveSettings → writeProfile →
      // normalizeSettings 会把这 id 当成"非法枚举值"打回默认 deepseek-flash，
      // 表现为"切了模型保存后又被弹回去、无法切换"。
      if (!ok && keys[i] === 'model') {
        ok = out.models.some((m) => m && m.id === v)
      }
      out.params[keys[i]] = ok ? v : def.default
    } else out.params[keys[i]] = String(v == null ? def.default : v)
  }
  return out
}

function normalizeModels(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (let i = 0; i < raw.length && out.length < 64; i++) {
    const m = raw[i]
    if (!m) continue
    const id = typeof m === 'string' ? m : String(m.id || '')
    if (!id) continue
    out.push({ id: id, label: String((m && m.label) || id) })
  }
  return out
}

function clampInt(v, min, max, dft) {
  let n = parseInt(v, 10)
  if (!isFinite(n)) n = dft
  if (n < min) n = min
  if (n > max) n = max
  return n
}

export function isReady(settings) {
  return !!(settings && settings.apiKey && settings.apiKey.length > 8)
}

// 「是否改过」用的指纹：归一化后去掉 updatedAt 再序列化。
// 归一化是必须的 —— 界面上的对象可能带着未裁剪的空格、未规范化的 baseUrl，
// 直接 JSON.stringify 会一直报「有未保存改动」。
export function settingsSignature(s) {
  if (!s) return ''
  const o = normalizeSettings(s)
  o.updatedAt = 0
  return JSON.stringify(o)
}

// 手动保存模式下顶栏保存按钮的文案/是否可点，抽成纯函数好测
export function saveButtonState(dirty) {
  return dirty ? { label: '保存', enabled: true } : { label: '已保存', enabled: false }
}
