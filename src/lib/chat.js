// 会话 / 消息模型（纯函数）

let seq = 0
export function uid(prefix) {
  seq = (seq + 1) % 1e6
  return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + seq.toString(36)
}

export function newConversation() {
  return {
    id: uid('c'),
    title: '新对话',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: []
  }
}

export function newMessage(role, text) {
  return {
    id: uid('m'),
    role: role,
    content: text || '',
    reasoning: '',
    images: [],
    error: '',
    interrupted: '',
    pending: false,
    createdAt: Date.now()
  }
}

// 标题取首条用户消息，去掉换行并截断
export function titleFrom(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return '新对话'
  return s.length > 14 ? s.slice(0, 14) + '…' : s
}

export function ensureTitle(conv) {
  if (!conv) return conv
  if (conv.title && conv.title !== '新对话') return conv
  for (let i = 0; i < conv.messages.length; i++) {
    const m = conv.messages[i]
    if (m.role === 'user' && m.content) { conv.title = titleFrom(m.content); break }
  }
  return conv
}

// 裁剪历史：保留最近 maxTurns 条"完整"消息（跳过错误/空的）
export function trimMessages(messages, maxMessages) {
  const usable = (messages || []).filter((m) => !m.error && !m.pending && (m.content || (m.images && m.images.length)))
  if (usable.length <= maxMessages) return usable
  return usable.slice(usable.length - maxMessages)
}

// 化学结构式的输出约定：设备没有 chemfig/TikZ/SVG 转码能力（真机验过），
// 复杂有机结构式唯一能上屏的路径是"在线渲染成 PNG 图片再下载显示"。
// STEM Notes 的 structure.png 端点支持 GET 直接返回 PNG，且无需 key，
// 设备 curl 实测可达。所以要求模型遇到画不出来的结构式时，用 markdown 图片
// 输出，且 SMILES 必须 URL 编码（裸 `(` `)` 会被图片语法吃掉、裸 `#` 是
// fragment 分隔符，都会让结构式显示失败）。
const CHEM_RENDER_HINT = [
  '当回答涉及化学结构式（尤其是有机物骨架、环状、稠环等画不出来的结构）时，',
  '用下面的 markdown 图片形式输出其结构图，不要只给 SMILES 文本：',
  '![化合物名](https://embedded.stemnotes.app/render/structure.png?smiles=<URL编码后的SMILES>&size=500&credit=0)',
  '注意：smiles= 后面的 SMILES 必须做 URL 编码（( 变 %28、) 变 %29、= 变 %3D、# 变 %23）。',
  '示例：乙醇 `![乙醇](https://embedded.stemnotes.app/render/structure.png?smiles=CCO&size=500&credit=0)`；',
  '咖啡因 `![咖啡因](https://embedded.stemnotes.app/render/structure.png?smiles=CN1C%3DNC2%3DC1C%28%3DO%29N%28C%28%3DO%29N2C%29C&size=500&credit=0)`。',
  '简单无机物、离子式、可线性表达的式子仍用普通文字（如 H₂SO₄、CH₃CH₂OH），不必上图。'
].join('')

// STEM Notes 结构式图片 URL 的兜底：模型可能没对 SMILES 做 URL 编码
// （裸 `(` `)` 会被图片语法截断、裸 `#` 被 curl 当 fragment 丢掉）。
// 这里把 smiles= 后面那段重新编码；不是结构式 URL 就原样返回。纯函数，可测。
export function normalizeChemUrl(url) {
  const u = String(url || '')
  if (u.indexOf('stemnotes.app') < 0) return u
  const q = u.indexOf('smiles=')
  if (q < 0) return u
  const base = u.slice(0, q + 7) // 保留到 "smiles=" 为止
  let raw = u.slice(q + 7)
  const amp = raw.indexOf('&')
  const tail = amp >= 0 ? raw.slice(amp) : ''
  if (amp >= 0) raw = raw.slice(0, amp)
  // 已编码过（含 %）就不动，避免二次编码
  if (/%[0-9A-Fa-f]{2}/.test(raw)) return u
  // 只对会破坏 URL 的字符做编码。注意 encodeURIComponent 不编码 ( )（RFC 3986
  // 保留子分隔符），但裸括号会截断 markdown 图片语法，必须显式编成 %28 / %29。
  let enc = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (/[A-Za-z0-9_\-.]/.test(ch)) enc += ch
    else if (ch === '(') enc += '%28'
    else if (ch === ')') enc += '%29'
    else enc += encodeURIComponent(ch)
  }
  return base + enc + tail
}

