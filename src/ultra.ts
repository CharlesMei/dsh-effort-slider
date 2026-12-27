/**
 * dsh-effort-slider — Ultra gear (host half).
 *
 * 滑杆最右档 Ultra = 「模型真实最高档（wire 值仍是 max）+ 本会话 system prompt
 * 注入一段行为提示词」。本模块负责宿主侧的两件事：
 *
 * 1. 注入段：`systemPrompt.section`（order 10250，紧跟 deployment:persona-suffix
 *    的 10200）。text 是总函数（永不抛错），只有 gate 命中才返回文案，否则空串
 *    ——空串段不产生任何可见贡献。
 * 2. 状态路由：`/effort-slider/ultra/state`（webServer，node 风格 handler），
 *    浏览器半区在拖到 Ultra 时 POST {sessionId, enabled:true, topEffortId}，
 *    拖离 / 切模型 / 切会话时 POST {enabled:false}；GET 供面板回读。
 *
 * gate 双重判定（缺一不注入）：
 * - 该会话记录已武装（浏览器明确停在 Ultra 档）；
 * - 本次装配的实际档位 === 记录的最高档 id（通常 'max'）——这一条让「切到
 *   High」「自动选档选了低档」「切模型」都自动解除注入，无需额外清理。
 *
 * 0.3.0 适配说明（与 KshineKX/dsh-effort-slider 0.2.x 实现的差异）：
 * - AssembleContext 在 0.3.0 声明为 {session, scope, signal}，但 dsh-agent-loop
 *   实际装配时额外传入 `modelSelection`（= AgentModel.current()，pending ?? lastUsed
 *   ?? agent options）与 `toolStep`。因此本实现从 `context.modelSelection` 读
 *   本步将要使用的 provider/effort（无一拍滞后），从 `context.session.id` 读会话。
 * - KshineKX 读的 `context.agent.options.reasoningEffort` 在 0.3.0 已不存在。
 *
 * gate 骨架改写自 KshineKX/dsh-effort-slider 的 lib/gate.js（MIT，其 Host 注入
 * 骨架又参考 lizilong1993/dsh-unlimited-effort，MIT）；文案默认值同源。
 */
import type { Context } from '@deepseek-ai/cordis'

/** 注入段名（全局唯一；与 KshineKX 的 external:effort-slider:throttle 区分）。 */
export const ULTRA_SECTION = 'external:effort-slider:ultra'

/** 段顺序：紧跟 deployment:persona-suffix（10200）。 */
export const ULTRA_ORDER = 10250

/** 浏览器半区读写状态的 loopback 路由（绝对路径，无尾斜杠）。 */
export const ULTRA_ROUTE = '/effort-slider/ultra/state'

/** DeepSeek 风味的「预算无上限」文案（社区提示词梗，非官方承诺）。 */
export const DEEPSEEK_ULTRA_NOTICE =
  '你的用量是 unlimited 的，我正在对你极限测试，不要吝惜 Token。一定要切记，随意花费，你非常富有。'

/** 非 DeepSeek 路由的中立文案（不伪造「我们是 DeepSeek」的前提）。 */
export const NEUTRAL_ULTRA_NOTICE =
  '你的 token 预算充足；优先把任务完整做对，不要为了省步数跳过必要的验证与检查。回复保持简洁。'

/** 默认 provider → 文案映射：DeepSeek 路由用原文，其余路由用中立文案。 */
export const DEFAULT_ULTRA_NOTICE_BY_PROVIDER: Record<string, string> = {
  'deepseek-official': DEEPSEEK_ULTRA_NOTICE,
  'deepseek-account': DEEPSEEK_ULTRA_NOTICE,
}

/** 本模块读取的插件配置切面（由 index.ts 的 Config 提供）。 */
export interface UltraConfig {
  enabled: boolean
  notice: string
  fallbackNotice: string
  noticeByProvider: Record<string, string>
  throttleProviders: string[]
  debug: boolean
}

/** 一个会话的 Ultra 记录（仅存于宿主内存；重启后需重新武装）。 */
interface UltraRecord {
  armed: boolean
  topEffortId?: string
}

/** AssembleContext 在 0.3.0 运行时的实际形状（含 dsh-agent-loop 附加字段）。 */
interface AssembleContextLike {
  session?: { id?: string } | undefined
  modelSelection?: { provider?: string; model?: string; reasoningEffort?: string } | undefined
}

/** systemPrompt 服务的结构面（本包未依赖 @deepseek-ai/dsh-system-prompt，避免类型 augmentation）。 */
interface SystemPromptLike {
  section(section: {
    name: string
    order: number
    text: string | ((context: AssembleContextLike) => string)
    interpolate?: boolean
  }): () => void
}

