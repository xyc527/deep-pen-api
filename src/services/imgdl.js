// 回答里的网络图片下载 + 转码（图片块 / 行内图片 run 的后端）
//
// 约束（真机验证过，见 skill native-capabilities.md §4.1）：
//   <image> 只认 png/jpg/gif，不认 webp；SVG 更没有转码工具（无 rsvg-convert/inkscape）。
// 所以网络图片必须：curl 下载到本地 → webp 用 ffmpeg 转成 png → file:// 加载。
//
// 性能（0.2.37 重写）：
//   旧实现在渲染函数里同步调 execShell（mkdir / rm / 起 curl），一条回答带几张图时
//   首帧会卡住几百毫秒甚至更久，用户感觉"一下载图片应用就很卡"。
//   现在的做法：
//     · 渲染函数只查内存缓存，下载一律 setTimeout 挪到渲染帧之外；
//     · 下载/转码/改名写成一个小 sh 脚本，**一次 execShell** 全部搞定（setsid 脱离）；
//     · 轮询只看 flag 文件（fs.stat，异步、无 shell），220ms 一次；
//     · 队列限并发 2，避免多张图同时起 curl/ffmpeg 抢 CPU。

import { execShell, shq, sleep, stat, readText, shellWorks } from './platform.js'
import { normalizeChemUrl } from '../lib/chat.js'

// 本地图片缓存目录（/userdisk 下，升级换包不丢）
const IMG_DIR = '/userdisk/Favorite/deepseek-pen/imgcache'
// 保存到相册的目录：系统相册根目录，**不建子文件夹**（用户明确要求）
export const ALBUM_DIR = '/userdisk/Pictures'

// 已下好的 URL → 本地路径 内存缓存（key 统一用 normalizeChemUrl 后的 URL）
const urlCache = {}
// 正在下载的 URL（防重复触发）
const inflight = {}
// 下载队列（限并发，避免一次回答里的图同时起一堆 curl/ffmpeg）
const queue = []
const MAX_PARALLEL = 2
let active = 0
// 缓存目录只建一次（旧实现每张图都要 mkdir + rm 两条 shell）
let dirReady = false
// 清理代次：每清一次 +1。正在轮询的下载看到它变了就立刻放弃，
// 否则那些任务会在清理后又把文件写回来、白等 30 秒超时
let cacheEpoch = 0

function ensureImgDir() {
  if (dirReady) return
  dirReady = true
  execShell('mkdir -p ' + shq(IMG_DIR) + ' 2>/dev/null; true')
}

// URL → 本地文件名（用 URL 的稳定哈希，避免非法字符/过长）
function urlKey(url) {
  const s = String(url || '')
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0
  return (h >>> 0).toString(36) + '_' + (s.length % 1000)
}

function guessExt(url) {
  const s = String(url || '').toLowerCase().split('?')[0].split('#')[0]
  if (s.slice(-4) === '.png') return 'png'
  if (s.slice(-4) === '.jpg' || s.slice(-5) === '.jpeg') return 'jpg'
  if (s.slice(-4) === '.gif') return 'gif'
  if (s.slice(-5) === '.webp') return 'webp'
  return 'img' // 未知，靠 ffmpeg 探类型
}

// 同步查询：URL 是否已下载好（返回 file:// 路径或空）。渲染时用，不触发下载。
export function getImagePath(url) {
  const u = normalizeChemUrl(String(url || ''))
  return urlCache[u] || ''
}

// 文件是否存在且非空（用 stat，避免 fs.exists 在部分固件上返回占位对象）
async function existsNonEmpty(path) {
  const st = await stat(path)
  return !!(st && st.size > 0)
}

