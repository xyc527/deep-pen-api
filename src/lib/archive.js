// 存档文件（纯函数）
//
// 结构照《妹居物语》的存档来：顶层 version / timestamp / exportDate / data。
// 但**不带任何人物数值字段**（好感度 / 信任度 / 金币 / 等级 / 背包 / 商店都没有）——
// 需求里明确说了不要，本应用也确实没有这套玩法。
//
// 导出两个文件：
//   settings.json  —— 设置（含 Key / 服务地址 / 参数 / 记忆开关）
//   records.json   —— 对话记录 + 压缩记忆
// 反向导入时按文件内容自动判断是哪一种。

import { normalizeSettings } from './settings.js'
import { normalizeMemory, pruneNotes } from './memory.js'

export const ARCHIVE_VERSION = 1
export const ARCHIVE_APP = 'deepseek-pen'

// 导出根目录：/userdisk/Favorite/deepseek-pen/
//   export/chat/settings.json、records.json
//   import/   —— 用户丢存档文件的入口
// 放在 Favorite 下（注意大写 F）：这里是连电脑后最好找的目录，用户不用记应用名。
// 但不能直接铺在 Favorite 根上（那里已经有系统的收藏 / 装机包），
// 所以外面再套一层应用名 —— 用户打开 Favorite 看到 deepseek-pen 一个文件夹，进去才是这两样。
export const ROOT_DIR = '/userdisk/Favorite/deepseek-pen'
export const EXPORT_DIR = ROOT_DIR + '/export'
export const IMPORT_DIR = ROOT_DIR + '/import'
// 导出子目录名固定 chat：老版本的聊天存档就在这个目录里，改名会让用户
// 之前导出的东西从「导入存档」列表里消失
export const EXPORT_FOLDER = 'chat'

export function safeName(s) {
  const t = String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '')
  return t.slice(0, 32) || 'unnamed'
}

export function pad2(n) {
  return (n < 10 ? '0' : '') + n
}

