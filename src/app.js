import { createApp } from './lib/app.js'
import { log, initLog, initPlatform, platformInfo } from './services/platform.js'
import { APP_VERSION } from './lib/appversion.js'
import { plan, setFit, DESIGN_W } from './lib/fit.js'

export default createApp({
  // 逻辑坐标已是 936×280（面板 280×936 + direction 90）。路线 A：宽度钉死交给
  // setViewPort(936) 铺满，整屏高度由页面按 stageH 内联注入。setViewPort 默认 0
  // 会在 onLaunch 里被覆盖成 plan() 的 viewPort（恒 936）。
  setViewPort: 0,
  onLaunch(options) {
    // 先探测宿主模块 fs / global。老固件、模拟器（HaaS UI 1.4.0）没有这两个模块，
    // 以前是顶层静态 import → 模块初始化阶段就抛，整页白/黑屏且无日志；
    // 现在改成运行时探测 + 降级，应用照常起来（P5「打开是黑的」就是这条）。
    initPlatform().then(() => {
      const pi = platformInfo()
      log('platform', 'fs=' + (pi.fs ? 1 : 0) + ' global=' + (pi.global ? 1 : 0) +
        (pi.err ? ' err=' + pi.err : ''))
    })
    // 日志初始化放最前面：后面每个页面出问题都要靠这份日志定位。
    // 不 await —— 首帧不该等文件 IO，sink 是同步设好的，await 之后的只有回灌旧日志。
    initLog(APP_VERSION)
    log('app launch', JSON.stringify(options || {}))

    // 机型能力快照：遇到「某机型打开是黑的」这类工单，第一眼看的就是这行。
    // 没有它就只能在 936×280 上猜；有它至少能确认 env 报的是不是 960×266 / 800×480。
    try {
      const e2 = ($falcon && $falcon.env) || {}
      // env 里还可能藏着真实屏宽（screenWidth / windowWidth / panelWidth…），
      // 光记 deviceWidth/Height 不够：P5 那台报的是 800×480（DIP 兜底值），
      // 真正该用哪个字段只能把 key 全打出来，下次反馈一眼就能比对。
      const ks = []
      for (const k in e2) ks.push(k)
      log('cap', 'env=' + e2.deviceWidth + 'x' + e2.deviceHeight +
        ' model=' + (e2.deviceModel || e2.model || '?') +
        ' fw=' + (e2.version || e2.systemVersion || '?') +
        ' vp=' + (typeof this.setViewPort === 'function' ? 1 : 0) +
        ' jsapi=' + ($falcon && $falcon.jsapi ? 1 : 0) +
        ' keys=' + ks.slice(0, 40).join('|'))
    } catch (err) {
      log('cap', 'error ' + String((err && err.message) || err))
    }

    // 多分辨率自适应 —— 路线 A：宽度铺满 + 纵向重排。
    // 宽度交给 setViewPort(936)：框架把 936 逻辑 px 等比铺满真实宽 W（无黑边）。
    // 只有「整屏高度」按真实宽高比重算 stageH = 936*H/W，页面根容器/全屏浮层
    // 内联注入 height:stageH，框架再按 k=W/936 放大回 H，正好铺满屏高。
    // 936×280 基准机 stageH=280 → 零变化；960×266 → stageH=259.35 铺满；900×300 → 312。
    // 必须在 onLaunch 里同步完成：框架在 onLaunch 返回后才读 this.viewPort。
    try {
      const env = ($falcon && $falcon.env) || {}
      const p = plan({ width: env.deviceWidth, height: env.deviceHeight })
      if (p.ok) {
        // 路线 A 恒调 setViewPort(936)：936×280 上 k=1 天然等于不缩放，零风险。
        // 不调的话窄屏（800 宽）会把 936px 的根容器原样排进去，右侧裁 136px。
        this.setViewPort(p.viewPort)
        setFit(p)
        log('fit', 'stageH=' + p.stageH + ' scale=' + p.scale +
          ' screen=' + p.w + 'x' + p.h + (p.apply ? '' : ' (design, zero-change)'))
      } else {
        // env 脏值 / 读不到：保持默认骨架（setFit 里的 936×280），不缩放。
        setFit(null)
        log('fit', 'screen-unknown, keep design ' + DESIGN_W)
      }
    } catch (e) {
      // 任何异常都不该影响启动，退回设计稿。setViewPort 缺失/抛错时页面仍读默认骨架。
      setFit(null)
      log('fit', 'error ' + String(e && e.message ? e.message : e))
    }
  },
  onShow() {
    log('app show')
  },
  onHide() {
    log('app hide')
  },
  // 框架抛上来的运行期异常：落盘一份。某些机型黑屏但拿不到任何日志，
  // 有了这条至少能看到「是不是 JS 报错、错在哪一行」。
  onError(err) {
    try {
      const msg = String((err && (err.message || err)) || err)
      const stack = String((err && err.stack) || '').slice(0, 260)
      log('app error', msg + (stack ? ' | ' + stack : ''))
    } catch (e) { /* 日志本身出错不能再抛 */ }
  }
})