// 下载并转码，返回 { ok, path }；path 是 file:// 绝对路径
export async function fetchImage(url) {
  const u = normalizeChemUrl(String(url || ''))
  if (!u) return { ok: false, error: '空图片地址' }
  if (!/^https?:\/\//.test(u)) return { ok: false, error: '不支持的非 http 图片地址' }

  // 内存缓存命中
  if (urlCache[u]) return { ok: true, path: urlCache[u] }

  // 本地已有，直接复用
  const key = urlKey(u)
  const ext = guessExt(u)
  const outPath = IMG_DIR + '/' + key + '.' + (ext === 'webp' || ext === 'img' ? 'png' : ext)
  const fileUrl = 'file://' + outPath
  if (await existsNonEmpty(outPath)) {
    urlCache[u] = fileUrl
    return { ok: true, path: fileUrl }
  }

  // 已在下载中，等它完成
  if (inflight[u]) {
    const done = await inflight[u]
    if (done) return { ok: true, path: fileUrl }
    return { ok: false, error: '图片下载失败' }
  }

  // 排进队列；真正干活在 pump 里，且整段用 setTimeout 挪出当前渲染帧
  const job = new Promise(function (resolve) {
    queue.push({
      run: () => downloadOne(u, key, ext, outPath),
      resolve: resolve
    })
    pump()
  })
  inflight[u] = job
  try {
    const ok = await job
    if (ok) {
      urlCache[u] = fileUrl
      return { ok: true, path: fileUrl }
    }
    return { ok: false, error: '图片下载失败' }
  } finally {
    delete inflight[u]
  }
}

function pump() {
  if (active >= MAX_PARALLEL) return
  const item = queue.shift()
  if (!item) return
  active++
  // 关键：把 shell 调用放到下一轮事件循环，别在渲染函数里同步执行
  setTimeout(function () {
    item.run().then(function (ok) {
      active--
      item.resolve(ok)
      pump()
    }).catch(function () {
      active--
      item.resolve(false)
      pump()
    })
  }, 0)
}

// 一个 URL 的完整流程：写脚本（curl → 转码/改名 → 落 flag）→ 起脚本 → 等 flag
async function downloadOne(u, key, ext, outPath) {
  // 没有 shell 的机型（A7/P5）起不了 curl，等 30 秒也是白等：直接判失败，
  // 界面按「图片加载失败」处理，别把队列和用户时间都耗在这里。
  if (!shellWorks()) return false
  ensureImgDir()
  const rawPath = IMG_DIR + '/' + key + '.raw'
  const flagPath = IMG_DIR + '/' + key + '.ok'
  const shPath = IMG_DIR + '/dl_' + key + '.sh'

  // curl 失败也要落 flag，否则 JS 要白等 30 秒
  const convert = (ext === 'webp' || ext === 'img')
    ? 'ffmpeg -y -i ' + shq(rawPath) + ' -frames:v 1 ' + shq(outPath) + ' 2>/dev/null'
    : 'mv -f ' + shq(rawPath) + ' ' + shq(outPath) + ' 2>/dev/null'
  // curl 非 0（超时/断网）时文件可能是半截，必须丢掉；否则 <image> 解码失败且不报错
  const script = '#!/bin/sh\n' +
    'curl -sS -L --connect-timeout 8 --max-time 25 -o ' + shq(rawPath) + ' ' + shq(u) + ' 2>/dev/null\n' +
    'if [ $? -eq 0 ] && [ -s ' + shq(rawPath) + ' ]; then\n' + convert + '\nfi\n' +
    'rm -f ' + shq(rawPath) + '\n' +
    'printf 1 > ' + shq(flagPath) + '\n' +
    'rm -f ' + shq(shPath) + '\n'

  // 一条命令：写脚本 + 后台起脚本。setsid 让 curl 脱离当前的 app 进程组，
  // 页面切走/被杀也不影响已经开始的下载。
  execShell('printf %s ' + shq(script) + ' > ' + shq(shPath) + '; setsid sh ' + shq(shPath))

  const deadline = Date.now() + 30000
  const epoch = cacheEpoch
  while (Date.now() < deadline) {
    // 用户点了「清理已下载图片」：这一轮结果作废，别再等下去
    if (cacheEpoch !== epoch) return false
    if (await existsNonEmpty(flagPath)) break
    await sleep(220)
  }
  const ok = await existsNonEmpty(outPath)
  // flag 留着也没用，下一次同名会覆盖；这里顺手清掉，失败也不管
  execShell('rm -f ' + shq(flagPath) + ' 2>/dev/null; true')
  if (!ok) dirReady = false // 目录可能被清掉了，下次重建
  return ok
}

// ---------- 保存到相册 ----------
// fileUrl 是渲染用的 file:// 路径；只复制到 /userdisk/Pictures 根目录，
// 不建任何子文件夹（用户明确要求）。
export async function saveToAlbum(fileUrl, nameHint) {
  const src = String(fileUrl || '').replace(/^file:\/\//, '')
  if (!src) return { ok: false, error: '没有图片路径' }
  if (!(await existsNonEmpty(src))) return { ok: false, error: '图片文件不存在' }
  const ext = (src.match(/\.(png|jpg|jpeg|gif)$/i) || [null, 'png'])[1].toLowerCase()
  let name = String(nameHint || '').replace(/[\\/:*?"<>|]/g, '_').trim()
  if (!name) name = 'deepseek_' + stamp()
  if (!/\.(png|jpg|jpeg|gif)$/i.test(name)) name += '.' + ext
  name = name.slice(0, 80) // 太长的文件名在相册里也看不清
  const dest = ALBUM_DIR + '/' + name
  execShell('mkdir -p ' + shq(ALBUM_DIR) + ' 2>/dev/null; cp -f ' + shq(src) + ' ' + shq(dest) + ' 2>/dev/null; true')
  // cp 是异步 shell，轮询一下目标文件（最多 3 秒）
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (await existsNonEmpty(dest)) return { ok: true, path: dest, name: name }
    await sleep(150)
  }
  return { ok: false, error: '保存失败（写不进相册目录）' }
}

function pad2(n) { return n < 10 ? '0' + n : String(n) }

function stamp() {
  const d = new Date()
  return String(d.getFullYear()) + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
    '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
}

// ---------- 查看器的放大视图 ----------
//
// 平台硬限制（0.2.38～0.2.47 逐档实测）：<image> 能画出来的尺寸有上限 ——
//   1872×420 正常、2808×630 与 3744×840 整块不画（纯黑，也不报错）。
// 也就是说「把 <image> 直接放大到 3 倍以上」这条路走不通：936×210 的图放到 3 倍
// 就黑屏（resize=contain / stretch / transform: scale 三种写法都试过，一样黑）。
//
// 所以放大改成**先裁切再显示**：用 ffmpeg 从原图裁出当前视野对应的源区域，
// 缩放成固定的 936×210 交给 <image>。元素尺寸恒定 → 永远不触上限；
// 8 倍时看到的是原图的真实像素，不是插值糊。
const sizeCache = {}

// 读图片原始像素尺寸。device 上有 ffmpeg，用 showinfo 把尺寸打到日志里再读回来
// （execShell 没有回显，只能落文件）。
export async function probeSize(filePath) {
  const p = String(filePath || '').replace(/^file:\/\//, '')
  if (!p) return null
  if (sizeCache[p]) return sizeCache[p]
  const log = IMG_DIR + '/probe.txt'
  execShell('mkdir -p ' + shq(IMG_DIR) + ' 2>/dev/null; ffmpeg -i ' + shq(p) +
    ' -vf showinfo -frames:v 1 -f null - 2> ' + shq(log) + '; true')
  const t = await readText(log, 4)
  execShell('rm -f ' + shq(log) + ' 2>/dev/null; true')
  const m = t && (t.match(/s:(\d{1,5})x(\d{1,5})/) || t.match(/(\d{1,5})x(\d{1,5})/))
  if (!m) return null
  const size = { w: parseInt(m[1], 10), h: parseInt(m[2], 10) }
  if (!(size.w > 0 && size.h > 0)) return null
  sizeCache[p] = size
  return size
}

// 裁切一张「视野图」：源图 (x,y,w,h) → 936×210 的 png，返回 file:// 路径。
// 文件名带自增序号：同名文件 <image> 不会重新加载。
let viewSeq = 0
export async function cropView(filePath, x, y, w, h, iw, ih) {
  const src = String(filePath || '').replace(/^file:\/\//, '')
  if (!src) return { ok: false, error: '没有图片路径' }
  const maxW = iw > 0 ? iw : Math.round(w)
  const maxH = ih > 0 ? ih : Math.round(h)
  const cw = Math.min(maxW, Math.max(1, Math.round(w)))
  const ch = Math.min(maxH, Math.max(1, Math.round(h)))
  // 取整后可能越界 1px，ffmpeg 会直接报错不生成文件 → 按原图尺寸再夹一次
  const cx = Math.max(0, Math.min(Math.round(x), Math.max(0, maxW - cw)))
  const cy = Math.max(0, Math.min(Math.round(y), Math.max(0, maxH - ch)))
  viewSeq++
  const out = IMG_DIR + '/iv_' + viewSeq + '.png'
  const vf = 'crop=' + cw + ':' + ch + ':' + cx + ':' + cy + ',scale=936:210:flags=lanczos'
  execShell('mkdir -p ' + shq(IMG_DIR) + ' 2>/dev/null; ffmpeg -y -i ' + shq(src) +
    ' -vf ' + shq(vf) + ' -frames:v 1 ' + shq(out) + ' 2>/dev/null; true')
  const deadline = Date.now() + 8000
  let ok = false
  while (Date.now() < deadline) {
    if (await existsNonEmpty(out)) { ok = true; break }
    await sleep(120)
  }
  // 只留最近两张：渲染中的那张不能删，所以退一张再清
  const old = IMG_DIR + '/iv_' + (viewSeq - 2) + '.png'
  execShell('rm -f ' + shq(old) + ' 2>/dev/null; true')
  if (!ok) return { ok: false, error: '放大视图生成失败' }
  return { ok: true, path: 'file://' + out }
}

// ---------- 图片缓存清理（设置 → 数据与备份 → 已下载图片）----------

// 缓存目录当前占用（字节）。execShell 没有回显，只能让 du 写文件再读回来。
export async function imageCacheSize() {
  ensureImgDir()
  const f = IMG_DIR + '/size.txt'
  execShell('du -sk ' + shq(IMG_DIR) + ' 2>/dev/null | cut -f1 > ' + shq(f) + '; true')
  const t = await readText(f, 3)
  const kb = parseInt(String(t || '').replace(/[^0-9]/g, ''), 10) || 0
  execShell('rm -f ' + shq(f) + ' 2>/dev/null; true')
  return kb * 1024
}

// 清空已下载的图片。返回清掉了多少字节（清理前的占用，统计失败是 0）。
//
// 四件事都要做，漏一件就会出现"清了但还在"：
//   1. 清 urlCache —— 否则渲染层还从内存映射里拿到已删文件的 file:// 路径，
//      图片全变空白且永远不会重下；
//   2. cacheEpoch++ —— 正在轮询的下载立刻收手，不会等满 30 秒；
//   3. 排队中的任务逐个 resolve(false) —— 否则 fetchImage 的 await 永远挂着，
//      并发槽位被永久占满；
//   4. 删完延迟再删一遍 —— curl/ffmpeg 是 setsid 起的独立进程，杀不掉，
//      它跑完仍会把成品写回目录，等它落盘后再清一次才干净。
export async function clearImageCache() {
  const bytes = await imageCacheSize()
  cacheEpoch++
  const ks = Object.keys(urlCache)
  for (let i = 0; i < ks.length; i++) delete urlCache[ks[i]]
  const ks2 = Object.keys(inflight)
  for (let i = 0; i < ks2.length; i++) delete inflight[ks2[i]]
  while (queue.length) {
    const it = queue.shift()
    try { it.resolve(false) } catch (e) { /* 已 resolve 过就算了 */ }
  }
  const ks3 = Object.keys(sizeCache)
  for (let i = 0; i < ks3.length; i++) delete sizeCache[ks3[i]]
  // viewSeq 不重置：查看器的文件名靠它自增，重名会让 <image> 认成同一张不刷新
  const wipe = 'rm -rf ' + shq(IMG_DIR) + '/* 2>/dev/null; true'
  execShell(wipe)
  dirReady = false
  setTimeout(function () { execShell(wipe) }, 1200)
  return { ok: true, bytes: bytes }
}