// 组装发给 API 的 messages。
// imageUrlOf(path) 由调用方提供（同步返回 data URL 或 null），保持本函数可测。
// memoryText：压缩记忆的正文，作为第二条 system 跟在系统提示词后面。
export function buildApiMessages(messages, opts) {
  const o = opts || {}
  const max = typeof o.maxMessages === 'number' ? o.maxMessages : 24
  const list = trimMessages(messages, max)
  const out = []

  if (o.systemPrompt) out.push({ role: 'system', content: String(o.systemPrompt) })
  // 化学结构式渲染约定：作为一条独立 system 追加，不污染用户提示词。
  if (o.chemHint !== false) out.push({ role: 'system', content: CHEM_RENDER_HINT })
  // 记忆单独一条 system：混进系统提示词里会被"角色设定"那份冲淡，
  // 而且导出记录时也没法区分哪部分是记住的、哪部分是设定
  if (o.memoryText) out.push({ role: 'system', content: String(o.memoryText) })

  // 历史第一条会不会是 assistant：旧版本扮演模式的开场白就是角色先开口的。
  // 扮演模式已经移除，但导入进来的旧存档仍可能以 assistant 打头，这里继续兜住。
  // 直接把 assistant 打头发出去，有的模型会 400（要求 user 起头 / 严格交替），
  // 所以把它改写成一条 system 说明 —— 语义还在，格式也合规。
  let first = true
  for (let i = 0; i < list.length; i++) {
    const m = list[i]
    const imgs = (m.images || []).slice()
    if (m.role === 'user' && imgs.length) {
      const parts = []
      const text = String(m.content || '').trim()
      if (text) parts.push({ type: 'text', text: text })
      let resolved = 0
      for (let k = 0; k < imgs.length; k++) {
        const url = o.imageUrlOf ? o.imageUrlOf(imgs[k].path) : null
        if (url) { parts.push({ type: 'image_url', image_url: { url: url } }); resolved++ }
      }
      // 一张图都没能解析时退回纯文本，避免空 content 报错；
      // 连文本都没有就补一句占位：绝不能把整条消息丢掉，
      // 否则模型会完全无视这次输入（历史里凭空少一轮，回复驴唇不对马嘴）。
      if (parts.length === 1 && parts[0].type === 'text') out.push({ role: 'user', content: parts[0].text })
      else if (parts.length) out.push({ role: 'user', content: parts })
      else out.push({ role: 'user', content: '（' + imgs.length + ' 张图片读取失败，无法显示）' })
      first = false
      continue
    }
    const text = String(m.content || '')
    if (first && m.role === 'assistant') {
      if (text.trim()) out.push({ role: 'system', content: '对话是你自己先开的头，你当时说：\n' + text })
      first = false
      continue
    }
    first = false
    out.push({ role: m.role, content: text })
  }
  return out
}

export function lastAssistant(conv) {
  const msgs = (conv && conv.messages) || []
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') return msgs[i]
  return null
}

// ---------- 单句操作（重新生成 / 修改内容）----------
// 这两件事都是"从某条消息开始把后面的内容切掉"，切的边界只由角色和位置决定，
// 抽成纯函数才能被单测覆盖（组件里删错一格就是丢用户数据的 bug）。

export function findMessageIndex(messages, id) {
  const list = messages || []
  for (let i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return i
  return -1
}

// 重新生成：
//   assistant → 它自己及之后全删（keep = i），用前面最近的一条 user 当提问
//   user      → 保留它（keep = i+1），删掉之后那条回答，用它自己当提问
// 返回 null 表示不能操作（找不到 / 前面没有提问）。
export function planRegenerate(messages, id) {
  const list = messages || []
  const i = findMessageIndex(list, id)
  if (i < 0) return null
  const m = list[i]
  const tail = list.length - 1 - i
  if (m.role !== 'assistant') return { index: i, role: 'user', keep: i + 1, promptId: m.id, tail: tail, tailForPrompt: tail }
  let k = -1
  for (let j = i - 1; j >= 0; j--) {
    if (list[j] && list[j].role === 'user') { k = j; break }
  }
  if (k < 0) return null
  return { index: i, role: 'assistant', keep: i, promptId: list[k].id, tail: tail, tailForPrompt: tail }
}

// 修改内容：
//   assistant → 只改这段文字，后面的内容不动（keep = 全部）
//   user      → 改完要重跑，后面的内容全删
export function planEdit(messages, id) {
  const list = messages || []
  const i = findMessageIndex(list, id)
  if (i < 0) return null
  const m = list[i]
  const tail = list.length - 1 - i
  return {
    index: i,
    role: m.role,
    rerun: m.role === 'user',
    keep: m.role === 'user' ? i + 1 : list.length,
    tail: tail
  }
}

export function summarizeUsage(usage) {
  if (!usage) return ''
  const parts = []
  if (usage.prompt_tokens != null) parts.push('入 ' + usage.prompt_tokens)
  if (usage.completion_tokens != null) parts.push('出 ' + usage.completion_tokens)
  const d = usage.completion_tokens_details
  if (d && d.reasoning_tokens) parts.push('思考 ' + d.reasoning_tokens)
  if (usage.prompt_cache_hit_tokens) parts.push('缓存命中 ' + usage.prompt_cache_hit_tokens)
  return parts.join('  ·  ')
}