export function stampText(at) {
  const d = new Date(Number(at) || Date.now())
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

function isoText(at) {
  try { return new Date(Number(at) || Date.now()).toISOString() } catch (e) { return '' }
}

// ---------- 导出 ----------

export function buildSettingsDoc(opts) {
  const o = opts || {}
  const at = Number(o.at) || Date.now()
  const s = normalizeSettings(o.settings || {})
  return {
    version: ARCHIVE_VERSION,
    app: ARCHIVE_APP,
    kind: 'settings',
    timestamp: at,
    exportDate: isoText(at),
    data: {
      settings: {
        apiKey: String(s.apiKey || ''),
        baseUrl: String(s.baseUrl || ''),
        systemPrompt: String(s.systemPrompt || ''),
        maxHistory: s.maxHistory,
        saveMode: s.saveMode,
        showBalance: s.showBalance,
        sourceStyle: s.sourceStyle,
        memory: normalizeMemory(s.memory),
        params: Object.assign({}, s.params)
      }
    }
  }
}

// 只留"值得存下来"的字段：思考过程太占地方（一份记录能翻好几倍），
// pending / error 是运行时状态，存下来没意义
function slimMessages(list) {
  const out = []
  const src = list || []
  for (let i = 0; i < src.length; i++) {
    const m = src[i]
    if (!m || !m.role) continue
    const content = String(m.content == null ? '' : m.content)
    if (!content && !(m.images && m.images.length)) continue
    const rec = { id: String(m.id || ''), role: m.role, content: content, createdAt: Number(m.createdAt) || 0 }
    const reasoning = String(m.reasoning || '')
    if (reasoning) rec.reasoning = reasoning.length > 4000 ? reasoning.slice(0, 4000) : reasoning
    if (m.images && m.images.length) {
      rec.images = []
      for (let k = 0; k < m.images.length; k++) {
        const im = m.images[k] || {}
        rec.images.push({ name: String(im.name || ''), path: String(im.path || '') })
      }
    }
    if (m.sources && m.sources.length) {
      rec.sources = []
      for (let k = 0; k < m.sources.length; k++) {
        const so = m.sources[k] || {}
        rec.sources.push({ title: String(so.title || ''), url: String(so.url || '') })
      }
    }
    out.push(rec)
  }
  return out
}

export function buildRecordsDoc(opts) {
  const o = opts || {}
  const at = Number(o.at) || Date.now()
  const convs = o.convs || []
  const s = normalizeSettings(o.settings || {})
  const notes = pruneNotes(o.notes, 999)

  const sessions = []
  let msgCount = 0
  let firstAt = 0
  let lastAt = 0
  for (let i = 0; i < convs.length; i++) {
    const c = convs[i]
    if (!c || !c.id) continue
    const messages = slimMessages(c.messages)
    msgCount += messages.length
    const ca = Number(c.createdAt) || 0
    const ua = Number(c.updatedAt) || ca
    if (ca && (!firstAt || ca < firstAt)) firstAt = ca
    if (ua > lastAt) lastAt = ua
    sessions.push({
      id: String(c.id),
      title: String(c.title || '新对话'),
      createdAt: ca,
      updatedAt: ua,
      messages: messages
    })
  }

  return {
    version: ARCHIVE_VERSION,
    app: ARCHIVE_APP,
    kind: 'records',
    timestamp: at,
    exportDate: isoText(at),
    data: {
      // 这一块对应妹居物语的 gameData，但只留"进度/时间/设置/提示词"，
      // 没有好感度、等级、金币、背包那类数值
      gameData: {
        playerProgress: {
          conversationCount: sessions.length,
          messageCount: msgCount,
          firstAt: firstAt,
          lastAt: lastAt
        },
        timeSystem: {
          createdAt: firstAt,
          updatedAt: at
        },
        settings: {
          saveMode: s.saveMode,
          maxHistory: s.maxHistory,
          memory: normalizeMemory(s.memory),
          params: Object.assign({}, s.params)
        },
        prompts: {
          system: String(s.systemPrompt || '')
        }
      },
      sessions: sessions,
      memory: { notes: notes }
    }
  }
}

export function toJson(doc) {
  try { return JSON.stringify(doc, null, 2) } catch (e) { return '{}' }
}

// ---------- 导入 ----------

function parseJson(text) {
  try { return JSON.parse(String(text)) } catch (e) { return null }
}

// 判断一个 JSON 是本应用的设置档还是记录档
export function detectKind(obj) {
  const o = obj && typeof obj === 'object' ? obj : {}
  if (o.kind === 'settings' || o.kind === 'records') return o.kind
  const d = o.data && typeof o.data === 'object' ? o.data : null
  if (d) {
    if (Array.isArray(d.sessions)) return 'records'
    if (d.settings) return 'settings'
  }
  if (o.apiKey != null || o.params) return 'settings'
  return ''
}

export function parseSettingsArchive(text) {
  const obj = parseJson(text)
  if (!obj) return { ok: false, error: '不是合法的 JSON' }
  const kind = detectKind(obj)
  if (kind !== 'settings') return { ok: false, error: '这不是设置文件' }
  const d = obj.data && typeof obj.data === 'object' ? obj.data : obj
  const raw = d.settings && typeof d.settings === 'object' ? d.settings : d
  const settings = normalizeSettings(raw)
  return {
    ok: true,
    settings: settings,
    at: Number(obj.timestamp) || 0
  }
}

export function parseRecordsArchive(text) {
  const obj = parseJson(text)
  if (!obj) return { ok: false, error: '不是合法的 JSON' }
  const kind = detectKind(obj)
  if (kind !== 'records') return { ok: false, error: '这不是记录文件' }
  const d = obj.data && typeof obj.data === 'object' ? obj.data : {}
  const list = Array.isArray(d.sessions) ? d.sessions : []
  const convs = []
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    if (!c || !c.id) continue
    const messages = []
    const src = Array.isArray(c.messages) ? c.messages : []
    for (let k = 0; k < src.length; k++) {
      const m = src[k]
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
      messages.push({
        id: String(m.id || 'm_' + i + '_' + k),
        role: m.role,
        content: String(m.content == null ? '' : m.content),
        reasoning: String(m.reasoning || ''),
        images: Array.isArray(m.images) ? m.images : [],
        sources: Array.isArray(m.sources) ? m.sources : [],
        error: '',
        pending: false,
        createdAt: Number(m.createdAt) || 0
      })
    }
    convs.push({
      id: String(c.id),
      title: String(c.title || '新对话'),
      createdAt: Number(c.createdAt) || 0,
      updatedAt: Number(c.updatedAt) || 0,
      messages: messages
    })
  }
  const mem = d.memory && typeof d.memory === 'object' ? d.memory : {}
  const notes = pruneNotes(Array.isArray(mem.notes) ? mem.notes : [], 999)
  return {
    ok: true,
    convs: convs,
    notes: notes,
    at: Number(obj.timestamp) || 0
  }
}

// 给别人看的简介（导入列表里一行一条）
export function archiveSummary(obj) {
  const o = obj && typeof obj === 'object' ? obj : {}
  const kind = detectKind(o)
  const d = o.data && typeof o.data === 'object' ? o.data : {}
  const sessions = Array.isArray(d.sessions) ? d.sessions : []
  let msgs = 0
  for (let i = 0; i < sessions.length; i++) msgs += (sessions[i].messages || []).length
  return {
    kind: kind,
    at: Number(o.timestamp) || 0,
    sessions: sessions.length,
    messages: msgs
  }
}