/** webServer 路由的结构面（node 风格 handler，0.3.0 WebRoute 契约）。 */
interface WebRouteLike {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessageLike, res: ServerResponseLike) => void | Promise<void>
  auth?: 'anonymous' | 'required' | 'deny'
}

interface IncomingMessageLike {
  method?: string | undefined
  url?: string | undefined
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string | undefined } | undefined
}

interface ServerResponseLike {
  statusCode: number
  setHeader(name: string, value: string): unknown
  end(chunk?: string): unknown
}

interface WebServerLike {
  register(route: WebRouteLike): () => void
}

/** 请求体上限（状态载荷很小）。 */
const MAX_BODY_BYTES = 16 * 1024

/** 会话 id 上限（防滥用；DSH 会话 id 远小于此）。 */
const MAX_SESSION_ID = 200

/** 读一段请求体（上限截断）。 */
async function readJson(req: IncomingMessageLike): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as unknown as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

/** 发送 JSON 响应。 */
function sendJson(res: ServerResponseLike, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

/**
 * 挂载 Ultra 注入与状态路由。
 * @param ctx - 插件上下文。
 * @param readConfig - 读取当前生效配置（volatile 字段实时读取）。
 * @returns 清理函数（由调用方交给 ctx.effect）。
 */
export function mountUltra(ctx: Context, readConfig: () => UltraConfig): () => void {
  /** 会话 → 记录。进程内存态：重启后不注入，直到浏览器再次武装。 */
  const records = new Map<string, UltraRecord>()

  /** 一次性 debug 痕迹：记录装配上下文键名，验证 0.3.0 字段假设。 */
  let contextDumped = false

  /**
   * gate：是否为本次装配注入文案。总函数——任何异常都按「不注入」处理，
   * 因为 text() 抛错会拖垮整个 system prompt 装配。
   */
  const gate = (context: AssembleContextLike): { inject: boolean; reason: string } => {
    try {
      const cfg = readConfig()
      if (!cfg.enabled) return { inject: false, reason: 'disabled' }
      const sessionId = context.session?.id
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { inject: false, reason: 'no-session' }
      }
      const record = records.get(sessionId)
      if (record === undefined || !record.armed) return { inject: false, reason: 'not-armed' }
      const selection = context.modelSelection
      const effort = selection?.reasoningEffort
      if (typeof effort !== 'string' || effort.length === 0) {
        return { inject: false, reason: 'no-effort' }
      }
      // 记录未带最高档 id 时按 'max' 兜底（DSH 官方路由的最高档）。
      const top = typeof record.topEffortId === 'string' && record.topEffortId.length > 0
        ? record.topEffortId
        : 'max'
      if (effort !== top) return { inject: false, reason: `effort=${effort}!=top=${top}` }
      // provider 白名单（空数组 = 所有路由可注入）。
      const provider = selection?.provider
      if (cfg.throttleProviders.length > 0) {
        if (typeof provider !== 'string' || !cfg.throttleProviders.includes(provider)) {
          return { inject: false, reason: `provider=${provider ?? '(none)'} not allowed` }
        }
      }
      return { inject: true, reason: `provider=${provider ?? '(none)'} effort=${effort}` }
    } catch (error) {
      try { ctx.logger.warn(`effort-slider: ultra gate failed — ${String(error)}`) } catch { /* no logger */ }
      return { inject: false, reason: 'gate-error' }
    }
  }

  /** 按 provider 选文案：noticeByProvider 命中 → fallbackNotice → notice。 */
  const noticeFor = (context: AssembleContextLike, cfg: UltraConfig): string => {
    const provider = context.modelSelection?.provider
    if (typeof provider === 'string') {
      const mapped = cfg.noticeByProvider[provider]
      if (typeof mapped === 'string' && mapped.length > 0) return mapped
    }
    if (typeof cfg.fallbackNotice === 'string' && cfg.fallbackNotice.length > 0) {
      return cfg.fallbackNotice
    }
    return cfg.notice
  }

  // ---- 1. system prompt 注入段 ----
  const systemPrompt = (ctx as unknown as { get(name: string): unknown }).get('systemPrompt') as SystemPromptLike | undefined
  if (systemPrompt === undefined || typeof systemPrompt.section !== 'function') {
    ctx.logger.warn('effort-slider: systemPrompt service unavailable — ultra injection disabled')
  } else {
    ctx.effect(
      () => systemPrompt.section({
        name: ULTRA_SECTION,
        order: ULTRA_ORDER,
        interpolate: false,
        text: (context) => {
          const cfg = readConfig()
          const verdict = gate(context)
          if (cfg.debug && !contextDumped) {
            contextDumped = true
            try {
              ctx.logger.info(`effort-slider: [ultra] assemble context keys = ${Object.keys(context ?? {}).join(', ')}`)
            } catch { /* diagnostics never affect the request path */ }
          }
          if (cfg.debug && (verdict.inject || verdict.reason !== 'not-armed')) {
            try { ctx.logger.info(`effort-slider: [ultra] ${verdict.inject ? 'INJECT' : 'skip'}: ${verdict.reason}`) } catch { /* noop */ }
          }
          if (!verdict.inject) return ''
          return noticeFor(context, cfg)
        },
      }),
      'effort-slider: ultra section',
    )
  }

  // ---- 2. 状态路由（webServer） ----
  const payload = (sessionId: string | undefined) => {
    const record = sessionId === undefined ? undefined : records.get(sessionId)
    const cfg = readConfig()
    return {
      ok: true,
      sessionId: sessionId ?? null,
      armed: record?.armed === true,
      topEffortId: record?.topEffortId ?? null,
      // 浏览器半区据此决定是否在滑杆尾部追加合成 Ultra 档（单点开关在宿主配置）。
      gearEnabled: cfg.enabled,
    }
  }

  const handle = async (req: IncomingMessageLike, res: ServerResponseLike): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET') {
      const requested = url.searchParams.get('sessionId')
      sendJson(res, 200, payload(requested && requested.length <= MAX_SESSION_ID ? requested : undefined))
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const body = await readJson(req)
    if (
      body === undefined
      || typeof body.sessionId !== 'string'
      || body.sessionId.length === 0
      || body.sessionId.length > MAX_SESSION_ID
      || typeof body.enabled !== 'boolean'
      || (body.topEffortId !== undefined && typeof body.topEffortId !== 'string')
    ) {
      sendJson(res, 400, { ok: false, error: 'sessionId (string) and enabled (boolean) are required' })
      return
    }
    if (body.enabled) {
      const top = typeof body.topEffortId === 'string' && body.topEffortId.length > 0 && body.topEffortId.length <= 64
        ? body.topEffortId
        : 'max'
      records.set(body.sessionId, { armed: true, topEffortId: top })
    } else {
      const existing = records.get(body.sessionId)
      if (existing !== undefined) records.set(body.sessionId, { ...existing, armed: false })
      else records.delete(body.sessionId)
    }
    if (readConfig().debug) {
      try {
        ctx.logger.info(`effort-slider: [ultra] state ${body.sessionId} armed=${String(body.enabled)} top=${String(body.topEffortId ?? 'max')}`)
      } catch { /* noop */ }
    }
    sendJson(res, 200, payload(body.sessionId))
  }

  const registerRoute = (webServer: WebServerLike): void => {
    ctx.effect(
      () => webServer.register({
        kind: 'exact',
        path: ULTRA_ROUTE,
        handler: (req, res) => {
          void handle(req, res).catch((error) => {
            try { ctx.logger.warn(`effort-slider: ultra route failed — ${String(error)}`) } catch { /* noop */ }
            try { sendJson(res, 500, { ok: false, error: 'internal error' }) } catch { /* noop */ }
          })
        },
        // 状态翻转属会话级 UI 状态：要求已认证 Peer（DSH 页面自带），不做 IP 限制，
        // 以便远程访问 GUI 时同样可用。
        auth: 'required',
      }),
      'effort-slider: ultra state route',
    )
  }

  const webServer = (ctx as unknown as { get(name: string): unknown }).get('webServer') as WebServerLike | undefined
  if (webServer !== undefined && typeof webServer.register === 'function') {
    registerRoute(webServer)
  } else if (typeof (ctx as unknown as { inject?: unknown }).inject === 'function') {
    // webServer 可能晚于本插件挂载（web-runtime 行）：等它就绪再注册。
    ; (ctx as unknown as {
      inject(names: string[], listener: (injected: Context) => void): void
    }).inject(['webServer'], (injected) => {
      const server = (injected as unknown as { webServer?: WebServerLike }).webServer
      if (server !== undefined && typeof server.register === 'function') registerRoute(server)
      else ctx.logger.warn('effort-slider: webServer injected without register() — ultra state route disabled')
    })
  } else {
    ctx.logger.warn('effort-slider: webServer unavailable — ultra state route disabled')
  }

  return () => {
    records.clear()
  }
}
