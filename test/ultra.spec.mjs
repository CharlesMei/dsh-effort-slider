/**
 * Ultra 档（合成档）宿主侧单测：注入 gate、按 provider 选文案、状态路由。
 * 运行：node test/ultra.spec.mjs
 */
import {
  DEFAULT_ULTRA_NOTICE_BY_PROVIDER,
  DEEPSEEK_ULTRA_NOTICE,
  NEUTRAL_ULTRA_NOTICE,
  ULTRA_ORDER,
  ULTRA_ROUTE,
  ULTRA_SECTION,
  mountUltra,
} from '../src/ultra.ts'

let failures = 0
function assert(cond, msg) {
  if (!cond) { failures++; console.error('FAIL:', msg) }
  else console.log('ok:', msg)
}

/** 搭一个最小宿主环境：捕获注册的 section 与 route。 */
function createHarness(overrides = {}) {
  const sections = []
  const routes = []
  const warns = []
  const cfg = {
    enabled: true,
    notice: DEEPSEEK_ULTRA_NOTICE,
    fallbackNotice: NEUTRAL_ULTRA_NOTICE,
    noticeByProvider: { ...DEFAULT_ULTRA_NOTICE_BY_PROVIDER },
    throttleProviders: [],
    debug: false,
    ...overrides,
  }
  const ctx = {
    logger: { info: () => {}, warn: (message) => warns.push(String(message)) },
    effect: (register) => register(),
    get: (name) => {
      if (name === 'systemPrompt') return { section: (section) => { sections.push(section); return () => {} } }
      if (name === 'webServer') return { register: (route) => { routes.push(route); return () => {} } }
      return undefined
    },
  }
  const cleanup = mountUltra(ctx, () => cfg)
  return { sections, routes, warns, cleanup, cfg }
}

/** 装配上下文：0.3.0 运行时形状（session + dsh-agent-loop 附加的 modelSelection）。 */
const assembly = (id, provider, effort) => ({
  session: { id },
  modelSelection: { provider, reasoningEffort: effort },
})

/** 最小 node 风格请求（readJson 按 AsyncIterable<Buffer> 消费）。 */
function fakeReq(method, body) {
  const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}))
  return {
    method,
    url: ULTRA_ROUTE,
    headers: {},
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield payload },
  }
}

/** 最小 node 风格响应。 */
function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(chunk) { this.body = String(chunk ?? '') },
    json() { return JSON.parse(this.body) },
  }
}

// ---- section 注册 ----
const h = createHarness()
assert(h.sections.length === 1, 'exactly one systemPrompt section registered')
const section = h.sections[0]
assert(section.name === ULTRA_SECTION, 'section name is external:effort-slider:ultra')
assert(section.order === ULTRA_ORDER && ULTRA_ORDER === 10250, 'section order 10250 (after persona-suffix 10200)')
assert(section.interpolate === false, 'section text is not interpolated')
assert(typeof section.text === 'function', 'section text is a provider function')

// ---- gate：未武装不注入 ----
assert(section.text(assembly('s1', 'deepseek-official', 'max')) === '', 'not armed: no injection at max')
assert(section.text(assembly('s1', 'deepseek-official', 'high')) === '', 'not armed: no injection at high')

// ---- route 注册 ----
assert(h.routes.length === 1, 'exactly one webServer route registered')
const route = h.routes[0]
assert(route.kind === 'exact' && route.path === ULTRA_ROUTE, 'route is exact /effort-slider/ultra/state')

// ---- GET：初始状态 + gearEnabled ----
let res = fakeRes()
await route.handler(fakeReq('GET'), res)
assert(res.statusCode === 200, 'GET returns 200')
let payload = res.json()
assert(payload.armed === false, 'GET reports armed=false before arming')
assert(payload.gearEnabled === true, 'GET reports gearEnabled from config')

// ---- POST 武装 ----
res = fakeRes()
await route.handler(fakeReq('POST', { sessionId: 's1', enabled: true, topEffortId: 'max' }), res)
assert(res.statusCode === 200 && res.json().armed === true, 'POST arms the session')

// ---- gate：武装后按档位/provider 判定 ----
assert(section.text(assembly('s1', 'deepseek-official', 'max')) === DEEPSEEK_ULTRA_NOTICE, 'armed + max + deepseek: budget notice injected')
assert(section.text(assembly('s1', 'deepseek-account', 'max')) === DEEPSEEK_ULTRA_NOTICE, 'deepseek-account uses the DeepSeek wording')
assert(section.text(assembly('s1', 'openai', 'max')) === NEUTRAL_ULTRA_NOTICE, 'other providers get the neutral notice')
assert(section.text(assembly('s1', 'deepseek-official', 'high')) === '', 'armed but effort below top: injection withheld')
assert(section.text(assembly('s2', 'deepseek-official', 'max')) === '', 'other sessions stay unarmed')

// ---- 非法请求 ----
res = fakeRes()
await route.handler(fakeReq('PUT'), res)
assert(res.statusCode === 405, 'non-GET/POST is rejected with 405')
res = fakeRes()
await route.handler(fakeReq('POST', { enabled: true }), res)
assert(res.statusCode === 400, 'POST without sessionId is rejected with 400')
res = fakeRes()
await route.handler(fakeReq('POST', { sessionId: 'x'.repeat(500), enabled: true }), res)
assert(res.statusCode === 400, 'oversized sessionId is rejected')

// ---- 解除武装 ----
res = fakeRes()
await route.handler(fakeReq('POST', { sessionId: 's1', enabled: false }), res)
assert(res.json().armed === false, 'POST disarms the session')
assert(section.text(assembly('s1', 'deepseek-official', 'max')) === '', 'disarmed: injection released')

// ---- 配置开关 ----
const h2 = createHarness({ enabled: false })
res = fakeRes()
await h2.routes[0].handler(fakeReq('GET'), res)
assert(res.json().gearEnabled === false, 'config disabled: gearEnabled=false')
res = fakeRes()
await h2.routes[0].handler(fakeReq('POST', { sessionId: 's1', enabled: true, topEffortId: 'max' }), res)
assert(h2.sections[0].text(assembly('s1', 'deepseek-official', 'max')) === '', 'config disabled: injection suppressed even when armed')

// ---- provider 白名单 ----
const h3 = createHarness({ throttleProviders: ['deepseek-official'] })
res = fakeRes()
await h3.routes[0].handler(fakeReq('POST', { sessionId: 's1', enabled: true, topEffortId: 'max' }), res)
assert(h3.sections[0].text(assembly('s1', 'deepseek-official', 'max')) !== '', 'allow-list: matching provider injects')
assert(h3.sections[0].text(assembly('s1', 'openai', 'max')) === '', 'allow-list: other providers withheld')

// ---- 卸载清理 ----
h.cleanup()
assert(section.text(assembly('s1', 'deepseek-official', 'max')) === '', 'cleanup clears armed records')

// ---- 上下文缺字段时不注入、不抛错 ----
assert(section.text({}) === '', 'empty assemble context: no injection, no throw')
assert(section.text(undefined) === '', 'undefined assemble context: no injection, no throw')

if (failures > 0) {
  console.error(`${failures} CHECK(S) FAILED`)
  process.exit(1)
}
console.log('ALL ULTRA CHECKS PASSED')
