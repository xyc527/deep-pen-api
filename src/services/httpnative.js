// 原生 HTTP 通道：给「没有 fs / 没有 execShell」的运行体用（A7 系列 uclibc-a、P5 等旧固件）。
//
// 背景：本应用默认用后台 curl 发请求（真流式、能拿状态码与响应头）。curl 要靠
// `global.Global.execShell` 起进程、请求体要靠 fs/shell 落盘 —— 这两样在 A7 上都不存在，
// 于是会卡在「请求体没写进存储」。这些机型唯一可用的网络出口是框架桥：
//   $falcon.jsapi.http.request({ url, method, header, data })
//
// 参数契约是 2026-11-29 在 HaaS UI 1.4.0 桌面模拟器上逐条实测出来的（不是猜的）：
//   - `header` 必须是**对象**（{'Content-Type': 'application/json', 'Authorization': ...}）；
//     传字符串 / 数组都被忽略，Content-Type 会退回 x-www-form-urlencoded。
//   - `data` 传**对象**；Content-Type 为 application/json 时框架把它 JSON 序列化后发出，
//     否则拼成 `k=v&k2=v2` 表单。传字符串会被二次编码（"{\"a\":1}"），不要用。
//   - 成功返回 { result: '<响应体字符串>' }；HTTP 非 2xx 时返回 { error: 3, result: '{"errorMessage":"curl ... resCode:401"}' }，
//     **没有状态码字段**，只能从 errorMessage 里正则抠 resCode。
//   - 没有增量回调：SSE 会等整段收完一次性给出（所以这里只做非流式请求）。
//   - 实测 40KB 请求体无截断；GET/POST 都能带自定义头。
//
// 兜底：若某些旧固件只认字符串形式的 header，第一次失败且报文提到解析问题时，
// 会再用 `K: V` 多行字符串重试一次（多一次请求，但只在失败时发生）。

import { nativeHttp } from './platform.js'

function errText(e) {
  if (!e) return 'unknown'
  if (typeof e === 'string') return e
  const parts = []
  if (e.errorMessage) parts.push(String(e.errorMessage))
  if (e.message) parts.push(String(e.message))
  if (!parts.length) {
    try { parts.push(JSON.stringify(e)) } catch (x) { parts.push(String(e)) }
  }
  return parts.join(' ')
}

// 把框架返回的 result 统一成文本：可能是字符串，也可能已经被解析成对象
function asText(v) {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'object') {
    try { return JSON.stringify(v) } catch (e) { return String(v) }
  }
  return String(v)
}

function statusFrom(msg) {
  const m = /resCode:\s*(\d+)/i.exec(String(msg || ''))
  return m ? parseInt(m[1], 10) : 0
}

// curl 的报错 → 人话（本机没有 curl 命令，但这些文案就是 libcurl 的）
function explainNative(msg) {
  const s = String(msg || '')
  if (/errorCode:\s*1\b/.test(s) || /unsupported protocol/i.test(s)) return '本机不支持该地址协议（HTTPS 不可用）'
  if (/errorCode:\s*28\b|timed out|Timeout/i.test(s)) return '连接超时，请检查网络'
  if (/errorCode:\s*6\b|Could not resolve|resolve host/i.test(s)) return '域名解析失败，请检查网络或服务地址'
  if (/errorCode:\s*7\b|Connection refused/i.test(s)) return '服务拒绝连接，请检查服务地址'
  if (/errorCode:\s*60\b|certificate|SSL/i.test(s)) return 'TLS 握手失败（证书校验不通过）'
  return s || '网络请求失败'
}

function withTimeout(promise, ms) {
  let timer = null
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), ms || 30000)
    Promise.resolve(promise).then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
  })
}

function headerVariants(headers) {
  const obj = {}
  const lines = []
  for (const k in headers) {
    if (!headers[k]) continue
    obj[k] = String(headers[k])
    lines.push(k + ': ' + String(headers[k]))
  }
  return { obj: obj, str: lines.join('\r\n') }
}

/**
 * 发一次请求（非流式）。
 * @returns {{status:number, body:string, error:string}} status=200 表示拿到响应体；
 *          非 0 表示服务端状态码；0 且 error 非空表示根本没连上。
 */
export async function nativeRequest(opts) {
  const http = nativeHttp()
  if (!http) return { status: 0, body: '', error: '本机没有 http 通道' }

  const method = String(opts.method || 'GET').toUpperCase()
  const hv = headerVariants(opts.headers || {})
  const base = {
    url: String(opts.url || ''),
    method: method,
    header: hv.obj
  }
  if (opts.body !== undefined && opts.body !== null && method !== 'GET') base.data = opts.body

  const timeoutMs = opts.timeoutMs || 30000
  let res = null
  let threw = null
  try {
    res = await withTimeout(http.request(base), timeoutMs)
  } catch (e) {
    threw = e
  }

  // 旧固件可能只认字符串 header：仅在「首次失败且报文像参数解析问题」时重试一次
  if (!res && threw && /parse|json|params|header/i.test(errText(threw))) {
    const retry = { url: base.url, method: method, header: hv.str }
    if (base.data !== undefined) retry.data = base.data
    try { res = await withTimeout(http.request(retry), timeoutMs) } catch (e) { threw = e }
  }

  if (!res) {
    const t = errText(threw)
    if (t === 'TIMEOUT' || /TIMEOUT/.test(t)) {
      return { status: 0, body: '', error: '请求超时（' + Math.round(timeoutMs / 1000) + 's 内没有响应）' }
    }
    return { status: 0, body: '', error: explainNative(t) }
  }

  const text = asText(res.result)
  if (res.error) {
    const status = statusFrom(text) || statusFrom(res.errorMessage) || 0
    if (status) return { status: status, body: text, error: text }
    return { status: 0, body: text, error: explainNative(text || errText(res.error)) }
  }
  return { status: 200, body: text, error: '' }
}
