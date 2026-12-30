// @ts-check

import {
  escapeHtml,
  renderSafeMarkdown,
  sanitizeAvatarDataUri,
  sanitizeExternalUrl
} from './markdown.mjs'

/**
 * @typedef {import('../src/protocol.ts').InboxSnapshot} InboxSnapshot
 * @typedef {import('../src/protocol.ts').InboxItem} InboxItem
 * @typedef {import('../src/protocol.ts').InboxQuestion} InboxQuestion
 * @typedef {import('../src/protocol.ts').ActivePipelineItem} ActivePipelineItem
 * @typedef {import('../src/protocol.ts').CompletedPipelineItem} CompletedPipelineItem
 * @typedef {import('../src/protocol.ts').RelayNode} RelayNode
 * @typedef {import('../src/protocol.ts').WorkerPod} WorkerPod
 * @typedef {import('../src/protocol.ts').SubmitAnswer} SubmitAnswer
 * @typedef {import('../src/protocol.ts').FocusWorkerInput} FocusWorkerInput
 * @typedef {import('../src/protocol.ts').PipelineTokenBadgeSummary} PipelineTokenBadgeSummary
 * @typedef {import('../src/protocol.ts').PipelineTokenDiagnosisDetail} PipelineTokenDiagnosisDetail
 * @typedef {import('../src/protocol.ts').AgentsMdGuardrailRule} AgentsMdGuardrailRule
 * @typedef {import('../src/protocol.ts').RegisteredRepoOption} RegisteredRepoOption
 * @typedef {import('../src/protocol.ts').PreviewAgentsMdWriteResult} PreviewAgentsMdWriteResult
 * @typedef {import('../src/protocol.ts').AgentsMdWriteRulePreviewItem} AgentsMdWriteRulePreviewItem
 */

/**
 * @typedef {{
 *   plugin: {
 *     request: (name: any, input?: any) => Promise<any>
 *     on: (event: any, handler: (payload: any) => void) => { dispose: () => void }
 *   }
 *   storage?: {
 *     get: (key: string) => Promise<any>
 *     set: (key: string, value: any) => Promise<void>
 *   }
 *   settings?: {
 *     set: (key: string, value: any) => Promise<void>
 *   }
 *   shell?: {
 *     openExternal: (url: string) => Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>
 *   }
 * }} PanelBridgeLike
 */

/**
 * @typedef {{
 *   code: string
 *   message: string
 * }} PanelError
 */

/**
 * @typedef {{
 *   tone: 'success' | 'warning' | 'neutral'
 *   message: string
 * }} PanelNotice
 */

const STORAGE_KEY_COLLAPSED_ZONES = 'inbox.collapsedZones.v1'
const POLL_INTERVAL_OPTIONS = [5, 10, 15, 30, 60]
/** @typedef {'orca' | 'github' | 'minimal' | 'one-night'} ColorThemeId */
/** @type {readonly ColorThemeId[]} */
const COLOR_THEME_OPTIONS = ['orca', 'github', 'minimal', 'one-night']
/** @type {ColorThemeId} */
const DEFAULT_COLOR_THEME = 'orca'
/** @type {Record<string, ColorThemeId>} */
const LEGACY_COLOR_THEME_ALIASES = {
  classic: 'orca',
  restrained: 'minimal'
}
/** @type {Record<ColorThemeId, { label: string; description: string }>} */
const COLOR_THEME_META = {
  orca: {
    label: '跟随 Orca',
    description: '贴合宿主外观，四态清晰分明'
  },
  github: {
    label: 'GitHub',
    description: 'Primer 经典色板，一眼辨四态'
  },
  minimal: {
    label: '简约',
    description: '克制中性灰，长时间盯盘不累'
  },
  'one-night': {
    label: 'One Night',
    description: 'One Dark / Light 柔和夜色'
  }
}
const DEFAULT_GET_STATE_RETRY_DELAYS_MS = [80, 200, 450]
const AVATAR_HUES = [212, 162, 265, 28, 338, 190, 95, 45]

/**
 * @param {unknown} value
 * @returns {ColorThemeId | null}
 */
function resolveColorThemeInput(value) {
  if (typeof value === 'string') {
    if (COLOR_THEME_OPTIONS.includes(/** @type {ColorThemeId} */ (value))) {
      return /** @type {ColorThemeId} */ (value)
    }
    if (Object.prototype.hasOwnProperty.call(LEGACY_COLOR_THEME_ALIASES, value)) {
      return LEGACY_COLOR_THEME_ALIASES[value]
    }
  }
  return null
}

/**
 * @param {unknown} value
 * @returns {ColorThemeId}
 */
function normalizeColorTheme(value) {
  return resolveColorThemeInput(value) ?? DEFAULT_COLOR_THEME
}

/**
 * @typedef {{ key: string; desc: string; strong: boolean }} ExplainerRow
 * @typedef {{ title: string; rows: ExplainerRow[] } | { title: string; what: string; threshold: string; whyAmplify: string; causes: string; howToFix: string }} MetricExplainerEntry
 */
/**
 * @type {Record<string, MetricExplainerEntry>}
 */
const METRIC_EXPLAINERS = {
  kpiTotal: {
    title: '总计（输入+输出）口径说明',
    rows: [
      {
        key: '统计口径',
        desc: '整条任务链全部关联会话（含同一 Bot 多轮返修与旗下子 Worker）累计消耗的输入 Token 与输出 Token 之和。',
        strong: false
      },
      {
        key: '构成关系',
        desc: '总计 = 整链总输入 + 整链总输出（整链总输入已包含缓存命中复用的 cacheRead 部分，绝不重复累加）。',
        strong: true
      },
      {
        key: '阅读提示',
        desc: '仅按原始 Token 数量衡量技术上下文规模，不做任何厂商价格表或货币金额换算；带 ≈ 前缀代表部分节点采用估算口径。',
        strong: false
      }
    ]
  },
  kpiInput: {
    title: '整链总输入 Token 口径说明',
    rows: [
      {
        key: '统计口径',
        desc: '整条任务链各轮请求累计发送给模型的全部上下文输入（含系统提示词、历史对话、工具输出与当轮指令）。',
        strong: false
      },
      {
        key: '构成关系',
        desc: '整链总输入 = 未命中缓存的新增/冷输入（含缓存写入） + 整链缓存命中（cacheRead），每轮输入只统计一次。',
        strong: true
      },
      {
        key: '优化方向',
        desc: '同一会话每多一轮工具调用都会重传既有历史；改用按行切片读取、合并串行命令并适时拆棒交接可显著压降总输入。',
        strong: false
      }
    ]
  },
  kpiCacheRead: {
    title: '整链缓存命中 (cacheRead) 口径说明',
    rows: [
      {
        key: '统计口径',
        desc: '整链总输入中直接命中大模型 Prompt Cache 前缀复用、无需重算的输入 Token 绝对值与占总输入百分比。',
        strong: false
      },
      {
        key: '计算口径',
        desc: '括号内全量命中率 = 整链缓存命中 (cacheRead) ÷ 整链总输入（含各会话首呼冷启动；下方指标 ③ 另单独展示剔除首呼的热轮次命中率）。',
        strong: true
      },
      {
        key: '阅读提示',
        desc: '该数值是「整链总输入」的子集而非额外增量；命中率越高代表上下文前缀越稳定、历史复用越充分。',
        strong: false
      }
    ]
  },
  kpiOutput: {
    title: '整链总输出 Token 口径说明',
    rows: [
      {
        key: '统计口径',
        desc: '整条任务链各节点模型累计生成的全部输出 Token 总量。',
        strong: false
      },
      {
        key: '构成关系',
        desc: '整链总输出 = 可见回复/工具调用参数 Token + 推理模型内部产生的 Thinking（隐藏思考链）Token。',
        strong: true
      },
      {
        key: '优化方向',
        desc: '纯代码检索、文件扫描与结构化归档等确定性子任务优先选用轻量模型或调低推理强度，减少不必要的隐藏思考输出。',
        strong: false
      }
    ]
  },
  over200k: {
    title: '指标 ①：>200k tokens 超长上下文调用（底座 vs 本窗净增）',
    what: '单次请求发给模型的总输入（含历史对话与缓存读取）跨过 200,000 tokens 水位线的调用次数与最高峰值，同时拆分展示「入窗首呼底座 / 本窗净增膨胀 / 净未缓存输入（uncached + cacheWrite）」。',
    threshold: '参考为 0 次；排查时须区分“老会话历史底座”与“本任务自身净增膨胀”，若同时间窗检出多事项混切也会显式标注。',
    whyAmplify:
      '主流大模型一旦跨过 200k 线，单次计费/配额权重会直接跳档翻倍，且后续每一次工具调用都会携带这团庞大历史重复计入！',
    causes: '常驻会话携带存量历史底座、一次性读入完整大文件/长日志、多轮返修全部堆在同一个会话里。',
    howToFix:
      '优先用脚本/CLI 参数收窄单次注入（如行切片、字段投影）；若为本任务自身大幅净增，在阶段边界主动收口交接或拆给轻量独立子代理。'
  },
  llmCalls: {
    title: '指标 ②：LLM 呼叫次数（按任务类型参考水位 · 结合净冷输入）',
    what: '整条任务链总呼叫数与单节点（单会话）最高呼叫峰值，结合净冷输入（uncached + cacheWrite）综合评估，不设一刀切 25 呼硬红线。',
    threshold:
      '常规研发/协调节点参考水位 ~25 次（净冷输入低且高缓存复用时不误报）；UI/真机体验实测类节点（体验官/实测）参考水位 ~40 次。',
    whyAmplify:
      'Agent 在同一会话每调一次工具就会重传该会话此前全部上下文，若伴随高净冷输入会放大消耗；跨站交接给新会话则会重置上下文基数。',
    causes: '单个会话内一次只读一个文件/跑一条小命令（未并行批处理），或遇到报错在同一会话重复试错。',
    howToFix:
      '优先通过 1-Call 聚合脚本合并只读探查与校验门禁，并在同轮并行调用独立搜索与文件读取。'
  },
  cacheHit: {
    title: '指标 ③：Prompt Cache 热轮次缓存命中率 & 断层三分桶',
    what: '剔除各独立会话首呼冷启动后的「热轮次缓存复用比例」（副标保留含首呼全量命中率对照），并将断层拆分为「长停顿自然冷却 / 短间隔异常掉率 / 时间戳缺失」三分桶，准确标注当轮未命中冷输入。',
    threshold: '存在热轮次的会话参考热轮次命中率 > 70%，且短间隔异常掉率（Δt <= 5 分钟）为 0 次。',
    whyAmplify:
      '命中缓存的输入开销仅为冷输入的约 1/10；若在 5 分钟短间隔热执行期内发生异常掉率，几十上百 k 历史上下文会退化为昂贵的冷输入重算。',
    causes:
      'Δt > 5 分钟属长停顿自然冷却（跨 Needs you 审批或子任务等待属 Orca 正常会话绑定机制，予以免责提示）；Δt <= 5 分钟骤降则疑似前缀变化或后端缓存路由漂移；缺少时间戳则单独归入时间戳缺失分桶。',
    howToFix:
      '优先排查短间隔异常掉率：移除系统提示词中的每轮动态时间戳/随机串以锁定前缀，或确认是否存在后端缓存路由漂移。'
  },
  spikes: {
    title: '指标 ④：单步上下文“突刺”（>=10k 按轮次归因）',
    what: '相邻调用净增 >=10,000 tokens 的上下文激增轮次。单轮多工具并行时展示为“同轮并行候选工具集（N 个工具合计 +Xk）”并分别标注各工具自身实测体积，不把整轮差值假归因给小工具。',
    threshold: '单次工具返回参考 < 10k tokens。',
    whyAmplify:
      '某轮塞进一段 60k 的未过滤日志，后面如果还有 20 轮工具调用，这段脏数据就会在历史里被反复重传 20 遍（累计多烧 120 万 tokens）。',
    causes:
      '全量 cat/read 大体积 JSON 或构建产物、git diff 无路径限制、抓取完整网页 DOM、查询数据库未加 LIMIT 分页。',
    howToFix:
      '优先用脚本/CLI 参数过滤（rg -n / jq / --limit / 行切片），大输出落盘临时文件后仅回传精简摘要。'
  },
  modelThinking: {
    title: '指标 ⑤：模型档位 & 输出/思考 Token 占比',
    what: '各接力节点实际运行的模型档位（轻量/标准/重型），以及总输出中隐藏推理（Thinking）所占比例。',
    threshold:
      '高复杂度架构/排障用主力推理模型；确定性检索、文档整理与归档优先用轻量模型（如 flash / haiku / mini）。',
    whyAmplify:
      '输出 Token（包括看不见的 Thinking 推理过程）开销权重远高于输入，且重型旗舰模型与轻量模型档位差距可达数倍至十余倍。',
    causes:
      '所有子代理与常规搬运节点一律默认继承重型高推理档位（杀鸡用牛刀），简单格式转换也耗费大量隐藏思考。',
    howToFix:
      '在子代理派发与 Bot 配置中分层：代码检索、文件扫描、格式归档显式指定 flash/mini 轻量模型或调低 reasoning effort。'
  }
}

/**
 * @param {string} nodeLabel
 * @returns {boolean}
 */
function isExperientialNodeLabel(nodeLabel) {
  return /体验官|实测/i.test(String(nodeLabel || ''))
}

/**
 * @param {string} nodeLabel
 * @param {number} llmCalls
 * @param {number | null} [netUncachedInputTokens]
 * @returns {{ isExperiential: boolean; healthyMax: number; warningMax: number; tone: 'healthy' | 'warning' | 'danger'; severity: 0 | 1 | 2 }}
 */
function evaluateNodeCallSeverity(nodeLabel, llmCalls, netUncachedInputTokens) {
  const isExperiential = isExperientialNodeLabel(nodeLabel)
  const healthyMax = isExperiential ? 40 : 25
  const warningMax = isExperiential ? 60 : 40
  const hasNetCold =
    typeof netUncachedInputTokens === 'number' &&
    Number.isFinite(netUncachedInputTokens) &&
    netUncachedInputTokens >= 0
  if (llmCalls > warningMax) {
    if (hasNetCold && netUncachedInputTokens < 40_000) {
      return { isExperiential, healthyMax, warningMax, tone: 'warning', severity: 1 }
    }
    return { isExperiential, healthyMax, warningMax, tone: 'danger', severity: 2 }
  }
  if (llmCalls > healthyMax) {
    if (hasNetCold && netUncachedInputTokens < 40_000) {
      return { isExperiential, healthyMax, warningMax, tone: 'healthy', severity: 0 }
    }
    return { isExperiential, healthyMax, warningMax, tone: 'warning', severity: 1 }
  }
  return { isExperiential, healthyMax, warningMax, tone: 'healthy', severity: 0 }
}

/**
 * @param {PipelineTokenBadgeSummary | null | undefined} badge
 * @returns {string}
 */
function buildTokenBadgeSignature(badge) {
  if (!badge) {
    return 'none'
  }
  return [
    badge.tone,
    badge.llmCalls,
    badge.peakNodeCalls ?? 'na',
    badge.peakNodeLabel ?? '',
    badge.callAlertTone ?? '',
    badge.totalInputTokens,
    badge.totalOutputTokens,
    badge.totalCacheReadTokens ?? 'na',
    badge.peakContextTokens,
    badge.over200kCalls,
    badge.cacheHitRate ?? 'na',
    badge.overallCacheHitRate ?? 'na',
    badge.warmLlmCalls ?? 'na',
    badge.ttlCacheDropCount ?? 0,
    badge.hotCacheBreakCount ?? 0,
    badge.spikeCount,
    badge.isEstimated ? '1' : '0',
    (badge.alerts ?? []).join(','),
    badge.reusedSessionCount ?? 0,
    (badge.reusedPrimaryTaskKeys ?? []).join(',')
  ].join('|')
}

/**
 * @param {string | null | undefined} primaryTaskKey
 * @returns {string}
 */
function formatReusedSessionHintText(primaryTaskKey) {
  const cleanKey =
    typeof primaryTaskKey === 'string' && primaryTaskKey.trim() ? primaryTaskKey.trim() : ''
  return cleanKey
    ? `复用协调会话 · Token 已计入主链路 ${cleanKey}（不重复计费）`
    : '复用协调会话 · Token 已计入主链路（不重复计费）'
}

/**
 * @param {number} n
 * @returns {string}
 */
function formatCompactTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    return '0'
  }
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`
  }
  return String(Math.round(n))
}

/**
 * @param {'light' | 'standard' | 'heavy' | 'unknown'} tier
 * @returns {{ label: string; cls: string }}
 */
function describeModelTier(tier) {
  if (tier === 'heavy') return { label: '重型', cls: 'tier-heavy' }
  if (tier === 'light') return { label: '轻量', cls: 'tier-light' }
  if (tier === 'standard') return { label: '标准', cls: 'tier-standard' }
  return { label: '未知', cls: 'tier-unknown' }
}

/**
 * @param {unknown} raw
 * @returns {{ active?: boolean; waiting?: boolean; completed?: boolean } | null}
 */
function parseCollapsedZonesPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const obj = /** @type {Record<string, unknown>} */ (raw)
  /** @type {{ active?: boolean; waiting?: boolean; completed?: boolean }} */
  const out = {}
  if (typeof obj.active === 'boolean') {
    out.active = obj.active
  }
  if (typeof obj.waiting === 'boolean') {
    out.waiting = obj.waiting
  }
  if (typeof obj.completed === 'boolean') {
    out.completed = obj.completed
  }
  return out
}

/**
 * @returns {Storage | null}
 */
function getBrowserLocalStorage() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null
  }
  try {
    return window.localStorage ?? null
  } catch {
    return null
  }
}

/**
 * @returns {{ active?: boolean; waiting?: boolean; completed?: boolean } | null}
 */
function readLocalCollapsedZones() {
  try {
    const ls = getBrowserLocalStorage()
    if (!ls) {
      return null
    }
    const raw = ls.getItem(STORAGE_KEY_COLLAPSED_ZONES)
    if (!raw) {
      return null
    }
    return parseCollapsedZonesPayload(JSON.parse(raw))
  } catch {
    return null
  }
}

/**
 * @param {{ active: boolean; waiting: boolean; completed: boolean }} zones
 */
function writeLocalCollapsedZones(zones) {
  try {
    const ls = getBrowserLocalStorage()
    if (!ls) {
      return
    }
    ls.setItem(STORAGE_KEY_COLLAPSED_ZONES, JSON.stringify(zones))
  } catch {
    // Sandboxed frames without allow-same-origin may throw SecurityError; safely ignore.
  }
}

/**
 * @param {string} seed
 * @returns {number}
 */
function pickAvatarHue(seed) {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return AVATAR_HUES[hash % AVATAR_HUES.length]
}

/**
 * @param {string} displayName
 * @returns {string}
 */
function extractAvatarInitial(displayName) {
  const trimmed = (displayName || '').trim()
  if (!trimmed) {
    return 'B'
  }
  const chars = Array.from(trimmed)
  return (chars[0] || 'B').toUpperCase()
}

/**
 * @param {number | null | undefined} atMs
 * @param {number} nowMs
 * @returns {string}
 */
export function formatRelativeTime(atMs, nowMs) {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) {
    return '--'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000))
  if (diffSec < 15) {
    return '刚刚'
  }
  if (diffSec < 60) {
    return `${diffSec}s`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${diffMin}m`
  }
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) {
    return `${diffHr}h`
  }
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d`
}

/**
 * @param {unknown} err
 * @returns {PanelError}
 */
function toPanelError(err) {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const hostErr = /** @type {{ code?: unknown; message?: unknown }} */ (err)
    const code = typeof hostErr.code === 'string' && hostErr.code ? hostErr.code : 'action_failed'
    const message =
      typeof hostErr.message === 'string' && hostErr.message ? hostErr.message : code
    return { code, message }
  }
  if (err instanceof Error) {
    return { code: 'action_failed', message: err.message }
  }
  return { code: 'action_failed', message: '操作失败，请稍后重试。' }
}

/**
 * @param {unknown} candidate
 * @returns {candidate is InboxSnapshot}
 */
function isValidSnapshotObject(candidate) {
  return Boolean(
    candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      Array.isArray(/** @type {Record<string, unknown>} */ (candidate).items)
  )
}

/**
 * @param {PanelError} err
 * @returns {boolean}
 */
function isNonRetryableGetStateError(err) {
  return (
    err.code === 'capability_denied' ||
    err.code === 'consent_required' ||
    err.code === 'not_permitted' ||
    err.code === 'unknown_method'
  )
}

/**
 * Translates raw internal host-bridge errors (such as `inbox.getState answered with a non-JSON value`)
 * into friendly, actionable Chinese messages so raw bridge internals never leak to end users.
 * @param {PanelError} err
 * @param {'load' | 'refresh'} mode
 * @returns {PanelError}
 */
function formatUserFacingSyncError(err, mode) {
  const msg = String(err.message || '')
  const isRawBridgeSerializationError =
    /answered with a non-JSON value|answered with an invalid snapshot|contains an unsupported value|has more than .* objects|exceeds .* levels of nesting/i.test(
      msg
    )
  if (isRawBridgeSerializationError) {
    return {
      code: err.code,
      message:
        mode === 'load'
          ? '收件箱状态同步暂时异常，请点击「重试」重新加载。'
          : '收件箱后台同步暂时未就绪，已保留当前列表与批复草稿，可稍后重试。'
    }
  }
  if (
    mode === 'refresh' &&
    /worker exited before responding|worker disconnected|worker did not become ready/i.test(msg)
  ) {
    return {
      code: err.code,
      message: '后台服务正在唤醒重连，已保留当前列表与批复草稿，请稍后重试。'
    }
  }
  return err
}

/**
 * @param {PanelError | null} err
 * @param {string | null} pollError
 * @returns {boolean}
 */
function isPermissionOrUnavailable(err, pollError) {
  if (err) {
    if (
      err.code === 'capability_denied' ||
      err.code === 'consent_required' ||
      err.code === 'not_permitted' ||
      err.code === 'unavailable'
    ) {
      return true
    }
  }
  if (pollError) {
    return /capability_denied|consent_required|not_permitted|权限未就绪|未检测到本机 orca CLI/.test(
      pollError
    )
  }
  return false
}

/**
 * @returns {string}
 */
function makeSubmissionId() {
  const cryptoObj = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * @param {string} rawTitle
 * @param {string | null | undefined} taskKey
 * @returns {string}
 */
function cleanDisplayTitle(rawTitle, taskKey) {
  let clean = (rawTitle || '').trim()
  if (taskKey) {
    const tag = `[${taskKey}]`
    if (clean.startsWith(tag)) {
      const stripped = clean.slice(tag.length).trim()
      if (stripped) {
        clean = stripped
      }
    }
  }
  return clean || rawTitle || '未命名事项'
}

/**
 * @param {readonly InboxItem[]} items
 * @returns {InboxItem[]}
 */
function sortItemsDesc(items) {
  return [...items].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    if (b.askedAt !== a.askedAt) {
      return b.askedAt - a.askedAt
    }
    return b.number - a.number
  })
}

/**
 * @param {InboxItem['triggerKind']} [triggerKind]
 */
function describeFallbackOrigin(triggerKind) {
  if (triggerKind === 'automation') {
    return {
      roleKind: /** @type {const} */ ('automation'),
      displayName: '定时任务',
      summary: '触发定时巡检/自动调度'
    }
  }
  if (triggerKind === 'system') {
    return {
      roleKind: /** @type {const} */ ('system'),
      displayName: '自动化触发',
      summary: '触发自动调度'
    }
  }
  return {
    roleKind: /** @type {const} */ ('owner'),
    displayName: '你',
    summary: '发起需求'
  }
}

/**
 * Normalizes optional remote `server` metadata (`{ name, on }`) on a Bot / Item / RelayNode.
 * @param {{ name?: unknown; on?: unknown } | null | undefined} server
 * @returns {{ name: string; on: string; title: string } | null}
 */
function resolveRemoteServerMeta(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    return null
  }
  const rawOn = typeof server.on === 'string' ? server.on.trim() : ''
  const rawName = typeof server.name === 'string' ? server.name.trim() : ''
  const on = rawOn || rawName
  if (!on || on.toLowerCase() === 'local') {
    return null
  }
  const name = rawName || on
  const title = name !== on ? `${name} (${on})` : on
  return { name, on, title }
}

/**
 * Ensures every Needs You card has a deterministic serial relay chain (fallback `你 ──▶ CurrentBot`).
 * @param {InboxItem} item
 * @returns {RelayNode[]}
 */
function ensureNeedsYouChain(item) {
  if (Array.isArray(item.relayChain) && item.relayChain.length > 0) {
    return item.relayChain
  }
  const origin = describeFallbackOrigin(item.triggerKind)
  const itemRemote = resolveRemoteServerMeta(item.server)
  return [
    {
      nodeId: 'origin:0',
      roleKind: origin.roleKind,
      botId: null,
      displayName: origin.displayName,
      visualState: 'completed',
      round: 1,
      chatId: null,
      chatAvailable: false,
      handedOffAt: item.askedAt,
      handoffSummary: origin.summary,
      assignmentSummary: origin.summary,
      outputMarkdown: null,
      links: []
    },
    {
      nodeId: `${item.botId}:1`,
      roleKind: 'bot',
      botId: item.botId,
      displayName: item.botName,
      ...(itemRemote ? { server: { name: itemRemote.name, on: itemRemote.on } } : {}),
      visualState: 'waiting_owner',
      round: 1,
      chatId: item.chatId,
      chatAvailable: true,
      handedOffAt: item.askedAt,
      handoffSummary: item.title,
      assignmentSummary: cleanDisplayTitle(item.title, item.taskKey),
      outputMarkdown: item.context || null,
      links: item.externalLinks ?? [],
      workerPods: item.workerPods ?? []
    }
  ]
}

/**
 * Normalizes legacy cached `visualState: "active"` (from v0.2.0) to `"working"`.
 * @param {RelayNode['visualState'] | 'active'} visualState
 * @returns {RelayNode['visualState']}
 */
function normalizeVisualState(visualState) {
  return visualState === 'active' ? 'working' : visualState
}

/**
 * Counts running vs settled child workers on a RelayNode.
 * @param {readonly WorkerPod[] | undefined} pods
 * @returns {{ runningCount: number; settledCount: number }}
 */
function countWorkerPods(pods) {
  let runningCount = 0
  let settledCount = 0
  for (const pod of pods ?? []) {
    if (pod.status === 'running') {
      runningCount++
    } else if (
      pod.status === 'completed' ||
      pod.status === 'failed' ||
      pod.status === 'stopped'
    ) {
      settledCount++
    }
  }
  return { runningCount, settledCount }
}

/**
 * Checks whether a RelayNode represents the card's own Needs You approvalItem.
 * Prefers exact `itemNumber` matching; falls back to `botId` + `chatId` for legacy v0.4.0 caches.
 * @param {RelayNode | null | undefined} node
 * @param {InboxItem | null | undefined} approvalItem
 * @returns {boolean}
 */
function doesNodeMatchApprovalItem(node, approvalItem) {
  if (!node || !approvalItem || node.roleKind !== 'bot') {
    return false
  }
  const nodeEnv = resolveRemoteServerMeta(node.server)?.on ?? null
  const itemEnv = resolveRemoteServerMeta(approvalItem.server)?.on ?? null
  if (nodeEnv !== itemEnv) {
    return false
  }
  if (typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)) {
    return node.itemNumber === approvalItem.number
  }
  if (node.botId !== approvalItem.botId) {
    return false
  }
  if (node.chatId && approvalItem.chatId && node.chatId !== approvalItem.chatId) {
    return false
  }
  return true
}

/**
 * AC-04 Frontline Focus Priority:
 * For `needs` cards: card's own approvalItem node first; otherwise
 * waiting_owner (needs_you) > working / active child Worker > in_progress > most downstream waiting > tail
 * @param {'needs' | 'active' | 'waiting' | 'completed'} zone
 * @param {readonly RelayNode[]} chain
 * @param {InboxItem | null} [approvalItem]
 * @returns {string | null}
 */
function pickDefaultNodeId(zone, chain, approvalItem) {
  if (!chain || chain.length === 0) {
    return null
  }
  if (zone === 'completed') {
    return chain[chain.length - 1].nodeId
  }

  if (zone === 'needs' && approvalItem) {
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i]
      if (
        (normalizeVisualState(n.visualState) === 'waiting_owner' || n.itemStatus === 'needs_you') &&
        doesNodeMatchApprovalItem(n, approvalItem)
      ) {
        return n.nodeId
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      if (doesNodeMatchApprovalItem(chain[i], approvalItem)) {
        return chain[i].nodeId
      }
    }
  }

  /** @type {Array<(n: RelayNode) => boolean>} */
  const priorityTiers = [
    (n) => normalizeVisualState(n.visualState) === 'waiting_owner' || n.itemStatus === 'needs_you',
    (n) =>
      normalizeVisualState(n.visualState) === 'working' ||
      (n.workerPods ?? []).some((p) => p.status === 'running'),
    (n) => n.itemStatus === 'in_progress',
    (n) => normalizeVisualState(n.visualState) === 'waiting' || n.itemStatus === 'waiting'
  ]

  for (const matchesTier of priorityTiers) {
    for (let i = chain.length - 1; i >= 0; i--) {
      if (matchesTier(chain[i])) {
        return chain[i].nodeId
      }
    }
  }

  return chain[chain.length - 1].nodeId
}

const SVG_CHEVRON_RIGHT_12 =
  '<svg class="zone-chevron-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"></path></svg>'
const SVG_USER_13 =
  '<svg class="avatar-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"></circle><path d="M5 20a7 7 0 0 1 14 0"></path></svg>'
const SVG_CLOCK_12 =
  '<svg class="icon-clock-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>'
const SVG_LINK_12 =
  '<svg class="badge-link-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>'
const SVG_CHEVRON_RIGHT_11 =
  '<svg class="badge-chevron-right" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"></path></svg>'
const SVG_ARROW_LEFT_13 =
  '<svg class="dv-back-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"></path></svg>'
const SVG_DIAG_12 =
  '<svg class="pop-diag-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4"></path></svg>'
const SVG_COPY_12 =
  '<svg class="opt-btn-svg" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.5"></rect><path d="M3 11V3.5A1.5 1.5 0 0 1 4.5 2H11"></path></svg>'
const SVG_LAUNCH_12 =
  '<svg class="opt-btn-svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3h7v7"></path><path d="M10 14 21 3"></path><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"></path></svg>'

/**
 * Pure geometry calculator for the floating Token Health Popover (Option A).
 * Right-aligns to the trigger pill's right edge, flips upward when bottom viewport space
 * is insufficient, clamps horizontally within viewport margins, and reports `visible: false`
 * when the anchor pill has scrolled completely outside the viewport.
 *
 * @param {{ left: number; right: number; top: number; bottom: number; width: number; height: number }} anchorRect
 * @param {{ width: number; height: number }} popoverSize
 * @param {{ width: number; height: number }} viewport
 * @param {{ gap?: number; margin?: number; minHeight?: number }} [opts]
 * @returns {{ visible: boolean; placement: 'bottom' | 'top'; left: number; top: number; maxHeight: number }}
 */
export function computeTokenPopoverPosition(anchorRect, popoverSize, viewport, opts = {}) {
  const gap = typeof opts.gap === 'number' && Number.isFinite(opts.gap) ? opts.gap : 8
  const margin = typeof opts.margin === 'number' && Number.isFinite(opts.margin) ? opts.margin : 12
  const minHeight =
    typeof opts.minHeight === 'number' && Number.isFinite(opts.minHeight) ? opts.minHeight : 160

  const vw = Math.max(240, Number.isFinite(viewport?.width) ? viewport.width : 360)
  const vh = Math.max(240, Number.isFinite(viewport?.height) ? viewport.height : 640)

  if (
    !anchorRect ||
    (anchorRect.width === 0 && anchorRect.height === 0) ||
    anchorRect.bottom < 0 ||
    anchorRect.top > vh ||
    anchorRect.right < 0 ||
    anchorRect.left > vw
  ) {
    return { visible: false, placement: 'bottom', left: margin, top: margin, maxHeight: minHeight }
  }

  const maxAllowedWidth = Math.max(220, vw - margin * 2)
  const popWidth = Math.min(
    Number.isFinite(popoverSize?.width) && popoverSize.width > 0 ? popoverSize.width : 320,
    maxAllowedWidth
  )
  const popHeight =
    Number.isFinite(popoverSize?.height) && popoverSize.height > 0 ? popoverSize.height : 260

  // Default: right-align to the trigger pill's right edge, expanding leftward
  let left = anchorRect.right - popWidth
  if (left < margin) {
    left = margin
  }
  if (left + popWidth > vw - margin) {
    left = Math.max(margin, vw - margin - popWidth)
  }

  const spaceBelow = Math.max(0, vh - anchorRect.bottom - gap - margin)
  const spaceAbove = Math.max(0, anchorRect.top - gap - margin)

  /** @type {'bottom' | 'top'} */
  const placement = spaceBelow >= popHeight || spaceBelow >= spaceAbove ? 'bottom' : 'top'

  if (placement === 'bottom') {
    const maxHeight = Math.max(minHeight, Math.floor(spaceBelow))
    const top = Math.min(Math.max(margin, anchorRect.bottom + gap), Math.max(margin, vh - margin - minHeight))
    return {
      visible: true,
      placement,
      left: Math.round(left),
      top: Math.round(top),
      maxHeight
    }
  }

  const maxHeight = Math.max(minHeight, Math.floor(spaceAbove))
  const effectiveHeight = Math.min(popHeight, maxHeight)
  const top = Math.max(margin, anchorRect.top - gap - effectiveHeight)
  return {
    visible: true,
    placement,
    left: Math.round(left),
    top: Math.round(top),
    maxHeight
  }
}

/**
 * @param {RelayNode} node
 * @param {{ hasDownstreamDelegation?: boolean; fallbackPods?: readonly WorkerPod[] }} [ctx]
 * @returns {{ badgeHtml: string; workerBadgeHtml: string; stateLabel: string; nodeClass: string }}
 */
function describeNodeState(node, ctx) {
  const pods = node.workerPods !== undefined ? node.workerPods : (ctx?.fallbackPods ?? [])
  const { runningCount, settledCount } = countWorkerPods(pods)
  switch (normalizeVisualState(node.visualState)) {
    case 'working':
      if (runningCount > 0) {
        return {
          badgeHtml: `<span class="node-status-group" title="${runningCount} 个子 Worker 运行中" aria-label="${runningCount} 个子 Worker 运行中"><span class="node-status-icon spin-ring" aria-hidden="true"></span><span class="node-worker-count">${runningCount}</span></span>`,
          workerBadgeHtml: '',
          stateLabel: `等待旗下 Worker 回报（${runningCount} 运行中 / ${settledCount} 已完成）`,
          nodeClass: 'is-working has-workers'
        }
      }
      return {
        badgeHtml: '<span class="node-status-icon spin-ring" aria-label="运行中"></span>',
        workerBadgeHtml: '',
        stateLabel: '正在执行',
        nodeClass: 'is-working'
      }
    case 'waiting_owner':
      return {
        badgeHtml: '<span class="node-status-text is-amber" aria-label="待你拍板">●</span>',
        workerBadgeHtml: '',
        stateLabel: '待你拍板',
        nodeClass: 'is-waiting-owner'
      }
    case 'waiting':
      return {
        badgeHtml: `<span class="node-status-text is-static-wait" aria-label="等待中">${SVG_CLOCK_12}</span>`,
        workerBadgeHtml: '',
        stateLabel: ctx?.hasDownstreamDelegation ? '挂起督办 (Waiting)' : '静态等待',
        nodeClass: 'is-waiting'
      }
    case 'canceled':
      return {
        badgeHtml: '<span class="node-status-text is-canceled" aria-label="已取消">✕</span>',
        workerBadgeHtml: '',
        stateLabel: '已取消',
        nodeClass: 'is-canceled'
      }
    case 'completed':
    default:
      return {
        badgeHtml: '<span class="node-status-text is-done" aria-label="已完成">✓</span>',
        workerBadgeHtml: '',
        stateLabel: '已完成',
        nodeClass: 'is-completed'
      }
  }
}

/**
 * @param {RelayNode} node
 * @param {Record<string, string>} avatarsByBotId
 * @param {'sm' | 'md'} size
 * @returns {string}
 */
function renderAvatarHtml(node, avatarsByBotId, size) {
  const sizeClass = size === 'md' ? 'avatar-md' : 'avatar-sm'
  if (node.roleKind === 'owner') {
    return `<span class="avatar-fallback avatar-owner ${sizeClass}" aria-hidden="true">${SVG_USER_13}</span>`
  }
  if (node.roleKind === 'automation') {
    return `<span class="avatar-fallback avatar-automation ${sizeClass}" aria-hidden="true">⏰</span>`
  }
  if (node.roleKind === 'system') {
    return `<span class="avatar-fallback avatar-system ${sizeClass}" aria-hidden="true">⚡</span>`
  }
  const remoteMeta = resolveRemoteServerMeta(node.server)
  if (!remoteMeta) {
    const rawDataUri = node.botId ? avatarsByBotId[node.botId] : undefined
    const safeUri = sanitizeAvatarDataUri(rawDataUri)
    if (safeUri) {
      return `<img class="avatar-img ${sizeClass}" src="${escapeHtml(safeUri)}" alt="" />`
    }
  }
  const hueSeed = remoteMeta
    ? `${remoteMeta.on}::${node.botId || node.displayName || 'bot'}`
    : node.botId || node.displayName || 'bot'
  const hue = pickAvatarHue(hueSeed)
  const initial = extractAvatarInitial(node.displayName)
  return `<span class="avatar-fallback ${sizeClass}" style="--avatar-hue:${hue}" aria-hidden="true">${escapeHtml(initial)}</span>`
}

/**
 * Creates an isolated, deterministic controller for the sandboxed HTML panel.
 * @param {{
 *   orcaApi: PanelBridgeLike
 *   onRender?: (html: string) => void
 *   onScrollToZone?: (zone: 'needs' | 'active' | 'waiting' | 'completed', info: { empty: boolean }) => void
 *   now?: () => number
 *   retryDelaysMs?: readonly number[]
 *   useTokenPopoverPortal?: boolean
 * }} options
 */
export function createPanelController(options) {
  const { orcaApi } = options
  const now = options.now ?? (() => Date.now())
  const onRender = options.onRender ?? (() => {})
  const onScrollToZone = options.onScrollToZone ?? (() => {})
  const useTokenPopoverPortal = Boolean(options.useTokenPopoverPortal)
  const retryDelaysMs = Array.isArray(options.retryDelaysMs)
    ? options.retryDelaysMs
    : DEFAULT_GET_STATE_RETRY_DELAYS_MS

  /** @type {InboxSnapshot | null} */
  let snapshot = null
  /** @type {PanelError | null} */
  let loadError = null
  let isRefreshing = false
  /** @type {PanelNotice | null} */
  let actionNotice = null
  let isIntervalMenuOpen = false
  let isThemeMenuOpen = false
  /** @type {ColorThemeId} */
  let preferredColorTheme = DEFAULT_COLOR_THEME
  let snapshotEpoch = 0
  /** @type {Promise<void> | null} */
  let inFlightStateSyncPromise = null
  let isSwitchingEnvironment = false
  let activeEnvKey = 'local'
  let envSwitchEpoch = 0

  /**
   * @param {string} uid
   * @param {string} [envKey]
   * @returns {string}
   */
  function draftKeyFor(uid, envKey = activeEnvKey) {
    return `${envKey}:${uid}`
  }

  /**
   * Resets per-environment transient UI state when switching environments (either via
   * top-bar dropdown or via Orca Settings hot-reload). Drafts/selections remain safely
   * bucketed by `${envKey}:${uid}` so switching back restores them without cross-env bleed.
   * @param {string} nextEnvKey
   */
  function resetPerEnvironmentTransientState(nextEnvKey) {
    envSwitchEpoch += 1
    activeEnvKey = nextEnvKey
    tokenHoverPopover = null
    tokenDetailView = null
    for (const k of Object.keys(tokenDetailByPipelineKey)) delete tokenDetailByPipelineKey[k]
    for (const k of Object.keys(tokenLoadingByPipelineKey)) delete tokenLoadingByPipelineKey[k]
    for (const k of Object.keys(tokenErrorByPipelineKey)) delete tokenErrorByPipelineKey[k]
    for (const k of Object.keys(avatarsByBotId)) delete avatarsByBotId[k]
    knownAvatarBotIds.clear()
    inFlightAvatarBotIds.clear()
    for (const k of Object.keys(agentsMdContextByPipelineKey)) delete agentsMdContextByPipelineKey[k]
    for (const k of Object.keys(selectedNodeByCardKey)) delete selectedNodeByCardKey[k]
    completedUnreadOnly = false
    registeredRepos = []
    agentsMdModal = null
    agentsMdPreviewModal = null
  }

  const initialLocalZones = readLocalCollapsedZones()
  /** @type {{ active: boolean; waiting: boolean; completed: boolean }} */
  const collapsedZones = {
    active: initialLocalZones?.active ?? false,
    waiting: initialLocalZones?.waiting ?? false,
    completed: initialLocalZones?.completed ?? false
  }
  /** @type {Set<'active' | 'waiting' | 'completed'>} */
  const userTouchedZones = new Set()

  function persistCollapsedZones() {
    const payload = {
      active: Boolean(collapsedZones.active),
      waiting: Boolean(collapsedZones.waiting),
      completed: Boolean(collapsedZones.completed)
    }
    writeLocalCollapsedZones(payload)
    if (orcaApi.storage?.set) {
      try {
        void Promise.resolve(orcaApi.storage.set(STORAGE_KEY_COLLAPSED_ZONES, payload)).catch(
          () => {}
        )
      } catch {
        // Ignore host storage write errors to avoid disrupting panel UI.
      }
    }
  }

  /** @type {Record<string, string>} */
  const avatarsByBotId = {}
  /** @type {Set<string>} */
  const knownAvatarBotIds = new Set()
  /** @type {Set<string>} */
  const inFlightAvatarBotIds = new Set()

  // undefined -> use zone default; null -> explicitly collapsed by user; string -> selected nodeId
  /** @type {Record<string, string | null | undefined>} */
  const selectedNodeByCardKey = {}
  // Per-node child worker history expand state (preserved across periodic snapshot refreshes)
  /** @type {Record<string, boolean>} */
  const expandedWorkersByNodeKey = {}

  /** @type {Record<string, string>} */
  const draftsByUid = {}
  /** @type {Record<string, Record<number, string[]>>} */
  const selectionsByUid = {}
  /** @type {Record<string, boolean>} */
  const submittingByUid = {}
  /** @type {Record<string, string>} */
  const submitErrorsByUid = {}
  /** @type {Set<string>} */
  const inFlightSubmitUids = new Set()

  // v0.6.0 Token Diagnostics UI state (Codex drill-down: L1 hover summary + L2 full-width detail view)
  /** @type {{ cardKey: string; pipelineKey: string } | null} */
  let tokenHoverPopover = null
  /** @type {{ cardKey: string; pipelineKey: string } | null} */
  let tokenDetailView = null
  /** @type {Record<string, boolean>} */
  const tokenLoadingByPipelineKey = {}
  /** @type {Record<string, string>} */
  const tokenErrorByPipelineKey = {}
  /** @type {Record<string, PipelineTokenDiagnosisDetail>} */
  const tokenDetailByPipelineKey = {}
  /** @type {Record<string, string | null>} */
  const openExplainerByCardKey = {}
  /** @type {Record<string, boolean>} */
  const healthyMetricsOpenByCardKey = {}
  /** @type {Record<string, boolean>} */
  const botBreakdownOpenByCardKey = {}
  /** @type {Record<string, Set<string>>} */
  const healthyMetricKeysByCardKey = {}
  /** @type {Record<string, boolean>} */
  const promptPreviewOpenByCardKey = {}
  /** @type {Record<string, boolean>} */
  const copiedPromptByPipelineKey = {}
  /** @type {Record<string, boolean>} */
  const launchingChatByPipelineKey = {}
  /** @type {Record<string, { ok: boolean; msg: string }>} */
  const optFeedbackByPipelineKey = {}

  // REQ-34 Worker Pod focus loading, inline feedback & viewport-fixed floating toast state
  /** @type {Set<string>} */
  const focusingWorkerKeys = new Set()
  /** @type {Record<string, { tone: 'success' | 'warning'; message: string }>} */
  const workerFocusFeedbackByKey = {}
  /** @type {{ id: number; tone: 'success' | 'warning'; message: string } | null} */
  let viewportToast = null
  let viewportToastSeq = 0
  /** @type {ReturnType<typeof setTimeout> | null} */
  let viewportToastTimer = null

  // Frontend-only Bot filter & keyword search state (preserved across snapshot refreshes)
  const DEFAULT_VISIBLE_BOT_PILLS = 5
  /** @type {string | null} */
  let selectedBotFilter = null
  let searchQuery = ''
  let isBotPillsExpanded = false
  let completedUnreadOnly = false
  /** @type {Record<string, boolean>} */
  const expandedCompletedByKey = {}
  /** @type {Record<string, string>} */
  const botDisplayNameById = {}

  /**
   * @param {{ podId?: string | null; terminalHandle?: string | null; worktreeId?: string | null; workspaceKind?: string | null } | null | undefined} input
   * @returns {string}
   */
  function resolvePodFocusKey(input) {
    const podId = typeof input?.podId === 'string' ? input.podId.trim() : ''
    if (podId) {
      return `pod:${podId}`
    }
    const th = typeof input?.terminalHandle === 'string' ? input.terminalHandle.trim() : ''
    const wt = typeof input?.worktreeId === 'string' ? input.worktreeId.trim() : ''
    const wk = typeof input?.workspaceKind === 'string' ? input.workspaceKind.trim() : ''
    return `target:${th}|${wt}|${wk}`
  }

  /**
   * @param {'success' | 'warning'} tone
   * @param {string} message
   */
  function showViewportToast(tone, message) {
    if (viewportToastTimer !== null) {
      clearTimeout(viewportToastTimer)
      viewportToastTimer = null
    }
    viewportToast = {
      id: ++viewportToastSeq,
      tone,
      message
    }
    viewportToastTimer = setTimeout(() => {
      viewportToastTimer = null
      if (!disposed && viewportToast) {
        viewportToast = null
        notifyRender()
      }
    }, 5200)
    const rawTimer = /** @type {unknown} */ (viewportToastTimer)
    if (
      rawTimer &&
      typeof rawTimer === 'object' &&
      'unref' in rawTimer &&
      typeof (/** @type {{ unref?: unknown }} */ (rawTimer)).unref === 'function'
    ) {
      ;(/** @type {{ unref: () => void }} */ (rawTimer)).unref()
    }
  }

  // AGENTS.md Dynamic Attribution Rule Crystallization UI state (isolated from approval drafts)
  /** @type {{ scopeKey: string; pipelineKey: string } | null} */
  let agentsMdModal = null
  /** @type {Record<string, string>} */
  const manualCopyTextByScope = {}
  /** @type {Record<string, string>} */
  const manualCopyPromptByPipelineKey = {}
  /** @type {RegisteredRepoOption[]} */
  let registeredRepos = []
  /** @type {Record<string, { inferredRepoId: string | null; diagnosticRules: AgentsMdGuardrailRule[]; localDirectWriteDisabled?: boolean; localDirectWriteDisabledReason?: string | null }>} */
  const agentsMdContextByPipelineKey = {}
  /** @type {Record<string, string>} */
  const selectedRepoIdByScope = {}
  /** @type {Record<string, Record<string, boolean>>} */
  const selectedRuleIdsByScope = {}
  /** @type {Record<string, string | null>} */
  const agentsMdBusyByScope = {}
  /** @type {Record<string, boolean>} */
  const agentsMdCopiedByScope = {}
  /** @type {Record<string, { ok: boolean; msg: string }>} */
  const agentsMdFeedbackByScope = {}
  /**
   * @type {null | {
   *   scopeKey: string
   *   pipelineKey: string | null
   *   repoId: string
   *   rules: AgentsMdGuardrailRule[]
   *   loading: boolean
   *   applying: boolean
   *   acknowledgeDirty: boolean
   *   error: string | null
   *   preview: PreviewAgentsMdWriteResult | null
   * }}
   */
  let agentsMdPreviewModal = null

  /** @type {Array<{ dispose: () => void }>} */
  const subscriptions = []
  let disposed = false

  function notifyRender() {
    if (disposed) {
      return
    }
    onRender(renderHtml())
  }

  /**
   * @param {InboxSnapshot} snap
   * @returns {string[]}
   */
  function collectBotIdsFromSnapshot(snap) {
    /** @type {Set<string>} */
    const ids = new Set()
    for (const item of snap.items ?? []) {
      if (!resolveRemoteServerMeta(item.server) && item.botId && item.botId.toLowerCase() !== 'worker') {
        ids.add(item.botId)
      }
      for (const n of item.relayChain ?? []) {
        if (!resolveRemoteServerMeta(n.server) && n.botId && n.botId.toLowerCase() !== 'worker') {
          ids.add(n.botId)
        }
      }
    }
    for (const pipe of snap.activePipelines ?? []) {
      if (
        !resolveRemoteServerMeta(pipe.server) &&
        pipe.currentBotId &&
        pipe.currentBotId.toLowerCase() !== 'worker'
      ) {
        ids.add(pipe.currentBotId)
      }
      for (const n of pipe.relayChain ?? []) {
        if (!resolveRemoteServerMeta(n.server) && n.botId && n.botId.toLowerCase() !== 'worker') {
          ids.add(n.botId)
        }
      }
    }
    for (const pipe of snap.waitingPipelines ?? []) {
      if (pipe.currentBotId && pipe.currentBotId.toLowerCase() !== 'worker') ids.add(pipe.currentBotId)
      for (const n of pipe.relayChain ?? []) {
        if (n.botId && n.botId.toLowerCase() !== 'worker') ids.add(n.botId)
      }
    }
    for (const pipe of snap.completedPipelines ?? []) {
      if (
        !resolveRemoteServerMeta(pipe.server) &&
        pipe.currentBotId &&
        pipe.currentBotId.toLowerCase() !== 'worker'
      ) {
        ids.add(pipe.currentBotId)
      }
      for (const n of pipe.relayChain ?? []) {
        if (!resolveRemoteServerMeta(n.server) && n.botId && n.botId.toLowerCase() !== 'worker') {
          ids.add(n.botId)
        }
      }
    }
    return Array.from(ids)
  }

  /**
   * Lazily fetches unknown Bot avatars at most once per `botId`.
   * @param {InboxSnapshot} snap
   */
  function ensureAvatarsForSnapshot(snap) {
    if (isRemoteEnvSnapshot(snap)) {
      return
    }
    const allIds = collectBotIdsFromSnapshot(snap)
    const unknownIds = allIds.filter(
      (id) => !knownAvatarBotIds.has(id) && !inFlightAvatarBotIds.has(id)
    )
    if (unknownIds.length === 0) {
      return
    }
    for (const id of unknownIds) {
      inFlightAvatarBotIds.add(id)
    }
    const reqEnvEpoch = envSwitchEpoch

    void orcaApi.plugin
      .request('inbox.getBotAvatars', { botIds: unknownIds })
      .then((res) => {
        if (disposed || reqEnvEpoch !== envSwitchEpoch) {
          return
        }
        let added = false
        for (const id of unknownIds) {
          inFlightAvatarBotIds.delete(id)
          knownAvatarBotIds.add(id)
        }
        const incoming = res && typeof res === 'object' && res.avatars && typeof res.avatars === 'object'
          ? /** @type {Record<string, unknown>} */ (res.avatars)
          : {}
        for (const [botId, rawUri] of Object.entries(incoming)) {
          const safe = sanitizeAvatarDataUri(rawUri)
          if (safe && avatarsByBotId[botId] !== safe) {
            avatarsByBotId[botId] = safe
            added = true
          }
        }
        if (added) {
          notifyRender()
        }
      })
      .catch(() => {
        if (reqEnvEpoch !== envSwitchEpoch) {
          return
        }
        for (const id of unknownIds) {
          inFlightAvatarBotIds.delete(id)
          knownAvatarBotIds.add(id)
        }
      })
  }

  /**
   * @param {string} pipelineKey
   * @returns {Promise<void>}
   */
  async function loadTokenDiagnosis(pipelineKey) {
    if (!pipelineKey || tokenLoadingByPipelineKey[pipelineKey]) {
      return
    }
    const reqEnvEpoch = envSwitchEpoch
    tokenLoadingByPipelineKey[pipelineKey] = true
    delete tokenErrorByPipelineKey[pipelineKey]
    notifyRender()

    try {
      const detail = await orcaApi.plugin.request('inbox.getTokenDiagnosis', { pipelineKey })
      if (disposed || reqEnvEpoch !== envSwitchEpoch) return
      tokenDetailByPipelineKey[pipelineKey] = detail
      if (snapshot && detail?.badge) {
        const freshSig = buildTokenBadgeSignature(detail.badge)
        snapshot = {
          ...snapshot,
          items: snapshot.items.map((it) => {
            const k = it.pipelineKey ?? it.tokenBadge?.pipelineKey ?? `needs:${it.uid}`
            return k === pipelineKey && buildTokenBadgeSignature(it.tokenBadge) !== freshSig
              ? { ...it, tokenBadge: detail.badge }
              : it
          }),
          activePipelines: snapshot.activePipelines.map((p) =>
            p.pipelineKey === pipelineKey && buildTokenBadgeSignature(p.tokenBadge) !== freshSig
              ? { ...p, tokenBadge: detail.badge }
              : p
          ),
          waitingPipelines: (snapshot.waitingPipelines ?? []).map((p) =>
            p.pipelineKey === pipelineKey && buildTokenBadgeSignature(p.tokenBadge) !== freshSig
              ? { ...p, tokenBadge: detail.badge }
              : p
          ),
          completedPipelines: (snapshot.completedPipelines ?? []).map((p) =>
            p.pipelineKey === pipelineKey && buildTokenBadgeSignature(p.tokenBadge) !== freshSig
              ? { ...p, tokenBadge: detail.badge }
              : p
          )
        }
      }
      await loadAgentsMdContext(pipelineKey, detail)
    } catch (err) {
      if (disposed || reqEnvEpoch !== envSwitchEpoch) return
      tokenErrorByPipelineKey[pipelineKey] = toPanelError(err).message
    } finally {
      if (reqEnvEpoch === envSwitchEpoch) {
        delete tokenLoadingByPipelineKey[pipelineKey]
        if (!disposed) {
          notifyRender()
        }
      }
    }
  }

  /**
   * Browser fallback copy via hidden `<textarea>` selection + `document.execCommand('copy')`.
   * @param {string} text
   * @returns {boolean}
   */
  function tryExecCommandCopy(text) {
    if (!text) return false
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null
    if (
      !doc ||
      typeof doc.createElement !== 'function' ||
      typeof doc.execCommand !== 'function' ||
      !doc.body
    ) {
      return false
    }
    const prevActive = doc.activeElement
    const ta = doc.createElement('textarea')
    try {
      ta.value = text
      if (typeof ta.setAttribute === 'function') {
        ta.setAttribute('readonly', '')
        ta.setAttribute('aria-hidden', 'true')
      }
      if (ta.style) {
        ta.style.position = 'fixed'
        ta.style.top = '-9999px'
        ta.style.left = '-9999px'
        ta.style.opacity = '0'
        ta.style.pointerEvents = 'none'
      }
      doc.body.appendChild(ta)
      if (typeof ta.focus === 'function') {
        ta.focus({ preventScroll: true })
      }
      if (typeof ta.select === 'function') {
        ta.select()
      }
      if (typeof ta.setSelectionRange === 'function') {
        ta.setSelectionRange(0, text.length)
      }
      return Boolean(doc.execCommand('copy'))
    } catch {
      return false
    } finally {
      try {
        if (ta.parentNode && typeof ta.parentNode.removeChild === 'function') {
          ta.parentNode.removeChild(ta)
        } else if (typeof ta.remove === 'function') {
          ta.remove()
        } else if (doc.body && typeof doc.body.removeChild === 'function') {
          doc.body.removeChild(ta)
        }
      } catch {
        // ignore cleanup failure
      }
      try {
        if (prevActive && typeof /** @type {any} */ (prevActive).focus === 'function') {
          /** @type {any} */ (prevActive).focus({ preventScroll: true })
        }
      } catch {
        // ignore focus restore failure
      }
    }
  }

  /**
   * Attempts `navigator.clipboard.writeText` first, then hidden `<textarea>` + `execCommand('copy')`.
   * @param {string} text
   * @returns {Promise<boolean>}
   */
  async function tryBrowserClipboardWrite(text) {
    if (!text) return false
    try {
      const nav = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : undefined
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(text)
        return true
      }
    } catch {
      // fall through to execCommand('copy')
    }
    return tryExecCommandCopy(text)
  }

  /**
   * @param {unknown} raw
   * @param {string} fallback
   */
  function sanitizeClientRuleLabel(raw, fallback) {
    if (typeof raw !== 'string') return fallback
    const cleaned = raw
      .replace(/[\r\n`]+/g, ' ')
      .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)\S+/g, '<path>')
      .replace(/\s+/g, ' ')
      .trim()
    if (!cleaned) return fallback
    return cleaned.length > 40 ? `${cleaned.slice(0, 39)}…` : cleaned
  }

  /**
   * Client-side dynamic 5-dimension attribution rule synthesis mirroring `deriveDiagnosticGuardrailRules`.
   * Returns `[]` on healthy 0-anomaly pipelines so healthy chains never render fake lesions.
   * @param {any} detail
   * @returns {AgentsMdGuardrailRule[]}
   */
  function deriveFallbackDiagnosticRules(detail) {
    if (!detail || typeof detail !== 'object') {
      return []
    }
    if (Array.isArray(detail.diagnosticRules)) {
      return detail.diagnosticRules
    }
    const b = detail.badge ?? {}
    const alerts = new Set(Array.isArray(b.alerts) ? b.alerts : [])
    /** @type {AgentsMdGuardrailRule[]} */
    const out = []

    const rawOverNodes = Array.isArray(detail.nodeOver200kBreakdown)
      ? detail.nodeOver200kBreakdown
      : Array.isArray(detail.over200kByNode)
        ? detail.over200kByNode
        : []
    const overNodes = [...rawOverNodes]
      .filter((n) => n && (n.isOver200k || (n.over200kCalls ?? 0) > 0))
      .sort((a, b2) => (b2.peakContextTokens ?? 0) - (a.peakContextTokens ?? 0))
    if (alerts.has('over_200k') || (b.over200kCalls ?? 0) > 0 || overNodes.length > 0) {
      const topOver = overNodes[0]
      const overLabel = topOver ? sanitizeClientRuleLabel(topOver.nodeLabel, '') : ''
      const peakTok = Math.max(topOver?.peakContextTokens ?? 0, b.peakContextTokens ?? 0)
      const peakStr = peakTok > 0 ? formatCompactTokens(peakTok) : '>200k'
      const overCalls = (b.over200kCalls ?? 0) > 0 ? b.over200kCalls : Math.max(1, topOver?.over200kCalls ?? 1)
      const targetStr = overLabel
        ? `${overLabel}${overNodes.length > 1 ? ` 等 ${overNodes.length} 个` : ' 等'}节点`
        : '执行节点'
      const baseTok = topOver?.firstCallBaseTokens ?? b.firstCallBaseTokens
      const growthTok = topOver?.windowNetGrowthTokens ?? b.windowNetGrowthTokens
      const baseGrowthPart =
        typeof baseTok === 'number' &&
        Number.isFinite(baseTok) &&
        typeof growthTok === 'number' &&
        Number.isFinite(growthTok) &&
        (baseTok > 0 || growthTok > 0)
          ? ` · 底座 ${formatCompactTokens(baseTok)} / 本窗净增 +${formatCompactTokens(growthTok)}`
          : ''
      const evidenceTag = overLabel
        ? `实测证据：${overLabel} 峰值 ${peakStr}（>200k 共 ${overCalls} 次${baseGrowthPart}）`
        : `实测证据：峰值 ${peakStr}（>200k 共 ${overCalls} 次${baseGrowthPart}）`
      out.push({
        id: 'diag_over_200k_split',
        title: `控制上下文膨胀：${overLabel ? `${overLabel} 峰值 ${peakStr}` : `峰值 ${peakStr}`}（>200k ${overCalls} 次）`,
        line: `- [防复发] 避免 ${targetStr} 持续累积大体积上下文跨入 >200k 区间（本链实测峰值 ${peakStr} · 越界 ${overCalls} 次${baseGrowthPart}） → 优先通过脚本/CLI 参数截断与按需切片控制单次注入，阶段边界主动收口交接并仅回传 <=15 行结构化结论卡。`,
        reason: `${evidenceTag}，需优先通过脚本/切片控量与阶段收口阻断上下文越界膨胀（不设一刀切 25 步硬红线）。`,
        source: 'diagnostic_alert',
        alertCode: 'over_200k',
        evidenceTag
      })
    }

    const sortedSpikes = Array.isArray(detail.spikes)
      ? [...detail.spikes].sort((a, b2) => (b2.deltaTokens ?? 0) - (a.deltaTokens ?? 0))
      : []
    if (alerts.has('context_spike') || (b.spikeCount ?? 0) > 0 || sortedSpikes.length > 0) {
      const topSpike = sortedSpikes[0]
      const totalSpikes = Math.max(b.spikeCount ?? 0, sortedSpikes.length)
      if (topSpike) {
        const spNode = sanitizeClientRuleLabel(topSpike.nodeLabel, '执行节点')
        const spTool = sanitizeClientRuleLabel(topSpike.toolName, '工具调用')
        const deltaStr = `+${formatCompactTokens(topSpike.deltaTokens ?? 0)}`
        const stepStr = (topSpike.stepTokens ?? 0) > 0 ? `步水位 ${formatCompactTokens(topSpike.stepTokens)}` : ''
        const evidenceTag = `实测证据：${spNode} 调用 ${spTool} 单步暴涨 ${deltaStr}${
          stepStr ? `（${stepStr}${totalSpikes > 1 ? ` · 共 ${totalSpikes} 处` : ''}）` : ''
        }`
        out.push({
          id: 'diag_context_spike_slice',
          title: `消除 ${spNode} 单步突刺（${deltaStr}）：大文件 rg -n 切片与大 JSON jq 投影`,
          line: `- [防复发] 禁止在 ${spNode} 等节点通过 ${spTool} 对 >250 行源码/脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读（本链实测单步暴涨 ${deltaStr}${stepStr ? ` · ${stepStr}` : ''}） → 必须先用 rg -n 定位行号或 jq 按字段投影，再按 <=120 行窗口精准切片读取。`,
          reason: `${evidenceTag}，需将大文件读取与大 JSON 输出收敛为符号定位切片及字段投影。`,
          source: 'diagnostic_alert',
          alertCode: 'context_spike',
          evidenceTag
        })
      } else {
        const evidenceTag = `实测证据：检出 ${totalSpikes} 处 >=10k 单步上下文突刺`
        out.push({
          id: 'diag_context_spike_slice',
          title: `消除单步读取突刺（实测 ${totalSpikes} 处）：rg -n 切片与 jq 字段投影`,
          line: `- [防复发] 禁止对 >250 行源码、测试脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读（本链实测 ${totalSpikes} 处 >=10k 突刺） → 必须先用 rg -n 定位行号或 jq 按字段投影，再按 <=120 行窗口精准切片读取。`,
          reason: `${evidenceTag}，需改为符号定位后小窗口切片读取。`,
          source: 'diagnostic_alert',
          alertCode: 'context_spike',
          evidenceTag
        })
      }
    }

    const offendingCallNodes = Array.isArray(detail.nodeCallsBreakdown)
      ? detail.nodeCallsBreakdown
          .map(/** @param {any} n */ (n) => {
            const peak = n.peakSessionCalls ?? n.llmCalls ?? 0
            const limit = n.baselineLimit ?? (n.isExperiential ? 40 : 25)
            return { ...n, peak, limit, excess: peak - limit }
          })
          .filter(/** @param {any} n */ (n) => n.tone === 'warning' || n.tone === 'danger' || n.peak > n.limit)
          .sort(/** @param {any} a @param {any} b2 */ (a, b2) => b2.excess - a.excess || b2.peak - a.peak)
      : []
    if (alerts.has('high_calls') || offendingCallNodes.length > 0) {
      const topCall = offendingCallNodes[0]
      const callNode = topCall
        ? sanitizeClientRuleLabel(topCall.nodeLabel, '高频节点')
        : sanitizeClientRuleLabel(b.peakNodeLabel, '执行节点')
      const compareStr = topCall
        ? `${topCall.peak} 呼（参考水位 ~${topCall.limit} 呼）`
        : `${b.peakNodeCalls ?? b.llmCalls ?? 26} 呼高于参考水位`
      const evidenceTag = `实测证据：${callNode} 单会话 ${compareStr}`
      out.push({
        id: 'diag_high_calls_batch',
        title: `收敛 ${callNode} 高频往返（${compareStr}）：探查与硬门禁 1-Call 聚合落盘`,
        line: `- [防复发] 避免 ${callNode} 等角色将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整日志（本链实测单会话 ${compareStr}） → 优先用 1-Call 聚合脚本/并行工具调用合并探查与门禁并将完整日志落盘 /tmp，stdout 仅输出 <=15 行汇总表。`,
        reason: `${evidenceTag}，优先通过脚本聚合与并行批处理压缩无效串行往返。`,
        source: 'diagnostic_alert',
        alertCode: 'high_calls',
        evidenceTag
      })
    }

    const allBps = Array.isArray(detail.cacheBreakpoints) ? detail.cacheBreakpoints : []
    const ttlBps = allBps.filter(
      /** @param {any} bp */ (bp) =>
        bp &&
        (bp.category === 'ttl_expired' ||
          (bp.pauseSeconds !== null && bp.pauseSeconds > 300) ||
          (typeof bp.deltaMs === 'number' && bp.deltaMs > 300_000))
    )
    const missingTsBps = allBps.filter(
      /** @param {any} bp */ (bp) =>
        bp &&
        (bp.category === 'missing_timestamp' ||
          (bp.category === undefined && bp.pauseSeconds === null && bp.deltaMs == null))
    )
    const hotBps = allBps.filter(
      /** @param {any} bp */ (bp) =>
        bp &&
        (bp.category === 'hot_prefix_break' ||
          (!ttlBps.includes(bp) &&
            !missingTsBps.includes(bp) &&
            bp.category !== 'ttl_expired' &&
            bp.category !== 'missing_timestamp'))
    )
    const rawTtl = b.ttlBreakCount ?? b.ttlCacheDropCount
    const ttlCount = typeof rawTtl === 'number' ? Math.max(rawTtl, ttlBps.length) : ttlBps.length
    const hotCount =
      typeof b.hotCacheBreakCount === 'number'
        ? Math.max(b.hotCacheBreakCount, hotBps.length)
        : hotBps.length
    const rawRate = b.hotCacheHitRate ?? b.cacheHitRate
    const hotRate = typeof rawRate === 'number' && Number.isFinite(rawRate) ? Math.round(rawRate) : null

    const isHotLow =
      hotCount > 0 ||
      (hotRate !== null && hotRate < 70 && (alerts.has('low_cache') || hotRate < 50)) ||
      (alerts.has('low_cache') && ttlCount === 0 && missingTsBps.length === 0)
    if (isHotLow) {
      const hotBp = hotBps[0]
      const hotNode = hotBp?.nodeLabel ? sanitizeClientRuleLabel(hotBp.nodeLabel, '') : ''
      const ratePhrase = hotRate !== null ? `热命中率 ${hotRate}%` : '短间隔异常掉率'
      const breakPhrase = hotCount > 0 ? ` · 短间隔掉率 ${hotCount} 次` : ''
      const evidenceTag = `实测证据：${ratePhrase}${breakPhrase}${hotNode ? `（${hotNode}${hotBp?.stepLabel ? ` ${hotBp.stepLabel}` : ''}）` : ''}`
      out.push({
        id: 'diag_cache_hot_prefix',
        title: `排查短间隔缓存掉率（实测 ${ratePhrase}）：锁定静态前缀并核查路由漂移`,
        line: `- [防复发] 避免在${hotNode ? ` ${hotNode} 等` : ''}短间隔热执行期中途动态切换工具集/MCP 或注入浮动时间戳改写系统前缀（本链实测${ratePhrase}${breakPhrase}，需排除后端缓存路由漂移） → 优先通过脚本/静态配置锁定系统提示词与工具前缀，保持连续热轮次高缓存复用。`,
        reason: `${evidenceTag}，需先区分静态前缀变动与后端缓存路由漂移，再通过静态配置锁定前缀。`,
        source: 'diagnostic_alert',
        alertCode: 'low_cache',
        evidenceTag
      })
    }

    return out
  }

  /**
   * @param {string | null} pipelineKey
   * @param {any} [knownDetail]
   */
  async function loadAgentsMdContext(pipelineKey, knownDetail) {
    const reqEnvEpoch = envSwitchEpoch
    try {
      const reqArg = pipelineKey ? { pipelineKey } : undefined
      const ctx = await orcaApi.plugin.request('inbox.getAgentsMdContext', reqArg)
      if (disposed || reqEnvEpoch !== envSwitchEpoch || !ctx || typeof ctx !== 'object') {
        return
      }
      if (Array.isArray(ctx.repos)) {
        registeredRepos = ctx.repos
      }
      if (pipelineKey) {
        const detailRef = knownDetail ?? tokenDetailByPipelineKey[pipelineKey]
        const diagRules = Array.isArray(ctx.diagnosticRules)
          ? ctx.diagnosticRules.length > 0
            ? ctx.diagnosticRules
            : deriveFallbackDiagnosticRules(detailRef)
          : deriveFallbackDiagnosticRules(detailRef)
        agentsMdContextByPipelineKey[pipelineKey] = {
          inferredRepoId: typeof ctx.inferredRepoId === 'string' ? ctx.inferredRepoId : null,
          diagnosticRules: diagRules,
          localDirectWriteDisabled: ctx.localDirectWriteDisabled === true,
          localDirectWriteDisabledReason:
            typeof ctx.localDirectWriteDisabledReason === 'string'
              ? ctx.localDirectWriteDisabledReason
              : null
        }
        const scopeKey = `diag:${pipelineKey}`
        if (!selectedRepoIdByScope[scopeKey]) {
          selectedRepoIdByScope[scopeKey] =
            ctx.inferredRepoId || registeredRepos[0]?.repoId || ''
        }
      }
    } catch {
      if (reqEnvEpoch !== envSwitchEpoch) {
        return
      }
      if (pipelineKey) {
        agentsMdContextByPipelineKey[pipelineKey] = {
          inferredRepoId: null,
          diagnosticRules: deriveFallbackDiagnosticRules(
            knownDetail ?? tokenDetailByPipelineKey[pipelineKey]
          )
        }
      }
    }
  }

  /**
   * @param {string} scopeKey
   * @param {string | null} [pipelineKey]
   */
  function getCategorizedRulesForScope(scopeKey, pipelineKey) {
    const pKey = pipelineKey || (scopeKey.startsWith('diag:') ? scopeKey.slice(5) : null)
    if (!pKey) {
      return {
        pipelineKey: null,
        attributedRules: /** @type {AgentsMdGuardrailRule[]} */ ([]),
        allRules: /** @type {AgentsMdGuardrailRule[]} */ ([])
      }
    }
    const ctx = agentsMdContextByPipelineKey[pKey]
    const detail = tokenDetailByPipelineKey[pKey]
    const attributedRules =
      ctx && Array.isArray(ctx.diagnosticRules)
        ? ctx.diagnosticRules.length > 0
          ? ctx.diagnosticRules
          : deriveFallbackDiagnosticRules(detail)
        : deriveFallbackDiagnosticRules(detail)
    return {
      pipelineKey: pKey,
      attributedRules,
      allRules: attributedRules
    }
  }

  /**
   * @param {string} scopeKey
   * @param {AgentsMdGuardrailRule} rule
   */
  function isRuleCheckedForScope(scopeKey, rule) {
    const map = selectedRuleIdsByScope[scopeKey]
    if (map && rule.id in map) {
      return Boolean(map[rule.id])
    }
    return true
  }

  /**
   * @param {string} scopeKey
   * @param {string | null} [pipelineKey]
   * @returns {AgentsMdGuardrailRule[]}
   */
  function getSelectedRulesForScope(scopeKey, pipelineKey) {
    const { allRules } = getCategorizedRulesForScope(scopeKey, pipelineKey)
    return allRules.filter((r) => isRuleCheckedForScope(scopeKey, r))
  }

  /**
   * @param {string} scopeKey
   * @param {string | null} [pipelineKey]
   */
  function getSelectedRepoIdForScope(scopeKey, pipelineKey) {
    const explicit = selectedRepoIdByScope[scopeKey]
    if (explicit && registeredRepos.some((r) => r.repoId === explicit)) {
      return explicit
    }
    const pKey = pipelineKey || (scopeKey.startsWith('diag:') ? scopeKey.slice(5) : '')
    const inferred = pKey ? agentsMdContextByPipelineKey[pKey]?.inferredRepoId : null
    if (inferred && registeredRepos.some((r) => r.repoId === inferred)) {
      return inferred
    }
    return registeredRepos[0]?.repoId || ''
  }

  /**
   * @param {InboxSnapshot} rawNext
   */
  function applySnapshot(rawNext) {
    if (!isValidSnapshotObject(rawNext)) {
      return
    }
    const waitingPipelines = Array.isArray(rawNext.waitingPipelines) ? rawNext.waitingPipelines : []
    const waitingKeys = new Set(waitingPipelines.map((p) => p.pipelineKey))
    const next =
      waitingKeys.size > 0
        ? {
            ...rawNext,
            activePipelines: (rawNext.activePipelines ?? []).filter(
              (p) => !waitingKeys.has(p.pipelineKey)
            ),
            waitingPipelines
          }
        : rawNext
    snapshotEpoch++
    const nextEnvKey = normalizeTargetEnv(next.targetEnvironment)
    if (snapshot === null) {
      activeEnvKey = nextEnvKey
    } else if (nextEnvKey !== activeEnvKey) {
      resetPerEnvironmentTransientState(nextEnvKey)
    }
    /** @type {Map<string, PipelineTokenBadgeSummary | null>} */
    const nextBadgesByKey = new Map()
    for (const item of next.items ?? []) {
      const pKey = item.pipelineKey ?? item.tokenBadge?.pipelineKey ?? `needs:${item.uid}`
      nextBadgesByKey.set(pKey, item.tokenBadge ?? null)
    }
    for (const pipe of next.activePipelines ?? []) {
      nextBadgesByKey.set(pipe.pipelineKey, pipe.tokenBadge ?? null)
    }
    for (const pipe of next.waitingPipelines ?? []) {
      nextBadgesByKey.set(pipe.pipelineKey, pipe.tokenBadge ?? null)
    }
    for (const pipe of next.completedPipelines ?? []) {
      nextBadgesByKey.set(pipe.pipelineKey, pipe.tokenBadge ?? null)
    }

    const activeDetailPipelineKeys = new Set(
      tokenDetailView ? [tokenDetailView.pipelineKey] : []
    )
    if (tokenHoverPopover && !nextBadgesByKey.has(tokenHoverPopover.pipelineKey)) {
      tokenHoverPopover = null
    }
    /** @type {string[]} */
    const openKeysToReload = []

    for (const pKey of Object.keys(tokenDetailByPipelineKey)) {
      if (!nextBadgesByKey.has(pKey)) {
        if (!activeDetailPipelineKeys.has(pKey)) {
          delete tokenDetailByPipelineKey[pKey]
          delete tokenErrorByPipelineKey[pKey]
        }
        continue
      }
      const cachedDetail = tokenDetailByPipelineKey[pKey]
      const nextBadge = nextBadgesByKey.get(pKey)
      if (
        buildTokenBadgeSignature(cachedDetail?.badge) !== buildTokenBadgeSignature(nextBadge)
      ) {
        delete tokenDetailByPipelineKey[pKey]
        delete tokenErrorByPipelineKey[pKey]
        if (activeDetailPipelineKeys.has(pKey) && !tokenLoadingByPipelineKey[pKey]) {
          openKeysToReload.push(pKey)
        }
      }
    }

    snapshot = next
    const normalizedTheme = resolveColorThemeInput(next.colorTheme)
    if (normalizedTheme) {
      preferredColorTheme = normalizedTheme
    }
    loadError = null
    ensureAvatarsForSnapshot(next)
    notifyRender()

    for (const pKey of openKeysToReload) {
      void loadTokenDiagnosis(pKey)
    }
  }

  /**
   * @param {'needs' | 'active' | 'waiting' | 'completed'} zone
   * @param {string} cardKey
   * @param {readonly RelayNode[]} chain
   * @param {InboxItem | null} [approvalItem]
   * @returns {{ selectedNode: RelayNode | null; selectedIdx: number }}
   */
  function resolveSelectedNode(zone, cardKey, chain, approvalItem) {
    const recorded = selectedNodeByCardKey[cardKey]
    if (recorded === null) {
      return { selectedNode: null, selectedIdx: -1 }
    }
    if (typeof recorded === 'string') {
      const idx = chain.findIndex((n) => n.nodeId === recorded)
      if (idx >= 0) {
        return { selectedNode: chain[idx], selectedIdx: idx }
      }
    }
    const defaultId = pickDefaultNodeId(zone, chain, approvalItem)
    if (!defaultId) {
      return { selectedNode: null, selectedIdx: -1 }
    }
    const idx = chain.findIndex((n) => n.nodeId === defaultId)
    return idx >= 0 ? { selectedNode: chain[idx], selectedIdx: idx } : { selectedNode: null, selectedIdx: -1 }
  }

  /**
   * @param {InboxItem} item
   * @returns {boolean}
   */
  function hasAnySelectedOption(item) {
    const byQ = selectionsByUid[draftKeyFor(item.uid)]
    if (!byQ) {
      return false
    }
    return item.questions.some((_, idx) => (byQ[idx]?.length ?? 0) > 0)
  }

  /**
   * @param {InboxItem} item
   * @returns {SubmitAnswer[]}
   */
  function buildAnswersFromSelections(item) {
    const byQ = selectionsByUid[draftKeyFor(item.uid)] ?? {}
    return item.questions.map((q, idx) => ({
      prompt: q.prompt,
      selectedLabels: byQ[idx] ?? []
    }))
  }

  /**
   * @param {string} uid
   * @param {string} [envKey]
   */
  function clearCardDraftState(uid, envKey = activeEnvKey) {
    const key = draftKeyFor(uid, envKey)
    delete draftsByUid[key]
    delete selectionsByUid[key]
    delete submitErrorsByUid[key]
  }

  /**
   * @param {unknown} raw
   * @returns {string}
   */
  function normalizeTargetEnv(raw) {
    if (typeof raw !== 'string') {
      return 'local'
    }
    const trimmed = raw.trim()
    if (!trimmed || trimmed.toLowerCase() === 'local') {
      return 'local'
    }
    return trimmed
  }

  /**
   * @param {InboxSnapshot | null | undefined} snap
   * @returns {boolean}
   */
  function isRemoteEnvSnapshot(snap) {
    if (!snap) return false
    if (typeof snap.isRemoteEnvironment === 'boolean') {
      return snap.isRemoteEnvironment
    }
    return normalizeTargetEnv(snap.targetEnvironment) !== 'local'
  }

  /**
   * @param {InboxSnapshot | null | undefined} snap
   * @returns {string}
   */
  function resolveEnvDisplayName(snap) {
    const target = normalizeTargetEnv(snap?.targetEnvironment)
    if (target === 'local') {
      return 'local'
    }
    const envs = Array.isArray(snap?.availableEnvironments) ? snap.availableEnvironments : []
    const exact = envs.find((e) => e && (e.id === target || e.name === target))
    if (exact?.name) {
      return exact.name
    }
    const lower = target.toLowerCase()
    const ci = envs.find(
      (e) => e && (String(e.id || '').toLowerCase() === lower || String(e.name || '').toLowerCase() === lower)
    )
    if (ci?.name) {
      return ci.name
    }
    return target
  }

  /**
   * @param {InboxSnapshot | null | undefined} snap
   * @param {boolean} disableControls
   * @returns {string}
   */
  function renderEnvSelectorHtml(snap, disableControls) {
    const targetEnv = normalizeTargetEnv(snap?.targetEnvironment)
    const isRemote = isRemoteEnvSnapshot(snap)
    const envDisplayName = resolveEnvDisplayName(snap)
    const envs = Array.isArray(snap?.availableEnvironments) ? snap.availableEnvironments : []

    if (!isRemote && envs.length === 0) {
      return ''
    }

    const nameCount = new Map()
    for (const e of envs) {
      if (e && typeof e.name === 'string' && e.name.trim()) {
        const key = e.name.trim().toLowerCase()
        nameCount.set(key, (nameCount.get(key) ?? 0) + 1)
      }
    }

    let matchedOption = targetEnv === 'local'
    const optionsHtml = [
      `<option value="local" ${targetEnv === 'local' ? 'selected' : ''}>本机</option>`
    ]

    for (const e of envs) {
      if (!e || typeof e !== 'object') continue
      const id = typeof e.id === 'string' ? e.id.trim() : ''
      const name = typeof e.name === 'string' ? e.name.trim() : id
      if (!id && !name) continue
      const isDupName = (nameCount.get(name.toLowerCase()) ?? 0) > 1
      const optionValue = !isDupName && name ? name : id
      const isSelected =
        targetEnv !== 'local' &&
        (id === targetEnv ||
          name === targetEnv ||
          id.toLowerCase() === targetEnv.toLowerCase() ||
          name.toLowerCase() === targetEnv.toLowerCase())
      if (isSelected) {
        matchedOption = true
      }
      const labelText = isSelected ? `Remote: ${name}` : name
      optionsHtml.push(
        `<option value="${escapeHtml(optionValue)}" ${isSelected ? 'selected' : ''}>${escapeHtml(labelText)}</option>`
      )
    }

    if (!matchedOption && targetEnv !== 'local') {
      optionsHtml.push(
        `<option value="${escapeHtml(targetEnv)}" selected>Remote: ${escapeHtml(targetEnv)}</option>`
      )
    }

    return `
      <div class="env-control ${isRemote ? 'is-remote' : ''}">
        <svg class="env-control-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3a14 14 0 0 1 0 18"></path><path d="M12 3a14 14 0 0 0 0 18"></path></svg>
        <select
          class="env-select ${isRemote ? 'is-remote' : ''}"
          data-action="set-target-environment"
          aria-label="选择观测环境"
          title="${isRemote ? `当前远端环境：Remote: ${escapeHtml(envDisplayName)}` : '切换本机或已配对远端 Orca 环境'}"
          ${disableControls || isSwitchingEnvironment ? 'disabled' : ''}
        >${optionsHtml.join('')}</select>
      </div>
    `
  }

  /**
   * @param {unknown} raw
   * @returns {raw is string}
   */
  function isFilterableBotId(raw) {
    if (typeof raw !== 'string') {
      return false
    }
    const trimmed = raw.trim()
    return trimmed.length > 0 && trimmed.toLowerCase() !== 'worker'
  }

  /**
   * @param {InboxItem | ActivePipelineItem | CompletedPipelineItem} card
   * @param {'needs' | 'active' | 'waiting' | 'completed'} kind
   * @returns {Map<string, string>}
   */
  function collectBotsForCard(card, kind) {
    /** @type {Map<string, string>} */
    const bots = new Map()
    /**
     * @param {unknown} rawId
     * @param {unknown} rawName
     */
    const register = (rawId, rawName) => {
      if (!isFilterableBotId(rawId)) {
        return
      }
      const botId = rawId.trim()
      const displayName =
        typeof rawName === 'string' && rawName.trim().length > 0 ? rawName.trim() : botId
      if (!bots.has(botId) || (bots.get(botId) === botId && displayName !== botId)) {
        bots.set(botId, displayName)
      }
      if (!botDisplayNameById[botId] || (botDisplayNameById[botId] === botId && displayName !== botId)) {
        botDisplayNameById[botId] = displayName
      }
    }

    if (kind === 'needs') {
      const item = /** @type {InboxItem} */ (card)
      register(item.botId, item.botName)
    } else {
      const pipe = /** @type {ActivePipelineItem | CompletedPipelineItem} */ (card)
      register(pipe.currentBotId, pipe.currentBotName)
    }

    for (const node of card.relayChain ?? []) {
      if (node.roleKind === 'bot' || isFilterableBotId(node.botId)) {
        register(node.botId, node.displayName)
      }
    }
    return bots
  }

  /**
   * @param {readonly InboxItem[]} items
   * @param {readonly ActivePipelineItem[]} activePipelines
   * @param {readonly ActivePipelineItem[]} waitingPipelines
   * @param {readonly CompletedPipelineItem[]} completedPipelines
   * @returns {Array<{ botId: string; displayName: string; count: number }>}
   */
  function buildBotFilterOptions(items, activePipelines, waitingPipelines, completedPipelines) {
    /** @type {Map<string, { botId: string; displayName: string; count: number }>} */
    const counts = new Map()
    /**
     * @param {Map<string, string>} cardBots
     */
    const tally = (cardBots) => {
      for (const [botId, displayName] of cardBots.entries()) {
        const prev = counts.get(botId)
        if (prev) {
          prev.count += 1
          if (prev.displayName === botId && displayName !== botId) {
            prev.displayName = displayName
          }
        } else {
          counts.set(botId, { botId, displayName, count: 1 })
        }
      }
    }

    for (const item of items) {
      tally(collectBotsForCard(item, 'needs'))
    }
    for (const pipe of activePipelines) {
      tally(collectBotsForCard(pipe, 'active'))
    }
    for (const pipe of waitingPipelines) {
      tally(collectBotsForCard(pipe, 'waiting'))
    }
    for (const pipe of completedPipelines) {
      tally(collectBotsForCard(pipe, 'completed'))
    }

    const sorted = Array.from(counts.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count
      return a.displayName.localeCompare(b.displayName, 'zh-CN')
    })

    if (selectedBotFilter !== null && !counts.has(selectedBotFilter)) {
      sorted.push({
        botId: selectedBotFilter,
        displayName: botDisplayNameById[selectedBotFilter] ?? selectedBotFilter,
        count: 0
      })
    }

    return sorted
  }

  /**
   * @param {string} rawQuery
   * @returns {string[]}
   */
  function tokenizeSearchQuery(rawQuery) {
    const normalized = rawQuery.trim().toLowerCase()
    return normalized ? normalized.split(/\s+/).filter(Boolean) : []
  }

  /**
   * @param {InboxItem | ActivePipelineItem | CompletedPipelineItem} card
   * @param {'needs' | 'active' | 'waiting' | 'completed'} kind
   * @param {string | null} botFilter
   * @param {readonly string[]} searchTokens
   * @returns {boolean}
   */
  function matchesCardFilters(card, kind, botFilter, searchTokens) {
    if (botFilter !== null) {
      const cardBots = collectBotsForCard(card, kind)
      if (!cardBots.has(botFilter)) {
        return false
      }
    }
    if (searchTokens.length === 0) {
      return true
    }

    /** @type {string[]} */
    const parts = []
    /**
     * @param {unknown} value
     */
    const pushText = (value) => {
      if (typeof value === 'string' && value.trim()) {
        parts.push(value)
      }
    }
    /**
     * @param {unknown} num
     */
    const pushNumber = (num) => {
      if (typeof num === 'number' && Number.isFinite(num)) {
        parts.push(`#${num}`, String(num))
      }
    }

    pushText(card.title)
    pushText(card.taskKey)

    if (kind === 'needs') {
      const item = /** @type {InboxItem} */ (card)
      pushNumber(item.number)
      pushText(item.botName)
      pushText(item.botId)
      for (const pod of item.workerPods ?? []) {
        pushText(pod.taskSummary)
      }
    } else if (kind === 'active' || kind === 'waiting') {
      const pipe = /** @type {ActivePipelineItem} */ (card)
      pushNumber(pipe.itemNumber)
      pushText(pipe.currentBotName)
      pushText(pipe.currentBotId)
      pushText(pipe.waitingNote)
      for (const pod of pipe.workerPods ?? []) {
        pushText(pod.taskSummary)
      }
    } else {
      const pipe = /** @type {CompletedPipelineItem} */ (card)
      pushNumber(pipe.itemNumber)
      pushText(pipe.currentBotName)
      pushText(pipe.currentBotId)
      pushText(pipe.closeNote)
    }

    for (const node of card.relayChain ?? []) {
      pushText(node.displayName)
      pushText(node.botId)
      pushText(node.assignmentSummary)
      pushText(node.handoffSummary)
      pushText(node.waitingNote)
      pushNumber(node.itemNumber)
      for (const pod of node.workerPods ?? []) {
        pushText(pod.taskSummary)
      }
    }

    const haystack = parts.join('\n').toLowerCase()
    return searchTokens.every((tok) => haystack.includes(tok))
  }

  /**
   * Renders the sticky keyword search + compact toolbar row pinned directly under the 4-column telemetry bar.
   * @param {{
   *   pollIntervalSeconds: number
   *   disableControls: boolean
   *   colorTheme?: ColorThemeId
   * }} [options]
   * @returns {string}
   */
  function renderStickySearchBarHtml(options) {
    const pollIntervalSeconds = options?.pollIntervalSeconds ?? snapshot?.pollIntervalSeconds ?? 15
    const disableControls = Boolean(options?.disableControls)
    const activeTheme = normalizeColorTheme(options?.colorTheme ?? getActiveColorTheme())
    const activeThemeMeta = COLOR_THEME_META[activeTheme]
    const currentSec = POLL_INTERVAL_OPTIONS.includes(pollIntervalSeconds)
      ? pollIntervalSeconds
      : 15

    const renderSwatchesHtml = (/** @type {ColorThemeId} */ themeId) =>
      `<span class="theme-swatches" data-swatch-theme="${themeId}" aria-hidden="true"><span class="theme-swatch swatch-needs"></span><span class="theme-swatch swatch-active"></span><span class="theme-swatch swatch-waiting"></span><span class="theme-swatch swatch-done"></span></span>`

    const clearBtnHtml =
      searchQuery.length > 0 && !disableControls
        ? `<button
            type="button"
            class="filter-search-clear"
            data-action="clear-search"
            aria-label="清除搜索关键词"
            title="清除搜索"
          >×</button>`
        : ''

    const themeMenuHtml =
      isThemeMenuOpen && !disableControls
        ? `
          <div class="interval-menu theme-menu" role="menu" aria-label="选择配色主题">
            ${COLOR_THEME_OPTIONS.map((themeId) => {
              const meta = COLOR_THEME_META[themeId]
              const isSelected = themeId === activeTheme
              return `<button
                type="button"
                role="menuitemradio"
                class="interval-option theme-option ${isSelected ? 'is-selected' : ''}"
                aria-checked="${isSelected ? 'true' : 'false'}"
                data-action="set-color-theme"
                data-color-theme="${themeId}"
              ><span class="theme-option-main"><span class="theme-option-head">${renderSwatchesHtml(themeId)}<span class="theme-option-name">${meta.label}</span></span><span class="theme-option-desc">${meta.description}</span></span><span class="interval-check" aria-hidden="true">${isSelected ? '✓' : ''}</span></button>`
            }).join('')}
            <div class="theme-menu-footer">亮/暗跟随 Orca</div>
          </div>
        `
        : ''

    const menuHtml =
      isIntervalMenuOpen && !disableControls
        ? `
          <div class="interval-menu" role="listbox" aria-label="选择自动刷新间隔">
            ${POLL_INTERVAL_OPTIONS.map((sec) => {
              const isSelected = sec === currentSec
              const label = sec === 15 ? '15s (默认)' : `${sec}s`
              return `<button
                type="button"
                role="option"
                class="interval-option ${isSelected ? 'is-selected' : ''}"
                aria-selected="${isSelected ? 'true' : 'false'}"
                data-action="set-poll-interval"
                data-seconds="${sec}"
              ><span>${label}</span><span class="interval-check" aria-hidden="true">${isSelected ? '✓' : ''}</span></button>`
            }).join('')}
          </div>
        `
        : ''

    return `
      <div class="filter-search-sticky" role="search" aria-label="任务关键词搜索与快捷工具">
        <div class="filter-search-wrap">
          <svg class="filter-search-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><path d="m21 21-4.35-4.35"></path></svg>
          <input
            type="search"
            class="filter-search-input"
            data-action="search-input"
            value="${escapeHtml(searchQuery)}"
            placeholder="搜索标题、#编号、Bot、摘要或 Waits on…"
            aria-label="搜索任务"
            autocomplete="off"
            spellcheck="false"
            ${disableControls ? 'disabled' : ''}
          />
          ${clearBtnHtml}
        </div>
        <div class="telemetry-actions">
          ${renderEnvSelectorHtml(snapshot, disableControls)}
          <div class="theme-control">
            <button
              type="button"
              class="theme-toggle-btn ${isThemeMenuOpen ? 'is-open' : ''}"
              data-action="toggle-theme-menu"
              data-color-theme="${activeTheme}"
              aria-haspopup="menu"
              aria-expanded="${isThemeMenuOpen ? 'true' : 'false'}"
              aria-label="当前配色主题：${activeThemeMeta.label} · 点击切换主题"
              title="切换配色主题（当前：${activeThemeMeta.label}）"
              ${disableControls ? 'disabled' : ''}
            >${renderSwatchesHtml(activeTheme)}<span class="theme-toggle-label">${activeThemeMeta.label}</span><svg class="interval-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg></button>
            ${themeMenuHtml}
          </div>
          <div class="interval-control">
            <button
              type="button"
              class="interval-btn ${isIntervalMenuOpen ? 'is-open' : ''}"
              data-action="toggle-interval-menu"
              aria-haspopup="listbox"
              aria-expanded="${isIntervalMenuOpen ? 'true' : 'false'}"
              aria-label="自动刷新间隔 ${currentSec} 秒"
              title="调整后台自动刷新间隔（当前 ${currentSec}s）"
              ${disableControls ? 'disabled' : ''}
            ><svg class="interval-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg><span class="interval-value">${currentSec}s</span><svg class="interval-caret" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg></button>
            ${menuHtml}
          </div>
          <button
            type="button"
            class="icon-btn ${isRefreshing ? 'is-spinning' : ''}"
            data-action="refresh"
            title="立即刷新收件箱"
            aria-label="手动刷新"
            ${disableControls || isRefreshing ? 'disabled' : ''}
          ><svg class="refresh-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><path d="M21 3v6h-6"></path></svg></button>
        </div>
      </div>
    `
  }

  /**
   * @param {{
   *   botOptions: Array<{ botId: string; displayName: string; count: number }>
   *   allTotal: number
   *   filteredTotal: number
   *   hasActiveFilter: boolean
   * }} params
   * @returns {string}
   */
  function renderFilterBarHtml({ botOptions, allTotal, filteredTotal, hasActiveFilter }) {
    if (botOptions.length === 0 && !hasActiveFilter) {
      return ''
    }

    const canCollapseBots = botOptions.length > DEFAULT_VISIBLE_BOT_PILLS
    let visibleBots = botOptions
    if (canCollapseBots && !isBotPillsExpanded) {
      visibleBots = botOptions.slice(0, DEFAULT_VISIBLE_BOT_PILLS)
      if (
        selectedBotFilter !== null &&
        !visibleBots.some((bot) => bot.botId === selectedBotFilter)
      ) {
        const selectedOption = botOptions.find((bot) => bot.botId === selectedBotFilter)
        if (selectedOption) {
          visibleBots = [...visibleBots, selectedOption]
        }
      }
    }
    const hiddenBotCount = Math.max(0, botOptions.length - visibleBots.length)
    const toggleBtnHtml =
      canCollapseBots && (isBotPillsExpanded || hiddenBotCount > 0)
        ? `<button
            type="button"
            class="filter-bot-toggle"
            data-action="toggle-bot-pills"
            aria-expanded="${isBotPillsExpanded ? 'true' : 'false'}"
            title="${isBotPillsExpanded ? '收起多余的 Bot 筛选胶囊' : `展开其余 ${hiddenBotCount} 个 Bot 筛选胶囊`}"
          >${isBotPillsExpanded ? '收起 ▴' : `展开全部 (+${hiddenBotCount}) ▾`}</button>`
        : ''

    const botPillsHtml =
      botOptions.length > 0
        ? `
          <div class="filter-bot-pills" role="group" aria-label="按 Bot 筛选">
            <button
              type="button"
              class="filter-bot-pill ${selectedBotFilter === null ? 'is-active' : ''}"
              data-action="filter-bot"
              data-bot-id=""
              aria-pressed="${selectedBotFilter === null ? 'true' : 'false'}"
              title="显示全部 Bot 任务"
            ><span class="filter-pill-label">全部</span><span class="filter-pill-count">${allTotal}</span></button>
            ${visibleBots
              .map((bot) => {
                const isSelected = selectedBotFilter === bot.botId
                return `<button
                  type="button"
                  class="filter-bot-pill ${isSelected ? 'is-active' : ''}${bot.count === 0 ? ' is-zero' : ''}"
                  data-action="filter-bot"
                  data-bot-id="${escapeHtml(bot.botId)}"
                  aria-pressed="${isSelected ? 'true' : 'false'}"
                  title="${escapeHtml(isSelected ? `${bot.displayName}（再次点击取消筛选）` : `${bot.displayName}（点击仅看该 Bot 任务）`)}"
                ><span class="filter-pill-label">${escapeHtml(bot.displayName)}</span><span class="filter-pill-count">${bot.count}</span></button>`
              })
              .join('')}
          </div>
        `
        : ''

    const resetBtnHtml = hasActiveFilter
      ? `<button
            type="button"
            class="filter-reset-link"
            data-action="reset-filters"
          >重置筛选</button>`
      : ''

    const statusRowHtml =
      hasActiveFilter || toggleBtnHtml
        ? `
        <div class="filter-status-row">
          <span class="filter-status-summary"${hasActiveFilter ? ' role="status" aria-live="polite"' : ''}>${hasActiveFilter ? `匹配 ${filteredTotal} / 共 ${allTotal}` : ''}</span>
          <div class="filter-status-actions">
            ${resetBtnHtml}
            ${toggleBtnHtml}
          </div>
        </div>
      `
        : ''

    return `
      <section class="filter-bar" aria-label="按 Bot 筛选">
        ${botPillsHtml}
        ${statusRowHtml}
      </section>
    `
  }

  /**
   * @returns {ColorThemeId}
   */
  function getActiveColorTheme() {
    return normalizeColorTheme(snapshot?.colorTheme ?? preferredColorTheme)
  }

  /**
   * @param {number} pendingCount
   * @param {number} activeCount
   * @param {number} waitingCount
   * @param {number} completedCount
   * @param {number} _pollIntervalSeconds
   * @param {boolean} _disableControls
   * @param {ColorThemeId} [_colorTheme]
   * @param {number} [unreadCompletedCount]
   * @returns {string}
   */
  function renderTelemetryBar(
    pendingCount,
    activeCount,
    waitingCount,
    completedCount,
    _pollIntervalSeconds,
    _disableControls,
    _colorTheme = DEFAULT_COLOR_THEME,
    unreadCompletedCount = 0
  ) {
    const unreadBadgeHtml =
      unreadCompletedCount > 0
        ? `<span class="telemetry-unread-badge" title="${unreadCompletedCount} 条已完成尚未阅读"><span class="telemetry-unread-dot" aria-hidden="true"></span>${unreadCompletedCount}</span>`
        : ''
    return `
      <header class="telemetry-bar">
        <div class="telemetry-counts" role="navigation" aria-label="分区状态直达导航">
          <button
            type="button"
            class="telemetry-pill ${pendingCount > 0 ? 'tone-amber' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="needs"
            title="定位到待你拍板分组"
          ><span class="telemetry-dot dot-needs" aria-hidden="true"></span><span class="telemetry-num">${pendingCount}</span><span class="telemetry-label">待拍板</span></button>
          <button
            type="button"
            class="telemetry-pill ${activeCount > 0 ? 'tone-blue' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="active"
            title="展开并定位到正在执行分组"
          ><span class="telemetry-dot dot-active" aria-hidden="true"></span><span class="telemetry-num">${activeCount}</span><span class="telemetry-label">正在执行</span></button>
          <button
            type="button"
            class="telemetry-pill ${waitingCount > 0 ? 'tone-waiting' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="waiting"
            title="展开并定位到等待中分组"
          ><span class="telemetry-dot dot-waiting" aria-hidden="true"></span><span class="telemetry-num">${waitingCount}</span><span class="telemetry-label">等待中</span></button>
          <button
            type="button"
            class="telemetry-pill ${completedCount > 0 ? 'tone-green' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="completed"
            title="${unreadCompletedCount > 0 ? `展开并定位到已完成分组（${unreadCompletedCount} 条未阅）` : '展开并定位到已完成分组'}"
          ><span class="telemetry-dot dot-completed" aria-hidden="true"></span><span class="telemetry-num">${completedCount}</span><span class="telemetry-label">已完成</span>${unreadBadgeHtml}</button>
        </div>
      </header>
    `
  }

  /**
   * @param {string} cardKey
   * @param {readonly RelayNode[]} chain
   * @param {string | null} selectedNodeId
   * @returns {string}
   */
  function renderRelayChainHtml(cardKey, chain, selectedNodeId) {
    if (!chain || chain.length === 0) {
      return ''
    }
    const parts = chain.map((node, idx) => {
      const arrow = idx > 0 ? '<span class="relay-arrow" aria-hidden="true">➔</span>' : ''
      const hasDownstream = Boolean(node.delegatedTo || idx < chain.length - 1)
      const { badgeHtml, workerBadgeHtml, nodeClass } = describeNodeState(node, {
        hasDownstreamDelegation: hasDownstream
      })
      const isSelected = selectedNodeId === node.nodeId
      const itemNumBadge =
        node.roleKind === 'bot' && typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
          ? `<span class="node-item-num">#${node.itemNumber}</span>`
          : ''
      const roundBadge =
        node.round > 1 ? `<span class="node-round">R${node.round}</span>` : ''
      const reusedHint = node.reusedSession
        ? formatReusedSessionHintText(node.primaryTaskKey)
        : ''
      const reusedBadge = node.reusedSession
        ? `<span class="node-reused-tag" title="${escapeHtml(reusedHint)}">复用会话</span>`
        : ''
      const remoteMeta = node.roleKind === 'bot' ? resolveRemoteServerMeta(node.server) : null
      const serverBadge = remoteMeta
        ? `<span class="node-server-tag" title="远端 Orca 环境：${escapeHtml(remoteMeta.title)}">🌐 ${escapeHtml(remoteMeta.name)}</span>`
        : ''
      const avatarHtml = renderAvatarHtml(node, avatarsByBotId, 'sm')
      const titleSuffix = reusedHint ? `（${escapeHtml(reusedHint)}）` : ''
      const remoteTitleHint = remoteMeta ? ` @ ${escapeHtml(remoteMeta.name)}` : ''

      return `${arrow}<button
        type="button"
        class="relay-node ${nodeClass} ${node.reusedSession ? 'is-reused-session' : ''} ${isSelected ? 'is-selected' : ''}"
        data-action="select-node"
        data-card-key="${escapeHtml(cardKey)}"
        data-node-id="${escapeHtml(node.nodeId)}"
        aria-pressed="${isSelected ? 'true' : 'false'}"
        title="点击查看第 ${idx + 1} 棒（${escapeHtml(node.displayName)}${remoteTitleHint}${typeof node.itemNumber === 'number' ? ` #${node.itemNumber}` : ''}）详情${titleSuffix}"
      >${avatarHtml}<span class="node-name">${escapeHtml(node.displayName)}</span>${serverBadge}${itemNumBadge}${roundBadge}${reusedBadge}${workerBadgeHtml}${badgeHtml}</button>`
    })
    return `<div class="relay-chain" role="list">${parts.join('')}</div>`
  }

  const MAX_VISIBLE_SETTLED_WORKERS = 2

  /**
   * @param {WorkerPod} pod
   * @returns {boolean}
   */
  function isActiveWorkerPod(pod) {
    return pod.status === 'running' || pod.status === 'blocked' || pod.status === 'waiting'
  }

  /**
   * @param {WorkerPod} pod
   * @returns {number}
   */
  function getWorkerPodRecencyMs(pod) {
    if (typeof pod.settledAt === 'number' && Number.isFinite(pod.settledAt)) {
      return pod.settledAt
    }
    if (typeof pod.startedAt === 'number' && Number.isFinite(pod.startedAt)) {
      return pod.startedAt
    }
    return 0
  }

  /**
   * @param {readonly WorkerPod[]} pods
   * @param {number} nowMs
   * @param {{ botId: string | null; chatId: string | null; environment?: string | null; isHomeChat?: boolean; chatAvailable?: boolean } | null} [coordinatorCtx]
   * @param {string} [workerScopeKey]
   * @returns {string}
   */
  function renderWorkerPodsHtml(pods, nowMs, coordinatorCtx = null, workerScopeKey = '') {
    if (!pods || pods.length === 0) {
      return ''
    }

    /**
     * Running/active workers always sort ahead of settled workers; within each tier sort by latest timestamp descending.
     * @param {WorkerPod} pod
     * @returns {number}
     */
    const getPodSortTier = (pod) => {
      if (pod.status === 'running') {
        return 0
      }
      if (isActiveWorkerPod(pod)) {
        return 1
      }
      return 2
    }

    const orderedPods = pods
      .map((pod, origIdx) => ({ pod, origIdx }))
      .sort((a, b) => {
        const tierDiff = getPodSortTier(a.pod) - getPodSortTier(b.pod)
        if (tierDiff !== 0) {
          return tierDiff
        }
        return getWorkerPodRecencyMs(b.pod) - getWorkerPodRecencyMs(a.pod) || a.origIdx - b.origIdx
      })
      .map((entry) => entry.pod)

    /** @type {number[]} */
    const settledIndices = []
    for (let i = 0; i < orderedPods.length; i++) {
      if (!isActiveWorkerPod(orderedPods[i])) {
        settledIndices.push(i)
      }
    }

    const hasCollapsible = settledIndices.length > MAX_VISIBLE_SETTLED_WORKERS
    const isExpanded = Boolean(hasCollapsible && workerScopeKey && expandedWorkersByNodeKey[workerScopeKey])
    /** @type {Set<number>} */
    const hiddenIndexSet = new Set()
    let hiddenFailedCount = 0

    if (hasCollapsible) {
      const latestSettledSet = new Set(settledIndices.slice(0, MAX_VISIBLE_SETTLED_WORKERS))
      for (const idx of settledIndices) {
        if (!latestSettledSet.has(idx)) {
          hiddenIndexSet.add(idx)
          if (orderedPods[idx].status === 'failed') {
            hiddenFailedCount++
          }
        }
      }
    }

    const hiddenCount = hiddenIndexSet.size
    const visiblePods =
      hasCollapsible && !isExpanded
        ? orderedPods.filter((_, idx) => !hiddenIndexSet.has(idx))
        : orderedPods

    const items = visiblePods.map((pod, idx) => {
      const isLastRow = !hasCollapsible && idx === visiblePods.length - 1
      const treeBranch = isLastRow ? '└─' : '├─'
      const isRunning = pod.status === 'running'
      const isPaused = pod.status === 'blocked' || pod.status === 'waiting'
      const isSettled = !isRunning && !isPaused
      const isWorktreeCleaned = pod.worktreeCleaned === true

      let statusDot = ''
      let statePillHtml = ''
      let podStateClass = ''
      if (isRunning) {
        statusDot = '<span class="pod-spinner spin-ring" aria-label="运行中"></span>'
        podStateClass = 'is-running'
      } else if (isPaused) {
        statusDot = `<span class="pod-static-icon" aria-label="等待中">${SVG_CLOCK_12}</span>`
        podStateClass = 'is-paused'
      } else if (pod.status === 'failed') {
        statusDot = '<span class="pod-status-mark is-failed" aria-label="执行失败">✕</span>'
        statePillHtml = '<span class="pod-state-pill is-failed">失败</span>'
        podStateClass = 'is-settled'
      } else if (pod.status === 'stopped') {
        statusDot = '<span class="pod-status-mark is-stopped" aria-label="已停止">■</span>'
        statePillHtml = '<span class="pod-state-pill is-stopped">已停止</span>'
        podStateClass = 'is-settled'
      } else {
        statusDot = '<span class="pod-status-mark is-done" aria-label="已完成">✓</span>'
        statePillHtml = '<span class="pod-state-pill is-done">已完成</span>'
        podStateClass = 'is-settled'
      }

      const branchHtml = pod.branch
        ? `<span class="mono-badge">${escapeHtml(pod.branch)}</span>`
        : ''
      const timeStampMs = isSettled && pod.settledAt ? pod.settledAt : pod.startedAt
      const hasTerminalHandle = Boolean(
        typeof pod.terminalHandle === 'string' && pod.terminalHandle.trim()
      )
      const hasActivatableWorktree = Boolean(
        !isWorktreeCleaned &&
          typeof pod.worktreeId === 'string' &&
          pod.worktreeId.trim() &&
          pod.workspaceKind === 'worktree'
      )
      const focusKey = resolvePodFocusKey(pod)
      const isFocusing = focusingWorkerKeys.has(focusKey)
      const focusFeedback = workerFocusFeedbackByKey[focusKey] ?? null

      let coordBotId = ''
      let coordChatId = ''
      let coordEnv = ''
      let unavailableReason = pod.coordinatorUnavailableReason ?? null
      const ctxChatMatchesPod =
        !pod.coordinatorChatId ||
        (coordinatorCtx && coordinatorCtx.chatId === pod.coordinatorChatId)
      if (!unavailableReason && ctxChatMatchesPod && coordinatorCtx) {
        if (coordinatorCtx.isHomeChat === true) {
          unavailableReason = 'home_chat'
        } else if (coordinatorCtx.chatAvailable === false && coordinatorCtx.chatId) {
          unavailableReason = 'chat_closed'
        }
      }

      if (!unavailableReason) {
        if (pod.coordinatorBotId !== undefined || pod.coordinatorChatId !== undefined) {
          let rawBotId =
            typeof pod.coordinatorBotId === 'string' ? pod.coordinatorBotId.trim() : ''
          const rawChatId =
            typeof pod.coordinatorChatId === 'string' ? pod.coordinatorChatId.trim() : ''
          if (!rawBotId && rawChatId && coordinatorCtx && coordinatorCtx.chatId === rawChatId) {
            rawBotId = coordinatorCtx.botId ?? ''
          }
          if (rawBotId && rawBotId.toLowerCase() !== 'worker' && rawChatId) {
            coordBotId = rawBotId
            coordChatId = rawChatId
            coordEnv =
              resolveRemoteServerMeta(pod.coordinatorServer)?.on ??
              (coordinatorCtx && coordinatorCtx.chatId === rawChatId
                ? (coordinatorCtx.environment ?? '')
                : '')
          }
        } else if (
          coordinatorCtx &&
          coordinatorCtx.botId &&
          coordinatorCtx.chatId &&
          coordinatorCtx.isHomeChat !== true &&
          coordinatorCtx.chatAvailable !== false
        ) {
          coordBotId = coordinatorCtx.botId
          coordChatId = coordinatorCtx.chatId
          coordEnv = coordinatorCtx.environment ?? ''
        }
      }
      const hasCoordinatorChat = Boolean(coordBotId && coordChatId && !unavailableReason)
      const shouldDegradeFocus = isSettled || (isWorktreeCleaned && !hasTerminalHandle)

      let actionControlHtml = ''
      if (shouldDegradeFocus) {
        if (hasCoordinatorChat) {
          // Parent Bot card already provides `↗ 打开该会话`; omit redundant `↗ 协调会话` button on closed/settled sub-Worker rows.
          actionControlHtml = ''
        } else {
          const prefixLabel = isWorktreeCleaned ? 'Worktree 已清理' : '已结束'
          const reasonSuffix =
            unavailableReason === 'chat_closed'
              ? '协调会话已关闭'
              : unavailableReason === 'home_chat'
                ? '禁回退主会话'
                : '无协调会话'
          const shortReason = `${prefixLabel} · ${reasonSuffix}`
          const detailSuffix =
            unavailableReason === 'chat_closed'
              ? '所属协调会话已关闭不可用，无法跳转'
              : unavailableReason === 'home_chat'
                ? '所属为主会话（Home），为防串台不回退跳转主会话'
                : '无关联的 Bot 协调会话可跳转'
          const fullReason =
            isSettled && isWorktreeCleaned
              ? `该 Worker 已结束且 Worktree 已清理，且${detailSuffix}`
              : isWorktreeCleaned
                ? `该 Worker 的 Worktree 已清理，且${detailSuffix}`
                : `该 Worker 已结束（终端已释放），且${detailSuffix}`
          actionControlHtml = `<span
                class="pod-degraded-reason"
                data-pod-id="${escapeHtml(pod.podId ?? '')}"
                role="note"
                title="${escapeHtml(fullReason)}"
              >${escapeHtml(shortReason)}</span>`
        }
      } else {
        const hasFocusableTarget = hasTerminalHandle || hasActivatableWorktree
        let focusReasonTitle = ''
        if (isFocusing) {
          focusReasonTitle = `正在聚焦到 Worker · ${pod.agentName}…`
        } else if (!hasFocusableTarget) {
          focusReasonTitle =
            pod.workspaceKind === 'folder-workspace'
              ? '不可聚焦：当前 Worker 运行在文件夹工作区（folder-workspace）且无绑定终端句柄，请在 Orca 侧边栏手动打开'
              : '不可聚焦：当前 Worker 暂无关联终端句柄或可激活的 Worktree'
        } else if (hasTerminalHandle) {
          focusReasonTitle = `聚焦到 Worker · ${pod.agentName} 的终端（不可直达时自动激活所在 Worktree）`
        } else {
          focusReasonTitle = `该 Worker 暂无绑定终端句柄，点击激活所在 Worktree`
        }

        const focusDisabledAttr =
          !hasFocusableTarget || isFocusing ? 'disabled aria-disabled="true"' : ''
        const focusBtnStateCls = `${!hasFocusableTarget ? ' is-disabled' : ''}${isFocusing ? ' is-loading' : ''}`
        const focusBtnContent = isFocusing
          ? '<span class="pod-focus-spinner spin-ring" aria-hidden="true"></span><span>聚焦中…</span>'
          : '聚焦'
        actionControlHtml = `<button
                type="button"
                class="btn btn-xs btn-outline pod-focus-btn${focusBtnStateCls}"
                data-action="focus-worker"
                data-pod-id="${escapeHtml(pod.podId ?? '')}"
                data-agent-name="${escapeHtml(pod.agentName ?? '')}"
                data-terminal-handle="${escapeHtml(pod.terminalHandle ?? '')}"
                data-worktree-id="${escapeHtml(pod.worktreeId ?? '')}"
                data-workspace-kind="${escapeHtml(pod.workspaceKind)}"
                title="${escapeHtml(focusReasonTitle)}"
                ${focusDisabledAttr}
              >${focusBtnContent}</button>`
      }
      const podFeedbackHtml = focusFeedback
        ? `<div class="pod-focus-feedback is-${focusFeedback.tone}" role="status">${escapeHtml(focusFeedback.message)}</div>`
        : ''

      return `
        <div class="worker-pod-row">
          <span class="worker-tree-branch" aria-hidden="true">${treeBranch}</span>
          <div class="worker-pod ${podStateClass}">
            <div class="worker-pod-top">
              <div class="worker-pod-title">
                ${statusDot}
                <span class="pod-agent">Worker · ${escapeHtml(pod.agentName)}</span>
                ${statePillHtml}
                ${branchHtml}
              </div>
              <div class="worker-pod-actions">
                <span class="meta-time">${escapeHtml(formatRelativeTime(timeStampMs, nowMs))}</span>
                ${actionControlHtml}
              </div>
            </div>
            <div class="worker-pod-summary">${escapeHtml(pod.taskSummary)}</div>
            ${podFeedbackHtml}
          </div>
        </div>
      `
    })

    if (hasCollapsible) {
      const toggleCaret = isExpanded ? '▾' : '▸'
      const toggleLabel = isExpanded
        ? `收起较早的 ${hiddenCount} 条历史子 Worker`
        : `展开其余 ${hiddenCount} 条历史子 Worker`
      const failedHintHtml =
        !isExpanded && hiddenFailedCount > 0
          ? `<span class="worker-pods-toggle-failed">· ${hiddenFailedCount} 失败</span>`
          : ''
      items.push(`
        <div class="worker-pod-row worker-pod-toggle-row">
          <span class="worker-tree-branch" aria-hidden="true">└─</span>
          <button
            type="button"
            class="worker-pods-toggle-btn${isExpanded ? ' is-expanded' : ''}"
            data-action="toggle-worker-pods"
            data-worker-scope-key="${escapeHtml(workerScopeKey)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
          >
            <span class="worker-pods-toggle-caret" aria-hidden="true">${toggleCaret}</span>
            <span class="worker-pods-toggle-label">${escapeHtml(toggleLabel)}</span>
            ${failedHintHtml}
          </button>
        </div>
      `)
    }

    return `<div class="inspector-pods" role="list" aria-label="旗下子 Worker 列表">${items.join('')}</div>`
  }

  /**
   * @param {readonly { label: string; url: string }[]} rawLinks
   * @returns {string}
   */
  function renderSafeLinksHtml(rawLinks) {
    if (!rawLinks || rawLinks.length === 0) {
      return ''
    }
    /** @type {string[]} */
    const pills = []
    const seen = new Set()
    for (const link of rawLinks) {
      const safeUrl = sanitizeExternalUrl(link?.url)
      if (!safeUrl || seen.has(safeUrl)) {
        continue
      }
      seen.add(safeUrl)
      pills.push(
        `<button
          type="button"
          class="link-pill"
          data-action="open-external"
          data-url="${escapeHtml(safeUrl)}"
          title="${escapeHtml(safeUrl)}"
        >↗ ${escapeHtml(link.label || '外部链接')}</button>`
      )
    }
    return pills.length > 0 ? `<div class="inspector-links">${pills.join('')}</div>` : ''
  }

  /**
   * @param {InboxItem} item
   * @returns {string}
   */
  function renderApprovalFormHtml(item) {
    const dKey = draftKeyFor(item.uid)
    const submitting = Boolean(submittingByUid[item.uid]) || inFlightSubmitUids.has(item.uid)
    const draft = draftsByUid[dKey] ?? ''
    const submitError = submitErrorsByUid[dKey]
    const hasSelection = hasAnySelectedOption(item)
    const isSingleQuickSelect = item.questions.length === 1 && !item.questions[0].multi

    const staleBanner = item.staleReplyWarning
      ? `<div class="callout tone-warning">${escapeHtml(item.staleReplyWarning)}</div>`
      : ''

    let questionsHtml = ''
    if (item.questions.length > 0) {
      if (isSingleQuickSelect) {
        const q = item.questions[0]
        const optsHtml = q.options
          .map((opt, optIdx) => {
            const isRec = q.recommended === optIdx
            const detailHtml = opt.detail
              ? `<div class="opt-detail">${escapeHtml(opt.detail)}</div>`
              : ''
            return `
              <div class="quick-opt-item">
                <button
                  type="button"
                  class="btn btn-sm ${isRec ? 'btn-primary' : 'btn-outline'} btn-block"
                  data-action="quick-reply"
                  data-uid="${escapeHtml(item.uid)}"
                  data-opt-idx="${optIdx}"
                  ${submitting ? 'disabled' : ''}
                >${isRec ? '★ 推荐 · ' : ''}${escapeHtml(opt.label)}</button>
                ${detailHtml}
              </div>
            `
          })
          .join('')
        questionsHtml = `
          <div class="approval-questions">
            <div class="question-prompt">${escapeHtml(q.prompt)}</div>
            <div class="quick-opt-list">${optsHtml}</div>
          </div>
        `
      } else {
        const isComposite = item.questions.length > 1
        const qBlocks = item.questions
          .map((q, qIdx) => {
            const chosen = selectionsByUid[draftKeyFor(item.uid)]?.[qIdx] ?? []
            const controls = q.multi
              ? q.options
                  .map((opt, optIdx) => {
                    const isRec = q.recommended === optIdx
                    const checked = chosen.includes(opt.label)
                    const detailHtml = opt.detail
                      ? `<span class="chk-detail">${escapeHtml(opt.detail)}</span>`
                      : ''
                    return `
                      <label class="chk-row ${checked ? 'is-checked' : ''}">
                        <input
                          type="checkbox"
                          data-action="toggle-multi"
                          data-uid="${escapeHtml(item.uid)}"
                          data-q-idx="${qIdx}"
                          data-opt-idx="${optIdx}"
                          ${checked ? 'checked' : ''}
                          ${submitting ? 'disabled' : ''}
                        />
                        <span class="chk-text">
                          <span class="chk-label">${escapeHtml(opt.label)}${isRec ? ' (★ 推荐)' : ''}</span>
                          ${detailHtml}
                        </span>
                      </label>
                    `
                  })
                  .join('')
              : q.options
                  .map((opt, optIdx) => {
                    const isRec = q.recommended === optIdx
                    const isSelected = chosen[0] === opt.label
                    const detailHtml = opt.detail
                      ? `<div class="opt-detail">${escapeHtml(opt.detail)}</div>`
                      : ''
                    return `
                      <div class="quick-opt-item">
                        <button
                          type="button"
                          class="btn btn-sm ${isSelected ? 'btn-primary' : 'btn-outline'} btn-block"
                          data-action="select-single"
                          data-uid="${escapeHtml(item.uid)}"
                          data-q-idx="${qIdx}"
                          data-opt-idx="${optIdx}"
                          ${submitting ? 'disabled' : ''}
                        >${isRec ? '★ 推荐 · ' : ''}${escapeHtml(opt.label)}</button>
                        ${detailHtml}
                      </div>
                    `
                  })
                  .join('')

            return `
              <div class="question-group">
                <div class="question-prompt">${isComposite ? `Q${qIdx + 1}. ` : ''}${escapeHtml(q.prompt)}</div>
                <div class="question-controls">${controls}</div>
              </div>
            `
          })
          .join('')

        questionsHtml = `
          <div class="approval-questions">
            ${qBlocks}
            <button
              type="button"
              class="btn btn-sm btn-primary"
              data-action="submit-reply"
              data-uid="${escapeHtml(item.uid)}"
              data-submit-btn-uid="${escapeHtml(item.uid)}"
              ${submitting || (!hasSelection && !draft.trim()) ? 'disabled' : ''}
            >提交已选</button>
          </div>
        `
      }
    }

    const errorHtml = submitError
      ? `<div class="callout tone-danger">${escapeHtml(submitError)}</div>`
      : ''

    return `
      <div class="approval-box">
        ${staleBanner}
        ${questionsHtml}
        <div class="draft-box">
          <textarea
            class="draft-textarea"
            rows="2"
            placeholder="输入自定义批复或补充说明（Cmd+Enter 发送）"
            aria-label="自定义批复或补充说明"
            data-draft-uid="${escapeHtml(item.uid)}"
            ${submitting ? 'disabled' : ''}
          >${escapeHtml(draft)}</textarea>
          <div class="draft-actions">
            <button
              type="button"
              class="btn btn-sm btn-outline"
              data-action="submit-reply"
              data-uid="${escapeHtml(item.uid)}"
              data-submit-btn-uid="${escapeHtml(item.uid)}"
              ${submitting || (!hasSelection && !draft.trim()) ? 'disabled' : ''}
            >${submitting ? '正在提交…' : '发送批复'}</button>
            <span class="draft-hint">⌘/Ctrl + Enter</span>
          </div>
        </div>
        ${errorHtml}
      </div>
    `
  }

  /**
   * @param {{
   *   cardKey?: string | null
   *   node: RelayNode
   *   chain: readonly RelayNode[]
   *   hopIndex: number
   *   totalHops: number
   *   nowMs: number
   *   approvalItem?: InboxItem | null
   *   fallbackLinks?: readonly { label: string; url: string }[]
   *   fallbackPods?: readonly WorkerPod[]
   *   pipelineKey?: string | null
   *   tokenBadge?: PipelineTokenBadgeSummary | null
   * }} params
   * @returns {string}
   */
  function renderNodeInspectorHtml(params) {
    const { node, chain, hopIndex, nowMs, approvalItem } = params
    const isApprovalNode = Boolean(
      approvalItem &&
      normalizeVisualState(node.visualState) === 'waiting_owner' &&
      doesNodeMatchApprovalItem(node, approvalItem)
    )
    const fromName =
      node.delegatedFrom !== undefined
        ? node.delegatedFrom
        : hopIndex > 0
          ? (chain[hopIndex - 1]?.displayName ?? null)
          : null
    const toName =
      node.delegatedTo !== undefined
        ? node.delegatedTo
        : hopIndex >= 0 && hopIndex < chain.length - 1
          ? (chain[hopIndex + 1]?.displayName ?? null)
          : null

    const { stateLabel } = describeNodeState(node, {
      hasDownstreamDelegation: Boolean(toName),
      fallbackPods: isApprovalNode ? params.fallbackPods : undefined
    })
    const avatarHtml = renderAvatarHtml(node, avatarsByBotId, 'md')
    const remoteMeta = node.roleKind === 'bot' ? resolveRemoteServerMeta(node.server) : null
    const inspectorServerHtml = remoteMeta
      ? ` <span class="inspector-server-tag" title="远端 Orca 环境：${escapeHtml(remoteMeta.title)}">🌐 ${escapeHtml(remoteMeta.name)}</span>`
      : ''
    const roundText = node.round > 1 ? ` · R${node.round}` : ''
    const itemNumHtml =
      node.roleKind === 'bot' && typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
        ? ` <span class="inspector-item-num">#${node.itemNumber}</span>`
        : ''
    const timeText = formatRelativeTime(node.handedOffAt, nowMs)

    let openChatBtnHtml = ''
    if (node.roleKind === 'bot') {
      const hasRealBot = Boolean(node.botId && node.botId.toLowerCase() !== 'worker')
      const hasChat = Boolean(hasRealBot && node.chatId)
      const closedHint = hasChat && !node.chatAvailable ? '（历史已关闭会话，点击尝试唤起）' : ''
      const disabledTitle =
        !hasRealBot && node.chatId
          ? '该独立任务无归属 Bot，无法通过 Bot 会话跳转'
          : '该节点暂无可跳转的具体子会话 ID'
      const envDataAttr =
        hasChat && remoteMeta ? `\n          data-environment="${escapeHtml(remoteMeta.on)}"` : ''
      openChatBtnHtml = `
        <button
          type="button"
          class="btn btn-xs btn-ghost open-chat-btn"
          data-action="open-chat"
          data-bot-id="${escapeHtml(hasRealBot ? node.botId ?? '' : '')}"
          data-chat-id="${escapeHtml(node.chatId ?? '')}"${envDataAttr}
          ${hasChat && params.pipelineKey ? `data-pipeline-key="${escapeHtml(params.pipelineKey)}"` : ''}
          title="${hasChat ? `打开该棒具体会话${closedHint}` : disabledTitle}"
          ${hasChat ? '' : 'disabled'}
        >↗ 打开该会话</button>
      `
    }

    const assignmentHtml = node.assignmentSummary
      ? `<div class="inspector-assignment"><span class="inspector-label">承接事项</span><span class="inspector-assignment-text">${escapeHtml(node.assignmentSummary)}</span></div>`
      : ''
    const reusedSessionHtml = node.reusedSession
      ? `<div class="inspector-reused-note" role="note">🔗 ${escapeHtml(formatReusedSessionHintText(node.primaryTaskKey))}</div>`
      : ''

    let delegationHtml = ''
    if (node.roleKind === 'bot' && toName) {
      const lineageText = fromName
        ? `承接自 ${escapeHtml(fromName)} ➔ 已委派给下游 ${escapeHtml(toName)}`
        : `已委派给下游 ${escapeHtml(toName)}`
      delegationHtml = `<div class="inspector-delegation"><span class="inspector-label">上下级委派关系</span><span class="inspector-delegation-text">${lineageText}</span></div>`
    }

    const waitingHtml = node.waitingNote
      ? `<div class="inspector-waiting"><span class="inspector-wait-label">${SVG_CLOCK_12}<span>Waits on:</span></span> <span>${escapeHtml(node.waitingNote)}</span></div>`
      : ''

    const markdownSource = node.outputMarkdown ?? ''
    const renderedMd = renderSafeMarkdown(markdownSource)
    const outputHtml = renderedMd
      ? `<div class="inspector-output md-body">${renderedMd}</div>`
      : !isApprovalNode
        ? `<div class="inspector-empty-output">暂无该棒文字产出记录</div>`
        : ''

    const pods =
      node.workerPods !== undefined
        ? node.workerPods
        : isApprovalNode
          ? (params.fallbackPods ?? [])
          : []
    const nodeHasRealCoord = Boolean(
      node.roleKind === 'bot' &&
        node.botId &&
        node.botId.toLowerCase() !== 'worker' &&
        node.chatId
    )
    const coordinatorCtx = nodeHasRealCoord
      ? {
          botId: node.botId,
          chatId: node.chatId,
          environment: remoteMeta?.on ?? null,
          isHomeChat: node.isHomeChat === true,
          chatAvailable: node.chatAvailable !== false
        }
      : null
    const workerScopeKey = `${params.cardKey || params.pipelineKey || 'card'}:${node.nodeId || `hop-${hopIndex}`}`
    const podsHtml = renderWorkerPodsHtml(pods, nowMs, coordinatorCtx, workerScopeKey)

    const links =
      node.links && node.links.length > 0
        ? node.links
        : isApprovalNode
          ? (params.fallbackLinks ?? [])
          : []
    const linksHtml = renderSafeLinksHtml(links)

    const approvalHtml =
      isApprovalNode && approvalItem ? renderApprovalFormHtml(approvalItem) : ''

    return `
      <div class="node-inspector">
        <div class="inspector-header">
          <div class="inspector-identity">
            ${avatarHtml}
            <div class="inspector-meta">
              <div class="inspector-name">${escapeHtml(node.displayName)}${inspectorServerHtml}${escapeHtml(roundText)}${itemNumHtml}</div>
              <div class="inspector-sub">第 ${hopIndex + 1} 棒 · ${escapeHtml(stateLabel)} · ${escapeHtml(timeText)}</div>
            </div>
          </div>
          ${openChatBtnHtml}
        </div>
        ${reusedSessionHtml}
        ${assignmentHtml}
        ${delegationHtml}
        ${waitingHtml}
        ${outputHtml}
        ${approvalHtml}
        ${podsHtml}
        ${linksHtml}
      </div>
    `
  }

  /**
   * @param {number | null | undefined} rate
   * @returns {number | null}
   */
  function normalizeFiniteCacheHitRate(rate) {
    return rate !== null && rate !== undefined && typeof rate === 'number' && Number.isFinite(rate)
      ? rate
      : null
  }

  /**
   * @param {{
   *   scopeKey: string
   *   pipelineKey: string | null
   *   heading: string
   *   subtitle: string
   *   isTopPanel?: boolean
   * }} opts
   */
  /**
   * Resolves human-readable pipeline metadata & attribution summary for the modal header.
   * @param {string} pipelineKey
   */
  function resolvePipelineModalMeta(pipelineKey) {
    const detail = tokenDetailByPipelineKey[pipelineKey] ?? null
    const snap = snapshot
    let title = detail?.title || ''
    let taskKey = detail?.taskKey || null
    let badge = detail?.badge ?? null
    let zoneLabel = '执行链'

    if (snap) {
      const matchItem = (snap.items ?? []).find(
        (it) => (it.pipelineKey ?? `needs:${it.uid}`) === pipelineKey
      )
      if (matchItem) {
        title = title || matchItem.title
        badge = badge ?? matchItem.tokenBadge ?? null
        zoneLabel = '待你拍板'
      } else {
        const matchActive = (snap.activePipelines ?? []).find((p) => p.pipelineKey === pipelineKey)
        if (matchActive) {
          title = title || matchActive.title
          taskKey = taskKey || matchActive.taskKey || null
          badge = badge ?? matchActive.tokenBadge ?? null
          zoneLabel = '正在执行'
        } else {
          const matchWaiting = (snap.waitingPipelines ?? []).find((p) => p.pipelineKey === pipelineKey)
          if (matchWaiting) {
            title = title || matchWaiting.title
            taskKey = taskKey || matchWaiting.taskKey || null
            badge = badge ?? matchWaiting.tokenBadge ?? null
            zoneLabel = '等待中'
          } else {
            const matchDone = (snap.completedPipelines ?? []).find((p) => p.pipelineKey === pipelineKey)
            if (matchDone) {
              title = title || matchDone.title
              taskKey = taskKey || matchDone.taskKey || null
              badge = badge ?? matchDone.tokenBadge ?? null
              zoneLabel = '已完成'
            }
          }
        }
      }
    }

    const displayTitle = title || taskKey || pipelineKey
    return { displayTitle, taskKey, badge, detail, zoneLabel }
  }

  /**
   * @param {string} scopeKey
   * @param {AgentsMdGuardrailRule} r
   */
  function renderModalRuleItemHtml(scopeKey, r) {
    const isChecked = isRuleCheckedForScope(scopeKey, r)
    const badgeTag =
      r.alertCode === 'over_200k'
        ? '<span class="agents-rule-tag tag-red">&gt;200k</span>'
        : r.alertCode === 'context_spike'
          ? '<span class="agents-rule-tag tag-amber">防突刺</span>'
          : r.alertCode === 'high_calls'
            ? '<span class="agents-rule-tag tag-amber">控轮次</span>'
            : r.alertCode === 'low_cache'
              ? '<span class="agents-rule-tag tag-cyan">保缓存</span>'
              : '<span class="agents-rule-tag tag-cyan">防复发</span>'
    const evidenceHtml =
      typeof r.evidenceTag === 'string' && r.evidenceTag.trim()
        ? `<span class="agents-evidence-tag">${escapeHtml(r.evidenceTag)}</span>`
        : ''
    return `
      <label class="agents-rule-item ${isChecked ? 'is-checked' : ''}">
        <input
          type="checkbox"
          class="agents-rule-checkbox"
          data-action="toggle-agents-rule"
          data-scope-key="${escapeHtml(scopeKey)}"
          data-rule-id="${escapeHtml(r.id)}"
          ${isChecked ? 'checked' : ''}
        />
        <span class="agents-rule-body">
          <span class="agents-rule-title-row">${badgeTag}<span class="agents-rule-title">${escapeHtml(r.title)}</span>${evidenceHtml}</span>
          <code class="agents-rule-code">${escapeHtml(r.line)}</code>
        </span>
      </label>
    `
  }

  /**
   * Compact attribution entry bar rendered at the bottom of each pipeline's Token Diagnosis drawer.
   * @param {string} pipelineKey
   * @param {any} detail
   */
  function renderAgentsMdCompactEntryBarHtml(pipelineKey, detail) {
    const scopeKey = `diag:${pipelineKey}`
    const { attributedRules } = getCategorizedRulesForScope(scopeKey, pipelineKey)
    const inferredRepoId = agentsMdContextByPipelineKey[pipelineKey]?.inferredRepoId ?? null
    const matchedRepo = inferredRepoId
      ? registeredRepos.find((r) => r.repoId === inferredRepoId)
      : null
    const feedback = agentsMdFeedbackByScope[scopeKey] ?? null

    const summaryText =
      attributedRules.length > 0
        ? `🛡️ 已基于本链全景归因生成 ${attributedRules.length} 条专属防复发护栏`
        : '✨ 本链 Token 健康度良好，未检出异常归因病灶'

    return `
      <div class="agents-compact-entry-bar">
        <div class="agents-compact-entry-info">
          <span class="agents-compact-entry-title">${escapeHtml(summaryText)}</span>
          ${
            matchedRepo
              ? `<span class="mono-tag">关联仓库：${escapeHtml(matchedRepo.displayName)}/AGENTS.md</span>`
              : ''
          }
        </div>
        <button
          type="button"
          class="opt-btn opt-btn-direct-write agents-compact-entry-btn"
          data-action="open-agents-md-modal"
          data-pipeline-key="${escapeHtml(pipelineKey)}"
        >📦 沉淀规则到 AGENTS.md</button>
        ${
          feedback && !agentsMdModal
            ? `<div class="opt-feedback ${feedback.ok ? 'is-ok' : 'is-err'}" style="width:100%">${escapeHtml(feedback.msg)}</div>`
            : ''
        }
      </div>
    `
  }

  /**
   * Centered Modal for Pipeline-bound Dynamic Attribution Rule Crystallization.
   * Suspends DOM rendering while secondary `agentsMdPreviewModal` is active to prevent double-layer backdrop/edge overlap.
   */
  function renderAgentsMdModalHtml() {
    if (!agentsMdModal || agentsMdPreviewModal) {
      return ''
    }
    const { scopeKey, pipelineKey } = agentsMdModal
    const { attributedRules, allRules } = getCategorizedRulesForScope(scopeKey, pipelineKey)
    const selectedCount = allRules.filter((r) => isRuleCheckedForScope(scopeKey, r)).length
    const activeRepoId = getSelectedRepoIdForScope(scopeKey, pipelineKey)
    const inferredRepoId = agentsMdContextByPipelineKey[pipelineKey]?.inferredRepoId ?? null
    const busy = agentsMdBusyByScope[scopeKey] ?? null
    const isCopied = Boolean(agentsMdCopiedByScope[scopeKey])
    const feedback = agentsMdFeedbackByScope[scopeKey] ?? null
    const manualFallbackText = manualCopyTextByScope[scopeKey] ?? ''

    const modalTitle = '📦 沉淀执行链专属防复发规则到项目 AGENTS.md'

    const meta = resolvePipelineModalMeta(pipelineKey)
    const b = meta.badge
    const chips = []
    if (b) {
      const approx = b.isEstimated ? '≈' : ''
      chips.push(
        `输入 ${approx}${formatCompactTokens(b.totalInputTokens ?? 0)} / 输出 ${approx}${formatCompactTokens(b.totalOutputTokens ?? 0)}`
      )
      const peakCalls = b.peakNodeCalls ?? b.llmCalls ?? 0
      chips.push(`呼叫 ${b.llmCalls ?? 0} 次（单节点峰值 ${peakCalls} 次）`)
      const cacheRate = normalizeFiniteCacheHitRate(b.cacheHitRate)
      const ttlDrops =
        typeof b.ttlCacheDropCount === 'number'
          ? b.ttlCacheDropCount
          : (meta.detail?.cacheBreakpoints ?? []).filter(
              /** @param {any} bp */ (bp) => bp.category === 'ttl_expired'
            ).length
      const hotBreaks =
        typeof b.hotCacheBreakCount === 'number'
          ? b.hotCacheBreakCount
          : (meta.detail?.cacheBreakpoints ?? []).filter(
              /** @param {any} bp */ (bp) => bp.category === 'hot_prefix_break'
            ).length
      chips.push(
        `热缓存 ${cacheRate !== null ? `${approx}${cacheRate}%` : 'N/A'}${ttlDrops > 0 ? ` · TTL断层 ${ttlDrops}次` : ''}${hotBreaks > 0 ? ` · 热击穿 ${hotBreaks}次` : ''}`
      )
      chips.push(`>200k ${b.over200kCalls ?? 0} 次`)
      chips.push(`突刺 ${b.spikeCount ?? 0} 处`)
    }
    const pipelineContextHtml = `
      <div class="agents-pipeline-context-bar">
        <div class="agents-pipeline-context-title">${escapeHtml(meta.zoneLabel)} · ${escapeHtml(meta.displayTitle)}</div>
        ${
          chips.length > 0
            ? `<div class="agents-attr-chips">${chips.map((c) => `<span class="agents-attr-chip">${escapeHtml(c)}</span>`).join('')}</div>`
            : ''
        }
      </div>
    `

    const isRemoteEnv =
      isRemoteEnvSnapshot(snapshot) ||
      Boolean(agentsMdContextByPipelineKey[pipelineKey]?.localDirectWriteDisabled)
    const remoteDirectWriteReason =
      agentsMdContextByPipelineKey[pipelineKey]?.localDirectWriteDisabledReason ||
      `当前观测远端环境 ${resolveEnvDisplayName(snapshot)}，已禁用本地原子直写 AGENTS.md；可使用「复制规则」或「启动远端 Chat 写入」。`
    const repoLabelText = isRemoteEnv ? '目标远端项目：' : '目标本地项目：'
    const repoEmptyText = isRemoteEnv
      ? '未检测到远端 Orca 已登记仓库，仍可直接点击「复制规则」手动粘贴至项目 AGENTS.md。'
      : '未检测到 Orca 已登记本地仓库，仍可直接点击「复制规则」手动粘贴至项目 AGENTS.md。'

    const repoSelectHtml =
      registeredRepos.length > 0
        ? `
          <label class="agents-repo-row">
            <span class="agents-repo-label">${repoLabelText}</span>
            <select
              class="agents-repo-select"
              data-action="select-agents-repo"
              data-scope-key="${escapeHtml(scopeKey)}"
              aria-label="${isRemoteEnv ? '选择目标远端项目 AGENTS.md' : '选择目标本地项目 AGENTS.md'}"
            >
              ${registeredRepos
                .map((r) => {
                  const isSel = r.repoId === activeRepoId
                  const tag = inferredRepoId && r.repoId === inferredRepoId ? ' (自动关联)' : ''
                  return `<option value="${escapeHtml(r.repoId)}" ${isSel ? 'selected' : ''}>${escapeHtml(r.displayName + tag)} — ${escapeHtml(r.repoPath)}/AGENTS.md</option>`
                })
                .join('')}
            </select>
          </label>
        `
        : `<div class="agents-repo-empty">${repoEmptyText}</div>`

    const remoteWriteNoticeHtml = isRemoteEnv
      ? `<div class="callout tone-warning agents-remote-notice"><div class="callout-body">${escapeHtml(remoteDirectWriteReason)}</div></div>`
      : ''

    const rulesSectionsHtml =
      attributedRules.length > 0
        ? `
          <div class="agents-rule-group">
            <div class="agents-rule-group-head">🎯 基于本链 Token 全景归因自动生成（${attributedRules.length} 条 · 默认勾选）</div>
            <div class="agents-rule-list">${attributedRules.map((r) => renderModalRuleItemHtml(scopeKey, r)).join('')}</div>
          </div>
        `
        : `<div class="agents-healthy-banner">✨ 当前执行链 Token 健康度良好，未检出异常归因病灶，无需写入额外防复发护栏。</div>`

    const pKeyAttr = pipelineKey ? `data-pipeline-key="${escapeHtml(pipelineKey)}"` : ''
    const canRepoWrite = registeredRepos.length > 0 && Boolean(activeRepoId) && selectedCount > 0

    return `
      <div
        class="agents-modal-backdrop agents-crystallize-backdrop"
        data-action="close-agents-md-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="${escapeHtml(modalTitle)}"
      >
        <div class="agents-modal-dialog agents-crystallize-dialog">
          <div class="agents-modal-header">
            <div class="agents-modal-title">${escapeHtml(modalTitle)}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="close-agents-md-modal">✕ 关闭</button>
          </div>
          <div class="agents-modal-body">
            ${pipelineContextHtml}
            ${remoteWriteNoticeHtml}
            ${repoSelectHtml}
            ${rulesSectionsHtml}
            ${
              feedback
                ? `<div class="opt-feedback ${feedback.ok ? 'is-ok' : 'is-err'}">${escapeHtml(feedback.msg)}</div>`
                : ''
            }
            ${
              manualFallbackText
                ? `
                  <div class="agents-manual-copy-wrap">
                    <div class="agents-manual-copy-hint">请点击下方只读文本框全选手动复制（Cmd/Ctrl + A → Cmd/Ctrl + C）：</div>
                    <textarea
                      class="agents-manual-copy-box"
                      readonly
                      rows="4"
                      data-action="select-manual-copy"
                      aria-label="手动复制防复发规则文本框"
                    >${escapeHtml(manualFallbackText)}</textarea>
                  </div>
                `
                : ''
            }
          </div>
          <div class="agents-modal-footer">
            <button
              type="button"
              class="opt-btn opt-btn-copy ${isCopied ? 'is-copied' : ''}"
              data-action="copy-agents-rules"
              data-scope-key="${escapeHtml(scopeKey)}"
              ${pKeyAttr}
              ${selectedCount === 0 || busy === 'copy' ? 'disabled' : ''}
            >${isCopied ? '✓ 已复制规则' : '📋 复制规则'}</button>
            <button
              type="button"
              class="opt-btn opt-btn-launch"
              data-action="launch-agents-chat"
              data-scope-key="${escapeHtml(scopeKey)}"
              ${pKeyAttr}
              ${!canRepoWrite || busy === 'launch' ? 'disabled' : ''}
            >${busy === 'launch' ? '启动中…' : isRemoteEnv ? '🚀 启动远端 Chat 写入 AGENTS.md' : '🚀 启动 Chat 写入 AGENTS.md'}</button>
            <button
              type="button"
              class="opt-btn opt-btn-direct-write"
              data-action="open-agents-write-preview"
              data-scope-key="${escapeHtml(scopeKey)}"
              ${pKeyAttr}
              ${isRemoteEnv || !canRepoWrite || busy === 'preview' ? 'disabled' : ''}
              ${isRemoteEnv ? `title="${escapeHtml(remoteDirectWriteReason)}"` : ''}
            >${busy === 'preview' ? '校验中…' : '🛡️ 一键写入 AGENTS.md'}</button>
          </div>
        </div>
      </div>
    `
  }

  function renderAgentsMdPreviewModalHtml() {
    if (!agentsMdPreviewModal) {
      return ''
    }
    const m = agentsMdPreviewModal
    const pv = m.preview
    const pKeyAttr = m.pipelineKey ? `data-pipeline-key="${escapeHtml(m.pipelineKey)}"` : ''

    let bodyHtml = ''
    if (m.loading) {
      bodyHtml = `<div class="agents-modal-loading">🔍 正在校验白名单路径、git status 工作区状态、规则指纹去重与 <=120 行容量预算…</div>`
    } else if (m.error && !pv) {
      bodyHtml = `<div class="opt-feedback is-err">⚠️ 预览校验失败：${escapeHtml(m.error)}</div>`
    } else if (pv) {
      const modeBadge =
        pv.mode === 'initialize_skeleton'
          ? '<span class="agents-mode-pill mode-green">🆕 初始化四层标准骨架</span>'
          : pv.mode === 'insert_section_4'
            ? '<span class="agents-mode-pill mode-blue">⚓ 插入 ## 4. Anti-Patterns &amp; Guardrails</span>'
            : pv.mode === 'noop_all_duplicates'
              ? '<span class="agents-mode-pill mode-muted">⏭️ 所选规则均已存在</span>'
              : '<span class="agents-mode-pill mode-amber">⛔ 安全门禁阻断直写</span>'

      const dirtyBanner = pv.dirtyStatus?.warningMessage
        ? `
          <div class="agents-dirty-banner ${pv.dirtyStatus.agentsMdDirty ? 'is-critical' : 'is-warn'}">
            <div>⚠️ ${escapeHtml(pv.dirtyStatus.warningMessage)}</div>
            ${
              pv.dirtyStatus.agentsMdDirty && pv.canDirectWrite
                ? `
                  <label class="agents-dirty-ack">
                    <input
                      type="checkbox"
                      data-action="toggle-agents-dirty-ack"
                      ${m.acknowledgeDirty ? 'checked' : ''}
                    />
                    <span>我已知晓目标 AGENTS.md 存在未提交改动，确认在当前本地文件基础上追加护栏（不自动 git commit）</span>
                  </label>
                `
                : ''
            }
          </div>
        `
        : ''

      const blockBanner = pv.blockMessage
        ? `<div class="opt-feedback is-err">⛔ ${escapeHtml(pv.blockMessage)}</div>`
        : ''

      const errBanner = m.error
        ? `<div class="opt-feedback is-err">⚠️ ${escapeHtml(m.error)}</div>`
        : ''

      const itemsHtml = Array.isArray(pv.items)
        ? pv.items
            .map((it) => {
              const stPill =
                it.status === 'to_add'
                  ? '<span class="agents-item-status is-add">🆕 待新增</span>'
                  : '<span class="agents-item-status is-skip">⏭️ 已跳过（已存在等价条款）</span>'
              return `<div class="agents-preview-item">${stPill}<span class="agents-preview-title">${escapeHtml(it.title)}</span></div>`
            })
            .join('')
        : ''

      const diffLinesHtml = String(pv.diffPreview ?? '')
        .split('\n')
        .map((line) => {
          const cls =
            line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')
              ? 'diff-line diff-line-hdr'
              : line.startsWith('+')
                ? 'diff-line diff-line-add'
                : 'diff-line'
          return `<div class="${cls}">${escapeHtml(line)}</div>`
        })
        .join('')

      bodyHtml = `
        <div class="agents-modal-meta">
          <div><strong>目标仓库：</strong>${escapeHtml(pv.displayName)} ${modeBadge}</div>
          <div class="agents-modal-path"><code>${escapeHtml(pv.targetAgentsMdPath)}</code></div>
          <div class="agents-modal-quotas">
            <span>总行数：<strong>${pv.beforeLineCount} → ${pv.afterLineCount}</strong> / ${pv.maxLinesLimit} 行</span>
            <span>·</span>
            <span>## 4. 护栏数：<strong>${pv.beforeGuardrailCount} → ${pv.afterGuardrailCount}</strong> / ${pv.maxGuardrailsLimit} 条</span>
          </div>
        </div>
        ${dirtyBanner}
        ${blockBanner}
        ${errBanner}
        <div class="agents-preview-items">${itemsHtml}</div>
        <div class="agents-diff-box" role="region" aria-label="AGENTS.md Diff 预览">${diffLinesHtml}</div>
      `
    }

    const canConfirm =
      Boolean(pv && pv.canDirectWrite && !m.loading && !m.applying) &&
      (!pv?.dirtyStatus?.agentsMdDirty || m.acknowledgeDirty)

    return `
      <div
        class="agents-modal-backdrop agents-preview-backdrop"
        data-action="close-agents-write-preview-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="AGENTS.md 写入预览确认"
      >
        <div class="agents-modal-dialog">
          <div class="agents-modal-header">
            <div class="agents-modal-title">🛡️ AGENTS.md 写入预览与安全门禁确认</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="close-agents-write-preview">✕ 关闭</button>
          </div>
          <div class="agents-modal-body">${bodyHtml}</div>
          <div class="agents-modal-footer">
            <button
              type="button"
              class="btn btn-xs btn-outline"
              data-action="close-agents-write-preview"
              ${m.applying ? 'disabled' : ''}
            >取消</button>
            <button
              type="button"
              class="opt-btn opt-btn-launch"
              data-action="launch-agents-chat"
              data-scope-key="${escapeHtml(m.scopeKey)}"
              ${pKeyAttr}
              ${m.applying ? 'disabled' : ''}
            >🚀 改走启动 Chat 写入</button>
            <button
              type="button"
              class="opt-btn opt-btn-direct-write"
              data-action="confirm-agents-write"
              ${!canConfirm ? 'disabled' : ''}
            >${m.applying ? '写入中…' : '✅ 确认原子写入 AGENTS.md'}</button>
          </div>
        </div>
      </div>
    `
  }

  /**
   * @param {string} cardKey
   * @param {string} pipelineKey
   * @param {PipelineTokenBadgeSummary | null | undefined} badge
   * @returns {string}
   */
  function renderTokenHealthBadgeHtml(cardKey, pipelineKey, badge) {
    if (!badge) {
      return ''
    }
    const isDetailOpen = Boolean(tokenDetailView && tokenDetailView.cardKey === cardKey)
    const isHoverOpen = Boolean(tokenHoverPopover && tokenHoverPopover.cardKey === cardKey)
    const isRemoteUnsupported = Boolean(
      badge.remoteUnsupported || (isRemoteEnvSnapshot(snapshot) && badge.tone === 'unavailable')
    )
    if (isRemoteUnsupported) {
      const envName = resolveEnvDisplayName(snapshot)
      const remoteHint = `当前观测远端环境 ${envName}，暂不支持跨机读取宿主机本地 SQLite Token 归因；请切回本机或在宿主机查看`
      return `
        <span
          class="token-health-badge is-unavailable is-remote-unsupported is-static"
          aria-label="${escapeHtml(remoteHint)}"
        >
          <svg class="badge-remote-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18"></path><path d="M12 3a14 14 0 0 1 0 18"></path><path d="M12 3a14 14 0 0 0 0 18"></path></svg>
          <span>远端暂不支持归因</span>
        </span>
      `
    }
    const hasReusedSessions = (badge.reusedSessionCount ?? 0) > 0
    const isReusedOnlyZeroCalls =
      badge.tone === 'unavailable' && (badge.llmCalls ?? 0) === 0 && hasReusedSessions
    const isUnavailableNoData =
      badge.tone === 'unavailable' && (badge.llmCalls ?? 0) === 0 && !hasReusedSessions
    if (isUnavailableNoData) {
      return `
        <span
          class="token-health-badge is-unavailable is-static"
          aria-label="暂无可归因的本地 Token 账单"
        >
          <span class="token-badge-dot dot-unavailable" aria-hidden="true"></span>
          <span>暂无账单</span>
        </span>
      `
    }
    const toneClass = `is-${badge.tone || 'unavailable'}${isReusedOnlyZeroCalls ? ' is-reused-only' : ''}`
    const badgeCacheRate = normalizeFiniteCacheHitRate(badge.cacheHitRate)
    let label = isReusedOnlyZeroCalls ? '复用会话 · 已计主链' : '暂无账单'
    let indicatorHtml = isReusedOnlyZeroCalls
      ? SVG_LINK_12
      : '<span class="token-badge-dot dot-unavailable" aria-hidden="true"></span>'
    if (badge.tone === 'danger') {
      const peakStr = formatCompactTokens(badge.peakContextTokens)
      label =
        badge.alerts.length > 0
          ? `Token 高耗 · ${badge.alerts.length} 项异常 (${peakStr} 峰)`
          : `Token 高耗 (${peakStr} 峰)`
      indicatorHtml = '<span class="token-badge-dot dot-danger" aria-hidden="true"></span>'
    } else if (badge.tone === 'warning') {
      const spikeHint =
        badge.spikeCount > 0
          ? `${badge.spikeCount} 突刺`
          : badgeCacheRate !== null && badgeCacheRate < 70
            ? `${badgeCacheRate}% 缓存`
            : `${badge.alerts.length} 项关注`
      label = `${badge.llmCalls} 呼 · ${spikeHint}`
      indicatorHtml = '<span class="token-badge-dot dot-warning" aria-hidden="true"></span>'
    } else if (badge.tone === 'estimated') {
      label = `${badge.llmCalls} 呼 · ≈ 估算`
      indicatorHtml = '<span class="token-badge-dot dot-estimated" aria-hidden="true"></span>'
    } else if (badge.tone === 'healthy') {
      const cachePart =
        badgeCacheRate !== null ? ` · ${badgeCacheRate}% 缓存` : ' · 健康'
      label = `${badge.llmCalls} 呼${cachePart}`
      indicatorHtml = '<span class="token-badge-dot dot-healthy" aria-hidden="true"></span>'
    }
    const ariaLabel = isReusedOnlyZeroCalls
      ? `Token 健康度：${label}。复用协调会话 Token 已计入主链路，悬停速览或点击查看完整诊断`
      : hasReusedSessions
        ? `Token 健康度：${label}（不含已计入主链路的复用协调会话消耗），悬停速览或点击查看完整诊断`
        : `Token 健康度：${label}，悬停速览或点击查看完整诊断`

    return `
      <button
        type="button"
        class="token-health-badge ${escapeHtml(toneClass)} ${isDetailOpen ? 'is-open' : ''} ${isHoverOpen ? 'is-hover-open' : ''}"
        data-action="toggle-token-drawer"
        data-card-key="${escapeHtml(cardKey)}"
        data-pipeline-key="${escapeHtml(pipelineKey)}"
        aria-label="${escapeHtml(ariaLabel)}"
        aria-expanded="${isDetailOpen ? 'true' : 'false'}"
      >
        ${indicatorHtml}
        <span>${escapeHtml(label)}</span>
        <span class="token-badge-cta" aria-hidden="true"><span class="cta-full">查看诊断</span><span class="cta-short">诊断</span>${SVG_CHEVRON_RIGHT_11}</span>
      </button>
    `
  }

  /**
   * Resolves the latest card metadata & Token badge for a hover popover or full-width drill-down view.
   * @param {string} cardKey
   * @param {string} pipelineKey
   * @returns {{ badge: PipelineTokenBadgeSummary | null; taskKey: string | null; itemNumber: number | null; title: string }}
   */
  function findCardMetaForTokenView(cardKey, pipelineKey) {
    if (!snapshot) {
      return { badge: null, taskKey: null, itemNumber: null, title: pipelineKey }
    }
    for (const item of snapshot.items ?? []) {
      const cKey = `needs:${item.uid}`
      const pKey = item.pipelineKey ?? item.tokenBadge?.pipelineKey ?? cKey
      if (cKey === cardKey || pKey === pipelineKey) {
        return {
          badge: item.tokenBadge ?? null,
          taskKey: item.taskKey ?? null,
          itemNumber: item.number ?? null,
          title: cleanDisplayTitle(item.title, item.taskKey)
        }
      }
    }
    for (const pipe of [
      ...(snapshot.activePipelines ?? []),
      ...(snapshot.waitingPipelines ?? []),
      ...(snapshot.completedPipelines ?? [])
    ]) {
      const matchesCard =
        `active:${pipe.pipelineKey}` === cardKey ||
        `waiting:${pipe.pipelineKey}` === cardKey ||
        `completed:${pipe.pipelineKey}` === cardKey
      if (matchesCard || pipe.pipelineKey === pipelineKey) {
        return {
          badge: pipe.tokenBadge ?? null,
          taskKey: pipe.taskKey ?? null,
          itemNumber: pipe.itemNumber ?? null,
          title: cleanDisplayTitle(pipe.title, pipe.taskKey)
        }
      }
    }
    return { badge: null, taskKey: null, itemNumber: null, title: pipelineKey }
  }

  /**
   * Builds concise L1 hover summary bullet points (max 2) and a 1-line suggestion from badge data.
   * @param {PipelineTokenBadgeSummary | null | undefined} badge
   * @param {PipelineTokenDiagnosisDetail | undefined} cachedDetail
   * @returns {{ reasons: string[]; advice: string }}
   */
  function buildHoverSummaryReasonsAndAdvice(badge, cachedDetail) {
    if (!badge) {
      return {
        reasons: ['当前暂无可用 Token 归因摘要数据'],
        advice: '点击下方按钮加载完整诊断明细'
      }
    }
    const alerts = badge.alerts ?? []
    const cacheRate = normalizeFiniteCacheHitRate(badge.cacheHitRate)
    /** @type {string[]} */
    const reasons = []

    if ((badge.over200kCalls ?? 0) > 0 || alerts.includes('over_200k')) {
      reasons.push(
        `单轮上下文峰值达 ${formatCompactTokens(badge.peakContextTokens)}（${badge.over200kCalls} 次超 200k 窗口）`
      )
    }
    if ((badge.spikeCount ?? 0) > 0 || alerts.includes('context_spike')) {
      const topSpike = cachedDetail?.spikes?.[0]
      if (topSpike) {
        reasons.push(
          `检测到 ${badge.spikeCount} 次单轮突刺，最大增量 +${formatCompactTokens(topSpike.deltaTokens)}（${topSpike.toolName}）`
        )
      } else {
        reasons.push(`检测到 ${badge.spikeCount} 次单轮上下文骤增突刺`)
      }
    }
    if (cacheRate !== null && cacheRate < 70) {
      const hotBreaks = badge.hotCacheBreakCount ?? 0
      const ttlDrops = badge.ttlCacheDropCount ?? 0
      if (hotBreaks > 0) {
        reasons.push(`缓存命中率 ${cacheRate}%，出现 ${hotBreaks} 次热执行前缀击穿`)
      } else if (ttlDrops > 0) {
        reasons.push(`缓存命中率 ${cacheRate}%（含 ${ttlDrops} 次空闲 TTL 过期）`)
      } else {
        reasons.push(`缓存命中率偏低（${cacheRate}%，建议维持 >= 70%）`)
      }
    }
    if (alerts.includes('high_calls') || badge.callAlertTone === 'warning' || badge.callAlertTone === 'danger') {
      const nodeHint = badge.peakNodeLabel ? `（${badge.peakNodeLabel} 峰值 ${badge.peakNodeCalls ?? badge.llmCalls} 呼）` : ''
      reasons.push(`单会话调用偏高频：整链 ${badge.llmCalls} 呼${nodeHint}`)
    }
    if (badge.isEstimated) {
      reasons.push('部分节点缺少精确账单，当前按估算口径展示')
    }
    if ((badge.reusedSessionCount ?? 0) > 0) {
      reasons.push(`含 ${badge.reusedSessionCount} 个复用协调会话，消耗已归入主链不重复计费`)
    }

    if (reasons.length === 0) {
      if (badge.tone === 'unavailable') {
        reasons.push('尚未捕获到可归因的本地模型调用记录')
      } else {
        reasons.push(`整链共 ${badge.llmCalls} 次调用，峰值上下文 ${formatCompactTokens(badge.peakContextTokens)}，各项指标正常`)
      }
    }

    let advice = '上下文与缓存效率良好，可进入详情查看分 Bot 明细'
    if ((badge.over200kCalls ?? 0) > 0 || alerts.includes('over_200k')) {
      advice = '建议按阶段拆分子任务或收窄单次读取窗口，避免突破 200k 上下文'
    } else if ((badge.spikeCount ?? 0) > 0 || alerts.includes('context_spike')) {
      advice = '建议检查单次工具大体积返回并改用切片读取，进入详情定位突刺源'
    } else if (cacheRate !== null && cacheRate < 70) {
      advice = '建议稳定热执行期系统前缀并合并串行探查命令，提升缓存复用率'
    } else if (alerts.includes('high_calls') || badge.callAlertTone === 'warning' || badge.callAlertTone === 'danger') {
      advice = '建议收敛工具循环或委派子代理分治，降低重复上下文重传'
    } else if (badge.tone === 'unavailable') {
      advice = '可进入详情页检查归因状态或重试加载'
    }

    return {
      reasons: reasons.slice(0, 2),
      advice
    }
  }

  /**
   * Renders L1 Hover 3-second glance summary popover (no pin toggle, no heavy inline detail).
   * @param {string} cardKey
   * @param {string} pipelineKey
   * @param {PipelineTokenBadgeSummary | null} badge
   * @returns {string}
   */
  function renderTokenHoverSummaryHtml(cardKey, pipelineKey, badge) {
    const tone = badge?.tone || 'unavailable'
    const cachedDetail = tokenDetailByPipelineKey[pipelineKey]
    const cacheRate = normalizeFiniteCacheHitRate(badge?.cacheHitRate)
    const isEst = Boolean(badge?.isEstimated)
    const approx = isEst ? '≈ ' : ''

    const peakVal =
      badge && (badge.peakContextTokens ?? 0) > 0
        ? `${approx}${formatCompactTokens(badge.peakContextTokens)}`
        : '—'
    const peakToneClass =
      (badge?.over200kCalls ?? 0) > 0 || (badge?.peakContextTokens ?? 0) > 200_000
        ? 'is-danger'
        : (badge?.peakContextTokens ?? 0) > 120_000
          ? 'is-warning'
          : ''

    const cacheVal = cacheRate !== null ? `${cacheRate}%` : '—'
    const cacheToneClass =
      cacheRate !== null && cacheRate < 50
        ? 'is-danger'
        : cacheRate !== null && cacheRate < 70
          ? 'is-warning'
          : cacheRate !== null
            ? 'is-healthy'
            : ''

    const thirdLabel = (badge?.spikeCount ?? 0) > 0 ? '突刺 / 呼叫' : 'LLM 呼叫'
    const thirdVal =
      (badge?.spikeCount ?? 0) > 0
        ? `${badge?.spikeCount} 突刺 · ${badge?.llmCalls ?? 0} 呼`
        : `${badge?.llmCalls ?? 0} 呼`
    const thirdToneClass =
      (badge?.spikeCount ?? 0) > 0 || badge?.callAlertTone === 'warning'
        ? 'is-warning'
        : badge?.callAlertTone === 'danger'
          ? 'is-danger'
          : ''

    const { reasons, advice } = buildHoverSummaryReasonsAndAdvice(badge, cachedDetail)

    return `
      <div
        class="token-popover-layer is-open is-hover tone-${escapeHtml(tone)}"
        role="dialog"
        aria-label="Token 健康度速览"
        data-card-key="${escapeHtml(cardKey)}"
        data-pipeline-key="${escapeHtml(pipelineKey)}"
        data-mode="hover"
        data-tone="${escapeHtml(tone)}"
      >
        <div class="token-pop-card">
          <div class="token-pop-accent-strip" aria-hidden="true"></div>
          <div class="token-pop-body">
            <div class="token-pop-header">
              <div class="token-pop-title">
                ${SVG_DIAG_12}
                <span>Token 健康度速览</span>
              </div>
            </div>

            <div class="token-pop-kpi-row">
              <div class="token-pop-kpi-box">
                <div class="token-pop-kpi-lbl">上下文水位</div>
                <div class="token-pop-kpi-val ${peakToneClass}">${escapeHtml(peakVal)}</div>
              </div>
              <div class="token-pop-kpi-box">
                <div class="token-pop-kpi-lbl">缓存命中</div>
                <div class="token-pop-kpi-val ${cacheToneClass}">${escapeHtml(cacheVal)}</div>
              </div>
              <div class="token-pop-kpi-box">
                <div class="token-pop-kpi-lbl">${escapeHtml(thirdLabel)}</div>
                <div class="token-pop-kpi-val ${thirdToneClass}">${escapeHtml(thirdVal)}</div>
              </div>
            </div>

            <ul class="token-pop-reasons">
              ${reasons
                .map(
                  (r) =>
                    `<li class="token-pop-reason-item"><span class="token-pop-bullet" aria-hidden="true"></span><span>${escapeHtml(r)}</span></li>`
                )
                .join('')}
            </ul>

            <div class="token-pop-advice">${escapeHtml(advice)}</div>
          </div>

          <div class="token-pop-cta-foot">
            <button
              type="button"
              class="token-pop-enter-btn"
              data-action="open-token-detail"
              data-card-key="${escapeHtml(cardKey)}"
              data-pipeline-key="${escapeHtml(pipelineKey)}"
            >
              <span>查看完整明细与一键优化</span>
              ${SVG_CHEVRON_RIGHT_11}
            </button>
          </div>
        </div>
      </div>
    `
  }

  /**
   * Renders the active L1 Hover Popover HTML (empty when closed or when L2 drill-down is active).
   * @returns {string}
   */
  function renderTokenPopoverHtml() {
    if (!tokenHoverPopover || tokenDetailView) {
      return ''
    }
    const { cardKey, pipelineKey } = tokenHoverPopover
    const { badge } = findCardMetaForTokenView(cardKey, pipelineKey)
    return renderTokenHoverSummaryHtml(cardKey, pipelineKey, badge)
  }

  /**
   * Renders L2 Full-Width Sidebar Drill-Down View with sticky top back bar, full diagnosis content,
   * and sticky bottom action bar.
   * @returns {string}
   */
  function renderTokenDetailViewHtml() {
    if (!tokenDetailView) {
      return ''
    }
    const { cardKey, pipelineKey } = tokenDetailView
    const meta = findCardMetaForTokenView(cardKey, pipelineKey)
    const detail = tokenDetailByPipelineKey[pipelineKey]
    const resolvedBadge = detail?.badge || meta.badge
    const tone = resolvedBadge?.tone || 'unavailable'
    const isCopied = Boolean(copiedPromptByPipelineKey[pipelineKey])
    const isLaunching = Boolean(launchingChatByPipelineKey[pipelineKey])
    const hasActions = Boolean(detail && !detail.remoteUnsupported)

    const headingPrefixParts = []
    if (meta.taskKey) {
      headingPrefixParts.push(`<span class="task-badge tone-blue">${escapeHtml(meta.taskKey)}</span>`)
    }
    if (meta.itemNumber !== null) {
      headingPrefixParts.push(`<span class="item-num">#${meta.itemNumber}</span>`)
    }

    const drawerHtml = renderTokenDrawerHtml(cardKey, pipelineKey, meta.badge)

    return `
      <div
        class="token-detail-view tone-${escapeHtml(tone)}"
        role="region"
        aria-label="Token 健康度全景诊断详情"
        data-card-key="${escapeHtml(cardKey)}"
        data-pipeline-key="${escapeHtml(pipelineKey)}"
        data-tone="${escapeHtml(tone)}"
      >
        <header class="token-dv-header">
          <button
            type="button"
            class="token-dv-back-btn"
            data-action="close-token-detail"
            aria-label="返回列表"
          >
            ${SVG_ARROW_LEFT_13}
            <span>返回列表</span>
          </button>
          <div class="token-dv-heading">
            ${headingPrefixParts.join('')}
            <span class="token-dv-title">${escapeHtml(meta.title || 'Token 全景归因与优化')}</span>
          </div>
        </header>

        <div class="token-dv-scroll">
          ${drawerHtml}
        </div>

        ${
          hasActions
            ? `
              <footer class="token-dv-footer">
                <button
                  type="button"
                  class="opt-btn opt-btn-launch token-dv-primary-btn"
                  data-action="launch-opt-chat"
                  data-pipeline-key="${escapeHtml(pipelineKey)}"
                  ${isLaunching ? 'disabled' : ''}
                >${isLaunching ? '启动中…' : `${SVG_LAUNCH_12}<span>启动独立分析 Chat</span>`}</button>
                <button
                  type="button"
                  class="opt-btn opt-btn-copy ${isCopied ? 'is-copied' : ''}"
                  data-action="copy-token-prompt"
                  data-pipeline-key="${escapeHtml(pipelineKey)}"
                >${isCopied ? '✓ 已复制 Prompt' : `${SVG_COPY_12}<span>复制优化 Prompt</span>`}</button>
              </footer>
            `
            : ''
        }
      </div>
    `
  }

  /**
   * @param {string} cardKey
   * @param {string} metricKey
   * @returns {string}
   */
  function renderExplainerPopoverHtml(cardKey, metricKey) {
    const info = METRIC_EXPLAINERS[metricKey]
    if (!info) {
      return ''
    }
    const rows =
      'rows' in info && Array.isArray(info.rows)
        ? info.rows
        : 'what' in info
          ? [
              { key: '① 指标含义', desc: info.what, strong: false },
              { key: '② 理想阈值', desc: info.threshold, strong: true },
              { key: '③ 放大原理', desc: info.whyAmplify, strong: false },
              { key: '④ 常见诱因', desc: info.causes, strong: false },
              { key: '⑤ 优化方法', desc: info.howToFix, strong: true }
            ]
          : []
    return `
      <div class="explainer-popover" role="region" aria-label="${escapeHtml(info.title)}">
        <div class="explainer-head">
          <span>💡 ${escapeHtml(info.title)}</span>
          <button
            type="button"
            class="btn btn-xs btn-ghost"
            data-action="close-metric-explainer"
            data-card-key="${escapeHtml(cardKey)}"
          >收起 ✕</button>
        </div>
        ${rows
          .map(
            (/** @type {ExplainerRow} */ r) =>
              `<div class="explainer-item"><span class="explainer-key">${escapeHtml(r.key)}</span><span class="explainer-desc">${r.strong ? `<strong>${escapeHtml(r.desc)}</strong>` : escapeHtml(r.desc)}</span></div>`
          )
          .join('')}
      </div>
    `
  }

  /**
   * @param {string} cardKey
   * @param {string} pipelineKey
   * @param {PipelineTokenBadgeSummary | null | undefined} badge
   * @returns {string}
   */
  function renderTokenDrawerHtml(cardKey, pipelineKey, badge) {
    const isLoading = Boolean(tokenLoadingByPipelineKey[pipelineKey])
    const errMsg = tokenErrorByPipelineKey[pipelineKey]
    const detail = tokenDetailByPipelineKey[pipelineKey]

    if (isLoading && !detail) {
      return `
        <section class="token-diag-drawer" aria-label="Token 诊断详情加载中">
          <div class="drawer-head">
            <div class="drawer-title">${SVG_DIAG_12}<span>Token 健康度诊断加载中…</span></div>
          </div>
          <div class="token-diag-loading">
            <div class="sk-line sk-w85"></div>
            <div class="sk-line sk-w60"></div>
          </div>
        </section>
      `
    }

    if (errMsg && !detail) {
      return `
        <section class="token-diag-drawer" aria-label="Token 诊断加载异常">
          <div class="drawer-head">
            <div class="drawer-title">${SVG_DIAG_12}<span>Token 健康度诊断</span></div>
          </div>
          <div class="callout tone-warning">
            <div class="callout-body">${escapeHtml(errMsg)}</div>
            <button
              type="button"
              class="btn btn-xs btn-outline"
              data-action="retry-token-diagnosis"
              data-card-key="${escapeHtml(cardKey)}"
              data-pipeline-key="${escapeHtml(pipelineKey)}"
            >重试诊断</button>
          </div>
        </section>
      `
    }

    if (!detail) {
      return ''
    }

    if (detail.remoteUnsupported) {
      const envName = detail.remoteEnvironmentName || resolveEnvDisplayName(snapshot)
      const reason =
        detail.remoteUnsupportedReason ||
        `当前观测远端环境 ${envName}，暂不支持跨机读取宿主机本地 SQLite Token 归因；请切回本机或在宿主机查看`
      return `
        <section class="token-diag-drawer is-remote-unsupported" aria-label="远端环境暂不支持 Token 归因">
          <div class="drawer-head">
            <div class="drawer-title">${SVG_DIAG_12}<span>Token 全景归因（远端环境暂不支持）</span></div>
          </div>
          <div class="callout tone-warning">
            <div class="callout-body">${escapeHtml(reason)}</div>
            <div class="callout-actions">
              <button
                type="button"
                class="btn btn-xs btn-outline"
                data-action="switch-to-local-env"
                ${isSwitchingEnvironment ? 'disabled' : ''}
              >切回本机</button>
            </div>
          </div>
        </section>
      `
    }

    const b = detail.badge || badge
    const isEst = Boolean(b?.isEstimated)
    const approx = isEst ? '≈ ' : ''
    const openMetric = openExplainerByCardKey[cardKey] ?? null
    const isCopied = Boolean(copiedPromptByPipelineKey[pipelineKey])
    const isLaunching = Boolean(launchingChatByPipelineKey[pipelineKey])
    const isPreviewOpen = Boolean(promptPreviewOpenByCardKey[cardKey])
    const feedback = optFeedbackByPipelineKey[pipelineKey]

    const hasOver200kNode = Boolean(
      detail.nodeOver200kBreakdown &&
        detail.nodeOver200kBreakdown.some((n) =>
          Boolean(n.isOver200k || (n.over200kCalls ?? 0) > 0 || (n.peakContextTokens ?? 0) > 200_000)
        )
    )
    const isOver200kAbnormal =
      (b?.over200kCalls ?? 0) > 0 || (b?.alerts ?? []).includes('over_200k') || hasOver200kNode
    const over200kValTone = isOver200kAbnormal ? 'is-danger' : 'is-healthy'
    const over200kBoxTone = isOver200kAbnormal ? 'tone-danger' : ''
    const over200kNodesHtml =
      detail.nodeOver200kBreakdown && detail.nodeOver200kBreakdown.length > 0
        ? `<div class="node-over200k-list">${detail.nodeOver200kBreakdown
            .map((n) => {
              const nApprox = n.isEstimated ? '≈ ' : ''
              const isOver = Boolean(
                n.isOver200k || (n.over200kCalls ?? 0) > 0 || (n.peakContextTokens ?? 0) > 200_000
              )
              const cls = isOver ? 'node-over200k-chip is-over200k' : 'node-over200k-chip'
              const mark = isOver ? ' 🔴' : ''
              const basePart =
                typeof n.firstCallBaseTokens === 'number' && Number.isFinite(n.firstCallBaseTokens)
                  ? ` · 底座 ${nApprox}${formatCompactTokens(n.firstCallBaseTokens)}`
                  : ''
              const growthPart =
                typeof n.windowNetGrowthTokens === 'number' &&
                Number.isFinite(n.windowNetGrowthTokens)
                  ? ` · 本窗净增 +${nApprox}${formatCompactTokens(n.windowNetGrowthTokens)}`
                  : ''
              const coldPart =
                typeof n.netUncachedInputTokens === 'number' &&
                Number.isFinite(n.netUncachedInputTokens)
                  ? ` · 净未缓存 ${nApprox}${formatCompactTokens(n.netUncachedInputTokens)}`
                  : ''
              const overlapPart = n.hasMultiItemWindowOverlap
                ? ` · ⚠️多事项混切${Array.isArray(n.overlappingItemLabels) && n.overlappingItemLabels.length > 0 ? `(${n.overlappingItemLabels.join(',')})` : ''}`
                : ''
              const text = `${n.nodeLabel} (${n.over200kCalls ?? 0} 次${mark} · 峰值 ${nApprox}${formatCompactTokens(n.peakContextTokens ?? 0)}${basePart}${growthPart}${coldPart}${overlapPart})`
              return `<span class="${cls}">${escapeHtml(text)}</span>`
            })
            .join('')}</div>`
        : ''

    const calls = b?.llmCalls ?? 0
    const breakdownList = Array.isArray(detail.nodeCallsBreakdown) ? detail.nodeCallsBreakdown : []
    let derivedCallSeverity = 0
    let fallbackPeakCalls = 0
    let fallbackPeakLabel = ''
    let hasSingleSessionPeak = false
    for (const nc of breakdownList) {
      const peakVal =
        typeof nc.peakSessionCalls === 'number' && Number.isFinite(nc.peakSessionCalls)
          ? nc.peakSessionCalls
          : null
      let severity = 0
      if (nc.tone === 'danger') {
        severity = 2
      } else if (nc.tone === 'warning') {
        severity = 1
      } else if (nc.tone === 'healthy') {
        severity = 0
      } else if (peakVal !== null) {
        severity = evaluateNodeCallSeverity(nc.nodeLabel, peakVal).severity
      }
      if (severity > derivedCallSeverity) {
        derivedCallSeverity = severity
      }
      if (peakVal !== null && peakVal > fallbackPeakCalls) {
        hasSingleSessionPeak = true
        fallbackPeakCalls = peakVal
        fallbackPeakLabel = nc.nodeLabel
      }
    }
    const resolvedCallTone =
      b?.callAlertTone ??
      (derivedCallSeverity >= 2
        ? 'danger'
        : derivedCallSeverity === 1 || (b?.alerts ?? []).includes('high_calls')
          ? 'warning'
          : 'healthy')
    const callsValTone =
      calls === 0
        ? ''
        : resolvedCallTone === 'danger'
          ? 'is-danger'
          : resolvedCallTone === 'warning'
            ? 'is-warning'
            : 'is-healthy'
    const callsBoxTone =
      resolvedCallTone === 'danger'
        ? 'tone-danger'
        : resolvedCallTone === 'warning'
          ? 'tone-warning'
          : ''

    const hasBadgePeakCalls =
      typeof b?.peakNodeCalls === 'number' && Number.isFinite(b.peakNodeCalls)
    const isLegacySingleSessionOnly =
      !hasBadgePeakCalls &&
      !hasSingleSessionPeak &&
      detail.totalSessionsCount === 1 &&
      breakdownList.length === 1
    const peakNodeCalls = hasBadgePeakCalls
      ? b.peakNodeCalls
      : hasSingleSessionPeak
        ? fallbackPeakCalls
        : isLegacySingleSessionOnly
          ? breakdownList[0].llmCalls
          : null
    const peakNodeLabel =
      (typeof b?.peakNodeLabel === 'string' && b.peakNodeLabel.trim()
        ? b.peakNodeLabel.trim()
        : hasSingleSessionPeak
          ? fallbackPeakLabel
          : isLegacySingleSessionOnly
            ? breakdownList[0].nodeLabel
            : '') || (calls > 0 ? '单会话' : '暂无活跃节点')
    const callsValText =
      calls <= 0
        ? '整链共 0 次 · 单节点峰值 0 次（暂无活跃节点）'
        : peakNodeCalls !== null
          ? `整链共 ${calls} 次 · 单节点峰值 ${peakNodeCalls} 次（${peakNodeLabel}）`
          : `整链共 ${calls} 次`

    const callsBreakdownText =
      breakdownList.length > 0
        ? breakdownList
            .map((nc) => {
              const peakVal =
                typeof nc.peakSessionCalls === 'number' && Number.isFinite(nc.peakSessionCalls)
                  ? nc.peakSessionCalls
                  : null
              const nodeTone =
                nc.tone === 'danger' || nc.tone === 'warning' || nc.tone === 'healthy'
                  ? nc.tone
                  : peakVal !== null
                    ? evaluateNodeCallSeverity(nc.nodeLabel, peakVal).tone
                    : 'healthy'
              const mark = nodeTone === 'danger' ? ' 🔴' : nodeTone === 'warning' ? ' 🟠' : ''
              const isExp =
                typeof nc.isExperiential === 'boolean'
                  ? nc.isExperiential
                  : isExperientialNodeLabel(nc.nodeLabel)
              const limit =
                typeof nc.baselineLimit === 'number' && Number.isFinite(nc.baselineLimit)
                  ? nc.baselineLimit
                  : isExp
                    ? 40
                    : 25
              const expHint = isExp ? ` [实测≤${limit}]` : ''
              const callsDesc =
                peakVal !== null && nc.llmCalls > peakVal
                  ? `${nc.llmCalls} 次 · 单会话峰值 ${peakVal} 次`
                  : `${nc.llmCalls} 次`
              return `${nc.nodeLabel} (${callsDesc}${mark}${expHint})`
            })
            .join(' · ')
        : '暂无节点分布'

    const cacheRate = normalizeFiniteCacheHitRate(b?.cacheHitRate)
    const overallCacheRate = normalizeFiniteCacheHitRate(b?.overallCacheHitRate)
    const isAllSingleColdStart =
      cacheRate === null &&
      typeof b?.warmLlmCalls === 'number' &&
      b.warmLlmCalls === 0 &&
      calls > 0 &&
      !isEst
    const hasLowCache = (b?.alerts ?? []).includes('low_cache')
    const cacheValTone =
      cacheRate === null
        ? isAllSingleColdStart
          ? 'is-healthy'
          : ''
        : hasLowCache || cacheRate < 70
          ? 'is-warning'
          : 'is-healthy'
    const cacheBoxTone = hasLowCache ? 'tone-warning' : ''
    const cacheValText =
      cacheRate !== null
        ? `${approx}${cacheRate}%`
        : isAllSingleColdStart
          ? '首轮冷启动（无热轮次）'
          : 'N/A'

    const hasSplitCounts =
      typeof b?.ttlCacheDropCount === 'number' ||
      typeof b?.hotCacheBreakCount === 'number' ||
      typeof b?.missingTimestampCacheBreakCount === 'number' ||
      (detail.cacheBreakpoints && detail.cacheBreakpoints.some((bp) => Boolean(bp.category)))
    const ttlDropCount =
      typeof b?.ttlCacheDropCount === 'number'
        ? b.ttlCacheDropCount
        : (detail.cacheBreakpoints ?? []).filter((bp) => bp.category === 'ttl_expired').length
    const expectedWaitCount =
      typeof b?.expectedWaitCacheDropCount === 'number'
        ? b.expectedWaitCacheDropCount
        : (detail.cacheBreakpoints ?? []).filter(
            (bp) => bp.category === 'ttl_expired' && bp.isExpectedWaitExempt
          ).length
    const hotBreakCount =
      typeof b?.hotCacheBreakCount === 'number'
        ? b.hotCacheBreakCount
        : (detail.cacheBreakpoints ?? []).filter((bp) => bp.category === 'hot_prefix_break').length
    const missingTsCount =
      typeof b?.missingTimestampCacheBreakCount === 'number'
        ? b.missingTimestampCacheBreakCount
        : (detail.cacheBreakpoints ?? []).filter((bp) => bp.category === 'missing_timestamp').length

    const overallComparePrefix =
      overallCacheRate !== null ? `含首呼全量命中率 ${approx}${overallCacheRate}% · ` : ''
    const waitExemptNote =
      expectedWaitCount > 0 ? `（含 ${expectedWaitCount} 次审批/子任务等待豁免）` : ''
    const splitSummarySuffix = hasSplitCounts
      ? ` · 长停顿自然冷却 ${ttlDropCount} 次${waitExemptNote} / 短间隔异常掉率 ${hotBreakCount} 次 / 时间戳缺失 ${missingTsCount} 次`
      : ''

    let cacheSubText = ''
    if (isAllSingleColdStart) {
      cacheSubText = `${overallComparePrefix}各节点均仅 1 次冷启动调用，无热轮次复用${splitSummarySuffix}`
    } else if (detail.cacheBreakpoints && detail.cacheBreakpoints.length > 0) {
      cacheSubText = `${overallComparePrefix}定位到 ${detail.cacheBreakpoints.length} 处缓存断层（长停顿自然冷却 ${ttlDropCount} 次${waitExemptNote} · 短间隔异常掉率 ${hotBreakCount} 次 · 时间戳缺失 ${missingTsCount} 次）：`
    } else if (cacheRate === null) {
      cacheSubText = '单轮调用或估算账单暂无缓存命中数据'
    } else if (hasLowCache) {
      cacheSubText =
        cacheRate === 0
          ? `${overallComparePrefix}多轮调用未命中 Prompt Cache（0%），建议排查前缀变化或后端缓存路由漂移${splitSummarySuffix}`
          : `${overallComparePrefix}热轮次缓存命中率偏低或存在短间隔异常掉率，建议排查静态前缀变化或后端缓存路由漂移${splitSummarySuffix}`
    } else if (cacheRate >= 70) {
      cacheSubText = `${overallComparePrefix}热轮次缓存连续命中良好${splitSummarySuffix}`
    } else {
      cacheSubText = `${overallComparePrefix}热轮次命中率 ${cacheRate}%（其余差值属长停顿自然冷却或等待豁免，未见短间隔异常掉率）${splitSummarySuffix}`
    }

    const bpListHtml =
      detail.cacheBreakpoints && detail.cacheBreakpoints.length > 0
        ? `<div class="detail-list">${detail.cacheBreakpoints
            .slice(0, 5)
            .map((bp) => {
              const bpCatText =
                bp.category === 'missing_timestamp'
                  ? '时间戳缺失'
                  : bp.category === 'hot_prefix_break'
                    ? '🔴短间隔异常掉率（疑似前缀变化/路由漂移）'
                    : bp.category === 'ttl_expired'
                      ? bp.isExpectedWaitExempt
                        ? '长停顿自然冷却（审批/子任务等待豁免）'
                        : '长停顿自然冷却'
                      : typeof bp.pauseSeconds === 'number' && Number.isFinite(bp.pauseSeconds)
                        ? bp.pauseSeconds > 300
                          ? '长停顿自然冷却'
                          : '🔴短间隔异常掉率'
                        : /时间戳缺失/i.test(String(bp.reason || ''))
                          ? '时间戳缺失'
                          : /TTL|存活窗口|自然过期|自然冷却/i.test(String(bp.reason || ''))
                            ? '长停顿自然冷却'
                            : /前缀|击穿|掉率/i.test(String(bp.reason || ''))
                              ? '🔴短间隔异常掉率'
                              : ''
              const rawSec =
                typeof bp.pauseSeconds === 'number' &&
                Number.isFinite(bp.pauseSeconds) &&
                bp.pauseSeconds >= 0
                  ? Math.round(bp.pauseSeconds)
                  : typeof bp.deltaMs === 'number' && Number.isFinite(bp.deltaMs) && bp.deltaMs >= 0
                    ? Math.round(bp.deltaMs / 1000)
                    : null
              const bpGapText =
                rawSec === null
                  ? ''
                  : rawSec < 300
                    ? `间隔 ${rawSec}s`
                    : `间隔 ${Math.floor(rawSec / 60)}m${rawSec % 60 > 0 ? `${rawSec % 60}s` : ''}`
              return `
              <div class="detail-chip-row is-compact-line">
                <span class="compact-bp-left"><span class="mono-tag">${escapeHtml(bp.nodeLabel)}</span> · <strong>${escapeHtml(bp.stepLabel)}</strong>${bpCatText ? ` · <span class="bp-cat-text">${escapeHtml(bpCatText)}</span>` : ''}${bpGapText ? ` · <span class="bp-gap-text">${escapeHtml(bpGapText)}</span>` : ''}</span>
                <span class="spike-delta">${bp.prevHitRatePct}%→${bp.currHitRatePct}% (当轮未命中冷输入 +${escapeHtml(formatCompactTokens(bp.coldInputTokens))})</span>
              </div>
            `
            })
            .join('')}</div>`
        : ''

    const formatSpikeBytes = (/** @type {number} */ bytes) => {
      const safe = Number.isFinite(bytes) ? Math.max(0, bytes) : 0
      if (safe >= 1024 * 1024) return `${(safe / (1024 * 1024)).toFixed(2)}MB`
      if (safe >= 1024) return `${(safe / 1024).toFixed(1)}KB`
      return `${Math.round(safe)}B`
    }
    const spikeCount = b?.spikeCount ?? 0
    const spikesValTone =
      (b?.alerts ?? []).includes('context_spike') && b?.tone === 'danger'
        ? 'is-danger'
        : spikeCount > 0
          ? 'is-warning'
          : 'is-healthy'
    const spikesBoxTone =
      spikesValTone === 'is-danger'
        ? 'tone-danger'
        : spikesValTone === 'is-warning'
          ? 'tone-warning'
          : ''
    const spikesListHtml =
      detail.spikes && detail.spikes.length > 0
        ? `<div class="detail-list">${detail.spikes
            .map((sp) => {
              const turnPrefix = sp.turnStepIndex ? `Step #${sp.turnStepIndex} · ` : ''
              if (sp.isParallelGroup && Array.isArray(sp.candidateTools) && sp.candidateTools.length > 0) {
                const detailLine = sp.candidateTools
                  .map(
                    (ct) =>
                      `${ct.toolName} (${formatSpikeBytes(ct.selfOutputBytes)} / ≈${formatCompactTokens(ct.selfEstimatedTokens)} tok)`
                  )
                  .join(' · ')
                return `
                  <div class="detail-chip-row is-compact-line">
                    <span class="compact-spike-left"><span class="mono-tag">${escapeHtml(sp.nodeLabel)}</span> · <span>${escapeHtml(turnPrefix)}${escapeHtml(sp.toolName)}</span></span>
                    <span class="arg-snippet">${escapeHtml(detailLine)}</span>
                  </div>
                `
              }
              return `
                <div class="detail-chip-row is-compact-line">
                  <span class="compact-spike-left"><span class="mono-tag">${escapeHtml(sp.nodeLabel)}</span> → <span class="mono-tag">${escapeHtml(turnPrefix + sp.toolName)}</span><span class="spike-delta">+${escapeHtml(formatCompactTokens(sp.deltaTokens))} tokens</span></span>
                  <span class="arg-snippet">${escapeHtml(sp.argsSummary)}</span>
                </div>
              `
            })
            .join('')}</div>`
        : ''

    const modelsHtml =
      detail.nodeModels && detail.nodeModels.length > 0
        ? `<div class="detail-list">${detail.nodeModels
            .map((nm) => {
              const tierInfo = describeModelTier(nm.tier)
              const thinkStr = nm.thinkingRatioPct !== null ? `${nm.thinkingRatioPct}%` : 'N/A'
              const mApprox = nm.quality === 'estimated' ? '≈' : ''
              const nmCacheVal =
                typeof nm.cacheReadTokens === 'number' && Number.isFinite(nm.cacheReadTokens)
                  ? nm.cacheReadTokens
                  : null
              const modelCacheRate = normalizeFiniteCacheHitRate(nm.cacheHitRate)
              const modelCacheSegment =
                nmCacheVal !== null
                  ? ` · 缓存命中 ${mApprox}${escapeHtml(formatCompactTokens(nmCacheVal))}${modelCacheRate !== null ? ` (${modelCacheRate}%)` : ''}`
                  : ''
              return `
                <div class="detail-chip-row">
                  <div class="detail-row-head">
                    <span><strong>${escapeHtml(nm.nodeLabel)}</strong> · <span class="mono-tag">${escapeHtml(nm.model)}</span></span>
                    <span class="tier-badge ${tierInfo.cls}">${tierInfo.label}</span>
                  </div>
                  <div class="detail-row-head">
                    <span class="arg-snippet">总输入 ${mApprox}${escapeHtml(formatCompactTokens(nm.totalInputTokens ?? 0))} · 总输出 ${mApprox}${escapeHtml(formatCompactTokens(nm.totalOutputTokens ?? 0))}${modelCacheSegment}</span>
                    <span class="arg-snippet">Thinking 占比 ${escapeHtml(thinkStr)}</span>
                  </div>
                  ${
                    nm.thinkingRatioPct !== null && nm.thinkingRatioPct > 0
                      ? `<div class="thinking-bar-track"><div class="thinking-bar-fill" style="width:${Math.min(100, nm.thinkingRatioPct)}%"></div></div>`
                      : ''
                  }
                  ${
                    nm.tierHint
                      ? `<span class="arg-snippet opt-hint-text">💡 ${escapeHtml(nm.tierHint)}</span>`
                      : ''
                  }
                </div>
              `
            })
            .join('')}</div>`
        : ''

    /** @type {Record<string, number>} */
    const TIER_RANK = { unknown: 0, light: 1, standard: 2, heavy: 3 }

    /**
     * Consolidates split same-Bot rows (e.g. `bot:<id>` + `name:<displayName>` or multi-round/worker entries sharing
     * `botId` or trimmed `displayName`) and merges identical models within each Bot so per-model figures never overlap
     * and always sum strictly to the parent Bot row.
     * @param {import('../src/protocol.ts').TokenBotSummary[]} rawSummaries
     * @returns {import('../src/protocol.ts').TokenBotSummary[]}
     */
    const consolidateBotSummaries = (rawSummaries) => {
      /** @param {any} entry */
      const resolveRawBotId = (entry) => {
        if (typeof entry?.botId === 'string' && entry.botId.trim()) {
          return entry.botId.trim()
        }
        if (
          typeof entry?.botKey === 'string' &&
          entry.botKey.startsWith('bot:') &&
          entry.botKey.slice(4).trim()
        ) {
          return entry.botKey.slice(4).trim()
        }
        return null
      }

      /** @type {Map<string, Set<string>>} */
      const distinctBotIdsByName = new Map()
      for (const raw of rawSummaries) {
        if (!raw) continue
        const displayName =
          (typeof raw.displayName === 'string' && raw.displayName.trim()) || 'Unknown'
        const rawBotId = resolveRawBotId(raw)
        if (rawBotId) {
          let idSet = distinctBotIdsByName.get(displayName)
          if (!idSet) {
            idSet = new Set()
            distinctBotIdsByName.set(displayName, idSet)
          }
          idSet.add(rawBotId)
        }
      }

      /** @type {Map<string, any>} */
      const byBot = new Map()

      for (const raw of rawSummaries) {
        if (!raw) continue
        const displayName =
          (typeof raw.displayName === 'string' && raw.displayName.trim()) || 'Unknown'
        const rawBotId = resolveRawBotId(raw)
        const knownIdsForName = distinctBotIdsByName.get(displayName)
        const botId =
          rawBotId ??
          (knownIdsForName && knownIdsForName.size === 1
            ? Array.from(knownIdsForName)[0]
            : null)
        const canonicalKey = botId ? `bot:${botId}` : `name:${displayName}`

        let acc = byBot.get(canonicalKey)
        if (!acc) {
          acc = {
            botKey: canonicalKey,
            botId,
            displayName,
            rounds: new Set(Array.isArray(raw.rounds) ? raw.rounds : []),
            nodeIds: new Set(Array.isArray(raw.nodeIds) ? raw.nodeIds : []),
            llmCalls: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            cacheReadSum: 0,
            hasCacheRead: false,
            quality: 'exact',
            modelsMap: new Map()
          }
          byBot.set(canonicalKey, acc)
        } else {
          if (!acc.botId && botId) {
            acc.botId = botId
            acc.botKey = `bot:${botId}`
          }
          for (const r of Array.isArray(raw.rounds) ? raw.rounds : []) acc.rounds.add(r)
          for (const nid of Array.isArray(raw.nodeIds) ? raw.nodeIds : []) acc.nodeIds.add(nid)
        }

        acc.llmCalls += raw.llmCalls ?? 0
        acc.totalInputTokens += raw.totalInputTokens ?? 0
        acc.totalOutputTokens += raw.totalOutputTokens ?? 0
        if (typeof raw.cacheReadTokens === 'number' && Number.isFinite(raw.cacheReadTokens)) {
          acc.cacheReadSum += raw.cacheReadTokens
          acc.hasCacheRead = true
        }
        if (raw.quality === 'estimated') {
          acc.quality = 'estimated'
        }

        for (const bm of Array.isArray(raw.models) ? raw.models : []) {
          if (!bm || !bm.model) continue
          const mKey = `${String(bm.provider || '').toLowerCase()}\0${bm.model}`
          const mInput = bm.totalInputTokens ?? 0
          const mOutput = bm.totalOutputTokens ?? 0
          const mCache =
            typeof bm.cacheReadTokens === 'number' && Number.isFinite(bm.cacheReadTokens)
              ? bm.cacheReadTokens
              : null
          const existingM = acc.modelsMap.get(mKey)
          if (!existingM) {
            acc.modelsMap.set(mKey, {
              model: bm.model,
              provider: bm.provider,
              tier: bm.tier || 'unknown',
              scopeSet: new Set(Array.isArray(bm.scopeLabels) ? bm.scopeLabels.filter(Boolean) : []),
              llmCalls: bm.llmCalls ?? 0,
              totalInputTokens: mInput,
              totalOutputTokens: mOutput,
              cacheReadSum: mCache ?? 0,
              hasCacheRead: mCache !== null,
              thinkingSum: typeof bm.thinkingTokens === 'number' ? bm.thinkingTokens : 0,
              hasNullThinking:
                typeof bm.thinkingTokens !== 'number' || bm.quality === 'estimated',
              quality: bm.quality || 'exact'
            })
          } else {
            if ((TIER_RANK[bm.tier] ?? 0) > (TIER_RANK[existingM.tier] ?? 0)) {
              existingM.tier = bm.tier
            }
            for (const sc of Array.isArray(bm.scopeLabels) ? bm.scopeLabels : []) {
              if (sc) existingM.scopeSet.add(sc)
            }
            existingM.llmCalls += bm.llmCalls ?? 0
            existingM.totalInputTokens += mInput
            existingM.totalOutputTokens += mOutput
            if (mCache !== null) {
              existingM.cacheReadSum += mCache
              existingM.hasCacheRead = true
            }
            if (typeof bm.thinkingTokens !== 'number' || bm.quality === 'estimated') {
              existingM.hasNullThinking = true
            } else {
              existingM.thinkingSum += bm.thinkingTokens
            }
            if (bm.quality === 'estimated') {
              existingM.quality = 'estimated'
            }
          }
        }
      }

      return Array.from(byBot.values()).map((acc) => {
        const cacheReadTokens = acc.hasCacheRead ? acc.cacheReadSum : null
        const models = Array.from(acc.modelsMap.values())
          .map((mAcc) => {
            const mCacheRead = mAcc.hasCacheRead ? mAcc.cacheReadSum : null
            const thinkingTokens = mAcc.hasNullThinking ? null : mAcc.thinkingSum
            return {
              model: mAcc.model,
              provider: mAcc.provider,
              tier: mAcc.tier,
              scopeLabels: Array.from(mAcc.scopeSet),
              llmCalls: mAcc.llmCalls,
              totalInputTokens: mAcc.totalInputTokens,
              totalOutputTokens: mAcc.totalOutputTokens,
              cacheReadTokens: mCacheRead,
              cacheHitRate:
                mCacheRead !== null && mAcc.totalInputTokens > 0
                  ? Math.round((mCacheRead / mAcc.totalInputTokens) * 1000) / 10
                  : null,
              totalTokens: mAcc.totalInputTokens + mAcc.totalOutputTokens,
              thinkingTokens,
              thinkingRatioPct:
                thinkingTokens !== null && mAcc.totalOutputTokens > 0
                  ? Math.round((thinkingTokens / mAcc.totalOutputTokens) * 100)
                  : null,
              quality: mAcc.quality
            }
          })
          .sort(
            (x, y) =>
              y.totalTokens - x.totalTokens ||
              y.llmCalls - x.llmCalls ||
              String(x.model).localeCompare(String(y.model))
          )

        return {
          botKey: acc.botKey,
          botId: acc.botId,
          displayName: acc.displayName,
          rounds: Array.from(acc.rounds).sort((x, y) => x - y),
          nodeIds: Array.from(acc.nodeIds),
          llmCalls: acc.llmCalls,
          totalInputTokens: acc.totalInputTokens,
          totalOutputTokens: acc.totalOutputTokens,
          cacheReadTokens,
          cacheHitRate:
            cacheReadTokens !== null && acc.totalInputTokens > 0
              ? Math.round((cacheReadTokens / acc.totalInputTokens) * 1000) / 10
              : null,
          totalTokens: acc.totalInputTokens + acc.totalOutputTokens,
          quality: acc.quality,
          models
        }
      })
    }

    /** @type {import('../src/protocol.ts').TokenBotSummary[]} */
    const resolvedBotSummaries = (() => {
      if (Array.isArray(detail.botSummaries) && detail.botSummaries.length > 0) {
        return consolidateBotSummaries(detail.botSummaries)
      }
      if (!Array.isArray(detail.nodeModels) || detail.nodeModels.length === 0) {
        return []
      }
      const rawFromModels = detail.nodeModels.map((nm) => {
        const displayName =
          (typeof nm.botDisplayName === 'string' && nm.botDisplayName.trim()) ||
          String(nm.nodeLabel || '').split('/')[0] ||
          String(nm.nodeLabel || 'Unknown')
        const subScope =
          nm.nodeLabel && nm.nodeLabel.includes('/')
            ? [`Worker: ${nm.nodeLabel.split('/').slice(1).join('/')}`]
            : []
        const mInput = nm.totalInputTokens ?? 0
        const mOutput = nm.totalOutputTokens ?? 0
        const mCache =
          typeof nm.cacheReadTokens === 'number' && Number.isFinite(nm.cacheReadTokens)
            ? nm.cacheReadTokens
            : null
        const inferredBotId =
          typeof nm.botKey === 'string' && nm.botKey.startsWith('bot:') && nm.botKey.slice(4).trim()
            ? nm.botKey.slice(4).trim()
            : null
        return {
          botKey: inferredBotId ? `bot:${inferredBotId}` : nm.botKey || `name:${displayName}`,
          botId: inferredBotId,
          displayName,
          rounds: Array.isArray(nm.rounds) ? nm.rounds : [1],
          nodeIds: Array.isArray(nm.nodeIds) ? nm.nodeIds : [],
          llmCalls: nm.llmCalls ?? 0,
          totalInputTokens: mInput,
          totalOutputTokens: mOutput,
          cacheReadTokens: mCache,
          cacheHitRate:
            mCache !== null && mInput > 0 ? Math.round((mCache / mInput) * 1000) / 10 : null,
          totalTokens: mInput + mOutput,
          quality: nm.quality,
          models: [
            {
              model: nm.model,
              provider: nm.provider,
              tier: nm.tier,
              scopeLabels: subScope,
              llmCalls: nm.llmCalls ?? 0,
              totalInputTokens: mInput,
              totalOutputTokens: mOutput,
              cacheReadTokens: mCache,
              cacheHitRate:
                mCache !== null && mInput > 0 ? Math.round((mCache / mInput) * 1000) / 10 : null,
              totalTokens: mInput + mOutput,
              thinkingTokens: nm.thinkingTokens ?? null,
              thinkingRatioPct: nm.thinkingRatioPct ?? null,
              quality: nm.quality
            }
          ]
        }
      })
      return consolidateBotSummaries(rawFromModels)
    })()

    const totalInputVal = b?.totalInputTokens ?? 0
    const totalOutputVal = b?.totalOutputTokens ?? 0
    const chainGrandTotalVal = totalInputVal + totalOutputVal
    const resolvedChainCacheRead = (() => {
      if (typeof b?.totalCacheReadTokens === 'number' && Number.isFinite(b.totalCacheReadTokens)) {
        return b.totalCacheReadTokens
      }
      if (b?.totalCacheReadTokens === null) {
        return null
      }
      if (resolvedBotSummaries.some((bs) => typeof bs.cacheReadTokens === 'number')) {
        return resolvedBotSummaries.reduce(
          (sum, bs) => sum + (typeof bs.cacheReadTokens === 'number' ? bs.cacheReadTokens : 0),
          0
        )
      }
      return null
    })()
    const chainCacheReadDisplay =
      resolvedChainCacheRead !== null
        ? `${approx}${formatCompactTokens(resolvedChainCacheRead)}${overallCacheRate !== null ? ` (${approx}${overallCacheRate}%)` : ''}`
        : overallCacheRate !== null
          ? `${approx}${overallCacheRate}%`
          : 'N/A'

    const resolvedNetUncachedVal =
      typeof b?.netUncachedInputTokens === 'number' && Number.isFinite(b.netUncachedInputTokens)
        ? b.netUncachedInputTokens
        : resolvedChainCacheRead !== null
          ? Math.max(0, totalInputVal - resolvedChainCacheRead)
          : null
    const inputValDisplay =
      resolvedNetUncachedVal !== null
        ? `${approx}${formatCompactTokens(totalInputVal)} (净未缓存 ${approx}${formatCompactTokens(resolvedNetUncachedVal)})`
        : approx + formatCompactTokens(totalInputVal)

    const topKpiCells = [
      {
        key: 'kpiTotal',
        isPrimary: true,
        label: '总计（输入+输出）',
        val: approx + formatCompactTokens(chainGrandTotalVal),
        title: `点击查看口径说明（共 ${String(chainGrandTotalVal)} tokens）`
      },
      {
        key: 'kpiInput',
        isPrimary: false,
        label: '整链总输入 / 净未缓存',
        val: inputValDisplay,
        title: `点击查看口径说明（Gross ${String(totalInputVal)} tokens${resolvedNetUncachedVal !== null ? ` · 净未缓存 ${String(resolvedNetUncachedVal)} tokens` : ''}）`
      },
      {
        key: 'kpiCacheRead',
        isPrimary: false,
        label: '整链缓存命中 (cacheRead)',
        val: chainCacheReadDisplay,
        title: '点击查看 Prompt Cache 命中值与全量命中率口径说明'
      },
      {
        key: 'kpiOutput',
        isPrimary: false,
        label: '整链总输出',
        val: approx + formatCompactTokens(totalOutputVal),
        title: `点击查看口径说明（共 ${String(totalOutputVal)} tokens）`
      }
    ]
    const activeTopKpiExplainerHtml =
      openMetric && topKpiCells.some((c) => c.key === openMetric)
        ? renderExplainerPopoverHtml(cardKey, openMetric)
        : ''

    const chainTotalsBarHtml = `
      <div class="drawer-chain-totals" role="group" aria-label="整链 Token 累计总览">
        ${topKpiCells
          .map(
            (cell) => `
          <button
            type="button"
            class="chain-total-cell ${cell.isPrimary ? 'is-primary' : ''} ${openMetric === cell.key ? 'is-active' : ''}"
            data-action="toggle-metric-explainer"
            data-card-key="${escapeHtml(cardKey)}"
            data-metric-key="${cell.key}"
            aria-expanded="${openMetric === cell.key ? 'true' : 'false'}"
            title="${escapeHtml(cell.title)}"
          >
            <span class="chain-total-head">
              <span class="chain-total-label">${escapeHtml(cell.label)}</span>
              <span class="kpi-help-icon" aria-hidden="true">?</span>
            </span>
            <span class="chain-total-val">${escapeHtml(cell.val)}</span>
          </button>
        `
          )
          .join('')}
      </div>
      ${activeTopKpiExplainerHtml}
    `

    const isBotBreakdownOpen = Boolean(botBreakdownOpenByCardKey[cardKey])
    const botBreakdownCalls =
      resolvedBotSummaries.reduce((acc, s) => acc + (s.llmCalls ?? 0), 0) || (b?.llmCalls ?? 0)
    const botBreakdownTableHtml = isBotBreakdownOpen
      ? `
            <div class="bot-breakdown-table">
              <div class="bot-breakdown-row is-header">
                <span class="bot-col-name">Bot 节点</span>
                <span class="bot-col-num">输入</span>
                <span class="bot-col-num">输出</span>
                <span class="bot-col-cache">缓存命中</span>
                <span class="bot-col-num">合计</span>
              </div>
              ${resolvedBotSummaries
                .map((bs) => {
                  const bApprox = bs.quality === 'estimated' ? '≈' : ''
                  const bsTotal = bs.totalTokens ?? (bs.totalInputTokens ?? 0) + (bs.totalOutputTokens ?? 0)
                  const bsCacheVal =
                    typeof bs.cacheReadTokens === 'number' && Number.isFinite(bs.cacheReadTokens)
                      ? bs.cacheReadTokens
                      : null
                  const bsRate = normalizeFiniteCacheHitRate(bs.cacheHitRate)
                  const bsCacheStr =
                    bsCacheVal !== null
                      ? `${bApprox}${formatCompactTokens(bsCacheVal)}${bsRate !== null ? ` (${bsRate}%)` : ''}`
                      : 'N/A'
                  const roundsTag =
                    Array.isArray(bs.rounds) && bs.rounds.length > 1
                      ? `<span class="mono-tag" title="该 Bot 在本链路参与多轮接力/返修：${escapeHtml(bs.rounds.map((r) => `R${r}`).join(' + '))}">${escapeHtml(bs.rounds.map((r) => `R${r}`).join('·'))}</span>`
                      : ''
                  const validModels = Array.isArray(bs.models)
                    ? bs.models.filter((m) => m && m.model)
                    : []
                  const isMultiModel = validModels.length > 1
                  const singleModel = validModels.length === 1 ? validModels[0] : null
                  const singleModelBadgeHtml = (() => {
                    if (!singleModel) return ''
                    const smTier = describeModelTier(singleModel.tier)
                    const workerScopes = Array.isArray(singleModel.scopeLabels)
                      ? singleModel.scopeLabels.filter((s) => s && !/^R\d+$/i.test(s))
                      : []
                    const scopeHtml =
                      workerScopes.length > 0
                        ? `<span class="bot-model-scope">${escapeHtml(workerScopes.join(' · '))}</span>`
                        : ''
                    return `<span class="bot-inline-model"><span class="mono-tag">${escapeHtml(singleModel.model)}</span><span class="tier-badge ${smTier.cls}">${smTier.label}</span>${scopeHtml}</span>`
                  })()
                  const modelSubRowsHtml = isMultiModel
                    ? `<div class="bot-model-sublist">${validModels
                        .map((bm) => {
                          const bmApprox = bm.quality === 'estimated' ? '≈' : ''
                          const bmTier = describeModelTier(bm.tier)
                          const bmTotal =
                            bm.totalTokens ?? (bm.totalInputTokens ?? 0) + (bm.totalOutputTokens ?? 0)
                          const bmCacheVal =
                            typeof bm.cacheReadTokens === 'number' &&
                            Number.isFinite(bm.cacheReadTokens)
                              ? bm.cacheReadTokens
                              : null
                          const bmRate = normalizeFiniteCacheHitRate(bm.cacheHitRate)
                          const bmCacheStr =
                            bmCacheVal !== null
                              ? `${bmApprox}${formatCompactTokens(bmCacheVal)}${bmRate !== null ? ` (${bmRate}%)` : ''}`
                              : 'N/A'
                          const scopes =
                            Array.isArray(bm.scopeLabels) && bm.scopeLabels.length > 0
                              ? `<span class="bot-model-scope">${escapeHtml(bm.scopeLabels.join(' · '))}</span>`
                              : ''
                          return `
                            <div class="bot-model-subrow">
                              <span class="bot-model-id">
                                <span class="mono-tag">${escapeHtml(bm.model)}</span>
                                <span class="tier-badge ${bmTier.cls}">${bmTier.label}</span>
                                ${scopes}
                                <span class="bot-calls-hint">${escapeHtml(String(bm.llmCalls ?? 0))} 次</span>
                              </span>
                              <span class="bot-model-stats">输入 ${escapeHtml(bmApprox + formatCompactTokens(bm.totalInputTokens ?? 0))} · 输出 ${escapeHtml(bmApprox + formatCompactTokens(bm.totalOutputTokens ?? 0))} · 缓存 ${escapeHtml(bmCacheStr)} · 合计 ${escapeHtml(bmApprox + formatCompactTokens(bmTotal))}</span>
                            </div>
                          `
                        })
                        .join('')}</div>`
                    : ''

                  return `
                    <div class="bot-breakdown-group">
                      <div class="bot-breakdown-row">
                        <span class="bot-col-name">
                          <span class="bot-name-main">
                            <strong>${escapeHtml(bs.displayName)}</strong>
                            ${roundsTag}
                            <span class="bot-calls-hint">${escapeHtml(String(bs.llmCalls ?? 0))} 次</span>
                          </span>
                          ${singleModelBadgeHtml}
                        </span>
                        <span class="bot-col-num">${escapeHtml(bApprox + formatCompactTokens(bs.totalInputTokens ?? 0))}</span>
                        <span class="bot-col-num">${escapeHtml(bApprox + formatCompactTokens(bs.totalOutputTokens ?? 0))}</span>
                        <span class="bot-col-cache">${escapeHtml(bsCacheStr)}</span>
                        <span class="bot-col-num is-total">${escapeHtml(bApprox + formatCompactTokens(bsTotal))}</span>
                      </div>
                      ${modelSubRowsHtml}
                    </div>
                  `
                })
                .join('')}
            </div>`
      : ''

    const botBreakdownHtml =
      resolvedBotSummaries.length > 0
        ? `
          <div class="bot-token-breakdown ${isBotBreakdownOpen ? 'is-open' : 'is-collapsed'}" role="region" aria-label="按 Bot 节点聚合 Token 消耗表">
            <button
              type="button"
              class="bot-breakdown-toggle"
              data-action="toggle-bot-breakdown"
              data-card-key="${escapeHtml(cardKey)}"
              aria-expanded="${isBotBreakdownOpen ? 'true' : 'false'}"
            >
              <span class="bot-breakdown-title">
                <span class="fold-chevron" aria-hidden="true">${isBotBreakdownOpen ? '▾' : '▸'}</span>
                <span>按 Bot 节点消耗明细（${resolvedBotSummaries.length} 节点 · ${botBreakdownCalls} 次调用）</span>
              </span>
              <span class="fold-action-hint">${isBotBreakdownOpen ? '收起' : '展开'}</span>
            </button>
            ${botBreakdownTableHtml}
          </div>
        `
        : ''

    const reusedPrimaryList = Array.isArray(b?.reusedPrimaryTaskKeys)
      ? b.reusedPrimaryTaskKeys.filter((k) => typeof k === 'string' && k.trim())
      : []
    const reusedPrimaryRef =
      reusedPrimaryList.length > 0 ? ` ${reusedPrimaryList.join(' / ')}` : ''
    const reusedBannerHtml =
      (b?.reusedSessionCount ?? 0) > 0
        ? `<div class="drawer-reused-banner" role="note">🔗 复用协调会话 · 共享父会话 Token 已计入主链路${escapeHtml(reusedPrimaryRef)}（不重复计费），本卡片仅统计当前任务专属节点与 Worker 消耗。</div>`
        : ''

    const degradeBannerHtml =
      isEst || (detail.degradedNodes && detail.degradedNodes.length > 0)
        ? `<div class="degrade-banner">ℹ️ ${escapeHtml(
            detail.degradedNodes[0] ||
              '部分节点底层账单缺失或自校验未通过，已自动降级为 contextUsage 估算值，不影响主流程。'
          )}</div>`
        : ''

    const isCallsAbnormal = resolvedCallTone === 'danger' || resolvedCallTone === 'warning'
    const isCacheAbnormal =
      hasLowCache ||
      (detail.cacheBreakpoints ? detail.cacheBreakpoints.length > 0 : false) ||
      (b?.hotCacheBreakCount ?? 0) > 0 ||
      (cacheRate !== null && cacheRate < 70)
    const isSpikesAbnormal =
      spikeCount > 0 ||
      (detail.spikes ? detail.spikes.length > 0 : false) ||
      (b?.alerts ?? []).includes('context_spike')
    const isModelAbnormal = (b?.alerts ?? []).some(
      (a) => String(a) === 'heavy_thinking' || String(a) === 'model_tier'
    )

    const thinkingChip = (() => {
      const nms = Array.isArray(detail.nodeModels) ? detail.nodeModels : []
      let thinkTokSum = 0
      let thinkOutBase = 0
      let weightedPctNum = 0
      let weightedPctDen = 0
      let fallbackPctSum = 0
      let fallbackPctCnt = 0
      for (const nm of nms) {
        const out =
          typeof nm.totalOutputTokens === 'number' &&
          Number.isFinite(nm.totalOutputTokens) &&
          nm.totalOutputTokens > 0
            ? nm.totalOutputTokens
            : 0
        if (
          typeof nm.thinkingTokens === 'number' &&
          Number.isFinite(nm.thinkingTokens) &&
          nm.thinkingTokens >= 0 &&
          out > 0
        ) {
          thinkTokSum += nm.thinkingTokens
          thinkOutBase += out
        }
        if (
          typeof nm.thinkingRatioPct === 'number' &&
          Number.isFinite(nm.thinkingRatioPct) &&
          nm.thinkingRatioPct >= 0
        ) {
          if (out > 0) {
            weightedPctNum += nm.thinkingRatioPct * out
            weightedPctDen += out
          }
          fallbackPctSum += nm.thinkingRatioPct
          fallbackPctCnt++
        }
      }
      if (thinkOutBase > 0) {
        return `Thinking ${Math.min(100, Math.round((thinkTokSum / thinkOutBase) * 100))}%`
      }
      if (weightedPctDen > 0) {
        return `Thinking ${Math.min(100, Math.round(weightedPctNum / weightedPctDen))}%`
      }
      if (fallbackPctCnt > 0) {
        return `Thinking ${Math.min(100, Math.round(fallbackPctSum / fallbackPctCnt))}%`
      }
      return `输出 ${approx}${formatCompactTokens(b?.totalOutputTokens ?? 0)}`
    })()

    const over200kBaseGrowthHint = (() => {
      const firstBase =
        typeof b?.firstCallBaseTokens === 'number' && Number.isFinite(b.firstCallBaseTokens)
          ? b.firstCallBaseTokens
          : null
      const netGrowth =
        typeof b?.windowNetGrowthTokens === 'number' && Number.isFinite(b.windowNetGrowthTokens)
          ? b.windowNetGrowthTokens
          : null
      const parts = []
      if (firstBase !== null) parts.push(`入窗首呼底座 ${approx}${formatCompactTokens(firstBase)}`)
      if (netGrowth !== null) parts.push(`本窗净增膨胀 +${approx}${formatCompactTokens(netGrowth)}`)
      if (resolvedNetUncachedVal !== null) {
        parts.push(`净未缓存输入 ${approx}${formatCompactTokens(resolvedNetUncachedVal)}`)
      }
      if (b?.hasMultiItemWindowOverlap) {
        const labels = Array.isArray(b.overlappingItemLabels) ? b.overlappingItemLabels.join(', ') : ''
        parts.push(`⚠️ 同时间窗检出多事项混切${labels ? `（${labels}）` : ''}`)
      }
      return parts.length > 0 ? `（${parts.join(' · ')}）` : ''
    })()

    const metricRows = [
      {
        key: 'over200k',
        idx: '1',
        name: '>200k 调用次数',
        isAbnormal: isOver200kAbnormal,
        healthyChip: `峰值 ${approx}${formatCompactTokens(b?.peakContextTokens ?? 0)}`,
        boxTone: over200kBoxTone,
        valTone: over200kValTone,
        val: `${b?.over200kCalls ?? 0} 次 · 峰值 ${approx}${formatCompactTokens(b?.peakContextTokens ?? 0)}`,
        sub:
          (b?.over200kCalls ?? 0) > 0
            ? `单次请求跨过 200k 输入水位线${over200kBaseGrowthHint}，请区分老会话历史底座与本窗净增膨胀（按节点归因明细如下）：`
            : `全程控制在 200k 水位线以下${over200kBaseGrowthHint}：`,
        extra: over200kNodesHtml
      },
      {
        key: 'llmCalls',
        idx: '2',
        name: 'LLM 呼叫次数',
        isAbnormal: isCallsAbnormal,
        healthyChip:
          calls > 0 && peakNodeCalls !== null ? `峰值 ${peakNodeCalls} 呼` : `${calls} 呼`,
        boxTone: callsBoxTone,
        valTone: callsValTone,
        val: callsValText,
        sub: `节点分布：${callsBreakdownText} · 按任务类型参考水位（常规 ~25 次 / 实测类 ~40 次，结合净冷输入综合评估，不设硬红线）`,
        extra: ''
      },
      {
        key: 'cacheHit',
        idx: '3',
        name: 'Prompt Cache 命中率（热轮次）',
        isAbnormal: isCacheAbnormal,
        healthyChip:
          cacheRate !== null
            ? `缓存 ${approx}${cacheRate}%`
            : isAllSingleColdStart
              ? '首轮冷启动'
              : '缓存 N/A',
        boxTone: cacheBoxTone,
        valTone: cacheValTone,
        val: cacheValText,
        sub: cacheSubText,
        extra: bpListHtml
      },
      {
        key: 'spikes',
        idx: '4',
        name: '单步上下文“突刺”',
        isAbnormal: isSpikesAbnormal,
        healthyChip: `${spikeCount} 突刺`,
        boxTone: spikesBoxTone,
        valTone: spikesValTone,
        val: `${spikeCount} 处突刺`,
        sub:
          detail.spikes.length > 0
            ? '单步输入增幅 ≥10k 的高消耗工具调用：'
            : spikeCount > 0
              ? '检测到上下文跃升，未定位到大体积工具调用记录'
              : '未检测到 >=10k 单步异常注入',
        extra: spikesListHtml
      },
      {
        key: 'modelThinking',
        idx: '5',
        name: '模型档位 & 输出/思考',
        isAbnormal: isModelAbnormal,
        healthyChip: thinkingChip,
        boxTone: '',
        valTone: '',
        val: `${approx}${formatCompactTokens(b?.totalOutputTokens ?? 0)} 输出`,
        sub:
          detail.nodeModels && detail.nodeModels.length > 0
            ? '各节点运行模型档位与推理输出占比：'
            : '暂无节点模型与推理输出记录',
        extra: modelsHtml
      }
    ]

    const abnormalMetrics = metricRows.filter((m) => m.isAbnormal)
    const healthyMetrics = metricRows.filter((m) => !m.isAbnormal)
    healthyMetricKeysByCardKey[cardKey] = new Set(healthyMetrics.map((m) => m.key))
    const isHealthyOpen = Boolean(healthyMetricsOpenByCardKey[cardKey])

    /** @param {(typeof metricRows)[number]} m */
    const renderMetricBoxHtml = (m) => `
            <div class="metric-box ${m.boxTone}">
              <div class="metric-row-top">
                <div class="metric-label-wrap">
                  <span class="metric-index">${m.idx}</span>
                  <span class="metric-name">${escapeHtml(m.name)}</span>
                  <button
                    type="button"
                    class="info-trigger ${openMetric === m.key ? 'is-active' : ''}"
                    data-action="toggle-metric-explainer"
                    data-card-key="${escapeHtml(cardKey)}"
                    data-metric-key="${m.key}"
                    aria-expanded="${openMetric === m.key ? 'true' : 'false'}"
                    aria-label="查看 ${escapeHtml(m.name)} 说明"
                    title="查看 5 要素通俗说明"
                  >?</button>
                </div>
                <span class="metric-val ${m.valTone}">${escapeHtml(m.val)}</span>
              </div>
              <div class="metric-sub">${escapeHtml(m.sub)}</div>
              ${m.extra}
              ${openMetric === m.key ? renderExplainerPopoverHtml(cardKey, m.key) : ''}
            </div>`

    const healthyMetricsFoldHtml =
      healthyMetrics.length > 0
        ? `
          <div class="healthy-metrics-fold ${isHealthyOpen ? 'is-open' : 'is-collapsed'}">
            <button
              type="button"
              class="healthy-summary-bar"
              data-action="toggle-healthy-metrics"
              data-card-key="${escapeHtml(cardKey)}"
              aria-expanded="${isHealthyOpen ? 'true' : 'false'}"
            >
              <span class="healthy-summary-main">
                <span class="healthy-check-icon" aria-hidden="true">✓</span>
                <span class="healthy-summary-text">${healthyMetrics.length} 项指标正常（${escapeHtml(healthyMetrics.map((m) => m.healthyChip).join(' · '))}）</span>
              </span>
              <span class="healthy-summary-toggle"><span class="fold-chevron" aria-hidden="true">${isHealthyOpen ? '▾' : '▸'}</span><span>${isHealthyOpen ? '收起详情' : '查看详情'}</span></span>
            </button>
            ${
              isHealthyOpen
                ? `<div class="healthy-metrics-list">${healthyMetrics.map(renderMetricBoxHtml).join('')}</div>`
                : ''
            }
          </div>`
        : ''

    const headerMetaParts = [`共 ${String(b?.llmCalls ?? 0)} 次调用`]
    if (resolvedBotSummaries.length > 0) {
      headerMetaParts.push(`${String(resolvedBotSummaries.length)} 个 Bot 节点`)
    }
    const sourcePillsHtml =
      detail.sources && detail.sources.length > 0
        ? `<div class="source-pills">${detail.sources.map((s) => `<span class="source-pill">${escapeHtml(s)}</span>`).join('')}</div>`
        : ''

    return `
      <section class="token-diag-drawer" aria-label="Token 诊断详情抽屉">
        <div class="drawer-head">
          <div class="drawer-title-group">
            <div class="drawer-title">
              <span>Token 健康度全景归因</span>
              <span class="mono-tag">${escapeHtml(headerMetaParts.join(' · '))}</span>
            </div>
            ${sourcePillsHtml}
          </div>
        </div>

        ${reusedBannerHtml}
        ${degradeBannerHtml}
        ${chainTotalsBarHtml}
        ${botBreakdownHtml}

        <div class="metrics-list">
          ${abnormalMetrics.map(renderMetricBoxHtml).join('')}
          ${healthyMetricsFoldHtml}
        </div>

        <div class="opt-action-bar">
          <button
            type="button"
            class="prompt-preview-toggle"
            data-action="toggle-prompt-preview"
            data-card-key="${escapeHtml(cardKey)}"
          >${isPreviewOpen ? '▾ 隐藏结构化诊断 Prompt 预览' : '▸ 预览将发送/复制的结构化诊断 Prompt 全文'}</button>
          ${
            isPreviewOpen
              ? `<pre class="prompt-preview-box">${escapeHtml(detail.optimizationPrompt)}</pre>`
              : ''
          }
          ${
            feedback
              ? `<div class="opt-feedback ${feedback.ok ? 'is-ok' : 'is-err'}">${escapeHtml(feedback.msg)}</div>`
              : ''
          }
          ${
            manualCopyPromptByPipelineKey[pipelineKey]
              ? `
                <div class="agents-manual-copy-wrap">
                  <div class="agents-manual-copy-hint">请点击下方只读文本框全选手动复制优化 Prompt：</div>
                  <textarea
                    class="agents-manual-copy-box"
                    readonly
                    rows="4"
                    data-action="select-manual-copy"
                    aria-label="手动复制优化 Prompt 文本框"
                  >${escapeHtml(manualCopyPromptByPipelineKey[pipelineKey])}</textarea>
                </div>
              `
              : ''
          }
        </div>

        ${renderAgentsMdCompactEntryBarHtml(pipelineKey, detail)}
      </section>
    `
  }

  /**
   * @param {InboxItem} item
   * @param {number} nowMs
   * @returns {string}
   */
  function renderNeedsYouCardHtml(item, nowMs) {
    const cardKey = `needs:${item.uid}`
    const chain = ensureNeedsYouChain(item)
    const { selectedNode, selectedIdx } = resolveSelectedNode('needs', cardKey, chain, item)
    const cleanTitle = cleanDisplayTitle(item.title, item.taskKey)
    const taskBadge = item.taskKey
      ? `<span class="task-badge tone-amber">${escapeHtml(item.taskKey)}</span>`
      : ''
    const itemRemote = resolveRemoteServerMeta(item.server)
    const serverBadgeHtml = itemRemote
      ? `<span class="server-badge" title="远端 Orca 环境：${escapeHtml(itemRemote.title)}">🌐 ${escapeHtml(itemRemote.name)}</span>`
      : ''
    const pipelineKey = item.pipelineKey ?? item.tokenBadge?.pipelineKey ?? cardKey
    const tokenBadgeHtml = renderTokenHealthBadgeHtml(cardKey, pipelineKey, item.tokenBadge)

    return `
      <article class="inbox-card card-needs" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              ${serverBadgeHtml}
              <span class="item-num">#${item.number}</span>
              <span class="card-status-meta tone-amber">待拍板 · ${escapeHtml(formatRelativeTime(item.askedAt, nowMs))}</span>
            </div>
            ${tokenBadgeHtml}
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                cardKey,
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs,
                approvalItem: item,
                fallbackLinks: item.externalLinks,
                fallbackPods: item.workerPods,
                pipelineKey,
                tokenBadge: item.tokenBadge
              })
            : ''
        }
      </article>
    `
  }

  /**
   * @param {ActivePipelineItem} pipe
   * @param {number} nowMs
   * @returns {string}
   */
  function renderActiveCardHtml(pipe, nowMs) {
    const cardKey = `active:${pipe.pipelineKey}`
    const chain = pipe.relayChain ?? []
    const { selectedNode, selectedIdx } = resolveSelectedNode('active', cardKey, chain)
    const cleanTitle = cleanDisplayTitle(pipe.title, pipe.taskKey)
    const taskBadge = pipe.taskKey
      ? `<span class="task-badge tone-blue">${escapeHtml(pipe.taskKey)}</span>`
      : ''
    const activeRemote = resolveRemoteServerMeta(pipe.server ?? selectedNode?.server)
    const activeServerBadgeHtml = activeRemote
      ? `<span class="server-badge" title="远端 Orca 环境：${escapeHtml(activeRemote.title)}">🌐 ${escapeHtml(activeRemote.name)}</span>`
      : ''
    const numHtml =
      pipe.itemNumber !== null ? `<span class="item-num">#${pipe.itemNumber}</span>` : ''

    const isTrulyRunning =
      pipe.status === 'working' ||
      pipe.status === 'worker_running' ||
      chain.some((n) => normalizeVisualState(n.visualState) === 'working')
    const statusText = isTrulyRunning ? '执行中' : '等待中'
    const statusTone = isTrulyRunning ? 'tone-blue' : 'tone-muted'
    const tokenBadgeHtml = renderTokenHealthBadgeHtml(cardKey, pipe.pipelineKey, pipe.tokenBadge)

    return `
      <article class="inbox-card card-active" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              ${activeServerBadgeHtml}
              ${numHtml}
              <span class="card-status-meta ${statusTone}">${statusText} · ${escapeHtml(formatRelativeTime(pipe.updatedAt, nowMs))}</span>
            </div>
            ${tokenBadgeHtml}
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                cardKey,
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs,
                pipelineKey: pipe.pipelineKey,
                tokenBadge: pipe.tokenBadge
              })
            : ''
        }
      </article>
    `
  }

  /**
   * @param {ActivePipelineItem} pipe
   * @param {number} nowMs
   * @returns {string}
   */
  function renderWaitingCardHtml(pipe, nowMs) {
    const cardKey = `waiting:${pipe.pipelineKey}`
    const chain = pipe.relayChain ?? []
    const { selectedNode, selectedIdx } = resolveSelectedNode('waiting', cardKey, chain)
    const cleanTitle = cleanDisplayTitle(pipe.title, pipe.taskKey)
    const taskBadge = pipe.taskKey
      ? `<span class="task-badge tone-waiting">${escapeHtml(pipe.taskKey)}</span>`
      : ''
    const numHtml =
      pipe.itemNumber !== null ? `<span class="item-num">#${pipe.itemNumber}</span>` : ''
    const tokenBadgeHtml = renderTokenHealthBadgeHtml(cardKey, pipe.pipelineKey, pipe.tokenBadge)

    return `
      <article class="inbox-card card-waiting" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              ${numHtml}
              <span class="card-status-meta tone-waiting">等待中 · ${escapeHtml(formatRelativeTime(pipe.updatedAt, nowMs))}</span>
            </div>
            ${tokenBadgeHtml}
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                cardKey,
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs,
                pipelineKey: pipe.pipelineKey,
                tokenBadge: pipe.tokenBadge
              })
            : ''
        }
      </article>
    `
  }

  /**
   * @param {string | null | undefined} id
   * @returns {boolean}
   */
  function isRealBotId(id) {
    return typeof id === 'string' && id.trim().length > 0 && id.trim().toLowerCase() !== 'worker'
  }

  /**
   * Cleans raw markdown/summary text into a single readable line.
   * @param {string} raw
   * @returns {string}
   */
  function cleanSummaryPlainText(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
      return ''
    }
    return raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/gm, '')
      .replace(/[`*_~]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  /**
   * Normalizes text for title-vs-summary deduplication comparison (strips markdown, taskKey/item numbers, punctuation, whitespace).
   * @param {string} text
   * @param {string | null | undefined} taskKey
   * @param {number | null | undefined} itemNumber
   * @returns {string}
   */
  function normalizeForSummaryDedup(text, taskKey, itemNumber) {
    let s = cleanSummaryPlainText(text)
    if (!s) return ''
    if (taskKey) {
      const escapedTk = taskKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      s = s.replace(new RegExp(`\\[\\s*${escapedTk}\\s*\\]`, 'gi'), ' ')
      s = s.replace(new RegExp(`(^|\\s)${escapedTk}(?=[\\s:：\\-—–·|/]|$)`, 'gi'), ' ')
    }
    if (typeof itemNumber === 'number' && Number.isFinite(itemNumber)) {
      s = s.replace(new RegExp(`(^|\\s)#${itemNumber}(?=[\\s:：\\-—–·|/]|$)`, 'g'), ' ')
    }
    return s
      .replace(/\.{3,}$|…+$/g, '')
      .replace(/[\s:：\-—–·|/,，。；;!?！？()（）[\]【】'""“”‘’]+/g, ' ')
      .trim()
      .toLowerCase()
  }

  /**
   * Strips leading taskKey / itemNumber prefixes from a cleaned summary string.
   * @param {string} text
   * @param {string | null | undefined} taskKey
   * @param {number | null | undefined} itemNumber
   * @returns {string}
   */
  function stripLeadingSummaryIds(text, taskKey, itemNumber) {
    let s = text.trim()
    let changed = true
    while (changed && s) {
      changed = false
      if (taskKey) {
        const escapedTk = taskKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const bracketRe = new RegExp(`^\\[\\s*${escapedTk}\\s*\\][\\s:：\\-—–·|/]*`, 'i')
        const bareRe = new RegExp(`^${escapedTk}[\\s:：\\-—–·|/]+`, 'i')
        const next1 = s.replace(bracketRe, '').trim()
        if (next1 !== s) {
          s = next1
          changed = true
          continue
        }
        const next2 = s.replace(bareRe, '').trim()
        if (next2 !== s) {
          s = next2
          changed = true
          continue
        }
      }
      if (typeof itemNumber === 'number' && Number.isFinite(itemNumber)) {
        const numRe = new RegExp(`^#${itemNumber}(?:[\\s:：\\-—–·|/]+|$)`)
        const next3 = s.replace(numRe, '').trim()
        if (next3 !== s) {
          s = next3
          changed = true
          continue
        }
      }
    }
    return s
  }

  /**
   * Strips a leading title prefix from a cleaned summary if present, preserving incremental content.
   * @param {string} cleaned
   * @param {readonly string[]} titleVariants
   * @param {string | null | undefined} taskKey
   * @param {number | null | undefined} itemNumber
   * @returns {string}
   */
  function stripTitlePrefixFromSummary(cleaned, titleVariants, taskKey, itemNumber) {
    const candidates = [cleaned, stripLeadingSummaryIds(cleaned, taskKey, itemNumber)]
    for (const base of candidates) {
      if (!base) continue
      const baseLower = base.toLowerCase()
      for (const variant of titleVariants) {
        const v = variant.trim()
        if (!v || base.length <= v.length) continue
        if (baseLower.startsWith(v.toLowerCase())) {
          const rest = base.slice(v.length)
          if (/^[\s:：\-—–·|/,，。；;()（）]/.test(rest)) {
            const trimmedRest = rest.replace(/^[\s:：\-—–·|/,，。；;]+/, '').trim()
            return trimmedRest
          }
        }
      }
    }
    return cleaned
  }

  /**
   * Extracts genuine incremental summary text for a CompletedPipelineItem.
   * Skips candidates equal to or truncated copies of the title; strips title prefix if present.
   * Returns empty text if no incremental summary exists (never falls back to title or boilerplate).
   * @param {CompletedPipelineItem} pipe
   * @param {string} cleanTitle
   * @returns {{ text: string; isTruncated: boolean }}
   */
  function extractCompletedIncrementalSummary(pipe, cleanTitle) {
    const rawTitle = typeof pipe.title === 'string' ? pipe.title.trim() : ''
    const titleVariants = [
      rawTitle,
      cleanTitle,
      stripLeadingSummaryIds(rawTitle, pipe.taskKey, pipe.itemNumber),
      stripLeadingSummaryIds(cleanTitle, pipe.taskKey, pipe.itemNumber)
    ].filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx)

    const normTitles = [
      normalizeForSummaryDedup(rawTitle, pipe.taskKey, pipe.itemNumber),
      normalizeForSummaryDedup(cleanTitle, pipe.taskKey, pipe.itemNumber)
    ].filter((v, idx, arr) => v.length > 0 && arr.indexOf(v) === idx)

    /** @type {string[]} */
    const rawCandidates = []
    if (typeof pipe.closeNote === 'string' && pipe.closeNote.trim()) {
      rawCandidates.push(pipe.closeNote.trim())
    }
    const chain = pipe.relayChain ?? []
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i]
      if (typeof node.handoffSummary === 'string' && node.handoffSummary.trim()) {
        rawCandidates.push(node.handoffSummary.trim())
      }
      if (typeof node.outputMarkdown === 'string' && node.outputMarkdown.trim()) {
        rawCandidates.push(node.outputMarkdown.trim())
      }
    }

    for (const raw of rawCandidates) {
      const cleaned = cleanSummaryPlainText(raw)
      if (!cleaned) continue

      const normCand = normalizeForSummaryDedup(cleaned, pipe.taskKey, pipe.itemNumber)
      if (!normCand) continue

      // 1. Exact duplicate of raw title or clean title
      if (normTitles.includes(normCand)) {
        continue
      }

      // 2. Truncated copy of title (ends with ellipsis or is a prefix of title)
      const hasEllipsis = /(?:\.{3}|…)\s*$/.test(cleaned)
      const isPrefixOfTitle = normTitles.some(
        (nt) => nt.startsWith(normCand) && (hasEllipsis || normCand.length >= 6)
      )
      if (isPrefixOfTitle) {
        continue
      }

      // 3. Strip leading title prefix if candidate starts with title + separator
      const stripped = stripTitlePrefixFromSummary(cleaned, titleVariants, pipe.taskKey, pipe.itemNumber)
      if (!stripped) continue
      const normStripped = normalizeForSummaryDedup(stripped, pipe.taskKey, pipe.itemNumber)
      if (!normStripped || normTitles.includes(normStripped)) {
        continue
      }

      const isTruncated =
        stripped.length > 72 || /\r?\n/.test(raw) || /```/.test(raw)
      return { text: stripped, isTruncated }
    }

    return { text: '', isTruncated: false }
  }

  /**
   * @param {CompletedPipelineItem} pipe
   * @returns {boolean}
   */
  function isStandaloneWorkerCompleted(pipe) {
    if (pipe.itemNumber !== null && pipe.itemNumber !== undefined) {
      return false
    }
    const chain = pipe.relayChain ?? []
    const hasPods = chain.some((n) => Array.isArray(n.workerPods) && n.workerPods.length > 0)
    return hasPods || !isRealBotId(pipe.currentBotId)
  }

  /**
   * Resolves the precision jump target for a completed card (Bot Item vs Standalone Worker).
   * Never guesses Home chat; never triggers agent.resume on sessionId.
   * @param {CompletedPipelineItem} pipe
   * @returns {
   *   | { kind: 'open-chat'; botId: string; chatId: string; label: string; isHomeChat: boolean; title: string }
   *   | { kind: 'focus-worker'; pod: WorkerPod; label: string; title: string }
   *   | { kind: 'open-external'; url: string; label: string; title: string }
   *   | { kind: 'disabled'; label: string; title: string }
   * }
   */
  function resolveCompletedJumpTarget(pipe) {
    const chain = pipe.relayChain ?? []
    const botNodes = chain.filter((n) => n.roleKind === 'bot')
    const allPods = chain.flatMap((n) => (Array.isArray(n.workerPods) ? n.workerPods : []))

    if (!isStandaloneWorkerCompleted(pipe)) {
      // Bot Item precision jump
      const primaryNode =
        (pipe.currentChatId
          ? botNodes.find((n) => n.chatId === pipe.currentChatId)
          : null) ??
        [...botNodes].reverse().find((n) => isRealBotId(n.botId)) ??
        null

      const botId = isRealBotId(pipe.currentBotId)
        ? pipe.currentBotId.trim()
        : isRealBotId(primaryNode?.botId)
          ? /** @type {string} */ (primaryNode?.botId).trim()
          : ''
      const chatId =
        (typeof pipe.currentChatId === 'string' && pipe.currentChatId.trim()) ||
        (typeof primaryNode?.chatId === 'string' && primaryNode.chatId.trim()) ||
        ''

      if (botId && chatId) {
        const isHomeChat = primaryNode?.isHomeChat === true
        const chatAvailable = primaryNode ? primaryNode.chatAvailable !== false : true
        if (isHomeChat) {
          return {
            kind: 'open-chat',
            botId,
            chatId,
            label: '↗ 原 Home',
            isHomeChat: true,
            title: '打开该事项原属 Home 会话（仅显式点击时打开原 ID）'
          }
        }
        return {
          kind: 'open-chat',
          botId,
          chatId,
          label: '↗ 会话',
          isHomeChat: false,
          title: chatAvailable
            ? '打开该事项会话'
            : '打开该事项会话（历史已关闭独立会话，点击尝试唤起）'
        }
      }

      // Missing chatId or botId: NEVER guess Home; check named related node or safe link
      const namedNode =
        botNodes.find(
          (n) =>
            isRealBotId(n.botId) &&
            typeof n.chatId === 'string' &&
            n.chatId.trim().length > 0 &&
            n.isHomeChat !== true
        ) ??
        botNodes.find(
          (n) =>
            isRealBotId(n.botId) &&
            typeof n.chatId === 'string' &&
            n.chatId.trim().length > 0
        ) ??
        null
      if (namedNode && namedNode.botId && namedNode.chatId) {
        const nodeName = (namedNode.displayName || namedNode.botId).trim()
        return {
          kind: 'open-chat',
          botId: namedNode.botId.trim(),
          chatId: namedNode.chatId.trim(),
          label: namedNode.isHomeChat ? `↗ ${nodeName} Home` : `↗ ${nodeName}`,
          isHomeChat: namedNode.isHomeChat === true,
          title: `打开关联节点 ${nodeName} 的会话`
        }
      }

      const allLinks = [
        ...(pipe.externalLinks ?? []),
        ...chain.flatMap((n) => (Array.isArray(n.links) ? n.links : []))
      ]
      for (const link of allLinks) {
        const safeUrl = sanitizeExternalUrl(link?.url)
        if (safeUrl) {
          const linkLabel = (typeof link.label === 'string' && link.label.trim()) || '关联链接'
          return {
            kind: 'open-external',
            url: safeUrl,
            label: `↗ ${linkLabel.length > 14 ? `${linkLabel.slice(0, 14)}…` : linkLabel}`,
            title: `打开关联链接：${safeUrl}`
          }
        }
      }

      return {
        kind: 'disabled',
        label: '无会话',
        title: '该事项暂无可跳转的会话 ID（不自动猜测 Home）'
      }
    }

    // Standalone Worker precision jump
    const coordNode =
      (pipe.currentChatId
        ? botNodes.find((n) => n.chatId === pipe.currentChatId)
        : null) ??
      [...botNodes].reverse().find((n) => isRealBotId(n.botId) && n.chatId) ??
      botNodes[botNodes.length - 1] ??
      null

    const podReason =
      allPods.find((p) => p.coordinatorUnavailableReason)?.coordinatorUnavailableReason ?? null
    const isCoordHome = coordNode?.isHomeChat === true || podReason === 'home_chat'
    const isCoordClosed =
      (coordNode ? coordNode.chatAvailable === false : false) || podReason === 'chat_closed'

    let coordBotId = ''
    let coordChatId = ''
    if (!isCoordHome && !isCoordClosed && podReason !== 'no_coordinator') {
      const explicitPodCoord = [...allPods]
        .reverse()
        .find(
          (p) =>
            !p.coordinatorUnavailableReason &&
            isRealBotId(p.coordinatorBotId) &&
            typeof p.coordinatorChatId === 'string' &&
            p.coordinatorChatId.trim().length > 0
        )
      if (explicitPodCoord?.coordinatorBotId && explicitPodCoord?.coordinatorChatId) {
        coordBotId = explicitPodCoord.coordinatorBotId.trim()
        coordChatId = explicitPodCoord.coordinatorChatId.trim()
      } else {
        const candidateBotId = isRealBotId(coordNode?.botId)
          ? /** @type {string} */ (coordNode?.botId).trim()
          : isRealBotId(pipe.currentBotId)
            ? pipe.currentBotId.trim()
            : ''
        const candidateChatId =
          (typeof coordNode?.chatId === 'string' && coordNode.chatId.trim()) ||
          (typeof pipe.currentChatId === 'string' && pipe.currentChatId.trim()) ||
          ''
        if (candidateBotId && candidateChatId) {
          coordBotId = candidateBotId
          coordChatId = candidateChatId
        }
      }
    }

    if (coordBotId && coordChatId) {
      return {
        kind: 'open-chat',
        botId: coordBotId,
        chatId: coordChatId,
        label: '↗ 会话',
        isHomeChat: false,
        title: '打开该 Worker 所属协调会话'
      }
    }

    // Fallback to uncleaned worktree (focusWorker, never agent.resume)
    const activeWorktreePod = [...allPods]
      .reverse()
      .find(
        (p) =>
          p.worktreeCleaned !== true &&
          typeof p.worktreeId === 'string' &&
          p.worktreeId.trim().length > 0 &&
          p.workspaceKind === 'worktree'
      )
    if (activeWorktreePod) {
      return {
        kind: 'focus-worker',
        pod: activeWorktreePod,
        label: '↗ 工作区',
        title: `激活该 Worker 所在工作区（${activeWorktreePod.worktreeId}）`
      }
    }

    // Gray disabled reason badge
    const hasCleanedWorktree = allPods.some((p) => p.worktreeCleaned === true)
    if (isCoordClosed) {
      return {
        kind: 'disabled',
        label: '会话已关闭',
        title: '所属协调会话已关闭且无可用工作区（sessionId 不可直连聚焦）'
      }
    }
    if (isCoordHome) {
      return {
        kind: 'disabled',
        label: '无独立会话',
        title: '所属为主会话（Home），禁回退主会话且无可用工作区'
      }
    }
    if (hasCleanedWorktree) {
      return {
        kind: 'disabled',
        label: '工作区已清理',
        title: 'Worker 工作区已清理且无可用协调会话（sessionId 不可直连聚焦）'
      }
    }
    return {
      kind: 'disabled',
      label: '不可直连',
      title: '无可用协调会话或工作区（sessionId 不可直连聚焦）'
    }
  }

  /**
   * Determines whether a completed card has extra detail worth expanding into the Node Inspector.
   * @param {CompletedPipelineItem} pipe
   * @param {string} cleanTitle
   * @param {{ text: string; isTruncated: boolean }} summaryInfo
   * @returns {boolean}
   */
  function canExpandCompletedDetail(pipe, cleanTitle, summaryInfo) {
    if (summaryInfo.isTruncated) {
      return true
    }
    const chain = pipe.relayChain ?? []
    if (chain.length > 1) {
      return true
    }
    if ((pipe.externalLinks?.length ?? 0) > 0) {
      return true
    }
    const normRawTitle = normalizeForSummaryDedup(pipe.title || '', pipe.taskKey, pipe.itemNumber)
    const normCleanTitle = normalizeForSummaryDedup(cleanTitle, pipe.taskKey, pipe.itemNumber)
    for (const node of chain) {
      if (Array.isArray(node.links) && node.links.length > 0) {
        return true
      }
      if (Array.isArray(node.workerPods) && node.workerPods.length > 0) {
        return true
      }
      if (typeof node.outputMarkdown === 'string' && node.outputMarkdown.trim()) {
        const normOut = normalizeForSummaryDedup(node.outputMarkdown, pipe.taskKey, pipe.itemNumber)
        if (normOut && normOut !== normRawTitle && normOut !== normCleanTitle) {
          return true
        }
      }
    }
    return false
  }

  /**
   * @param {CompletedPipelineItem} pipe
   * @param {number} nowMs
   * @returns {string}
   */
  function renderCompletedCardHtml(pipe, nowMs) {
    const cardKey = `completed:${pipe.pipelineKey}`
    const chain = pipe.relayChain ?? []
    const cleanTitle = cleanDisplayTitle(pipe.title, pipe.taskKey)
    const isWorkerCard = isStandaloneWorkerCompleted(pipe)
    const sourceLabel = isWorkerCard
      ? (typeof pipe.currentBotName === 'string' &&
          pipe.currentBotName.trim() &&
          pipe.currentBotName.trim().toLowerCase() !== 'worker'
          ? pipe.currentBotName.trim()
          : 'Worker')
      : (typeof pipe.currentBotName === 'string' && pipe.currentBotName.trim()) ||
        (typeof pipe.currentBotId === 'string' && pipe.currentBotId.trim()) ||
        'Bot'
    const relativeTime = formatRelativeTime(pipe.completedAt, nowMs)
    const isCanceled = pipe.status === 'canceled'
    const isUnread = pipe.isUnreadCompleted === true
    const summaryInfo = extractCompletedIncrementalSummary(pipe, cleanTitle)
    const canExpand = canExpandCompletedDetail(pipe, cleanTitle, summaryInfo)
    const isExpanded = Boolean(expandedCompletedByKey[pipe.pipelineKey])

    const completedRemote = resolveRemoteServerMeta(pipe.server)
    const envTagHtml = completedRemote
      ? `<span class="server-badge" title="远端 Orca 环境：${escapeHtml(completedRemote.title)}">🌐 ${escapeHtml(completedRemote.name)}</span>`
      : snapshot && isRemoteEnvSnapshot(snapshot)
        ? `<span class="completed-env-tag" title="远端环境：${escapeHtml(resolveEnvDisplayName(snapshot))}">${escapeHtml(resolveEnvDisplayName(snapshot))}</span>`
        : ''
    const numHtml =
      pipe.itemNumber !== null && pipe.itemNumber !== undefined
        ? `<span class="completed-item-num">#${pipe.itemNumber}</span>`
        : ''
    const canceledBadgeHtml = isCanceled
      ? '<span class="completed-canceled-badge">已取消</span>'
      : ''
    const unreadDotHtml = isUnread
      ? '<span class="completed-unread-dot" aria-label="未读"></span>'
      : ''

    const jumpTarget = resolveCompletedJumpTarget(pipe)
    let jumpControlHtml = ''
    if (jumpTarget.kind === 'open-chat') {
      const jumpEnvAttr = completedRemote
        ? `\n          data-environment="${escapeHtml(completedRemote.on)}"`
        : ''
      jumpControlHtml = `
        <button
          type="button"
          class="completed-jump-btn${jumpTarget.isHomeChat ? ' is-home-chat' : ''}"
          data-action="open-chat"
          data-bot-id="${escapeHtml(jumpTarget.botId)}"
          data-chat-id="${escapeHtml(jumpTarget.chatId)}"${jumpEnvAttr}
          data-pipeline-key="${escapeHtml(pipe.pipelineKey)}"
          title="${escapeHtml(jumpTarget.title)}"
        >${escapeHtml(jumpTarget.label)}</button>
      `
    } else if (jumpTarget.kind === 'focus-worker') {
      const pod = jumpTarget.pod
      jumpControlHtml = `
        <button
          type="button"
          class="completed-jump-btn is-worktree"
          data-action="focus-worker"
          data-pod-id="${escapeHtml(pod.podId ?? '')}"
          data-agent-name="${escapeHtml(pod.agentName ?? '')}"
          data-terminal-handle=""
          data-worktree-id="${escapeHtml(pod.worktreeId ?? '')}"
          data-workspace-kind="${escapeHtml(pod.workspaceKind || 'worktree')}"
          data-pipeline-key="${escapeHtml(pipe.pipelineKey)}"
          title="${escapeHtml(jumpTarget.title)}"
        >${escapeHtml(jumpTarget.label)}</button>
      `
    } else if (jumpTarget.kind === 'open-external') {
      jumpControlHtml = `
        <button
          type="button"
          class="completed-jump-btn is-external"
          data-action="open-external"
          data-url="${escapeHtml(jumpTarget.url)}"
          title="${escapeHtml(jumpTarget.title)}"
        >${escapeHtml(jumpTarget.label)}</button>
      `
    } else {
      jumpControlHtml = `<span class="completed-jump-disabled" role="note" title="${escapeHtml(jumpTarget.title)}">${escapeHtml(jumpTarget.label)}</span>`
    }

    const markReadIconHtml = isUnread
      ? `
        <button
          type="button"
          class="completed-mark-read-btn"
          data-action="mark-completed-read"
          data-pipeline-key="${escapeHtml(pipe.pipelineKey)}"
          title="标为已读"
          aria-label="标为已读"
        >✓</button>
      `
      : ''

    const tokenBadgeHtml = renderTokenHealthBadgeHtml(cardKey, pipe.pipelineKey, pipe.tokenBadge)

    const detailToggleBtnHtml =
      canExpand || isExpanded
        ? `
          <button
            type="button"
            class="completed-detail-toggle"
            data-action="toggle-completed-detail"
            data-pipeline-key="${escapeHtml(pipe.pipelineKey)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
            title="${isExpanded ? '收起详情检视器' : '展开详情检视器'}"
          >${isExpanded ? '收起 ▴' : '详情 ›'}</button>
        `
        : ''

    const hasSummaryRow = summaryInfo.text.length > 0
    const row3Html = hasSummaryRow
      ? `
        <div class="completed-result-row">
          <p class="completed-result-summary">${escapeHtml(summaryInfo.text)}</p>
          ${detailToggleBtnHtml}
        </div>
      `
      : ''

    const inlineToggleHtml = !hasSummaryRow ? detailToggleBtnHtml : ''

    let detailBodyHtml = ''
    if (isExpanded) {
      const { selectedNode, selectedIdx } = resolveSelectedNode('completed', cardKey, chain)
      detailBodyHtml = `
        <div class="completed-expanded-body">
          ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
          ${
            selectedNode
              ? renderNodeInspectorHtml({
                  cardKey,
                  node: selectedNode,
                  chain,
                  hopIndex: selectedIdx,
                  totalHops: chain.length,
                  nowMs,
                  pipelineKey: pipe.pipelineKey,
                  tokenBadge: pipe.tokenBadge
                })
              : ''
          }
        </div>
      `
    }

    const cardStateClasses = [
      'inbox-card',
      'card-completed',
      isUnread ? 'is-unread' : 'is-read',
      isCanceled ? 'is-canceled' : '',
      isExpanded ? 'is-expanded' : 'is-compact'
    ]
      .filter(Boolean)
      .join(' ')

    return `
      <article class="${cardStateClasses}" data-card-key="${escapeHtml(cardKey)}" data-completed-level="${isExpanded ? 'detail' : 'compact'}">
        <div class="completed-row-head">
          <div class="completed-row-meta">
            ${unreadDotHtml}
            <span class="completed-source-name">${escapeHtml(sourceLabel)}</span>
            ${envTagHtml}
            ${numHtml}
            ${canceledBadgeHtml}
            <span class="completed-time">${escapeHtml(relativeTime)}</span>
          </div>
          <div class="completed-row-actions">
            ${tokenBadgeHtml}
            ${jumpControlHtml}
            ${inlineToggleHtml}
            ${markReadIconHtml}
          </div>
        </div>
        <h3 class="completed-card-title">${escapeHtml(cleanTitle)}</h3>
        ${row3Html}
        ${detailBodyHtml}
      </article>
    `
  }

  /**
   * Renders the complete HTML string for the current panel state.
   * @returns {string}
   */
  function renderHtml() {
    const nowMs = now()
    const isInitialUnsynced =
      snapshot !== null &&
      snapshot.lastSyncedAt === null &&
      snapshot.pollError === null &&
      snapshot.items.length === 0 &&
      (snapshot.activePipelines?.length ?? 0) === 0 &&
      (snapshot.waitingPipelines?.length ?? 0) === 0 &&
      (snapshot.completedPipelines?.length ?? 0) === 0

    const currentSec = snapshot?.pollIntervalSeconds ?? 15
    const activeTheme = getActiveColorTheme()

    if ((snapshot === null && loadError === null) || (isInitialUnsynced && loadError === null)) {
      return `
        <div class="panel-container" data-inbox-theme="${activeTheme}">
          ${renderTelemetryBar(0, 0, 0, 0, currentSec, true, activeTheme)}
          ${renderStickySearchBarHtml({ pollIntervalSeconds: currentSec, disableControls: true, colorTheme: activeTheme })}
          <div class="skeleton-card"><div class="sk-line sk-w60"></div><div class="sk-line sk-w90"></div><div class="sk-line sk-w75"></div></div>
          <div class="skeleton-card"><div class="sk-line sk-w50"></div><div class="sk-line sk-w85"></div></div>
        </div>
      `
    }

    if (snapshot === null && isPermissionOrUnavailable(loadError, null)) {
      const detail = loadError?.message ?? ''
      return `
        <div class="panel-container" data-inbox-theme="${activeTheme}">
          ${renderTelemetryBar(0, 0, 0, 0, currentSec, false, activeTheme)}
          ${renderStickySearchBarHtml({ pollIntervalSeconds: currentSec, disableControls: false, colorTheme: activeTheme })}
          <div class="callout tone-danger">
            <div class="callout-title">权限未就绪或环境受限</div>
            <div class="callout-body">请在 Settings → Plugins 中确认已启用 Needs You Inbox 并授权所需权限，同时确保本机 orca CLI 可用。${detail ? `（${escapeHtml(detail)}）` : ''}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        </div>
      `
    }

    if (
      snapshot !== null &&
      !isRemoteEnvSnapshot(snapshot) &&
      snapshot.items.length === 0 &&
      (snapshot.activePipelines?.length ?? 0) === 0 &&
      (snapshot.waitingPipelines?.length ?? 0) === 0 &&
      (snapshot.completedPipelines?.length ?? 0) === 0 &&
      isPermissionOrUnavailable(null, snapshot.pollError)
    ) {
      const detail = snapshot.pollError ?? ''
      return `
        <div class="panel-container" data-inbox-theme="${activeTheme}">
          ${renderTelemetryBar(0, 0, 0, 0, currentSec, false, activeTheme)}
          ${renderStickySearchBarHtml({ pollIntervalSeconds: currentSec, disableControls: false, colorTheme: activeTheme })}
          <div class="callout tone-danger">
            <div class="callout-title">权限未就绪或环境受限</div>
            <div class="callout-body">请在 Settings → Plugins 中确认已启用 Needs You Inbox 并授权所需权限，同时确保本机 orca CLI 可用。${detail ? `（${escapeHtml(detail)}）` : ''}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        </div>
      `
    }

    if (snapshot === null && loadError !== null) {
      return `
        <div class="panel-container" data-inbox-theme="${activeTheme}">
          ${renderTelemetryBar(0, 0, 0, 0, currentSec, false, activeTheme)}
          ${renderStickySearchBarHtml({ pollIntervalSeconds: currentSec, disableControls: false, colorTheme: activeTheme })}
          <div class="callout tone-danger">
            <div class="callout-title">收件箱加载失败</div>
            <div class="callout-body">${escapeHtml(loadError.message)}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        </div>
      `
    }

    const snap = /** @type {InboxSnapshot} */ (snapshot)
    const items = sortItemsDesc(snap.items ?? [])
    const activePipelines = [...(snap.activePipelines ?? [])].sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })
    const waitingPipelines = [...(snap.waitingPipelines ?? [])].sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })
    const completedPipelines = [...(snap.completedPipelines ?? [])].sort((a, b) => {
      const unreadDiff = (a.isUnreadCompleted ? 0 : 1) - (b.isUnreadCompleted ? 0 : 1)
      if (unreadDiff !== 0) return unreadDiff
      const aCompleted = typeof a.completedAt === 'number' ? a.completedAt : a.updatedAt
      const bCompleted = typeof b.completedAt === 'number' ? b.completedAt : b.updatedAt
      if (bCompleted !== aCompleted) return bCompleted - aCompleted
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })
    const unreadCompletedCount = completedPipelines.reduce(
      (acc, pipe) => acc + (pipe.isUnreadCompleted === true ? 1 : 0),
      0
    )
    const partialWarnings = snap.partialWarnings ?? []

    const isRemoteSnap = isRemoteEnvSnapshot(snap)
    const remoteEnvName = resolveEnvDisplayName(snap)
    const hasCachedData =
      snap.lastSyncedAt !== null ||
      items.length > 0 ||
      activePipelines.length > 0 ||
      completedPipelines.length > 0
    const isRemotePartialDegrade = isRemoteSnap && snap.pollErrorKind === 'partial'
    const pollErrorBanner = snap.pollError
      ? isRemoteSnap
        ? isRemotePartialDegrade
          ? `
            <div class="callout tone-warning remote-partial-banner" role="alert">
              <div class="callout-title">远端部分 Bot 轮询降级（${escapeHtml(remoteEnvName)}）</div>
              <div class="callout-body">${escapeHtml(snap.pollError)}</div>
              <div class="callout-actions">
                <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
                <button type="button" class="btn btn-xs btn-outline" data-action="switch-to-local-env" ${isSwitchingEnvironment ? 'disabled' : ''}>切回本机</button>
              </div>
            </div>
          `
          : `
            <div class="callout tone-warning remote-offline-banner" role="alert">
              <div class="callout-title">远端环境离线或不可达（${escapeHtml(remoteEnvName)}）</div>
              <div class="callout-body">${escapeHtml(snap.pollError)}${hasCachedData ? '（已保留上次成功同步的缓存快照）' : ''}</div>
              <div class="callout-actions">
                <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
                <button type="button" class="btn btn-xs btn-outline" data-action="switch-to-local-env" ${isSwitchingEnvironment ? 'disabled' : ''}>切回本机</button>
              </div>
            </div>
          `
        : `
          <div class="callout tone-warning">
            <div class="callout-title">轮询异常</div>
            <div class="callout-body">${escapeHtml(snap.pollError)}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        `
      : ''

    const partialBanner =
      partialWarnings.length > 0
        ? `
          <div class="callout tone-warning">
            <div class="callout-title">局部数据源降级</div>
            <div class="callout-body">${partialWarnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>
          </div>
        `
        : ''

    const noticeToneClass =
      actionNotice?.tone === 'success'
        ? 'tone-success'
        : actionNotice?.tone === 'neutral'
          ? 'tone-neutral'
          : 'tone-warning'
    const noticeBanner = actionNotice
      ? `<div class="callout ${noticeToneClass}" role="status">${escapeHtml(actionNotice.message)}</div>`
      : ''

    const allTotal =
      items.length + activePipelines.length + waitingPipelines.length + completedPipelines.length
    const allZero = allTotal === 0
    const searchTokens = tokenizeSearchQuery(searchQuery)
    const hasActiveFilter = selectedBotFilter !== null || searchTokens.length > 0
    const botOptions = buildBotFilterOptions(
      items,
      activePipelines,
      waitingPipelines,
      completedPipelines
    )

    const visibleItems = hasActiveFilter
      ? items.filter((it) => matchesCardFilters(it, 'needs', selectedBotFilter, searchTokens))
      : items
    const visibleActivePipelines = hasActiveFilter
      ? activePipelines.filter((p) =>
          matchesCardFilters(p, 'active', selectedBotFilter, searchTokens)
        )
      : activePipelines
    const visibleWaitingPipelines = hasActiveFilter
      ? waitingPipelines.filter((p) =>
          matchesCardFilters(p, 'waiting', selectedBotFilter, searchTokens)
        )
      : waitingPipelines
    const visibleCompletedPipelines = hasActiveFilter
      ? completedPipelines.filter((p) =>
          matchesCardFilters(p, 'completed', selectedBotFilter, searchTokens)
        )
      : completedPipelines

    const filteredTotal =
      visibleItems.length +
      visibleActivePipelines.length +
      visibleWaitingPipelines.length +
      visibleCompletedPipelines.length

    const stickySearchBarHtml = renderStickySearchBarHtml({
      pollIntervalSeconds: snap.pollIntervalSeconds,
      disableControls: false,
      colorTheme: activeTheme
    })
    const filterBarHtml = renderFilterBarHtml({
      botOptions,
      allTotal,
      filteredTotal,
      hasActiveFilter
    })
    const emptyHtml =
      allZero && !snap.pollError
        ? `
          <div class="empty-state">
            <div class="empty-icon">🤖</div>
            <div class="empty-title">全员待命</div>
            <div class="empty-desc">暂无待拍板、正在执行、等待中或近 7 天已完成的任务链路。后台每 ${snap.pollIntervalSeconds} 秒自动巡检。</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>手动刷新</button>
          </div>
        `
        : ''

    const selectedBotOption =
      selectedBotFilter !== null
        ? botOptions.find((opt) => opt.botId === selectedBotFilter) ?? null
        : null
    const filterEmptyDesc =
      selectedBotOption && selectedBotOption.count === 0
        ? `当前选中的 Bot「${selectedBotOption.displayName}」暂无任务卡片，可切换其他 Bot 或重置筛选。`
        : '当前筛选或搜索条件下没有匹配的任务卡片，可调整关键词或重置筛选。'
    const filterEmptyHtml =
      !allZero && hasActiveFilter && filteredTotal === 0
        ? `
          <div class="empty-state filter-empty-state" role="status">
            <div class="empty-icon">🔎</div>
            <div class="empty-title">未找到匹配的任务</div>
            <div class="empty-desc">${escapeHtml(filterEmptyDesc)}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="reset-filters">重置筛选</button>
          </div>
        `
        : ''

    const needsCountLabel = hasActiveFilter
      ? `匹配 ${visibleItems.length} / 共 ${items.length}`
      : String(visibleItems.length)
    const needsSection =
      visibleItems.length > 0
        ? `
          <section class="zone-section" id="zone-needs" data-zone-section="needs">
            <h2 class="zone-heading"><span class="zone-heading-static"><span class="zone-status-dot dot-needs" aria-hidden="true"></span><span class="zone-title-text">待你拍板</span><span class="zone-count">(${needsCountLabel})</span></span></h2>
            <div class="zone-cards" id="zone-cards-needs">${visibleItems.map((it) => renderNeedsYouCardHtml(it, nowMs)).join('')}</div>
          </section>
        `
        : ''

    const isActiveCollapsed = Boolean(collapsedZones.active)
    const activeCountLabel = hasActiveFilter
      ? `匹配 ${visibleActivePipelines.length} / 共 ${activePipelines.length}`
      : String(visibleActivePipelines.length)
    const activeSection =
      visibleActivePipelines.length > 0
        ? `
          <section class="zone-section ${isActiveCollapsed ? 'is-collapsed' : ''}" id="zone-active" data-zone-section="active">
            <h2 class="zone-heading">
              <button
                type="button"
                class="zone-toggle-btn"
                data-action="toggle-zone"
                data-zone="active"
                aria-expanded="${isActiveCollapsed ? 'false' : 'true'}"
                aria-controls="zone-cards-active"
              >
                <span class="zone-chevron" aria-hidden="true">${SVG_CHEVRON_RIGHT_12}</span>
                <span class="zone-status-dot dot-active" aria-hidden="true"></span>
                <span class="zone-title-text">正在执行</span>
                <span class="zone-count">(${activeCountLabel})</span>
              </button>
            </h2>
            ${
              isActiveCollapsed
                ? ''
                : `<div class="zone-cards" id="zone-cards-active">${visibleActivePipelines.map((p) => renderActiveCardHtml(p, nowMs)).join('')}</div>`
            }
          </section>
        `
        : ''

    const isWaitingCollapsed = Boolean(collapsedZones.waiting)
    const waitingCountLabel = hasActiveFilter
      ? `匹配 ${visibleWaitingPipelines.length} / 共 ${waitingPipelines.length}`
      : String(visibleWaitingPipelines.length)
    const waitingSection =
      visibleWaitingPipelines.length > 0
        ? `
          <section class="zone-section ${isWaitingCollapsed ? 'is-collapsed' : ''}" id="zone-waiting" data-zone-section="waiting">
            <h2 class="zone-heading">
              <button
                type="button"
                class="zone-toggle-btn"
                data-action="toggle-zone"
                data-zone="waiting"
                aria-expanded="${isWaitingCollapsed ? 'false' : 'true'}"
                aria-controls="zone-cards-waiting"
              >
                <span class="zone-chevron" aria-hidden="true">${SVG_CHEVRON_RIGHT_12}</span>
                <span class="zone-status-dot dot-waiting" aria-hidden="true"></span>
                <span class="zone-title-text">等待中</span>
                <span class="zone-count">(${waitingCountLabel})</span>
              </button>
            </h2>
            ${
              isWaitingCollapsed
                ? ''
                : `<div class="zone-cards" id="zone-cards-waiting">${visibleWaitingPipelines.map((p) => renderWaitingCardHtml(p, nowMs)).join('')}</div>`
            }
          </section>
        `
        : ''

    const isCompletedCollapsed = Boolean(collapsedZones.completed)
    const displayedCompletedPipelines = completedUnreadOnly
      ? visibleCompletedPipelines.filter((p) => p.isUnreadCompleted === true)
      : visibleCompletedPipelines
    const completedCountLabel =
      hasActiveFilter || completedUnreadOnly
        ? `匹配 ${displayedCompletedPipelines.length} / 共 ${completedPipelines.length}`
        : String(displayedCompletedPipelines.length)
    const scopedUnreadCompletedCount = displayedCompletedPipelines.reduce(
      (acc, pipe) => acc + (pipe.isUnreadCompleted === true ? 1 : 0),
      0
    )
    const visibleUnreadCompletedCount = visibleCompletedPipelines.reduce(
      (acc, pipe) => acc + (pipe.isUnreadCompleted === true ? 1 : 0),
      0
    )
    const unreadPillCount = hasActiveFilter ? visibleUnreadCompletedCount : unreadCompletedCount
    const isScopedBatchRead = hasActiveFilter || completedUnreadOnly
    const batchMarkReadLabel = isScopedBatchRead
      ? `标当前 ${scopedUnreadCompletedCount} 条已读`
      : '全部标为已读'
    const batchMarkReadTitle = isScopedBatchRead
      ? `仅将当前筛选命中的 ${scopedUnreadCompletedCount} 条未读已完成任务标为已读`
      : `将全部 ${scopedUnreadCompletedCount} 条未读已完成任务标为已读`
    const completedUnreadHeadingControls =
      unreadPillCount > 0 || completedUnreadOnly
        ? `
          <div class="zone-heading-actions">
            <button
              type="button"
              class="zone-unread-pill${completedUnreadOnly ? ' is-active' : ''}"
              data-action="toggle-completed-unread-only"
              aria-pressed="${completedUnreadOnly ? 'true' : 'false'}"
              title="${completedUnreadOnly ? '当前仅看未读，点击切换显示全部已完成' : '点击仅看未读已完成'}"
            >${unreadPillCount} 未读${completedUnreadOnly ? ' · 仅未读' : ''}</button>
            ${
              scopedUnreadCompletedCount > 0
                ? `<button
              type="button"
              class="zone-mark-all-read-btn"
              data-action="mark-all-completed-read"
              title="${escapeHtml(batchMarkReadTitle)}"
            >${escapeHtml(batchMarkReadLabel)}</button>`
                : ''
            }
          </div>
        `
        : ''
    const completedEmptyUnreadHtml =
      completedUnreadOnly && displayedCompletedPipelines.length === 0
        ? `<div class="completed-unread-empty">当前筛选下已无未读项。<button type="button" class="completed-show-all-btn" data-action="toggle-completed-unread-only">查看全部已完成</button></div>`
        : ''
    const completedSection =
      visibleCompletedPipelines.length > 0
        ? `
          <section class="zone-section ${isCompletedCollapsed ? 'is-collapsed' : ''}" id="zone-completed" data-zone-section="completed">
            <div class="zone-heading-row">
              <h2 class="zone-heading">
                <button
                  type="button"
                  class="zone-toggle-btn"
                  data-action="toggle-zone"
                  data-zone="completed"
                  aria-expanded="${isCompletedCollapsed ? 'false' : 'true'}"
                  aria-controls="zone-cards-completed"
                >
                  <span class="zone-chevron" aria-hidden="true">${SVG_CHEVRON_RIGHT_12}</span>
                  <span class="zone-status-dot dot-completed" aria-hidden="true"></span>
                  <span class="zone-title-text">已完成</span>
                  <span class="zone-count">(${completedCountLabel})</span>
                </button>
              </h2>
              ${completedUnreadHeadingControls}
            </div>
            ${
              isCompletedCollapsed
                ? ''
                : `<div class="zone-cards" id="zone-cards-completed">${
                    displayedCompletedPipelines.length > 0
                      ? displayedCompletedPipelines.map((p) => renderCompletedCardHtml(p, nowMs)).join('')
                      : completedEmptyUnreadHtml
                  }</div>`
            }
          </section>
        `
        : ''

    return `
      <div class="${tokenDetailView ? 'panel-container is-token-detail-open' : 'panel-container'}" data-inbox-theme="${activeTheme}">
        <div class="panel-list-shell" ${tokenDetailView ? 'hidden aria-hidden="true"' : ''}>
          ${renderTelemetryBar(
            items.length,
            activePipelines.length,
            waitingPipelines.length,
            completedPipelines.length,
            snap.pollIntervalSeconds,
            false,
            activeTheme,
            unreadCompletedCount
          )}
          ${stickySearchBarHtml}
          ${filterBarHtml}
          ${pollErrorBanner}
          ${partialBanner}
          ${noticeBanner}
          ${emptyHtml}
          ${filterEmptyHtml}
          ${needsSection}
          ${activeSection}
          ${waitingSection}
          ${completedSection}
        </div>
        ${renderTokenDetailViewHtml()}
        ${
          viewportToast
            ? `
              <div class="focus-toast is-${viewportToast.tone}" role="status" aria-live="polite">
                <span class="focus-toast-text">${escapeHtml(viewportToast.message)}</span>
                <button
                  type="button"
                  class="focus-toast-close"
                  data-action="dismiss-toast"
                  aria-label="关闭提示"
                  title="关闭提示"
                >×</button>
              </div>
            `
            : ''
        }
        ${useTokenPopoverPortal ? '' : renderTokenPopoverHtml()}
        ${renderAgentsMdModalHtml()}
        ${renderAgentsMdPreviewModalHtml()}
      </div>
    `
  }

  /**
   * Single-flight `inbox.getState` sync with bounded short-backoff retry, stale-epoch drop,
   * and graceful preservation of existing snapshot + drafts on transient failures.
   * @param {{ background?: boolean }} [opts]
   * @returns {Promise<void>}
   */
  function syncStateFromWorker(opts = {}) {
    if (disposed) {
      return Promise.resolve()
    }
    if (inFlightStateSyncPromise) {
      return inFlightStateSyncPromise
    }

    const run = (async () => {
      const startEpoch = snapshotEpoch
      /** @type {PanelError | null} */
      let lastErr = null
      const maxAttempts = 1 + retryDelaysMs.length

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (disposed || snapshotEpoch !== startEpoch) {
          return
        }
        if (attempt > 0) {
          const delayMs = Math.max(0, Number(retryDelaysMs[attempt - 1]) || 0)
          await new Promise((resolve) => setTimeout(resolve, delayMs))
          if (disposed || snapshotEpoch !== startEpoch) {
            return
          }
        }
        try {
          const next = await orcaApi.plugin.request('inbox.getState', {
            supportsWaitingZone: true
          })
          if (disposed || snapshotEpoch !== startEpoch) {
            return
          }
          if (!isValidSnapshotObject(next)) {
            throw new Error('inbox.getState answered with an invalid snapshot')
          }
          applySnapshot(next)
          return
        } catch (err) {
          if (disposed || snapshotEpoch !== startEpoch) {
            return
          }
          const parsed = toPanelError(err)
          lastErr = parsed
          if (isNonRetryableGetStateError(parsed)) {
            break
          }
        }
      }

      if (disposed || snapshotEpoch !== startEpoch || !lastErr) {
        return
      }

      if (snapshot !== null) {
        // Keep existing rendered inbox cards & user drafts intact without wiping screen.
        loadError = null
        if (!opts.background) {
          actionNotice = {
            tone: 'warning',
            message: formatUserFacingSyncError(lastErr, 'refresh').message
          }
        }
        notifyRender()
        return
      }

      loadError = formatUserFacingSyncError(lastErr, 'load')
      notifyRender()
    })()

    const tracked = run.finally(() => {
      if (inFlightStateSyncPromise === tracked) {
        inFlightStateSyncPromise = null
      }
    })
    inFlightStateSyncPromise = tracked
    return tracked
  }

  /**
   * @param {{ silent?: boolean }} [opts]
   */
  async function refresh(opts = {}) {
    if (isRefreshing || disposed) {
      return
    }
    const startEpoch = snapshotEpoch
    const reqEnvEpoch = envSwitchEpoch
    isRefreshing = true
    if (!opts.silent) {
      actionNotice = null
    }
    notifyRender()
    try {
      const next = await orcaApi.plugin.request('inbox.refresh', {
        supportsWaitingZone: true
      })
      if (disposed) return
      isRefreshing = false
      if (reqEnvEpoch !== envSwitchEpoch) {
        notifyRender()
        return
      }
      if (!isValidSnapshotObject(next)) {
        throw new Error('inbox.refresh answered with an invalid snapshot')
      }
      applySnapshot(next)
    } catch (err) {
      if (disposed) return
      isRefreshing = false
      if (!opts.silent && reqEnvEpoch === envSwitchEpoch && snapshotEpoch === startEpoch) {
        const parsed = toPanelError(err)
        if (snapshot === null) {
          loadError = formatUserFacingSyncError(parsed, 'load')
        } else {
          loadError = null
          actionNotice = {
            tone: 'warning',
            message: formatUserFacingSyncError(parsed, 'refresh').message
          }
        }
      }
      notifyRender()
    }
  }

  /**
   * @param {InboxItem} item
   * @param {SubmitAnswer[]} answers
   * @param {string} rawCustomText
   */
  async function submitCard(item, answers, rawCustomText) {
    if (inFlightSubmitUids.has(item.uid) || submittingByUid[item.uid]) {
      return
    }
    const submitEnvKey = activeEnvKey
    const reqEnvEpoch = envSwitchEpoch
    const dKey = draftKeyFor(item.uid, submitEnvKey)
    const customText = (rawCustomText || '').trim()
    const hasAnswer = answers.some((ans) => ans.selectedLabels.length > 0)
    if (!hasAnswer && !customText) {
      submitErrorsByUid[dKey] = '请选择至少一个选项或填写自定义批复内容。'
      notifyRender()
      return
    }

    // Establish synchronous re-entrancy lock BEFORE first await!
    inFlightSubmitUids.add(item.uid)
    submittingByUid[item.uid] = true
    delete submitErrorsByUid[dKey]
    const submissionId = makeSubmissionId()
    notifyRender()

    try {
      const itemRemote = resolveRemoteServerMeta(item.server)
      const res = await orcaApi.plugin.request('inbox.submitReply', {
        uid: item.uid,
        itemNumber: item.number,
        botId: item.botId,
        chatId: item.chatId,
        ...(itemRemote ? { environment: itemRemote.on } : {}),
        expectedVersion: item.version,
        expectedAskEventId: item.askEventId,
        submissionId,
        answers,
        ...(customText ? { customText } : {})
      })
      if (disposed) return
      clearCardDraftState(item.uid, submitEnvKey)
      if (reqEnvEpoch !== envSwitchEpoch) {
        notifyRender()
        return
      }
      actionNotice = res?.notice ? { tone: 'success', message: res.notice } : null
      if (res?.snapshot) {
        applySnapshot(res.snapshot)
      } else {
        notifyRender()
      }
    } catch (err) {
      if (disposed) return
      const parsed = toPanelError(err)
      submitErrorsByUid[dKey] = parsed.message
      notifyRender()
      if (reqEnvEpoch === envSwitchEpoch) {
        void refresh({ silent: true })
      }
    } finally {
      inFlightSubmitUids.delete(item.uid)
      delete submittingByUid[item.uid]
      if (!disposed) {
        notifyRender()
      }
    }
  }

  return {
    async init() {
      notifyRender()
      subscriptions.push(
        orcaApi.plugin.on('inbox.updated', (next) => {
          if (disposed) return
          applySnapshot(next)
        })
      )
      if (orcaApi.storage?.get) {
        try {
          const storedZones = parseCollapsedZonesPayload(
            await orcaApi.storage.get(STORAGE_KEY_COLLAPSED_ZONES)
          )
          if (!disposed && storedZones) {
            let changed = false
            if (!userTouchedZones.has('active') && typeof storedZones.active === 'boolean') {
              collapsedZones.active = storedZones.active
              changed = true
            }
            if (!userTouchedZones.has('waiting') && typeof storedZones.waiting === 'boolean') {
              collapsedZones.waiting = storedZones.waiting
              changed = true
            }
            if (!userTouchedZones.has('completed') && typeof storedZones.completed === 'boolean') {
              collapsedZones.completed = storedZones.completed
              changed = true
            }
            if (changed) {
              writeLocalCollapsedZones(collapsedZones)
              notifyRender()
            }
          }
        } catch {
          // Ignore optional storage hydration errors.
        }
      }
      await syncStateFromWorker({ background: false })
    },

    /**
     * Triggered when the panel tab becomes visible again (e.g. `visibilitychange` / bfcache `pageshow`).
     * Deduplicates concurrent calls, retries transient bridge glitches, and preserves existing UI + drafts.
     * @returns {Promise<void>}
     */
    async resume() {
      await syncStateFromWorker({ background: true })
    },

    renderHtml,
    refresh,

    /**
     * @param {'active' | 'waiting' | 'completed'} zone
     */
    toggleZone(zone) {
      if (zone !== 'active' && zone !== 'waiting' && zone !== 'completed') {
        return
      }
      userTouchedZones.add(zone)
      collapsedZones[zone] = !collapsedZones[zone]
      persistCollapsedZones()
      notifyRender()
    },

    /**
     * @param {'needs' | 'active' | 'waiting' | 'completed'} zone
     */
    jumpToZone(zone) {
      isIntervalMenuOpen = false
      isThemeMenuOpen = false
      const searchTokens = tokenizeSearchQuery(searchQuery)
      const hasActiveFilter = selectedBotFilter !== null || searchTokens.length > 0
      const rawList =
        zone === 'needs'
          ? (snapshot?.items ?? [])
          : zone === 'active'
            ? (snapshot?.activePipelines ?? [])
            : zone === 'waiting'
              ? (snapshot?.waitingPipelines ?? [])
              : (snapshot?.completedPipelines ?? [])
      const count = hasActiveFilter
        ? rawList.filter((entry) =>
            matchesCardFilters(entry, zone, selectedBotFilter, searchTokens)
          ).length
        : rawList.length

      if (count <= 0) {
        const label =
          zone === 'needs'
            ? '待你拍板'
            : zone === 'active'
              ? '正在执行'
              : zone === 'waiting'
                ? '等待中'
                : '已完成'
        actionNotice = {
          tone: 'neutral',
          message:
            hasActiveFilter && rawList.length > 0
              ? `当前筛选条件下暂无「${label}」匹配事项`
              : `当前暂无「${label}」事项`
        }
        notifyRender()
        onScrollToZone(zone, { empty: true })
        return
      }

      if (actionNotice?.tone === 'neutral') {
        actionNotice = null
      }
      if ((zone === 'active' || zone === 'waiting' || zone === 'completed') && collapsedZones[zone]) {
        userTouchedZones.add(zone)
        collapsedZones[zone] = false
        persistCollapsedZones()
      }
      notifyRender()
      onScrollToZone(zone, { empty: false })
    },

    /**
     * @param {string | null | undefined} botId
     */
    setBotFilter(botId) {
      const normalized =
        typeof botId === 'string' && botId.trim() && botId.trim() !== 'all'
          ? botId.trim()
          : null
      const next = normalized !== null && selectedBotFilter === normalized ? null : normalized
      if (selectedBotFilter === next) {
        return
      }
      selectedBotFilter = next
      notifyRender()
    },

    /**
     * @param {string} query
     * @param {{ forceRender?: boolean }} [opts]
     */
    setSearchQuery(query, opts = {}) {
      const next = typeof query === 'string' ? query : ''
      if (searchQuery === next && !opts.forceRender) {
        return
      }
      searchQuery = next
      notifyRender()
    },

    clearSearchQuery() {
      if (searchQuery === '') {
        return
      }
      searchQuery = ''
      notifyRender()
    },

    resetFilters() {
      if (selectedBotFilter === null && searchQuery === '' && !completedUnreadOnly) {
        return
      }
      selectedBotFilter = null
      searchQuery = ''
      completedUnreadOnly = false
      notifyRender()
    },

    /**
     * @param {boolean} [forceValue]
     */
    toggleCompletedUnreadOnly(forceValue) {
      const next = typeof forceValue === 'boolean' ? forceValue : !completedUnreadOnly
      if (completedUnreadOnly === next) {
        return
      }
      completedUnreadOnly = next
      notifyRender()
    },

    /**
     * @param {boolean} [forceExpanded]
     */
    toggleBotPillsExpanded(forceExpanded) {
      const next = typeof forceExpanded === 'boolean' ? forceExpanded : !isBotPillsExpanded
      if (isBotPillsExpanded === next) {
        return
      }
      isBotPillsExpanded = next
      notifyRender()
    },

    /**
     * @param {boolean} [forceOpen]
     */
    toggleIntervalMenu(forceOpen) {
      const next = typeof forceOpen === 'boolean' ? forceOpen : !isIntervalMenuOpen
      if (isIntervalMenuOpen === next) {
        return
      }
      isIntervalMenuOpen = next
      if (next) {
        isThemeMenuOpen = false
      }
      notifyRender()
    },

    /**
     * @param {boolean} [forceOpen]
     */
    toggleThemeMenu(forceOpen) {
      const next = typeof forceOpen === 'boolean' ? forceOpen : !isThemeMenuOpen
      if (isThemeMenuOpen === next) {
        return
      }
      isThemeMenuOpen = next
      if (next) {
        isIntervalMenuOpen = false
      }
      notifyRender()
    },

    /**
     * @param {number} seconds
     */
    async setPollInterval(seconds) {
      if (!POLL_INTERVAL_OPTIONS.includes(seconds)) {
        actionNotice = {
          tone: 'warning',
          message: `不支持的刷新间隔：${seconds}s`
        }
        notifyRender()
        return
      }
      isIntervalMenuOpen = false
      const prevSec = snapshot?.pollIntervalSeconds ?? 15
      if (snapshot && prevSec === seconds) {
        notifyRender()
        return
      }
      if (snapshot) {
        snapshot = { ...snapshot, pollIntervalSeconds: seconds }
      }
      if (actionNotice?.tone === 'neutral') {
        actionNotice = null
      }
      notifyRender()

      const reqEnvEpoch = envSwitchEpoch
      try {
        const res = await orcaApi.plugin.request('inbox.setPollInterval', {
          pollIntervalSeconds: seconds
        })
        if (disposed || reqEnvEpoch !== envSwitchEpoch) return
        if (res?.snapshot) {
          applySnapshot(res.snapshot)
        }
      } catch (err) {
        if (disposed || reqEnvEpoch !== envSwitchEpoch) return
        const parsed = toPanelError(err)
        if (parsed.code === 'unknown_method' && orcaApi.settings?.set) {
          try {
            await orcaApi.settings.set('pollIntervalSeconds', seconds)
            return
          } catch (setErr) {
            if (disposed || reqEnvEpoch !== envSwitchEpoch) return
            if (snapshot) {
              snapshot = { ...snapshot, pollIntervalSeconds: prevSec }
            }
            actionNotice = { tone: 'warning', message: toPanelError(setErr).message }
            notifyRender()
            return
          }
        }
        if (snapshot) {
          snapshot = { ...snapshot, pollIntervalSeconds: prevSec }
        }
        actionNotice = { tone: 'warning', message: parsed.message }
        notifyRender()
      }
    },

    /**
     * @param {ColorThemeId | string} theme
     */
    async setColorTheme(theme) {
      const resolvedTheme = resolveColorThemeInput(theme)
      if (!resolvedTheme) {
        isThemeMenuOpen = false
        actionNotice = {
          tone: 'warning',
          message: `不支持的配色主题：${String(theme)}`
        }
        notifyRender()
        return
      }
      isThemeMenuOpen = false
      const prevTheme = getActiveColorTheme()
      if (prevTheme === resolvedTheme) {
        notifyRender()
        return
      }
      preferredColorTheme = resolvedTheme
      if (snapshot) {
        snapshot = { ...snapshot, colorTheme: resolvedTheme }
      }
      if (actionNotice?.tone === 'neutral') {
        actionNotice = null
      }
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.setColorTheme', {
          colorTheme: resolvedTheme
        })
        if (disposed) return
        if (res?.snapshot) {
          applySnapshot(res.snapshot)
        }
      } catch (err) {
        if (disposed) return
        const parsed = toPanelError(err)
        if (parsed.code === 'unknown_method' && orcaApi.settings?.set) {
          try {
            await orcaApi.settings.set('colorTheme', resolvedTheme)
            return
          } catch (setErr) {
            if (disposed) return
            preferredColorTheme = prevTheme
            if (snapshot) {
              snapshot = { ...snapshot, colorTheme: prevTheme }
            }
            actionNotice = { tone: 'warning', message: toPanelError(setErr).message }
            notifyRender()
            return
          }
        }
        preferredColorTheme = prevTheme
        if (snapshot) {
          snapshot = { ...snapshot, colorTheme: prevTheme }
        }
        actionNotice = { tone: 'warning', message: parsed.message }
        notifyRender()
      }
    },

    async toggleColorTheme() {
      const current = getActiveColorTheme()
      const idx = COLOR_THEME_OPTIONS.indexOf(current)
      const nextTheme = COLOR_THEME_OPTIONS[(idx + 1) % COLOR_THEME_OPTIONS.length]
      await this.setColorTheme(nextTheme)
    },

    getColorTheme() {
      return getActiveColorTheme()
    },

    /**
     * @param {string} targetEnvironment
     */
    async setTargetEnvironment(targetEnvironment) {
      const nextEnv = normalizeTargetEnv(targetEnvironment)
      const prevEnv = normalizeTargetEnv(snapshot?.targetEnvironment)
      if (isSwitchingEnvironment) {
        return
      }
      if (snapshot && prevEnv === nextEnv) {
        return
      }
      isSwitchingEnvironment = true
      isIntervalMenuOpen = false
      isThemeMenuOpen = false
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.setTargetEnvironment', {
          targetEnvironment: nextEnv
        })
        if (disposed) return
        if (res?.snapshot) {
          applySnapshot(res.snapshot)
        }
      } catch (err) {
        if (disposed) return
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
      } finally {
        isSwitchingEnvironment = false
        if (!disposed) {
          notifyRender()
        }
      }
    },
    /**
     * @param {string} cardKey
     * @param {string} nodeId
     */
    selectNode(cardKey, nodeId) {
      if (!snapshot) {
        return
      }
      /** @type {'needs' | 'active' | 'waiting' | 'completed'} */
      let zone = 'active'
      /** @type {readonly RelayNode[]} */
      let chain = []
      /** @type {InboxItem | null} */
      let approvalItem = null
      if (cardKey.startsWith('needs:')) {
        zone = 'needs'
        const uid = cardKey.slice('needs:'.length)
        const item = snapshot.items.find((it) => it.uid === uid) ?? null
        approvalItem = item
        chain = item ? ensureNeedsYouChain(item) : []
      } else if (cardKey.startsWith('active:')) {
        zone = 'active'
        const pKey = cardKey.slice('active:'.length)
        chain = snapshot.activePipelines.find((p) => p.pipelineKey === pKey)?.relayChain ?? []
      } else if (cardKey.startsWith('waiting:')) {
        zone = 'waiting'
        const pKey = cardKey.slice('waiting:'.length)
        chain = (snapshot.waitingPipelines ?? []).find((p) => p.pipelineKey === pKey)?.relayChain ?? []
      } else if (cardKey.startsWith('completed:')) {
        zone = 'completed'
        const pKey = cardKey.slice('completed:'.length)
        chain = (snapshot.completedPipelines ?? []).find((p) => p.pipelineKey === pKey)?.relayChain ?? []
      }

      const { selectedNode } = resolveSelectedNode(zone, cardKey, chain, approvalItem)
      if (selectedNode && selectedNode.nodeId === nodeId) {
        selectedNodeByCardKey[cardKey] = null
      } else {
        selectedNodeByCardKey[cardKey] = nodeId
      }
      notifyRender()
    },

    /**
     * Updates draft text in state without forcing a full DOM replacement on every keystroke
     * when `silentDom` is true.
     * @param {string} uid
     * @param {string} value
     * @param {{ silentDom?: boolean }} [opts]
     */
    setDraft(uid, value, opts) {
      draftsByUid[draftKeyFor(uid)] = value
      if (!opts?.silentDom) {
        notifyRender()
      }
    },

    /**
     * @param {string} uid
     * @returns {boolean}
     */
    canSubmitUid(uid) {
      if (inFlightSubmitUids.has(uid) || submittingByUid[uid]) {
        return false
      }
      const item = snapshot?.items.find((it) => it.uid === uid)
      if (!item) {
        return false
      }
      const draft = (draftsByUid[draftKeyFor(uid)] ?? '').trim()
      return hasAnySelectedOption(item) || draft.length > 0
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {string} label
     * @param {boolean} checked
     */
    toggleMultiOption(uid, qIdx, label, checked) {
      const dKey = draftKeyFor(uid)
      const itemSel = { ...(selectionsByUid[dKey] ?? {}) }
      const current = itemSel[qIdx] ?? []
      itemSel[qIdx] = checked
        ? current.includes(label)
          ? current
          : [...current, label]
        : current.filter((l) => l !== label)
      selectionsByUid[dKey] = itemSel
      notifyRender()
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {number} optIdx
     * @param {boolean} checked
     */
    toggleMultiOptionByIndex(uid, qIdx, optIdx, checked) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const label = item?.questions[qIdx]?.options[optIdx]?.label
      if (label) {
        this.toggleMultiOption(uid, qIdx, label, checked)
      }
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {number} optIdx
     */
    selectSingleOptionByIndex(uid, qIdx, optIdx) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const label = item?.questions[qIdx]?.options[optIdx]?.label
      if (!label) return
      const dKey = draftKeyFor(uid)
      const itemSel = { ...(selectionsByUid[dKey] ?? {}) }
      const current = itemSel[qIdx] ?? []
      itemSel[qIdx] = current[0] === label ? [] : [label]
      selectionsByUid[dKey] = itemSel
      notifyRender()
    },

    /**
     * @param {string} uid
     * @param {number} optIdx
     */
    async quickReplyByIndex(uid, optIdx) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const q = item?.questions[0]
      const opt = q?.options[optIdx]
      if (!item || !q || !opt) {
        return
      }
      await submitCard(
        item,
        [{ prompt: q.prompt, selectedLabels: [opt.label] }],
        draftsByUid[draftKeyFor(uid)] ?? ''
      )
    },

    /**
     * @param {string} uid
     * @param {string} [overrideDraft]
     */
    async submitSelectedOrDraft(uid, overrideDraft) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      if (!item) {
        return
      }
      const dKey = draftKeyFor(uid)
      if (overrideDraft !== undefined) {
        draftsByUid[dKey] = overrideDraft
      }
      const answers = buildAnswersFromSelections(item)
      await submitCard(item, answers, draftsByUid[dKey] ?? '')
    },

    /**
     * L1 Hover: Opens the lightweight 3-second glance summary popover (no RPC fetch).
     * Suppressed while L2 full-width detail view is active.
     * @param {string} cardKey
     * @param {string} pipelineKey
     */
    hoverTokenBadge(cardKey, pipelineKey) {
      if (!cardKey || !pipelineKey || tokenDetailView) {
        return
      }
      if (
        tokenHoverPopover &&
        tokenHoverPopover.cardKey === cardKey &&
        tokenHoverPopover.pipelineKey === pipelineKey
      ) {
        return
      }
      tokenHoverPopover = { cardKey, pipelineKey }
      notifyRender()
    },

    /**
     * Closes the active L1 hover summary popover.
     * @param {string} [cardKey]
     */
    unhoverTokenBadge(cardKey) {
      if (!tokenHoverPopover) {
        return
      }
      if (cardKey && tokenHoverPopover.cardKey !== cardKey) {
        return
      }
      tokenHoverPopover = null
      notifyRender()
    },

    /**
     * Closes the active L1 hover summary popover (alias).
     */
    closeTokenPopover() {
      if (!tokenHoverPopover) {
        return
      }
      tokenHoverPopover = null
      notifyRender()
    },

    /**
     * L2 Drill-Down: Closes any hover popover and opens the full-width Token diagnosis detail page.
     * @param {string} cardKey
     * @param {string} pipelineKey
     * @param {{ forceReload?: boolean }} [opts]
     */
    async openTokenDetailView(cardKey, pipelineKey, opts = {}) {
      if (!cardKey || !pipelineKey) {
        return
      }
      tokenHoverPopover = null
      if (tokenDetailView && tokenDetailView.cardKey !== cardKey) {
        delete openExplainerByCardKey[tokenDetailView.cardKey]
      }
      tokenDetailView = { cardKey, pipelineKey }
      if (opts.forceReload) {
        delete tokenDetailByPipelineKey[pipelineKey]
      }
      if (tokenDetailByPipelineKey[pipelineKey] && !opts.forceReload) {
        if (!agentsMdContextByPipelineKey[pipelineKey]) {
          await loadAgentsMdContext(pipelineKey, tokenDetailByPipelineKey[pipelineKey])
        }
        notifyRender()
        return
      }
      if (tokenLoadingByPipelineKey[pipelineKey]) {
        notifyRender()
        return
      }

      await loadTokenDiagnosis(pipelineKey)
    },

    /**
     * Exits the L2 full-width Token diagnosis detail page back to the inbox list.
     */
    closeTokenDetailView() {
      if (!tokenDetailView) {
        return
      }
      delete openExplainerByCardKey[tokenDetailView.cardKey]
      tokenDetailView = null
      notifyRender()
    },

    /**
     * Renders the active L1 Hover Popover HTML (used by app.mjs body Portal).
     * @returns {string}
     */
    renderTokenPopoverHtml() {
      return renderTokenPopoverHtml()
    },

    /**
     * Backwards-compatible toggle entry point: opens L2 full-width detail view (or closes if already open for the same card).
     * @param {string} cardKey
     * @param {string} pipelineKey
     * @param {{ forceReload?: boolean }} [opts]
     */
    async toggleTokenDrawer(cardKey, pipelineKey, opts = {}) {
      if (!cardKey || !pipelineKey) {
        return
      }
      if (tokenDetailView && tokenDetailView.cardKey === cardKey && !opts.forceReload) {
        this.closeTokenDetailView()
        return
      }
      await this.openTokenDetailView(cardKey, pipelineKey, opts)
    },

    /**
     * Opens the pipeline-bound centered AGENTS.md Dynamic Rule Crystallization Modal.
     * @param {string | null} [pipelineKey]
     */
    async openAgentsMdModal(pipelineKey = null) {
      const pKey = typeof pipelineKey === 'string' && pipelineKey.trim() ? pipelineKey.trim() : null
      if (!pKey) {
        return
      }
      const reqEnvEpoch = envSwitchEpoch
      const scopeKey = `diag:${pKey}`
      agentsMdModal = { scopeKey, pipelineKey: pKey }
      notifyRender()

      if (!tokenDetailByPipelineKey[pKey]) {
        try {
          const detail = await orcaApi.plugin.request('inbox.getTokenDiagnosis', {
            pipelineKey: pKey
          })
          if (!disposed && reqEnvEpoch === envSwitchEpoch && detail && typeof detail === 'object') {
            tokenDetailByPipelineKey[pKey] = detail
          }
        } catch {
          // loadAgentsMdContext below handles fallback gracefully
        }
      }
      if (disposed || reqEnvEpoch !== envSwitchEpoch) {
        return
      }
      await loadAgentsMdContext(pKey, tokenDetailByPipelineKey[pKey])
      if (!disposed && reqEnvEpoch === envSwitchEpoch) {
        notifyRender()
      }
    },

    closeAgentsMdModal() {
      if (!agentsMdModal) return
      agentsMdModal = null
      notifyRender()
    },

    /**
     * @param {string} scopeKey
     * @param {string} repoId
     */
    selectAgentsMdRepo(scopeKey, repoId) {
      if (!scopeKey) return
      selectedRepoIdByScope[scopeKey] = repoId ?? ''
      delete agentsMdFeedbackByScope[scopeKey]
      notifyRender()
    },

    /**
     * @param {string} scopeKey
     * @param {string} ruleId
     * @param {boolean} [checked]
     */
    toggleAgentsMdRule(scopeKey, ruleId, checked) {
      if (!scopeKey || !ruleId) return
      const pKey = scopeKey.startsWith('diag:') ? scopeKey.slice(5) : null
      const { allRules } = getCategorizedRulesForScope(scopeKey, pKey)
      const matchedRule = allRules.find((r) => r.id === ruleId)
      const map = selectedRuleIdsByScope[scopeKey] ?? {}
      const current = matchedRule
        ? isRuleCheckedForScope(scopeKey, matchedRule)
        : ruleId in map
          ? Boolean(map[ruleId])
          : true
      map[ruleId] = typeof checked === 'boolean' ? checked : !current
      selectedRuleIdsByScope[scopeKey] = map
      delete agentsMdCopiedByScope[scopeKey]
      delete manualCopyTextByScope[scopeKey]
      notifyRender()
    },

    /**
     * @param {string} scopeKey
     * @param {{ pipelineKey?: string | null; format?: 'markdown_rules' | 'merge_prompt' }} [opts]
     */
    async copyAgentsMdRules(scopeKey, opts = {}) {
      if (!scopeKey) return
      const pipelineKey = opts.pipelineKey ?? (scopeKey.startsWith('diag:') ? scopeKey.slice(5) : null)
      const selectedRules = getSelectedRulesForScope(scopeKey, pipelineKey)
      if (selectedRules.length === 0) {
        delete agentsMdCopiedByScope[scopeKey]
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: '⚠️ 请至少勾选 1 条待复制的防复发护栏规则。'
        }
        notifyRender()
        return
      }
      const repoId = getSelectedRepoIdForScope(scopeKey, pipelineKey) || null
      const format = opts.format ?? 'markdown_rules'
      const fallbackText = selectedRules.map((r) => r.line).join('\n')

      agentsMdBusyByScope[scopeKey] = 'copy'
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.copyAgentsMdRules', {
          repoId,
          rules: selectedRules,
          format
        })
        if (disposed) return
        if (res?.copiedText) {
          await tryBrowserClipboardWrite(res.copiedText)
        }
        delete manualCopyTextByScope[scopeKey]
        agentsMdCopiedByScope[scopeKey] = true
        agentsMdFeedbackByScope[scopeKey] = {
          ok: true,
          msg: `✓ 已复制 ${selectedRules.length} 条格式化 Markdown 防复发护栏，可直接粘贴进目标仓库 AGENTS.md 的 ## 4. Anti-Patterns & Guardrails。`
        }
      } catch (err) {
        if (disposed) return
        const browserCopied = await tryBrowserClipboardWrite(fallbackText)
        if (disposed) return
        if (browserCopied) {
          delete manualCopyTextByScope[scopeKey]
          agentsMdCopiedByScope[scopeKey] = true
          agentsMdFeedbackByScope[scopeKey] = {
            ok: true,
            msg: `✓ 已通过浏览器剪贴板复制 ${selectedRules.length} 条防复发护栏。`
          }
        } else {
          delete agentsMdCopiedByScope[scopeKey]
          manualCopyTextByScope[scopeKey] = fallbackText
          agentsMdFeedbackByScope[scopeKey] = {
            ok: false,
            msg: `⚠️ 复制规则失败（${toPanelError(err).message}），请在下方只读文本框全选手动复制。`
          }
        }
      } finally {
        delete agentsMdBusyByScope[scopeKey]
        if (!disposed) {
          notifyRender()
        }
      }
    },

    /**
     * @param {string} scopeKey
     * @param {{ pipelineKey?: string | null }} [opts]
     */
    async launchAgentsMdChat(scopeKey, opts = {}) {
      if (!scopeKey || agentsMdBusyByScope[scopeKey] === 'launch') return
      const pipelineKey = opts.pipelineKey ?? (scopeKey.startsWith('diag:') ? scopeKey.slice(5) : null)
      const selectedRules = getSelectedRulesForScope(scopeKey, pipelineKey)
      const repoId = getSelectedRepoIdForScope(scopeKey, pipelineKey)

      if (!repoId) {
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: '⚠️ 请先选择一个 Orca 已登记的目标本地项目。'
        }
        notifyRender()
        return
      }
      if (selectedRules.length === 0) {
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: '⚠️ 请至少勾选 1 条待合入的防复发护栏规则。'
        }
        notifyRender()
        return
      }

      if (agentsMdPreviewModal && agentsMdPreviewModal.scopeKey === scopeKey) {
        agentsMdPreviewModal = null
      }
      agentsMdBusyByScope[scopeKey] = 'launch'
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.launchAgentsMdChat', {
          repoId,
          rules: selectedRules,
          ...(pipelineKey ? { pipelineKey } : {})
        })
        if (disposed) return
        agentsMdFeedbackByScope[scopeKey] = {
          ok: true,
          msg: `🚀 已启动独立 Chat (${res?.agentId || 'default'}) 并预填 ${res?.targetAgentsMdPath || 'AGENTS.md'} 合入指令（含自动去重与 <=120 行 / <=15 条超限下沉 docs/harness/lessons.md 规范）。`
        }
      } catch (err) {
        if (disposed) return
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: `⚠️ 启动 Chat 失败（${toPanelError(err).message}），可点击「📋 复制规则」手动合入。`
        }
      } finally {
        delete agentsMdBusyByScope[scopeKey]
        if (!disposed) {
          notifyRender()
        }
      }
    },

    /**
     * @param {string} scopeKey
     * @param {{ pipelineKey?: string | null }} [opts]
     */
    async openAgentsMdWritePreview(scopeKey, opts = {}) {
      if (!scopeKey) return
      if (isRemoteEnvSnapshot(snapshot)) {
        const envName = resolveEnvDisplayName(snapshot)
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: `⚠️ 当前观测远端环境 ${envName}，已禁用本地原子直写 AGENTS.md；请使用「复制规则」或「启动远端 Chat 写入」。`
        }
        notifyRender()
        return
      }
      const pipelineKey = opts.pipelineKey ?? (scopeKey.startsWith('diag:') ? scopeKey.slice(5) : null)
      const selectedRules = getSelectedRulesForScope(scopeKey, pipelineKey)
      const repoId = getSelectedRepoIdForScope(scopeKey, pipelineKey)

      if (!repoId || selectedRules.length === 0) {
        agentsMdFeedbackByScope[scopeKey] = {
          ok: false,
          msg: '⚠️ 请选择目标本地项目并至少勾选 1 条防复发护栏规则。'
        }
        notifyRender()
        return
      }

      agentsMdPreviewModal = {
        scopeKey,
        pipelineKey,
        repoId,
        rules: selectedRules,
        loading: true,
        applying: false,
        acknowledgeDirty: false,
        error: null,
        preview: null
      }
      notifyRender()

      const reqEnvEpoch = envSwitchEpoch
      try {
        const preview = await orcaApi.plugin.request('inbox.previewAgentsMdWrite', {
          repoId,
          rules: selectedRules
        })
        if (
          disposed ||
          reqEnvEpoch !== envSwitchEpoch ||
          !agentsMdPreviewModal ||
          agentsMdPreviewModal.scopeKey !== scopeKey
        ) {
          return
        }
        agentsMdPreviewModal = {
          ...agentsMdPreviewModal,
          loading: false,
          preview
        }
      } catch (err) {
        if (
          disposed ||
          reqEnvEpoch !== envSwitchEpoch ||
          !agentsMdPreviewModal ||
          agentsMdPreviewModal.scopeKey !== scopeKey
        ) {
          return
        }
        agentsMdPreviewModal = {
          ...agentsMdPreviewModal,
          loading: false,
          error: toPanelError(err).message
        }
      }
      notifyRender()
    },

    /**
     * @param {boolean} [checked]
     */
    toggleAgentsMdDirtyAck(checked) {
      if (!agentsMdPreviewModal) return
      agentsMdPreviewModal = {
        ...agentsMdPreviewModal,
        acknowledgeDirty:
          typeof checked === 'boolean' ? checked : !agentsMdPreviewModal.acknowledgeDirty
      }
      notifyRender()
    },

    closeAgentsMdWritePreview() {
      if (!agentsMdPreviewModal) return
      agentsMdPreviewModal = null
      notifyRender()
    },

    async confirmAgentsMdWrite() {
      if (!agentsMdPreviewModal || agentsMdPreviewModal.applying) {
        return
      }
      const m = agentsMdPreviewModal
      const pv = m.preview
      if (!pv || !pv.canDirectWrite) {
        return
      }
      if (pv.dirtyStatus?.agentsMdDirty && !m.acknowledgeDirty) {
        agentsMdPreviewModal = {
          ...m,
          error: '请先勾选上方未提交改动确认框后再执行写入。'
        }
        notifyRender()
        return
      }

      agentsMdPreviewModal = {
        ...m,
        applying: true,
        error: null
      }
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.applyAgentsMdWrite', {
          repoId: m.repoId,
          rules: m.rules,
          expectedBaseSha256: pv.baseSha256 ?? null,
          acknowledgeDirty: m.acknowledgeDirty
        })
        if (disposed) return
        agentsMdPreviewModal = null
        agentsMdFeedbackByScope[m.scopeKey] = {
          ok: true,
          msg: `✅ 已成功写入 ${res.targetAgentsMdPath}（新增 ${res.addedCount} 条，跳过重复 ${res.skippedDuplicateCount} 条 · 当前 ${res.afterLineCount}/120 行，## 4. 共 ${res.afterGuardrailCount}/15 条护栏）。`
        }
      } catch (err) {
        if (disposed) return
        if (agentsMdPreviewModal) {
          agentsMdPreviewModal = {
            ...agentsMdPreviewModal,
            applying: false,
            error: toPanelError(err).message
          }
        }
      }
      notifyRender()
    },

    /**
     * @param {string} cardKey
     * @param {string} metricKey
     */
    toggleMetricExplainer(cardKey, metricKey) {
      if (!cardKey || !metricKey || !METRIC_EXPLAINERS[metricKey]) {
        return
      }
      const isClosingCurrent = openExplainerByCardKey[cardKey] === metricKey
      for (const k of Object.keys(openExplainerByCardKey)) {
        delete openExplainerByCardKey[k]
      }
      if (!isClosingCurrent) {
        if (healthyMetricKeysByCardKey[cardKey]?.has(metricKey)) {
          healthyMetricsOpenByCardKey[cardKey] = true
        }
        openExplainerByCardKey[cardKey] = metricKey
      }
      notifyRender()
    },

    closeMetricExplainer() {
      for (const k of Object.keys(openExplainerByCardKey)) {
        delete openExplainerByCardKey[k]
      }
      notifyRender()
    },

    /**
     * @param {string} cardKey
     */
    toggleHealthyMetrics(cardKey) {
      if (!cardKey) return
      const nextOpen = !healthyMetricsOpenByCardKey[cardKey]
      healthyMetricsOpenByCardKey[cardKey] = nextOpen
      if (!nextOpen) {
        const activeMetric = openExplainerByCardKey[cardKey]
        if (activeMetric && healthyMetricKeysByCardKey[cardKey]?.has(activeMetric)) {
          delete openExplainerByCardKey[cardKey]
        }
      }
      notifyRender()
    },

    /**
     * @param {string} cardKey
     */
    toggleBotBreakdown(cardKey) {
      if (!cardKey) return
      botBreakdownOpenByCardKey[cardKey] = !botBreakdownOpenByCardKey[cardKey]
      notifyRender()
    },

    /**
     * @param {string} cardKey
     */
    togglePromptPreview(cardKey) {
      if (!cardKey) return
      promptPreviewOpenByCardKey[cardKey] = !promptPreviewOpenByCardKey[cardKey]
      notifyRender()
    },

    /**
     * @param {string} pipelineKey
     */
    async copyDiagnosticPrompt(pipelineKey) {
      if (!pipelineKey) return
      const detail = tokenDetailByPipelineKey[pipelineKey]
      const text = detail?.optimizationPrompt ?? ''

      try {
        await orcaApi.plugin.request('inbox.copyDiagnosticPrompt', {
          pipelineKey,
          ...(text ? { text } : {})
        })
        if (disposed) return
        if (text) {
          await tryBrowserClipboardWrite(text)
        }
        delete manualCopyPromptByPipelineKey[pipelineKey]
        copiedPromptByPipelineKey[pipelineKey] = true
        optFeedbackByPipelineKey[pipelineKey] = {
          ok: true,
          msg: '✓ 已写入系统剪贴板（含 5 项实测指标、Top 突刺脱敏入参摘要、缓存断层与调优指令），可直接粘贴至任意分析会话。'
        }
        notifyRender()
      } catch (err) {
        if (disposed) return
        const browserCopied = await tryBrowserClipboardWrite(text)
        if (disposed) return
        if (browserCopied) {
          delete manualCopyPromptByPipelineKey[pipelineKey]
          copiedPromptByPipelineKey[pipelineKey] = true
          optFeedbackByPipelineKey[pipelineKey] = {
            ok: true,
            msg: '✓ 已通过浏览器剪贴板复制优化 Prompt，可直接粘贴至任意分析会话。'
          }
        } else {
          delete copiedPromptByPipelineKey[pipelineKey]
          if (text) {
            manualCopyPromptByPipelineKey[pipelineKey] = text
          }
          optFeedbackByPipelineKey[pipelineKey] = {
            ok: false,
            msg: `⚠️ 复制失败（${toPanelError(err).message}），请在下方只读文本框全选手动复制。`
          }
        }
        notifyRender()
      }
    },

    /**
     * @param {string} pipelineKey
     */
    async launchOptimizationChat(pipelineKey) {
      if (!pipelineKey || launchingChatByPipelineKey[pipelineKey]) {
        return
      }
      launchingChatByPipelineKey[pipelineKey] = true
      notifyRender()
      try {
        const res = await orcaApi.plugin.request('inbox.launchOptimizationChat', { pipelineKey })
        if (disposed) return
        const wtHint = res?.worktreeSelector ? ` · 工作区 ${res.worktreeSelector}` : ''
        optFeedbackByPipelineKey[pipelineKey] = {
          ok: true,
          msg: `🚀 已通过 orca agent launch (${res?.agentId || 'default'}${wtHint}) 新开独立分析 Chat 并聚焦（零复用原会话、未绑定固定 Bot）。`
        }
      } catch (err) {
        if (disposed) return
        optFeedbackByPipelineKey[pipelineKey] = {
          ok: false,
          msg: `⚠️ 启动独立分析会话未成功（${toPanelError(err).message}）。原任务未受任何影响，请点击左侧「📋 复制优化 Prompt」手动粘贴分析。`
        }
      } finally {
        delete launchingChatByPipelineKey[pipelineKey]
        if (!disposed) {
          notifyRender()
        }
      }
    },

    /**
     * @param {{ pipelineKeys?: string[]; all?: boolean }} [input]
     */
    async markCompletedRead(input) {
      const markAll = input?.all === true
      const keys = Array.isArray(input?.pipelineKeys)
        ? input.pipelineKeys.filter((k) => typeof k === 'string' && k.trim().length > 0)
        : []
      if (!markAll && keys.length === 0) {
        return
      }
      if (snapshot && Array.isArray(snapshot.completedPipelines)) {
        const keySet = new Set(keys)
        const nextCompleted = snapshot.completedPipelines.map((pipe) => {
          if (markAll || keySet.has(pipe.pipelineKey)) {
            return { ...pipe, isUnreadCompleted: false }
          }
          return pipe
        })
        const nextUnreadCount = nextCompleted.reduce(
          (acc, pipe) => acc + (pipe.isUnreadCompleted === true ? 1 : 0),
          0
        )
        snapshot = {
          ...snapshot,
          completedPipelines: nextCompleted,
          unreadCompletedCount: nextUnreadCount
        }
        notifyRender()
      }
      try {
        const res = await orcaApi.plugin.request('inbox.markCompletedRead', {
          ...(markAll ? { all: true } : { pipelineKeys: keys })
        })
        if (res?.snapshot) {
          applySnapshot(res.snapshot)
        }
      } catch {
        // Optimistic state already updated; ignore if host/mock doesn't expose markCompletedRead
      }
    },

    async markVisibleCompletedRead() {
      const allCompleted = snapshot?.completedPipelines ?? []
      if (allCompleted.length === 0) {
        return
      }
      const searchTokens = tokenizeSearchQuery(searchQuery)
      const hasActiveFilter = selectedBotFilter !== null || searchTokens.length > 0
      const filtered = hasActiveFilter
        ? allCompleted.filter((p) =>
            matchesCardFilters(p, 'completed', selectedBotFilter, searchTokens)
          )
        : allCompleted
      const scoped = completedUnreadOnly
        ? filtered.filter((p) => p.isUnreadCompleted === true)
        : filtered
      const unreadKeys = scoped
        .filter((p) => p.isUnreadCompleted === true)
        .map((p) => p.pipelineKey)
      if (unreadKeys.length === 0) {
        return
      }
      const totalUnread = allCompleted.reduce(
        (acc, p) => acc + (p.isUnreadCompleted === true ? 1 : 0),
        0
      )
      if (!hasActiveFilter && !completedUnreadOnly && unreadKeys.length === totalUnread) {
        await this.markCompletedRead({ all: true })
        return
      }
      await this.markCompletedRead({ pipelineKeys: unreadKeys })
    },

    /**
     * @param {string} pipelineKey
     */
    toggleCompletedDetail(pipelineKey) {
      const cleanKey = typeof pipelineKey === 'string' ? pipelineKey.trim() : ''
      if (!cleanKey) {
        return
      }
      const nextExpanded = !expandedCompletedByKey[cleanKey]
      expandedCompletedByKey[cleanKey] = nextExpanded
      const targetPipe = (snapshot?.completedPipelines ?? []).find(
        (p) => p.pipelineKey === cleanKey
      )
      notifyRender()
      if (nextExpanded && targetPipe?.isUnreadCompleted === true) {
        void this.markCompletedRead({ pipelineKeys: [cleanKey] })
      }
    },

    /**
     * @param {string} botId
     * @param {string} chatId
     * @param {{ pipelineKey?: string | null; environment?: string | null } | string | null | undefined} [optionsOrEnvironment]
     */
    async openChat(botId, chatId, optionsOrEnvironment) {
      actionNotice = null
      let targetPipelineKey = ''
      let rawEnv = ''
      if (typeof optionsOrEnvironment === 'string') {
        const trimmed = optionsOrEnvironment.trim()
        if (trimmed) {
          const isCompletedPipe = Boolean(
            snapshot?.completedPipelines?.some((p) => p.pipelineKey === trimmed)
          )
          if (isCompletedPipe) {
            targetPipelineKey = trimmed
          } else {
            rawEnv = trimmed
          }
        }
      } else if (optionsOrEnvironment && typeof optionsOrEnvironment === 'object') {
        if (typeof optionsOrEnvironment.pipelineKey === 'string') {
          targetPipelineKey = optionsOrEnvironment.pipelineKey.trim()
        }
        if (typeof optionsOrEnvironment.environment === 'string') {
          rawEnv = optionsOrEnvironment.environment.trim()
        }
      }
      const cleanEnv = rawEnv && rawEnv.toLowerCase() !== 'local' ? rawEnv : ''
      try {
        const res = await orcaApi.plugin.request('inbox.openChat', {
          botId,
          chatId,
          ...(cleanEnv ? { environment: cleanEnv } : {})
        })
        if (res?.focused === false) {
          const msg =
            res.notice || '已在远端环境恢复该会话，Orca 暂不支持跨机聚焦本地窗口。'
          showViewportToast('success', msg)
        }
        if (
          targetPipelineKey &&
          snapshot?.completedPipelines?.some(
            (p) => p.pipelineKey === targetPipelineKey && p.isUnreadCompleted === true
          )
        ) {
          void this.markCompletedRead({ pipelineKeys: [targetPipelineKey] })
        }
      } catch (err) {
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
        notifyRender()
      }
    },

    /**
     * @param {{ podId?: string | null; agentName?: string | null; botId?: string | null; chatId?: string | null; environment?: string | null } | null | undefined} input
     */
    async openWorkerCoordinator(input) {
      const botId = typeof input?.botId === 'string' ? input.botId.trim() : ''
      const chatId = typeof input?.chatId === 'string' ? input.chatId.trim() : ''
      const cleanEnv =
        typeof input?.environment === 'string' &&
        input.environment.trim() &&
        input.environment.trim().toLowerCase() !== 'local'
          ? input.environment.trim()
          : ''
      const focusKey = resolvePodFocusKey(input)
      const agentTag =
        typeof input?.agentName === 'string' && input.agentName.trim()
          ? ` Worker · ${input.agentName.trim()}`
          : ' Worker'
      if (!botId || botId.toLowerCase() === 'worker' || !chatId) {
        const msg = `无法打开协调会话：该${agentTag} 暂无关联的归属 Bot 协调会话`
        workerFocusFeedbackByKey[focusKey] = { tone: 'warning', message: msg }
        actionNotice = { tone: 'warning', message: msg }
        showViewportToast('warning', msg)
        notifyRender()
        return
      }
      if (focusingWorkerKeys.has(focusKey)) {
        return
      }
      focusingWorkerKeys.add(focusKey)
      delete workerFocusFeedbackByKey[focusKey]
      actionNotice = null
      notifyRender()
      try {
        await orcaApi.plugin.request('inbox.openChat', {
          botId,
          chatId,
          ...(cleanEnv ? { environment: cleanEnv } : {})
        })
        const successMsg = `✓ 已打开${agentTag} 所属协调会话`
        workerFocusFeedbackByKey[focusKey] = { tone: 'success', message: successMsg }
        showViewportToast('success', successMsg)
      } catch (err) {
        const rawErrMsg = toPanelError(err).message
        const failMsg = `打开协调会话失败：${rawErrMsg}`
        workerFocusFeedbackByKey[focusKey] = { tone: 'warning', message: failMsg }
        actionNotice = { tone: 'warning', message: rawErrMsg }
        showViewportToast('warning', failMsg)
      } finally {
        focusingWorkerKeys.delete(focusKey)
        if (!disposed) {
          notifyRender()
        }
      }
    },

    /**
     * @param {FocusWorkerInput & { pipelineKey?: string | null }} input
     */
    async focusWorker(input) {
      const focusKey = resolvePodFocusKey(input)
      const targetPipelineKey =
        typeof input?.pipelineKey === 'string' ? input.pipelineKey.trim() : ''
      if (focusingWorkerKeys.has(focusKey)) {
        return
      }
      focusingWorkerKeys.add(focusKey)
      delete workerFocusFeedbackByKey[focusKey]
      actionNotice = null
      notifyRender()

      const hadTerminalHandle = Boolean(
        typeof input?.terminalHandle === 'string' && input.terminalHandle.trim()
      )
      /** @type {FocusWorkerInput} */
      const rpcPayload = {
        terminalHandle: input?.terminalHandle ?? null,
        worktreeId: input?.worktreeId ?? null,
        ...(input?.workspaceKind !== undefined ? { workspaceKind: input.workspaceKind } : {})
      }
      const agentTag =
        typeof input?.agentName === 'string' && input.agentName.trim()
          ? ` Worker · ${input.agentName.trim()}`
          : ' Worker'

      try {
        const res = await orcaApi.plugin.request('inbox.focusWorker', rpcPayload)
        const successMsg =
          res?.method === 'worktree'
            ? hadTerminalHandle
              ? `✓ 终端直达未就绪，已回退激活${agentTag} 所在 Worktree`
              : `✓ 已激活${agentTag} 所在 Worktree（无独立终端句柄）`
            : `✓ 已聚焦到${agentTag} 终端`
        workerFocusFeedbackByKey[focusKey] = { tone: 'success', message: successMsg }
        showViewportToast('success', successMsg)
        if (
          targetPipelineKey &&
          snapshot?.completedPipelines?.some(
            (p) => p.pipelineKey === targetPipelineKey && p.isUnreadCompleted === true
          )
        ) {
          void this.markCompletedRead({ pipelineKeys: [targetPipelineKey] })
        }
      } catch (err) {
        const rawErrMsg = toPanelError(err).message
        const failMsg = rawErrMsg.startsWith('聚焦失败') ? rawErrMsg : `聚焦失败：${rawErrMsg}`
        workerFocusFeedbackByKey[focusKey] = { tone: 'warning', message: failMsg }
        actionNotice = { tone: 'warning', message: rawErrMsg }
        showViewportToast('warning', failMsg)
      } finally {
        focusingWorkerKeys.delete(focusKey)
        if (!disposed) {
          notifyRender()
        }
      }
    },

    dismissToast() {
      if (viewportToastTimer !== null) {
        clearTimeout(viewportToastTimer)
        viewportToastTimer = null
      }
      if (!viewportToast) {
        return
      }
      viewportToast = null
      notifyRender()
    },

    /**
     * @param {string} rawUrl
     */
    async openExternal(rawUrl) {
      const safeUrl = sanitizeExternalUrl(rawUrl)
      if (!safeUrl) {
        actionNotice = {
          tone: 'warning',
          message: '已拦截不安全的外部链接协议，仅允许 http/https 链接。'
        }
        notifyRender()
        return
      }
      actionNotice = null
      try {
        if (!orcaApi.shell?.openExternal) {
          throw new Error('当前宿主环境不支持打开外部浏览器链接。')
        }
        const res = await orcaApi.shell.openExternal(safeUrl)
        if (!res.opened && res.reason === 'consent-unavailable') {
          actionNotice = {
            tone: 'warning',
            message: '当前窗口无法确认外链授权，请在桌面窗口激活后重试。'
          }
          notifyRender()
        }
      } catch (err) {
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
        notifyRender()
      }
    },

    /**
     * @param {string} nodeScopeKey
     */
    toggleWorkerPods(nodeScopeKey) {
      if (!nodeScopeKey) {
        return
      }
      expandedWorkersByNodeKey[nodeScopeKey] = !expandedWorkersByNodeKey[nodeScopeKey]
      notifyRender()
    },

    getState() {
      return {
        snapshot,
        loadError,
        isRefreshing,
        actionNotice,
        isIntervalMenuOpen,
        isThemeMenuOpen,
        colorTheme: getActiveColorTheme(),
        tokenHoverPopover: tokenHoverPopover ? { ...tokenHoverPopover } : null,
        isTokenHoverOpen: Boolean(tokenHoverPopover),
        tokenDetailView: tokenDetailView ? { ...tokenDetailView } : null,
        isTokenDetailOpen: Boolean(tokenDetailView),
        hasOpenMetricExplainer: Object.values(openExplainerByCardKey).some(Boolean),
        openExplainerByCardKey: { ...openExplainerByCardKey },
        healthyMetricsOpenByCardKey: { ...healthyMetricsOpenByCardKey },
        botBreakdownOpenByCardKey: { ...botBreakdownOpenByCardKey },
        expandedWorkersByNodeKey: { ...expandedWorkersByNodeKey },
        expandedCompletedByKey: { ...expandedCompletedByKey },
        completedUnreadOnly,
        isAgentsMdModalOpen: Boolean(agentsMdModal),
        agentsMdModalPipelineKey: agentsMdModal?.pipelineKey ?? null,
        agentsMdModalScopeKey: agentsMdModal?.scopeKey ?? null,
        hasAgentsMdPreviewModal: Boolean(agentsMdPreviewModal),
        collapsedZones: { ...collapsedZones },
        selectedBotFilter,
        searchQuery,
        isBotPillsExpanded,
        avatarsByBotId: { ...avatarsByBotId },
        draftsByUid: (() => {
          const prefix = `${activeEnvKey}:`
          /** @type {Record<string, string>} */
          const scoped = {}
          for (const [k, v] of Object.entries(draftsByUid)) {
            if (k.startsWith(prefix)) {
              scoped[k.slice(prefix.length)] = v
            }
          }
          return scoped
        })(),
        selectionsByUid: (() => {
          const prefix = `${activeEnvKey}:`
          /** @type {Record<string, Record<number, string[]>>} */
          const scoped = {}
          for (const [k, v] of Object.entries(selectionsByUid)) {
            if (k.startsWith(prefix)) {
              scoped[k.slice(prefix.length)] = v
            }
          }
          return scoped
        })(),
        selectedNodeByCardKey: { ...selectedNodeByCardKey }
      }
    },

    dispose() {
      disposed = true
      if (viewportToastTimer !== null) {
        clearTimeout(viewportToastTimer)
        viewportToastTimer = null
      }
      while (subscriptions.length > 0) {
        const sub = subscriptions.pop()
        try {
          sub?.dispose()
        } catch {
          // ignore
        }
      }
    }
  }
}
