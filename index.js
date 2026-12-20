/**
 * dsh-zh-language — 强制中文思考
 *
 * 在模型思考（reasoning-delta）过程中周期性检查：
 *   1. 是否在用英文思考（允许 AI / token / 英文专有名词 / 代码标识符等例外）；
 *   2. 是否在无限重复同一句话。
 * 命中后：中断本次流式响应 → 合成一个 error 类型的 finish → agent/request-error 返回
 * { kind: 'retry' } 让 agent-loop 重新发起同一 step（重新组装 system prompt）。
 * 动态 systemPrompt.context 会带上“强制提醒 + 自我约束”，让模型立即用中文重想，
 * 并把这次违规记在会话级的进程内记忆中（TTL 内后续步骤仍能看到，用于自我约束）。
 *
 * 纯 ESM、零外部依赖：本地 link 插件目录下没有 node_modules，
 * 因此不 import @deepseek-ai/*，全部通过宿主注入的 ctx 服务与事件工作。
 */

import fs from 'node:fs'
import path from 'node:path'

export const name = 'dsh-zh-language'

// --- 用户自定义白名单：校验 / 归一化 / 持久化 ----------------------------------------
// 条目类型：关键词/术语字符串（与 allowedTerms 同类型）。
// 归一化：trim + 转小写（与大小写不敏感匹配一致）。
// 持久化：<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/whitelist.json（单用户隔离）。
const WHITELIST_TERM_RE = /^[A-Za-z0-9_\-.]+$/

/** 归一化用户条目：trim + 转小写；非法输入返回 null。 */
export function normalizeUserTerm(input) {
  if (typeof input !== 'string') return null
  const term = input.trim().toLowerCase()
  if (term === '') return null
  if (term.length > 100) return null
  if (!WHITELIST_TERM_RE.test(term)) return null
  return term
}

/** 用户白名单文件路径；不可推导时返回 null。 */
export function whitelistFile(profileDir) {
  const base = profileDir ?? process.env?.DSH_PROFILE_DIR
  if (typeof base !== 'string' || base === '') return null
  return path.join(base, 'plugin-data', 'dsh-zh-language', 'whitelist.json')
}

/** 读取用户白名单；文件不存在或损坏时返回空数组（不抛异常）。 */
export function readUserWhitelist(profileDir) {
  const file = whitelistFile(profileDir)
  if (file === null || !fs.existsSync(file)) return []
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Array.isArray(data)) return []
    const out = []
    for (const item of data) {
      const term = normalizeUserTerm(item)
      if (term !== null && !out.includes(term)) out.push(term)
    }
    return out
  } catch { return [] }
}

/** 原子写入用户白名单；返回 { ok, error }。 */
export function writeUserWhitelist(terms, profileDir) {
  const file = whitelistFile(profileDir)
  if (file === null) return { ok: false, error: '无法确定插件数据目录（DSH_PROFILE_DIR 未设置）' }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, `${JSON.stringify(terms, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 对用户白名单执行增删。
 * @returns {{ ok:boolean, terms:string[], message:string }}
 */
export function mutateUserWhitelist(op, value, profileDir) {
  const terms = readUserWhitelist(profileDir)
  if (op === 'add') {
    const term = normalizeUserTerm(value)
    if (term === null) {
      return { ok: false, terms, message: `无效条目：请输入 1–100 个字符，仅允许字母、数字、下划线、连字符和点（原输入：${String(value ?? '').slice(0, 40)}）` }
    }
    if (terms.includes(term)) {
      return { ok: false, terms, message: `条目已存在：${term}` }
    }
    const next = [...terms, term]
    const written = writeUserWhitelist(next, profileDir)
    if (!written.ok) return { ok: false, terms, message: `写入失败（原输入已保留）：${written.error}` }
    return { ok: true, terms: next, message: `已添加白名单条目：${term}` }
  }
  if (op === 'remove') {
    const term = normalizeUserTerm(value)
    if (term === null) return { ok: false, terms, message: '无效条目：无法删除' }
    if (!terms.includes(term)) return { ok: false, terms, message: `条目不存在：${term}` }
    const next = terms.filter((t) => t !== term)
    const written = writeUserWhitelist(next, profileDir)
    if (!written.ok) return { ok: false, terms, message: `写入失败（未删除）：${written.error}` }
    return { ok: true, terms: next, message: `已删除白名单条目：${term}` }
  }
  return { ok: false, terms, message: '未知操作' }
}

// --- 用户配置持久化（设置面板“保存即生效” + 自动审理的持久选择） --------------------
// 位置：<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/config.json
// 只保存用户显式改过的键；读取时叠加在宿主传入的 rawConfig 之上，再经 resolveConfig 归一化。
export const USER_CONFIG_KEYS = Object.freeze([
  'enabled', 'enforceAllModels', 'forceChineseThinking', 'autoReview',
  'autoReviewForceOwnRatio', 'autoReviewMinCharFactor',
  'activeEnglishPolicy', 'activeEnglishMinChars', 'activeEnglishOwnRatio',
  'activeEnglishAskUser', 'activeEnglishCheckOutput', 'activeEnglishMaxRetries',
  'detectMath', 'mathMinSymbols',
  'loopDetection', 'loopMinRepeats', 'loopMaxStrips',
  'tokenSaver',
])
const USER_CONFIG_BOOL_KEYS = Object.freeze([
  'enabled', 'enforceAllModels', 'forceChineseThinking', 'autoReview',
  'activeEnglishAskUser', 'activeEnglishCheckOutput', 'detectMath', 'loopDetection',
  'tokenSaver',
])
const USER_CONFIG_NUMBER_KEYS = Object.freeze({
  autoReviewForceOwnRatio: { min: 0, max: 1, integer: false },
  autoReviewMinCharFactor: { min: 1, max: 20, integer: false },
  activeEnglishMinChars: { min: 1, max: 10000, integer: true },
  activeEnglishOwnRatio: { min: 0, max: 1, integer: false },
  activeEnglishMaxRetries: { min: 0, max: 20, integer: true },
  mathMinSymbols: { min: 1, max: 1000, integer: true },
  loopMinRepeats: { min: 2, max: 20, integer: true },
  loopMaxStrips: { min: 1, max: 20, integer: true },
})
export const ACTIVE_ENGLISH_POLICIES = Object.freeze(['ask', 'force', 'allow'])

/** 用户配置文件路径；不可推导时返回 null。 */
export function configFile(profileDir) {
  const base = profileDir ?? process.env?.DSH_PROFILE_DIR
  if (typeof base !== 'string' || base === '') return null
  return path.join(base, 'plugin-data', 'dsh-zh-language', 'config.json')
}

/** 校验设置面板 / 询问选项提交的配置补丁；返回 { ok, patch, errors }。 */
export function validateUserConfigPatch(input) {
  const errors = []
  const patch = {}
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, patch, errors: ['配置必须是 JSON 对象'] }
  }
  for (const key of Object.keys(input)) {
    const value = input[key]
    if (!USER_CONFIG_KEYS.includes(key)) { errors.push(`不支持的配置项：${key}`); continue }
    if (key === 'activeEnglishPolicy') {
      if (ACTIVE_ENGLISH_POLICIES.includes(value)) patch[key] = value
      else errors.push(`activeEnglishPolicy 只能是 ${ACTIVE_ENGLISH_POLICIES.join(' / ')}`)
      continue
    }
    if (USER_CONFIG_BOOL_KEYS.includes(key)) {
      if (typeof value === 'boolean') patch[key] = value
      else errors.push(`${key} 必须是布尔值（true / false）`)
      continue
    }
    const range = USER_CONFIG_NUMBER_KEYS[key]
    if (range !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${key} 必须是数字`); continue }
      if (value < range.min || value > range.max) { errors.push(`${key} 必须在 ${range.min} 到 ${range.max} 之间`); continue }
      patch[key] = range.integer ? Math.round(value) : value
      continue
    }
    errors.push(`不支持的配置项：${key}`)
  }
  return { ok: errors.length === 0, patch, errors }
}

/** 读取用户持久化的配置补丁；不存在或损坏时返回 {}（不抛异常）。 */
export function readUserConfig(profileDir) {
  const file = configFile(profileDir)
  if (file === null || !fs.existsSync(file)) return {}
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const checked = validateUserConfigPatch(data)
    return checked.ok ? checked.patch : {}
  } catch { return {} }
}

/** 合并并原子写入用户配置补丁；返回 { ok, patch?, error? }。 */
export function writeUserConfig(patch, profileDir) {
  const file = configFile(profileDir)
  if (file === null) return { ok: false, error: '无法确定插件数据目录（DSH_PROFILE_DIR 未设置）' }
  const checked = validateUserConfigPatch(patch)
  if (!checked.ok) return { ok: false, error: checked.errors.join('；') }
  try {
    const merged = { ...readUserConfig(profileDir), ...checked.patch }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, patch: merged }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 需要的宿主服务：systemPrompt（静态规则 section + 动态提醒 context）。 */
export const inject = ['systemPrompt', 'commands', 'connection']

/** 允许保留英文的默认白名单（匹配不区分大小写）。AI、token 是需求明确要求的例外。 */
export const DEFAULT_ALLOWED_TERMS = Object.freeze([
  'AI', 'token', 'tokens',
  'API', 'APIs', 'JSON', 'YAML', 'TOML', 'XML', 'HTML', 'CSS',
  'HTTP', 'HTTPS', 'URL', 'URI', 'SDK', 'CLI', 'GUI',
  'CPU', 'GPU', 'RAM', 'ROM', 'SSD', 'USB', 'TCP', 'UDP', 'DNS', 'SSH', 'TLS', 'SSL', 'SQL',
  'UTF-8', 'npm', 'pnpm', 'yarn', 'npx', 'Node.js', 'git', 'docker',
  'Linux', 'macOS', 'Windows', 'Android', 'iOS',
  'TypeScript', 'JavaScript', 'Python', 'Rust', 'Markdown',
  'React', 'Vue', 'Svelte', 'Next.js', 'Vite', 'Docker', 'Kubernetes',
  'DeepSeek', 'OpenAI', 'Anthropic', 'Claude', 'ChatGPT', 'Gemini', 'MiniMax',
  'DSH', 'UI', 'UX', 'ID', 'UUID', 'IP', 'LLM',
  // 常见开发/运行术语（属于专业英文术语，按需求不计入英文占比）。
  'reasoning', 'prompt', 'prompts', 'context', 'schema', 'config', 'configs',
  'plugin', 'plugins', 'stream', 'streaming', 'patch', 'diff', 'hook', 'hooks',
  'middleware', 'runtime', 'sandbox', 'workspace', 'session', 'sessions',
  'agent', 'agents', 'provider', 'providers', 'adapter', 'callbacks', 'callback',
  'async', 'await', 'regex', 'stdout', 'stderr', 'stdin', 'localhost',
  'frontend', 'backend', 'parser', 'cache', 'buffer',
  'tokenizer', 'inference', 'embedding', 'embeddings',
  'boolean', 'string', 'array', 'object', 'enum', 'interface', 'class', 'const',
  'module', 'modules', 'import', 'export', 'vite', 'webpack', 'eslint', 'prettier',
  'typescript', 'javascript', 'markdown', 'github', 'gitlab',
  'node', 'nodejs', 'npmjs', 'reasoning-delta',
  // ---- 医学 / 生命科学 ----
  'DNA', 'RNA', 'mRNA', 'tRNA', 'PCR', 'qPCR', 'CRISPR', 'ATP', 'ADP',
  'MRI', 'CT', 'ECG', 'EEG', 'EMG', 'PET', 'HIV', 'AIDS', 'ICU', 'ER',
  'NIH', 'CDC', 'WHO', 'FDA', 'PubMed', 'genome', 'protein', 'enzyme',
  'mutation', 'antibody', 'vaccine', 'therapy', 'diagnosis', 'symptom',
  // ---- 物理 / 化学 / 数学 / 统计 ----
  'pH', 'CO2', 'H2O', 'O2', 'NaCl', 'SiO2', 'Si', 'Fe', 'Au', 'Ag',
  'SI', 'kg', 'km', 'cm', 'mm', 'nm', 'ms', 'MHz', 'GHz', 'THz',
  'dB', 'Hz', 'kWh', 'kW', 'MW', 'GW', 'eV', 'MeV', 'GeV',
  'log', 'ln', 'exp', 'sin', 'cos', 'tan', 'lim', 'sqrt', 'abs',
  'PDF', 'CDF', 'PMF', 'MSE', 'RMSE', 'MAE', 'RMS', 'SNR', 'FFT',
  'PI', 'e', 'dx', 'dy', 'df', 'dx',
  // ---- 金融 / 经济 / 商业 ----
  'GDP', 'GNP', 'CPI', 'PPI', 'ROI', 'ROE', 'ROA', 'NPV', 'IRR', 'EBITDA',
  'ETF', 'IPO', 'PE', 'PB', 'PS', 'EPS', 'KPI', 'OKR', 'SWOT', 'PEST',
  'SaaS', 'PaaS', 'IaaS', 'B2B', 'B2C', 'C2C', 'O2O', 'VAT', 'GDPR',
  'CEO', 'CFO', 'CTO', 'COO', 'CMO', 'CIO', 'HR', 'PR', 'VP', 'GM',
  'IMF', 'WTO', 'OECD', 'SEC', 'FDIC',
  // ---- 学术 / 科研 / 标准 ----
  'PhD', 'MSc', 'BSc', 'MBA', 'GPA', 'IEEE', 'ACM', 'ISO', 'IEC', 'ANSI',
  'ISBN', 'ISSN', 'DOI', 'ORCID', 'SCI', 'SSCI', 'CSSCI', 'EI', 'arXiv',
  'NASA', 'ESA', 'CERN', 'NSF', 'NIH', 'NATO', 'UNESCO', 'OECD',
  // ---- 通信 / 网络 / 无线电 ----
  '5G', '4G', '3G', 'LTE', 'GSM', 'CDMA', 'WiFi', 'Wi-Fi', 'Bluetooth',
  'NFC', 'RFID', 'DHCP', 'NAT', 'VPN', 'VLAN', 'QoS', 'FTP', 'SMTP',
  'POP3', 'IMAP', 'PPPoE', 'MAC', 'IPV4', 'IPV6', 'ARP', 'ICMP',
  // ---- 游戏 / 娱乐 / 媒体 ----
  'RPG', 'ARPG', 'MMORPG', 'MOBA', 'FPS', 'DLC', 'PVP', 'PVE', 'NPC',
  'RPG', 'STEAM', 'EPIC', 'XBOX', 'PS5', 'NINTENDO', 'NFT', 'VR', 'AR',
  'MP3', 'MP4', 'AVI', 'MKV', 'PNG', 'JPG', 'JPEG', 'GIF', 'SVG', 'WEBP',
  'ZIP', 'TAR', 'GZ', 'PDF', 'CSV', 'XLSX', 'DOCX', 'PPTX',
  // ---- 法律 / 政府 / 安全 ----
  'FBI', 'CIA', 'NSA', 'EPA', 'FCC', 'FTC', 'HIPAA', 'PCI', 'SOC',
  'UN', 'EU', 'NATO', 'WTO', 'WHO', 'IMO', 'ICAO', 'INTERPOL',
  // ---- 汽车 / 机械 / 航空 / 地理 ----
  'SUV', 'EV', 'HEV', 'PHEV', 'ICE', 'ABS', 'ESP', 'ECU', 'CAN', 'OBD',
  'FAA', 'UAV', 'GPS', 'GIS', 'GNSS', 'RADAR', 'SONAR', 'LIDAR',
  // ---- 教育 / 考试 ----
  'SAT', 'GRE', 'GMAT', 'IELTS', 'TOEFL', 'CET', 'PISA', 'AP',
  // ---- 通用拉丁 / 学术缩写（不带点形式，点号形式由分句符处理） ----
  'etc', 'vs', 'eg', 'ie', 'cf', 'viz', 'ibid', 'aka', 'etc',
  // ---- 时间 / 时区 / 通用 ----
  'AM', 'PM', 'UTC', 'GMT', 'EST', 'PST', 'CET', 'BST',
  'FAQ', 'TODO', 'README', 'CHANGELOG', 'LICENSE', 'API', 'GUI',
])

const DEFAULTS = Object.freeze({
  enabled: true,
  /** 每累计多少个 reasoning 字符做一次检查。调高以减少重复命中。 */
  checkIntervalChars: 100,
  /** 思考内容总长达到多少字符后才开始检查。 */
  minReasoningChars: 30,
  /** 分析英文时取思考文本（去掉代码块后）最后多少个字符作为窗口。 */
  analysisWindowChars: 600,
  /** 窗口内英文字母占（英文字母 + 中文字）的比例达到该值视为英文思考。 */
  englishRatioThreshold: 0.6,
  /** 整体判定还要求存在这么长的“连续英文块”（字母数），避免中文句中散落的短技术词造成误判。 */
  minConsecutiveRunChars: 15,
  /** 句子级独立阈值：连续英文块占该句（连续块字母 + 汉字）的比例达到该值才判整句英文。 */
  sentenceRatioThreshold: 0.7,
  /** 窗口内至少要有这么多英文字母（过滤掉零星的英文词）。 */
  minEnglishChars: 30,
  /** 单个句段内出现整句英文时：英文至少这么多字母且占比达标。 */
  minEnglishSentenceChars: 40,
  /** 单个句段若含不少于该数量的汉字，视为有中文骨架，不按“整句英文”判违规。 */
  minSentenceCjkSkeleton: 6,
  /** 整个分析窗口若汉字数达到该值，视为“中文为主体”，单个英文从句不判违规。 */
  minCjkToSuppress: 8,
  /** 同一句话出现多少次视为重复。 */
  repeatThreshold: 4,
  /** 重复检测取思考文本最后多少个字符作为窗口。 */
  repeatWindowChars: 2000,
  /** 归一化后长度小于该值的句子不参与重复判定（避免把“好的。”算成重复）。 */
  minRepeatUnitChars: 6,
  /** 连续重复检测时允许的最大重复单元长度。 */
  maxRepeatUnitChars: 300,
  /** 是否启用循环思考的自动检测与删除（保留第一次出现，删除后续重复）。 */
  loopDetection: true,
  /** 循环单元的最少有效字符数，用于捕获“读取。执行。”这类短循环。 */
  loopCycleChars: 2,
  /** 判定为循环所需的最少重复次数，越小越早发现。 */
  loopMinRepeats: 2,
  /** 流式删除时在尾部保留多少字符暂不输出，避免误删尚未成型的单元。 */
  loopGuardChars: 800,
  /** 单个流最多自动删除几次循环；超过后中断并请求重试。 */
  loopMaxStrips: 3,
  /** 近似循环判定：相邻单元字符重合度达到该比例也视为循环并删除（1 表示只认完全相等）。 */
  loopSimilarity: 0.85,
  /** 近似循环判定要求的最小单元长度（太短的单元容易误判）。 */
  loopSimilarityMinChars: 12,
  /** 每个 step 最多因强制提醒而重试多少次；超过后让本次请求以错误结束。 */
  maxRetries: 2,
  /**
   * 干预方式：
   * - 'remind'（默认）：只在后续请求注入温和提醒，不中断当前生成，避免“检测→重试→又提及英文→又触发”的循环。
   * - 'restart'：检测到违规就合成 error finish 并请求重试（旧行为，容易频繁触发）。
   */
  interveneMode: 'restart',
  /** 两次强制干预（尤其 restart）之间的最小冷却秒数，0 表示不限制。 */
  cooldownMs: 0,
  /** “记住”的违规记录保留多久（毫秒）。 */
  memoryTtlMs: 600000,
  /** 每个会话最多保留多少条违规记录。 */
  memoryLimit: 5,
  /** 强制中断时使用的 LlmFailure.code。 */
  failureCode: 'ZH_REASONING_GUARD',
  /** 是否把非句首的、大写的、非常见英文词视为专有名词并允许保留。 */
  allowProperNouns: true,
  /** 英文白名单。显式配置时替换默认列表。 */
  allowedTerms: DEFAULT_ALLOWED_TERMS,
  /** 追加到（替换后或默认的）白名单里的额外词。 */
  extraAllowedTerms: [],
  /** 仅对这些模型生效；空数组 = 全部。匹配 options.model、options.provider 或 "provider/model"。 */
  onlyModels: [],
  /** 自动发现其它插件名称与工具/命令等英文标识符并加入白名单。 */
  autoAllowPluginNames: true,
  /** 从磁盘的 node_modules 目录枚举插件/包名（含未注册到宿主的）并加入白名单。 */
  autoAllowDiskPluginNames: true,
  /** 自动检测代码语言段落（关键字/语法符号密度等），代码不计入英文思考。 */
  detectCodeLanguage: true,
  /** 自动检测数学运算与数学符号（如 x^2、∑、√、≤、LaTeX 公式），数学部分不计入英文思考。 */
  detectMath: true,
  /** 判定为数学内容所需的最少数学符号/运算次数。 */
  mathMinSymbols: 1,
  /** 代码语言关键字集合命中数达到该值即判定为代码。 */
  codeKeywordHits: 1,
  /** 语法符号/代码标识符密度达到该值（每 100 字符）即判定为代码。 */
  codeSyntaxDensity: 3,
  /** 自动检测非中文自然语言（韩文/日文/俄文等）；中文不提醒，非中文提醒。英文仍由英文检测处理。 */
  detectOtherLanguages: true,
  /** 非中文语言至少出现多少个该语种的字符才算违规（过滤零星借用词）。 */
  minForeignChars: 2,
  /** 自动从当前请求的 model/provider 名称提取标识符加入白名单（每次请求自动生效）。 */
  autoAllowModelNames: true,
  /**
   * 是否启用“AI 主动使用英文”检测。
   * 与普通英文思考检测不同：本项会把英文来源拆成两类——
   *   a) AI 自主生成/选择的英文（警告，可要求切换中文或确认继续）；
   *   b) 软件界面、提示词模板、系统消息、工具返回、第三方内容带入的英文（不警告、不干预）。
   */
  detectActiveEnglish: true,
  /** 主动英文检测是否也覆盖 AI 的最终输出（text-delta），而不只覆盖思考过程（reasoning-delta）。 */
  activeEnglishCheckOutput: true,
  /** AI 自主产生的英文至少要达到多少个字母，才判定为“AI 主动使用英文”。 */
  activeEnglishMinChars: 30,
  /** AI 自主英文占（自主 + 引用）英文字母数的比例下限，低于该值视为“引用既有语料”。 */
  activeEnglishOwnRatio: 0.4,
  /** 命中主动英文时是否询问用户（切换为中文 / 确认继续 / 取消）。 */
  activeEnglishAskUser: true,
  /**
   * 无法询问用户时的降级策略：
   * - 'interrupt'（默认）：中断当前生成并请求重试（等价于 restart 模式）。
   *   其他模型（非 DeepSeek 系列）的英文思考常常不等用户选择就整段流出，且宿主可能
   *   没有可用的 ask 应答者；询问会立刻失败。默认强制重试才能保证“换模型也坚持中文思考”；
   * - 'remind'：只记录并在后续请求注入温和提醒，不中断当前生成；
   * - 'ignore'：完全忽略。
   */
  activeEnglishFallback: 'interrupt',
  /** 询问用户的等待上限（毫秒）；超时按“取消”处理（不做任何干预）。 */
  activeEnglishAskTimeoutMs: 120000,
  /** 用户选择“确认继续/取消”后，在该时长（毫秒）内不再重复询问、也不再干预英文思考。 */
  activeEnglishAllowDurationMs: 300000,
  /** 主动英文中断时使用的 LlmFailure.code（与普通英文思考失败区分开，避免互相干扰）。 */
  activeEnglishFailureCode: 'ZH_ACTIVE_ENGLISH',
  /** 用户主动取消时使用的 LlmFailure.code：该失败不重试，直接结束本轮。 */
  activeEnglishCancelCode: 'ZH_ACTIVE_ENGLISH_CANCEL',
  /**
   * 主动英文强制重试的上限（独立于 maxRetries）。
   * 其他模型对一次提醒常常不买账（第一次重试仍用英文思考），保留两次重试机会。
   */
  activeEnglishMaxRetries: 2,
  /**
   * 强制所有模型/提供方遵循本插件。
   * 为 true（默认）时忽略 onlyModels 的模型过滤，任何模型都会接受检查与约束。
   */
  enforceAllModels: true,
  /**
   * 是否强制要求 AI 模型使用中文思考。
   * 这是“自动审理机制”开始审理时自动确认的第一个问题：为 false 时一律放行（不强制、不询问）。
   */
  forceChineseThinking: true,
  /**
   * 自动审理机制：
   * 命中主动英文后，先由插件自动判定“是否应当强制使用中文思考”——
   * 证据明确（自主英文占比高、数量充足）→ 自动按“切换为中文”强制重试；
   * 证据不足、拿不准主意 → 才询问用户（切换为中文 / 确认继续 / 取消）。
   */
  autoReview: true,
  /** 自动审理判定“明确应当强制”的最低自主英文占比（低于它即视为拿不准）。 */
  autoReviewForceOwnRatio: 0.7,
  /** 自动审理判定“明确应当强制”的最低英文量倍数（ownChars ≥ activeEnglishMinChars × 该倍数）。 */
  autoReviewMinCharFactor: 2,
  /**
   * 自动审理对“AI 主动使用英文”的持久策略：
   * - 'ask'（默认）：每次按证据自动裁决，拿不准时询问用户（询问里可选择“以后总是自动强制 / 以后不再询问（默认放行）”）；
   * - 'force'：不再询问，检测到即自动强制中文重新思考；
   * - 'allow'：不再询问，也不再强制（仅记录到审理记录）。
   */
  activeEnglishPolicy: 'ask',
  /**
   * 省 token 机制：复用重复的判定结果（既有语料 n-gram、数学/代码识别、静态规则文案），
   * 不改变任何判定结论，只是避免同一窗口在同一轮检查里被反复扫描。
   */
  tokenSaver: true,
  /** 省 token：既有语料英文 n-gram 集合的请求级缓存条数（0 关闭）。 */
  tokenSaverCorpusEntries: 4,
  /** 省 token：数学 / 代码判定结果缓存条数（0 关闭）。 */
  tokenSaverDetectEntries: 256,
  /** 省 token：同一句段在多个窗口里重复出现时，英文分析结果按句段缓存。 */
  tokenSaverSegmentEntries: 512,
  /** 省 token：窗口级分析结果（英文 / 主动英文 / 重复 / 外语）按窗口内容与配置缓存条数（0 关闭）。 */
  tokenSaverAnalysisEntries: 64,
  /** 省 token：运行日志写盘合并窗口（毫秒）；0 表示每条立即写盘。 */
  logFlushMs: 1000,
})

// --- 英文停顿词（用于判定“非句首大写词是否像专有名词”） -------------------------
const STOPWORDS = new Set(`
a an the this that these those it its it's i i'm i've i'll i'd me my mine we us our ours you your yours he him his she her hers they them their theirs
is are was were be been being am do does did done doing have has had having will would shall should can could may might must
to of in on at for with without within into onto from by as about against between through during before after over under above below up down out off
and or nor but so if else then than not no yes also too very just only even still yet already always never sometimes often usually
really quite rather almost enough more most less least many much few little some any all both each every either neither other others another same different
first second third next last now here there when where why how what which who whom whose while because since though although unless until whether however therefore thus hence otherwise instead
actually basically simply clearly sure maybe perhaps probably possibly certainly definitely
think thinks thinking thought know knows knew known want wants wanted need needs needed make makes made making get gets got getting go goes went going gone come comes came coming
take takes took taken taking give gives gave given see sees saw seen look looks looked looking find finds found use uses used using try tries tried trying check checks checked checking
keep keeps kept put puts say says said tell tells told ask asks asked work works worked working seem seems seemed feel feels felt become becomes became leave leaves left
mean means meant call calls called calling show shows showed shown run runs ran running start starts started starting stop stops stopped wait waits waited waiting
ensure ensures ensured consider considers considered avoid avoids avoiding allow allows allowed allowing require requires required requiring include includes included including
continue continues continued continuing return returns returned returning handle handles handled handling support supports supported supporting provide provides provided providing
expect expects expected expecting okay ok well good better best bad worse worst right wrong correct incorrect true false important necessary possible impossible available unavailable
simple complex clear unclear exact specific general normal special main key primary secondary final current previous new old large small long short high low early late easy hard quick fast slow safe ready able unable likely unlikely
immediately directly exactly especially specifically generally typically finally eventually meanwhile overall perhaps obviously truly
please note let lets let's
`.split(/\s+/).filter(Boolean))

const SENTENCE_SPLIT_RE = /[\n\r。！？!?；;]+|\.\s+/u
const TOKEN_RE = /[A-Za-z][A-Za-z0-9_'’\-]*/g
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g

// --- 配置解析（不依赖 schemastery） ------------------------------------------------
function numberOr(value, fallback, min, max, integer = true) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  let n = value
  if (integer) n = Math.round(n)
  if (n < min) n = min
  if (n > max) n = max
  return n
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function stringList(value) {
  if (!Array.isArray(value)) return undefined
  const out = []
  for (const item of value) if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
  return out
}

function dedupe(list) {
  return [...new Set(list)]
}

/** 把宿主传入的原始 config 归一化成完整配置；非法/缺省字段回退默认值。 */
/** 检测结果缓存：纯函数的重复计算（同一窗口反复检查）不改变结论，直接复用。 */
function createResultCache(limit) {
  const entries = new Map()
  return {
    limit,
    get(key) { return entries.get(key) },
    set(key, value) {
      if (!(limit > 0)) return value
      if (entries.has(key)) entries.delete(key)
      entries.set(key, value)
      while (entries.size > limit) entries.delete(entries.keys().next().value)
      return value
    },
  }
}

export function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULTS }
  cfg.enabled = boolOr(input.enabled, DEFAULTS.enabled)
  cfg.checkIntervalChars = numberOr(input.checkIntervalChars, DEFAULTS.checkIntervalChars, 10, 5000)
  cfg.minReasoningChars = numberOr(input.minReasoningChars, DEFAULTS.minReasoningChars, 1, 10000)
  cfg.analysisWindowChars = numberOr(input.analysisWindowChars, DEFAULTS.analysisWindowChars, 100, 20000)
  cfg.englishRatioThreshold = numberOr(input.englishRatioThreshold, DEFAULTS.englishRatioThreshold, 0.05, 1, false)
  cfg.minConsecutiveRunChars = numberOr(input.minConsecutiveRunChars, DEFAULTS.minConsecutiveRunChars, 1, 1000)
  cfg.sentenceRatioThreshold = numberOr(input.sentenceRatioThreshold, DEFAULTS.sentenceRatioThreshold, 0.05, 1, false)
  cfg.minEnglishChars = numberOr(input.minEnglishChars, DEFAULTS.minEnglishChars, 1, 10000)
  cfg.minEnglishSentenceChars = numberOr(input.minEnglishSentenceChars, DEFAULTS.minEnglishSentenceChars, 1, 10000)
  cfg.minSentenceCjkSkeleton = numberOr(input.minSentenceCjkSkeleton, DEFAULTS.minSentenceCjkSkeleton, 0, 1000)
  cfg.minCjkToSuppress = numberOr(input.minCjkToSuppress, DEFAULTS.minCjkToSuppress, 0, 10000)
  cfg.repeatThreshold = numberOr(input.repeatThreshold, DEFAULTS.repeatThreshold, 2, 100)
  cfg.repeatWindowChars = numberOr(input.repeatWindowChars, DEFAULTS.repeatWindowChars, 100, 50000)
  cfg.minRepeatUnitChars = numberOr(input.minRepeatUnitChars, DEFAULTS.minRepeatUnitChars, 2, 500)
  cfg.maxRepeatUnitChars = numberOr(input.maxRepeatUnitChars, DEFAULTS.maxRepeatUnitChars, cfg.minRepeatUnitChars, 2000)
  cfg.loopDetection = boolOr(input.loopDetection, DEFAULTS.loopDetection)
  cfg.loopCycleChars = numberOr(input.loopCycleChars, DEFAULTS.loopCycleChars, 1, 500)
  cfg.loopMinRepeats = numberOr(input.loopMinRepeats, DEFAULTS.loopMinRepeats, 2, 20)
  cfg.loopGuardChars = numberOr(input.loopGuardChars, DEFAULTS.loopGuardChars, 50, 10000)
  cfg.loopMaxStrips = numberOr(input.loopMaxStrips, DEFAULTS.loopMaxStrips, 1, 20)
  cfg.loopSimilarity = numberOr(input.loopSimilarity, DEFAULTS.loopSimilarity, 0.5, 1, false)
  cfg.loopSimilarityMinChars = numberOr(input.loopSimilarityMinChars, DEFAULTS.loopSimilarityMinChars, 4, 500)
  cfg.maxRetries = numberOr(input.maxRetries, DEFAULTS.maxRetries, 0, 20)
  cfg.interveneMode = input.interveneMode === 'restart' || input.interveneMode === 'remind'
    ? input.interveneMode
    : DEFAULTS.interveneMode
  cfg.cooldownMs = numberOr(input.cooldownMs, DEFAULTS.cooldownMs, 0, 3600000)
  cfg.memoryTtlMs = numberOr(input.memoryTtlMs, DEFAULTS.memoryTtlMs, 0, 86400000)
  cfg.memoryLimit = numberOr(input.memoryLimit, DEFAULTS.memoryLimit, 1, 100)
  cfg.failureCode = typeof input.failureCode === 'string' && input.failureCode.trim() !== ''
    ? input.failureCode.trim()
    : DEFAULTS.failureCode
  cfg.allowProperNouns = boolOr(input.allowProperNouns, DEFAULTS.allowProperNouns)

  const replaced = stringList(input.allowedTerms)
  const extra = stringList(input.extraAllowedTerms) ?? []
  // 省 token：白名单字符串已去重时不再重复去重（同一数组在新 Set 里也是同样的条目）。
  cfg.allowedTerms = dedupe([...(replaced ?? DEFAULT_ALLOWED_TERMS), ...extra])
  cfg.onlyModels = stringList(input.onlyModels) ?? []
  cfg.autoAllowPluginNames = boolOr(input.autoAllowPluginNames, DEFAULTS.autoAllowPluginNames)
  cfg.autoAllowDiskPluginNames = boolOr(input.autoAllowDiskPluginNames, DEFAULTS.autoAllowDiskPluginNames)
  cfg.detectCodeLanguage = boolOr(input.detectCodeLanguage, DEFAULTS.detectCodeLanguage)
  cfg.detectMath = boolOr(input.detectMath, DEFAULTS.detectMath)
  cfg.mathMinSymbols = numberOr(input.mathMinSymbols, DEFAULTS.mathMinSymbols, 1, 1000)
  cfg.codeKeywordHits = numberOr(input.codeKeywordHits, DEFAULTS.codeKeywordHits, 1, 20)
  cfg.codeSyntaxDensity = numberOr(input.codeSyntaxDensity, DEFAULTS.codeSyntaxDensity, 0, 100, false)
  cfg.detectOtherLanguages = boolOr(input.detectOtherLanguages, DEFAULTS.detectOtherLanguages)
  cfg.minForeignChars = numberOr(input.minForeignChars, DEFAULTS.minForeignChars, 1, 1000)
  cfg.autoAllowModelNames = boolOr(input.autoAllowModelNames, DEFAULTS.autoAllowModelNames)
  cfg.detectActiveEnglish = boolOr(input.detectActiveEnglish, DEFAULTS.detectActiveEnglish)
  cfg.activeEnglishCheckOutput = boolOr(input.activeEnglishCheckOutput, DEFAULTS.activeEnglishCheckOutput)
  cfg.activeEnglishMinChars = numberOr(input.activeEnglishMinChars, DEFAULTS.activeEnglishMinChars, 1, 10000)
  cfg.activeEnglishOwnRatio = numberOr(input.activeEnglishOwnRatio, DEFAULTS.activeEnglishOwnRatio, 0, 1, false)
  cfg.activeEnglishAskUser = boolOr(input.activeEnglishAskUser, DEFAULTS.activeEnglishAskUser)
  cfg.activeEnglishFallback = input.activeEnglishFallback === 'interrupt' || input.activeEnglishFallback === 'ignore' || input.activeEnglishFallback === 'remind'
    ? input.activeEnglishFallback
    : DEFAULTS.activeEnglishFallback
  cfg.activeEnglishAskTimeoutMs = numberOr(input.activeEnglishAskTimeoutMs, DEFAULTS.activeEnglishAskTimeoutMs, 1000, 600000)
  cfg.activeEnglishAllowDurationMs = numberOr(input.activeEnglishAllowDurationMs, DEFAULTS.activeEnglishAllowDurationMs, 0, 86400000)
  cfg.activeEnglishFailureCode = typeof input.activeEnglishFailureCode === 'string' && input.activeEnglishFailureCode.trim() !== ''
    ? input.activeEnglishFailureCode.trim()
    : DEFAULTS.activeEnglishFailureCode
  cfg.activeEnglishCancelCode = typeof input.activeEnglishCancelCode === 'string' && input.activeEnglishCancelCode.trim() !== ''
    ? input.activeEnglishCancelCode.trim()
    : DEFAULTS.activeEnglishCancelCode
  cfg.activeEnglishMaxRetries = numberOr(input.activeEnglishMaxRetries, DEFAULTS.activeEnglishMaxRetries, 0, 20)
  cfg.enforceAllModels = boolOr(input.enforceAllModels, DEFAULTS.enforceAllModels)
  cfg.forceChineseThinking = boolOr(input.forceChineseThinking, DEFAULTS.forceChineseThinking)
  cfg.autoReview = boolOr(input.autoReview, DEFAULTS.autoReview)
  cfg.autoReviewForceOwnRatio = numberOr(input.autoReviewForceOwnRatio, DEFAULTS.autoReviewForceOwnRatio, 0, 1, false)
  cfg.autoReviewMinCharFactor = numberOr(input.autoReviewMinCharFactor, DEFAULTS.autoReviewMinCharFactor, 1, 20, false)
  cfg.activeEnglishPolicy = ACTIVE_ENGLISH_POLICIES.includes(input.activeEnglishPolicy)
    ? input.activeEnglishPolicy
    : DEFAULTS.activeEnglishPolicy
  cfg.tokenSaver = boolOr(input.tokenSaver, DEFAULTS.tokenSaver)
  cfg.tokenSaverCorpusEntries = numberOr(input.tokenSaverCorpusEntries, DEFAULTS.tokenSaverCorpusEntries, 0, 64)
  cfg.tokenSaverDetectEntries = numberOr(input.tokenSaverDetectEntries, DEFAULTS.tokenSaverDetectEntries, 0, 4096)
  cfg.tokenSaverSegmentEntries = numberOr(input.tokenSaverSegmentEntries, DEFAULTS.tokenSaverSegmentEntries, 0, 8192)
  cfg.tokenSaverAnalysisEntries = numberOr(input.tokenSaverAnalysisEntries, DEFAULTS.tokenSaverAnalysisEntries, 0, 4096)
  cfg.logFlushMs = numberOr(input.logFlushMs, DEFAULTS.logFlushMs, 0, 60000)
  return cfg
}

// --- 白名单匹配（O(1) Set 查找，替代整串正则替换） ----------------------------------
const allowedSetCache = new Map()

function allowedSetFor(cfg) {
  const key = cfg.allowedTerms.join('\u0001')
  let cached = allowedSetCache.get(key)
  if (cached !== undefined) return cached
  cached = new Set()
  for (const term of cfg.allowedTerms) {
    if (typeof term === 'string' && term.trim() !== '') cached.add(term.trim().toLowerCase())
  }
  if (allowedSetCache.size > 32) allowedSetCache.clear()
  allowedSetCache.set(key, cached)
  return cached
}

// --- 自动发现其它插件的英文标识符 ---------------------------------------------------
// 从宿主公开的 ctx.tools / ctx.commands / loader 读取工具名、参数名、命令名与插件名称。
// 这些是“无法/不应翻译成中文”的技术标识符，自动加入白名单以免被误判为英文思考。
const IDENTIFIER_RE = /[A-Za-z][A-Za-z0-9_-]*/g

/**
 * 从磁盘 node_modules 目录枚举包名（含未注册到宿主的插件）。
 * 只读取目录名，不读取文件内容；任一 IO 异常安全降级为空集合。
 * @param {string} nodeModulesDir node_modules 绝对路径；省略时从 DSH_PROFILE_DIR 推导。
 * @returns {Set<string>} 小写术语集合（包名 + 复合名拆分）。
 */
export function discoverDiskPluginNames(nodeModulesDir) {
  const terms = new Set()
  let dir = nodeModulesDir
  if (typeof dir !== 'string' || dir === '') {
    try {
      const profile = process.env?.DSH_PROFILE_DIR
      if (typeof profile === 'string' && profile !== '') dir = path.join(profile, 'node_modules')
    } catch { /* 无 process/path 环境时跳过 */ }
  }
  if (typeof dir !== 'string' || dir === '') return terms
  try {
    if (!fs.existsSync(dir)) return terms
    const addName = (name) => {
      if (typeof name !== 'string' || name === '' || name.startsWith('.')) return
      for (const tok of tokensOf(name, false)) terms.add(tok)
      // 包名里的 scope 段单独拆出（@local/dsh-x -> local、dsh、x）
      for (const seg of name.split(/[/@-]+/)) {
        if (seg.length >= 2) terms.add(seg.toLowerCase())
      }
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // 符号链接指向的本地插件（link: 安装）也要纳入
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.name.startsWith('@')) {
        try {
          for (const scoped of fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true })) {
            if (scoped.isDirectory() || scoped.isSymbolicLink()) addName(`${entry.name}/${scoped.name}`)
          }
        } catch { /* 单个 scope 目录读取失败不影响其它 */ }
      } else {
        addName(entry.name)
      }
    }
  } catch { /* 目录不可读时降级为空集合 */ }
  return terms
}

/** 抽取文本里的英文 token；identifierOnly=true 时只保留标识符形态（含 _/- 、camelCase、缩写）。 */
function tokensOf(text, identifierOnly) {
  const out = []
  if (typeof text !== 'string' || text.length === 0) return out
  IDENTIFIER_RE.lastIndex = 0
  let m
  while ((m = IDENTIFIER_RE.exec(text)) !== null) {
    const tok = m[0]
    if (tok.length < 2) continue
    const hasShape = /[_-]/.test(tok)
      || /[a-z][A-Z]/.test(tok)
      || (tok === tok.toUpperCase() && tok.length <= 12)
    if (identifierOnly && !hasShape) continue
    out.push(tok.toLowerCase())
    // 复合标识符拆分子词：read_file -> read / file（仅长度 >= 3 的子词）
    if (/[_-]/.test(tok)) {
      for (const part of tok.split(/[_-]+/)) {
        if (part.length >= 3) out.push(part.toLowerCase())
      }
    }
  }
  return out
}

/**
 * 从宿主自动发现“其他插件名称 + 插件内部英文标识符”，返回小写术语集合。
 * 纯函数、不修改任何状态，便于测试；任一宿主 API 异常都被吞掉（降级为空集合）。
 */
/**
 * 读取可选宿主服务。
 * Cordis 4 对未在 inject 中声明的服务做属性访问会直接抛错
 * （cannot get property "x" without inject），因此优先走 ctx.get(name)；
 * ctx.get 不可用（测试替身 / 旧宿主）时再回退到属性访问。
 */
function readOptionalService(ctx, name) {
  if (typeof ctx?.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined) return value
    } catch { /* 回退到属性访问 */ }
  }
  try { return ctx?.[name] } catch { return undefined }
}

export function discoverAllowTerms(ctx, nodeModulesDir, includeDisk = true) {
  const terms = new Set()
  if (!ctx || typeof ctx !== 'object') return terms
  const add = (t) => { for (const x of tokensOf(t, false)) terms.add(x) }
  const addId = (t) => { for (const x of tokensOf(t, true)) terms.add(x) }

  // 1) 工具：名称与参数名（标识符）全部加入；描述只取标识符形态，避免普通英文削弱检测
  try {
    // 可选服务统一用 ctx.get() 解析：直接访问未 inject 的服务属性会被 Cordis 抛错。
    const api = readOptionalService(ctx, 'tools')
    if (api && typeof api.getAll === 'function') {
      for (const tool of (api.getAll() ?? [])) {
        add(tool?.name)
        const params = tool?.parameters
        if (params && typeof params === 'object') {
          const props = params.properties ?? params
          for (const key of Object.keys(props)) add(key)
        }
        addId(tool?.description)
      }
    }
  } catch { /* 宿主未提供工具服务时跳过 */ }

  // 2) 命令名（commands.list 通常需要 agent；没有 agent 时跳过）
  try {
    const api = readOptionalService(ctx, 'commands')
    const agents = readOptionalService(ctx, 'agents')
    if (api && typeof api.list === 'function') {
      const list = typeof agents?.list === 'function' ? (agents.list() ?? []) : [undefined]
      for (const agent of list) {
        for (const cmd of (api.list(agent) ?? [])) add(cmd?.name)
      }
    }
  } catch { /* 宿主未提供命令服务时跳过 */ }

  // 3) 插件/包名称：可选探测 cordis loader 暴露的清单；取不到就跳过
  try {
    const candidates = [ctx, readOptionalService(ctx, 'loader'), readOptionalService(ctx, 'pluginManager')]
    for (const holder of candidates) {
      if (!holder || typeof holder !== 'object') continue
      for (const key of ['plugins', 'entries', 'bundles', 'packages', 'installed']) {
        const v = holder[key]
        if (typeof v === 'function') continue
        if (Array.isArray(v)) {
          for (const item of v) add(typeof item === 'string' ? item : (item?.name ?? item?.id))
        } else if (v && typeof v === 'object') {
          for (const k of Object.keys(v)) add(k)
        }
      }
    }
  } catch { /* 宿主未暴露插件清单时跳过 */ }

  // 4) 磁盘 node_modules 中的插件/包名（含未注册到宿主的插件）
  if (includeDisk) {
    try {
      for (const term of discoverDiskPluginNames(nodeModulesDir)) terms.add(term)
    } catch { /* 磁盘不可读时跳过 */ }
  }

  return terms
}

// 单遍扫描：同时匹配汉字、英文 token、句首分隔标记。
// 相比旧的“每个 token 都 slice(0, index) + match()”做法，这里不做前缀切片、不建大数组，
// 长文本由 O(n²) 降为 O(n)。
const SCAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[A-Za-z][A-Za-z0-9_'’\-]*|[:：|•>]/g

function isCjkChar(ch) {
  const code = ch.charCodeAt(0)
  return (code >= 0x3400 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0x9fff)
    || (code >= 0xf900 && code <= 0xfaff)
}

// --- 代码语言检测 --------------------------------------------------------------------
// 通过“关键字命中 + 语法符号/标识符密度”判断一段文本是否为代码，
// 代码段不计入英文思考（它们是技术标识符，不是用英文进行思考）。
// 强证据关键字：几乎只出现在代码里（自然语言英文不会写 const/function/def/SELECT 等）
const CODE_KEYWORDS = new Set(`const let var function return import export default class extends
switch case break continue try catch finally throw async await yield
def lambda pass self None True False elif global nonlocal
public private static final void int long double float bool char
package interface implements enum struct typedef namespace include
SELECT INSERT UPDATE DELETE CREATE DROP ALTER TABLE WHERE JOIN GROUP ORDER
echo foreach null undefined typeof instanceof
console document printf scanf`.split(/\s+/).filter(Boolean))
// 弱证据关键字：可能是自然英文，只有与代码结构同时出现才算数
const WEAK_CODE_KEYWORDS = new Set('if else for while do new from in of this super delete'.split(' '))

const CODE_SYNTAX_RE = /[=;{}()[\]<>+\-*/%!&|^~?:]|\.(?=[A-Za-z_])|=>|==|!=|&&|\|\||::/g
// token saver: keyword table and sentence splitter are compiled once at load time.
const CODE_KEYWORD_RE = new RegExp(`(?:^|[^A-Za-z])(?:${[...CODE_KEYWORDS].join('|')})(?:[^A-Za-z]|$)`, 'g')
const WEAK_CODE_KEYWORD_RE = new RegExp(`(?:^|[^A-Za-z])(?:${[...WEAK_CODE_KEYWORDS].join('|')})(?:[^A-Za-z]|$)`, 'g')
const SENTENCE_SPLIT_U_RE = new RegExp(SENTENCE_SPLIT_RE.source, 'gu')

/**
 * 判断一段文本是否是代码语言（不是自然语言英文）。
 * @returns {boolean}
 */
export function isCodeLanguage(segment, cfg) {
  if (!cfg?.detectCodeLanguage) return false
  const text = String(segment ?? '')
  if (text.length < 4) return false
  // token saver: count each keyword hit in a single pass, same result as per-word tests.
  const countWordHits = (re) => {
    re.lastIndex = 0
    let hits = 0
    while (re.exec(text) !== null) hits += 1
    return hits
  }
  const keywordHits = countWordHits(CODE_KEYWORD_RE)
  const weakHits = countWordHits(WEAK_CODE_KEYWORD_RE)
  CODE_SYNTAX_RE.lastIndex = 0
  let symbols = 0
  let m
  while ((m = CODE_SYNTAX_RE.exec(text)) !== null) symbols += 1
  const density = (symbols / text.length) * 100
  // 赋值（x = y）、函数调用后跟语句结束、分号结尾：代码结构证据
  const assignment = /(?:^|\s)[A-Za-z_$][\w$]*\s*=\s*[^=]/.test(text)
  const callWithStructure = /\b[A-Za-z_$][\w$]*\([^)]*\)/.test(text) && /[;{}]/.test(text)
  const codeStructure = assignment || callWithStructure || /;\s*$/.test(text) || text.includes('=>') || text.includes('::')
  // 多证据判定，避免把自然英文误判为代码：
  if (keywordHits >= (cfg.codeKeywordHits ?? 2)) return true
  if (density >= (cfg.codeSyntaxDensity ?? 3)) return true
  if (keywordHits >= 1 && (codeStructure || weakHits >= 2)) return true
  if (codeStructure && density >= 1.5) return true
  return false
}

// --- 数学运算与数学符号检测 ----------------------------------------------------------
// 与代码语言检测对称：数学公式/符号是技术表达，不应被当成“用英文思考”。
// detectMath 返回识别出的符号/运算统计，并给出把数学片段替换成空格的 masked 文本；
// 英文检测继续扫描 masked 文本——只剔除数学部分，句子里其余英文仍照常统计。
const MATH_FUNCTION_WORDS = 'sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|asin|acos|atan|sinh|cosh|tanh|log|ln|lg|exp|sqrt|cbrt|floor|ceil|round|abs|sign|min|max|lim|det|gcd|lcm|mod|arg|deg|rank|trace|grad|div|curl|sup|inf'
const MATH_GREEK_WORDS = 'alpha|beta|gamma|delta|epsilon|zeta|eta|theta|iota|kappa|lambda|mu|nu|xi|omicron|rho|sigma|tau|upsilon|phi|chi|psi|omega|pi'
const MATH_UNICODE_SYMBOL_RE = /[\u2212\u00d7\u00f7\u00b1\u2213\u2211\u220f\u222e\u222b\u222c\u222d\u2202\u2207\u221a\u221b\u221c\u221e\u2248\u2260\u2264\u2265\u2261\u2262\u223c\u221d\u2208\u2209\u220b\u2282\u2283\u2286\u2287\u222a\u2229\u2200\u2203\u2204\u2205\u00b0\u2032\u2033\u2220\u22a5\u2225\u25b3\u2234\u2235\u2218\u2295\u2297]/g
const MATH_FUNCTION_CALL_RE = new RegExp(`\\b(?:${MATH_FUNCTION_WORDS})\\s*\\([^()\\n]{0,80}\\)`, 'g')
const MATH_FUNCTION_ARG_RE = new RegExp(`\\b(?:${MATH_FUNCTION_WORDS})\\s+(?=[A-Za-z]\\b|\\d)`, 'g')
const MATH_FUNCTION_NAME_RE = new RegExp(`\\b(?:${MATH_FUNCTION_WORDS})\\b`, 'g')
const MATH_GREEK_NAME_RE = new RegExp(`\\b(?:${MATH_GREEK_WORDS})\\b`, 'g')
// 只匹配独立的单字母变量（x_1、x^2、a_{ij}）：前面不能是标识符字符，避免把 file_path 这类 snake_case 名称掩掉。
const MATH_SUBSUP_RE = /(?<![A-Za-z0-9_])[A-Za-z]\s*[_^]\s*(?:\{[^{}\n]{1,20}\}|[A-Za-z0-9])/g
const MATH_IMPLICIT_MUL_RE = /\b\d+(?:\.\d+)?\s*[A-Za-z](?![A-Za-z0-9_])/g
const MATH_PERCENT_RE = /\b\d+(?:\.\d+)?\s*%/g
const MATH_ASSIGN_RE = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]{0,24}\s*=\s*(?:[-+±]?\d+(?:\.\d+)?|[A-Za-z](?![A-Za-z0-9_])|\()/g
const MATH_ATOM_SRC = `(?:\\d+(?:\\.\\d+)?|[A-Za-z](?:_\\{?[A-Za-z0-9]+\\}?)?(?![A-Za-z0-9_])|(?:${MATH_FUNCTION_WORDS})\\s*\\([^()\\n]{0,80}\\)|\\([^()\\n]{1,80}\\))`
const MATH_CHAIN_RE = new RegExp(`${MATH_ATOM_SRC}(?:\\s*(?:\\*\\*|[+\\-*/^=<>×÷≤≥≈≠])\\s*${MATH_ATOM_SRC})+`, 'g')
const MATH_OPERATOR_CHAR_RE = /[+\-*/^=<>×÷≤≥≈≠±]/g
const MATH_LATEX_BLOCK_RES = [
  /\$\$[\s\S]*?\$\$/g,
  /\$[^$\n]+\$/g,
  /\\\([\s\S]*?\\\)/g,
  /\\\[[\s\S]*?\\\]/g,
]
const MATH_LATEX_COMMAND_RE = /\\[A-Za-z]+/g

/**
 * 检测文本中的数学运算与数学符号。
 * @returns {{detected:boolean, symbolCount:number, operationCount:number, symbols:string[], operations:string[], sample:string, masked:string}}
 */
export function detectMath(text, cfg) {
  const input = String(text ?? '')
  const enabled = cfg?.detectMath !== false
  const minSymbols = Math.max(1, Math.round(Number(cfg?.mathMinSymbols) || 1))
  const symbols = new Set()
  const operations = []
  let symbolCount = 0
  if (!enabled || input === '') {
    return { detected: false, symbolCount: 0, operationCount: 0, symbols: [], operations: [], sample: '', masked: input }
  }
  const chars = input.split('')
  const isMasked = (start, end) => {
    for (let i = start; i < end; i++) if (chars[i] !== ' ') return false
    return true
  }
  const mask = (start, end) => {
    for (let i = start; i < end && i < chars.length; i++) chars[i] = ' '
  }
  const addSymbol = (sym) => {
    if (typeof sym !== 'string' || sym === '') return
    symbols.add(sym)
    symbolCount += 1
  }
  const addOps = (sample) => {
    const clean = String(sample ?? '').trim().replace(/\s+/g, ' ').slice(0, 60)
    if (clean !== '' && operations.length < 6) operations.push(clean)
  }
  const countOperators = (str) => {
    MATH_OPERATOR_CHAR_RE.lastIndex = 0
    const m = String(str).match(MATH_OPERATOR_CHAR_RE)
    if (m) for (const op of m) addSymbol(op)
  }
  const scan = (re, handler, allowMasked = false) => {
    re.lastIndex = 0
    let m
    while ((m = re.exec(input)) !== null) {
      if (m[0].length === 0) { re.lastIndex += 1; continue }
      const start = m.index
      const end = m.index + m[0].length
      if (!allowMasked && isMasked(start, end)) continue
      handler(m, start, end)
    }
  }

  // 1) LaTeX 公式块与命令
  for (const re of MATH_LATEX_BLOCK_RES) {
    scan(re, (m, start, end) => {
      countOperators(m[0])
      const commands = m[0].match(MATH_LATEX_COMMAND_RE)
      if (commands) for (const command of commands) addSymbol(command)
      addSymbol('$')
      addOps(m[0])
      mask(start, end)
    })
  }
  scan(MATH_LATEX_COMMAND_RE, (m, start, end) => {
    addSymbol(m[0]); addOps(m[0]); mask(start, end)
  })

  // 2) Unicode 数学符号（∑ ∫ √ ≤ ≥ ≈ ≠ π …）
  scan(MATH_UNICODE_SYMBOL_RE, (m, start, end) => {
    addSymbol(m[0]); mask(start, end)
  })

  // 3) 百分数
  scan(MATH_PERCENT_RE, (m, start, end) => {
    addSymbol('%'); addOps(m[0]); mask(start, end)
  })

  // 4) 数学函数：sin(x)、sqrt 2
  scan(MATH_FUNCTION_CALL_RE, (m, start, end) => {
    const name = (m[0].match(/^[A-Za-z]+/) ?? [''])[0]
    addSymbol(name); countOperators(m[0]); addOps(m[0]); mask(start, end)
  })
  scan(MATH_FUNCTION_ARG_RE, (m, start, end) => {
    addSymbol(m[0].trim()); countOperators(m[0]); addOps(m[0]); mask(start, end)
  })

  // 5) 上下标与隐式乘法：x_1、x^2、a_{ij}、2x
  scan(MATH_SUBSUP_RE, (m, start, end) => {
    addSymbol(m[0].includes('^') ? '^' : '_'); addOps(m[0]); mask(start, end)
  })
  scan(MATH_IMPLICIT_MUL_RE, (m, start, end) => {
    addOps(m[0]); mask(start, end)
  })

  // 6) 赋值（含多字母变量名）：velocity = 12、x = —2
  scan(MATH_ASSIGN_RE, (m, start, end) => {
    countOperators(m[0]); addOps(m[0]); mask(start, end)
  })

  // 7) 运算链：数字/变量/函数调用/括号 与运算符交替出现
  scan(MATH_CHAIN_RE, (m, start, end) => {
    countOperators(m[0]); addOps(m[0]); mask(start, end)
  })

  const evidence = Math.max(symbolCount, operations.length)
  const detected = evidence >= minSymbols
  if (detected) {
    // 数学上下文中的函数名与希腊字母名是符号名而非英文单词：仅在已判定为数学时剔除。
    for (const re of [MATH_FUNCTION_NAME_RE, MATH_GREEK_NAME_RE]) {
      scan(re, (m, start, end) => { mask(start, end) })
    }
  }
  const masked = detected ? chars.join('') : input
  return {
    detected,
    symbolCount,
    operationCount: operations.length,
    symbols: [...symbols].slice(0, 24),
    operations,
    sample: operations[0] ?? '',
    masked,
  }
}

/** O(n) 预处理：去掉行内代码与 URL，避免把代码标识符/链接计为英文。 */
function stripInline(text) {
  return String(text ?? '')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.\S+/gi, ' ')
}

/**
 * 判别“引用既有语料”用的 n-gram 参数。
 * 只有与既有语料中连续 >= CORPUS_NGRAM_MIN 个英文词完全一致的片段，
 * 才被视为“环境带入的引用”；单个常见词不算（系统提示词里几乎每个常见词都出现过）。
 */
const CORPUS_NGRAM_MIN = 4
const CORPUS_NGRAM_MAX = 8
const CORPUS_NGRAM_LIMIT = 200000
/**
 * “主动英文”判定的整段构成门槛：自主英文 /（自主英文 + 汉字）≥ 此值才把整段判为主动英文。
 * 旧值 0.2 仍会放过“中文句子 + 大量英文文件名/包名/脚本名”的思考（实测 5 条中文为主的
 * 推理 ownShare 在 0.26–0.40 之间被误判为主动英文）。提高到 0.45–0.5 后这类样本全部不再命中，
 * 而 821 条旧会话 reasoning 里英文为主的样本仍命中 389/389（其中 9 条靠 pureEnglishSegment 兜底）；
 * 整段中文为主但含纯英文句子的情况继续由 pureEnglishSegment 兜底。
 */
const ACTIVE_ENGLISH_MIN_OWN_SHARE = 0.5
/**
 * 自主英文功能词（虚词）的最少个数：真正用英文思考时几乎必然出现 the/of/to/is/and 这类虚词；
 * “中文句子 + 英文标识符列表”里即使累计字母数很多，也几乎没有虚词。
 * 2026-12-19 用会话日志校准：新会话 5 条中文误判的虚词数为 0–2 且占比极低，
 * 旧语料里英文为主的样本加“≥2 个虚词”门槛后 389 → 385，中文为主的不受影响。
 * 仅统计未被来源语料判为引用的虚词（quoted 的虚词不算 AI 自主产生）。
 */
const ACTIVE_ENGLISH_MIN_OWN_STOPWORDS = 2
/** 英文词序列的断开标记：汉字、句读、冒号类符号、换行。 */
const RUN_BREAK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01\uff1f\uff1b\uff0c\u3002\uff1a|\n\r]/

/**
 * 抽取文本里的连续英文词序列（按出现顺序）。
 * 断开位置与检测侧保持一致：汉字、:：|•> 以及句末标点与换行。
 * @returns {string[][]} 每项是一个小写英文词序列。
 */
export function englishTokenRuns(text) {
  const runs = []
  let current = []
  let lastEnd = -1
  TOKEN_RE.lastIndex = 0
  let m
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const token = m[0]
    const bare = token.toLowerCase().replace(/['’]s$/, '')
    if (bare === '') continue
    if (lastEnd >= 0) {
      const gap = text.slice(lastEnd, m.index)
      if (RUN_BREAK_RE.test(gap)) {
        if (current.length > 0) runs.push(current)
        current = []
      }
    }
    current.push(bare)
    lastEnd = m.index + token.length
  }
  if (current.length > 0) runs.push(current)
  return runs
}

/**
 * 归类一个英文 token：哪些特征让它“不计入 AI 自主英文”。
 * @returns {object} 归类结果。
 */
function classifyEnglishToken(token, allowedSet, atSentenceStart, cfg) {
  const letters = token.replace(/[^A-Za-z]/g, '')
  const lower = token.toLowerCase()
  const bare = lower.replace(/['’]s$/, '')
  const isAllowed = allowedSet.has(lower) || allowedSet.has(bare)
  const isStopword = STOPWORDS.has(bare)
  const isAcronym = letters.length >= 2 && letters.length <= 10 && letters === letters.toUpperCase()
  const isCamel = /[a-z][A-Z]/.test(token)
  const hasCodeShape = /[0-9_]/.test(token) || token.includes('-')
  const startsUpper = /^[A-Z]/.test(token)
  const looksProper = cfg.allowProperNouns && startsUpper && !atSentenceStart && !isStopword
  // 参与“来源比对”的词：自然英文词（排除白名单术语/缩写/camelCase/代码标识符）。
  const phraseEligible = !isAllowed && !isAcronym && !isCamel && !hasCodeShape
  // 计入“AI 自主英文”的词：自然英文词，且不是虚词、不是专有名词。
  const counted = phraseEligible && !isStopword && !looksProper
  return {
    token,
    bare,
    letters,
    isAllowed,
    isStopword,
    isAcronym,
    isCamel,
    hasCodeShape,
    looksProper,
    phraseEligible,
    counted,
    quoted: false,
  }
}

/**
 * 单遍扫描一个句子，返回 { enChars, cjk, enWords, maxRun, tokens, quotedTokens, quotedChars }。
 * maxRun = 最长的“连续非豁免英文字母块”（遇汉字或豁免词即断开）。
 *
 * corpusPhrases 用于“英文来源”判别：它是既有语料（系统提示词 / 用户消息 / 工具返回等）
 * 里的英文 n-gram 集合。与语料中连续 >= CORPUS_NGRAM_MIN 个词完全一致的部分，
 * 视为“引用既有英文”，不计入 enChars，也不打断连续块；
 * 其余自然英文词才算 AI 自主产生。
 */
/**
 * 句段扫描缓存（省 token）：滑动窗口每前进一个检查间隔，窗口里绝大多数句段与上一次完全相同，
 * 英文 token 分类却要对每个句段重做一遍。scanSegment 是纯函数，因此按「句段文本 + 白名单版本」
 * 缓存结果即可；白名单内容不同则版本不同，不会串用。
 */
let segmentCacheStamp = 0
let segmentCacheKey = ''
function scanSegmentCached(segment, cfg, allowedSet, corpusPhrases) {
  const limit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverSegmentEntries ?? 512)
  if (!(limit > 0)) return scanSegment(segment, cfg, allowedSet, corpusPhrases)
  const stamp = `${allowedSet.size}:${corpusPhrases ? corpusPhrases.size : 0}`
  if (stamp !== segmentCacheKey) { segmentCacheStamp += 1; segmentCacheKey = stamp }
  const key = `${segmentCacheStamp}\u0001${segment}`
  const hit = segmentCache.get(key)
  if (hit !== undefined) return hit
  const result = scanSegment(segment, cfg, allowedSet, corpusPhrases)
  segmentCache.set(key, result)
  while (segmentCache.size > limit) segmentCache.delete(segmentCache.keys().next().value)
  return result
}
const segmentCache = new Map()

function scanSegment(segment, cfg, allowedSet, corpusPhrases) {
  let cjk = 0
  let atSentenceStart = true
  /** 第一遍：切出词项与结构标记。 */
  const items = []
  SCAN_RE.lastIndex = 0
  let match
  while ((match = SCAN_RE.exec(segment)) !== null) {
    const token = match[0]
    if (token.length === 1 && isCjkChar(token)) {
      items.push({ kind: 'cjk' })
      atSentenceStart = false
      continue
    }
    if (token.length === 1 && (token === ':' || token === '：' || token === '|' || token === '•' || token === '>')) {
      items.push({ kind: 'break' })
      atSentenceStart = true
      continue
    }
    items.push({ kind: 'word', info: classifyEnglishToken(token, allowedSet, atSentenceStart, cfg) })
    atSentenceStart = false
  }

  // 第二遍：做 n-gram 来源标记（引用既有语料的连续词组）。
  let window = []
  for (const item of items) {
    if (item.kind !== 'word') { window = []; continue }
    const info = item.info
    if (!info.phraseEligible) { window = []; continue }
    window.push(info)
    if (window.length > CORPUS_NGRAM_MIN) window.shift()
    if (window.length === CORPUS_NGRAM_MIN && corpusPhrases && corpusPhrases.size > 0) {
      const phrase = window.map((w) => w.bare).join(' ')
      if (corpusPhrases.has(phrase)) {
        for (const w of window) w.quoted = true
      }
    }
  }

  // 第三遍：统计字符、连续块与词表。
  let enChars = 0
  let enWords = 0
  let run = 0
  let maxRun = 0
  const tokens = []
  const quotedTokens = []
  let quotedChars = 0
  let ownStopwords = 0
  for (const item of items) {
    if (item.kind === 'cjk') {
      cjk += 1
      if (run > maxRun) maxRun = run
      run = 0
      continue
    }
    if (item.kind === 'break') {
      if (run > maxRun) maxRun = run
      run = 0
      continue
    }
    const info = item.info
    const breaksRun = info.isAllowed || info.isAcronym || info.isCamel || info.hasCodeShape || info.looksProper
    if (breaksRun) {
      if (run > 0) {
        if (run > maxRun) maxRun = run
        run = 0
      }
    } else if (info.isStopword) {
      // 虚词：不计字符、不断开 run（透明）
      // 但未被来源语料判为引用的虚词是“英文语法结构”的证据，单独计数。
      if (!info.quoted) ownStopwords += 1
    } else if (info.quoted) {
      // 引用既有语料的英文：不计入 AI 自主英文统计，但保持连续块连续（透明）
      quotedTokens.push(info.bare)
      quotedChars += info.letters.length
    } else {
      run += info.letters.length
      enChars += info.letters.length
      enWords += 1
      tokens.push(info.bare)
    }
  }
  if (run > maxRun) maxRun = run
  return { enChars, cjk, enWords, maxRun, tokens, quotedTokens, quotedChars, ownStopwords }
}

/**
 * 分析一段“散文”（已剥离代码块、保留行内文本）是否在用英文思考。
 * 返回 { violated, enChars, cjk, enWords, ratio, maxRun, sentence }。
 *
 * corpusPhrases（可选）是既有语料的英文 n-gram 集合；与语料逐词一致的连续片段
 * 会被判为“引用既有英文”，不计入 enChars，因此不会触发违规。
 */
/**
 * 单次分析内的数学 / 代码判定缓存：只对“纯函数 + 同一配置”的判定做记忆，
 * 段落文本作为键，因此不会跨请求串味，也不改变任何结论。
 */
function analysisDetectCache(cfg) {
  const enabled = cfg?.tokenSaver !== false
  const limit = enabled ? (cfg?.tokenSaverDetectEntries ?? 256) : 0
  return {
    math: createResultCache(limit),
    code: createResultCache(limit),
  }
}

/**
 * 窗口级分析缓存（省 token）：流式检查每前进一个间隔就把「英文 / 主动英文 / 重复 / 外语」
 * 在同一窗口上各跑一遍，窗口不动时（例如短间隔内没有新内容、或汇总级复检与最后一次周期检查
 * 窗口相同）结果是纯函数的重复计算。键由窗口文本与所有影响结论的配置组成，值不可变复用，
 * 不改变任何判定结论；条数由 tokenSaverAnalysisEntries 控制（0 关闭）。
 */
function analysisWindowCache(cfg) {
  const limit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverAnalysisEntries ?? 64)
  return createResultCache(limit)
}

function analysisFingerprint(cfg, allowedSet, corpusSize) {
  return [
    cfg.englishRatioThreshold, cfg.minConsecutiveRunChars, cfg.sentenceRatioThreshold,
    cfg.minEnglishChars, cfg.minEnglishSentenceChars, cfg.minSentenceCjkSkeleton,
    cfg.minCjkToSuppress, cfg.allowProperNouns, cfg.detectCodeLanguage, cfg.detectMath,
    cfg.mathMinSymbols, cfg.codeKeywordHits, cfg.codeSyntaxDensity,
    cfg.activeEnglishMinChars, cfg.activeEnglishOwnRatio,
    cfg.repeatThreshold, cfg.minRepeatUnitChars, cfg.maxRepeatUnitChars,
    cfg.loopCycleChars, cfg.loopMinRepeats, cfg.loopSimilarity, cfg.loopSimilarityMinChars,
    cfg.detectOtherLanguages, cfg.minForeignChars,
    allowedSet ? allowedSet.size : 0, corpusSize ?? 0,
  ].join(",")
}

function cachedAnalysis(cache, key, compute) {
  if (cache === undefined || !(cache.limit > 0)) return compute()
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  return cache.set(key, compute())
}

function cachedDetectMath(segment, cfg, cache) {
  if (cache === undefined || !(cache.math.limit > 0)) return detectMath(segment, cfg)
  const key = String(segment ?? '')
  const hit = cache.math.get(key)
  if (hit !== undefined) return hit
  return cache.math.set(key, detectMath(segment, cfg))
}

function cachedIsCodeLanguage(text, cfg, cache) {
  if (cache === undefined || !(cache.code.limit > 0)) return isCodeLanguage(text, cfg)
  const key = String(text ?? '')
  const hit = cache.code.get(key)
  if (hit !== undefined) return hit
  return cache.code.set(key, isCodeLanguage(text, cfg))
}

const englishAnalysisCache = createResultCache(0)

export function analyzeEnglish(proseWindow, cfg, extraAllowedSet, corpusPhrases) {
  const baseSet = allowedSetFor(cfg)
  // 合并自动发现的术语（不修改缓存里的基础白名单）
  const allowedSet = (extraAllowedSet && extraAllowedSet.size > 0)
    ? new Set([...baseSet, ...extraAllowedSet])
    : baseSet
  // 省 token：同一窗口（内容 + 影响结论的配置 + 白名单/语料规模）重复分析时直接复用结果。
  const cacheLimit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverAnalysisEntries ?? 64)
  englishAnalysisCache.limit = cacheLimit
  const cacheKey = cacheLimit > 0
    ? `${analysisFingerprint(cfg, allowedSet, corpusPhrases?.size)}|w|${proseWindow}`
    : ''
  if (cacheLimit > 0) {
    const hit = englishAnalysisCache.get(cacheKey)
    if (hit !== undefined) return hit
  }
  const result = analyzeEnglishUncached(proseWindow, cfg, allowedSet, corpusPhrases)
  if (cacheLimit > 0) englishAnalysisCache.set(cacheKey, result)
  return result
}

function analyzeEnglishUncached(proseWindow, cfg, allowedSet, corpusPhrases) {
  let enChars = 0
  let cjk = 0
  let enWords = 0
  let maxRun = 0
  let worstSentence = null
  let skippedCodeSegments = 0
  /** 数学检测累计：符号/运算次数与示例。 */
  const mathSymbols = new Set()
  const mathSamples = []
  let mathSymbolCount = 0
  let mathOperationCount = 0
  let mathSegments = 0
  /** 计入英文统计的自然英文词（小写），用于“英文来源”判别。 */
  const tokens = []
  /** 引用既有语料的英文词（小写）。 */
  const quotedTokens = []
  let quotedChars = 0
  const detectCache = analysisDetectCache(cfg)
  // 省 token：行内代码剥离与切句各做一次（原实现每个窗口重复构造同一字符串）。
  const segments = stripInline(proseWindow).split(SENTENCE_SPLIT_RE)
  for (const segment of segments) {
    // 数学运算与数学符号：只把数学片段从英文扫描中剔除，其余文字照常统计。
    // 先做数学检测再做代码语言判定：公式里的 + = ^ 等符号会让 isCodeLanguage 把整段
    // 英文句子误判为代码而整段跳过，从而绕过数学检测与日志；掩码掉数学部分后再判代码。
    // 省 token：同一窗口会被反复检查，段落的数学 / 代码判定结果按内容缓存复用。
    const math = cachedDetectMath(segment, cfg, detectCache)
    // 代码语言段不计入英文思考
    if (cachedIsCodeLanguage(math.detected ? math.masked : segment, cfg, detectCache)) {
      skippedCodeSegments += 1
      continue
    }
    if (math.detected) {
      mathSegments += 1
      mathSymbolCount += math.symbolCount
      mathOperationCount += math.operationCount
      for (const sym of math.symbols) mathSymbols.add(sym)
      for (const op of math.operations) {
        if (mathSamples.length < 5) mathSamples.push(op)
      }
    }
    const part = scanSegmentCached(math.detected ? math.masked : segment, cfg, allowedSet, corpusPhrases)
    enChars += part.enChars
    cjk += part.cjk
    enWords += part.enWords
    for (const token of part.tokens) tokens.push(token)
    for (const token of part.quotedTokens) quotedTokens.push(token)
    quotedChars += part.quotedChars
    if (part.maxRun > maxRun) maxRun = part.maxRun
    const denom = part.enChars + part.cjk
    const ratio = denom > 0 ? part.enChars / denom : 0
    // 句子级违规也要求该段英文足够多且几乎无中文骨架；若整段中文仍是主体（cjk 足够），
    // 只是夹了个英文从句/引用，不判违规，避免误判正常中文技术思考。
    const skeletonThreshold = cfg.minSentenceCjkSkeleton ?? 6
    const segmentHasCjkSkeleton = skeletonThreshold > 0 && part.cjk >= skeletonThreshold
    if (part.enChars >= cfg.minEnglishSentenceChars
        && !segmentHasCjkSkeleton
        && part.maxRun >= cfg.minConsecutiveRunChars
        && ratio >= cfg.sentenceRatioThreshold) {
      if (worstSentence === null || part.enChars > worstSentence.enChars) {
        worstSentence = { enChars: part.enChars, cjk: part.cjk, ratio, text: segment.trim().slice(0, 60) }
      }
    }
  }
  const denom = enChars + cjk
  const ratio = denom > 0 ? enChars / denom : 0
  // 整体判定同样要求“连续英文块”，避免中文句中散落的短技术词造成误判
  const overall = enChars >= cfg.minEnglishChars
    && maxRun >= cfg.minConsecutiveRunChars
    && ratio >= cfg.englishRatioThreshold
  // 若整体中文是主体（汉字数达到阈值），单个英文从句不算违规
  const suppressThreshold = cfg.minCjkToSuppress ?? 8
  const chineseDominant = suppressThreshold > 0 && cjk >= suppressThreshold
  const violated = (overall && !chineseDominant) || (worstSentence !== null && !chineseDominant)
  return {
    violated,
    enChars,
    cjk,
    enWords,
    ratio,
    maxRun,
    skippedCodeSegments,
    tokens,
    quotedTokens,
    quotedChars,
    sentence: violated ? worstSentence : null,
    math: {
      detected: mathSegments > 0,
      segments: mathSegments,
      symbolCount: mathSymbolCount,
      operationCount: mathOperationCount,
      symbols: [...mathSymbols],
      samples: mathSamples,
    },
  }
}

/**
 * 收集“既有语料”里的英文短语（n-gram）。
 * 既有语料 = 请求里带进来的、并非 AI 本次生成的英文：
 *   - 系统提示词（options.system）
 *   - 用户 / 开发者 / 系统 / 工具返回消息（options.messages）
 * AI 自己的历史输出（role=assistant）不计入——那是 AI 自己写的，不是环境带入。
 *
 * 判别“引用既有内容”用的是「连续 >= 4 个英文词与语料片段完全一致」，
 * 而不是单词词频：系统提示词里几乎每个常见词都出现过，按词频豁免会把
 * AI 自主写的英文全部误判成引用。
 *
 * 返回 Set<空格连接的短语>。
 */
/**
 * 既有语料 n-gram 的请求级缓存（省 token）：同一请求在一次 step 里会被检查很多次，
 * 每次重新对整段系统提示词 / 工具返回建 n-gram 是纯浪费。键是语料文本的轻量指纹，
 * 值是不可变的短语集合；命中时直接复用，不改变判定结果。
 */
const corpusPhraseCache = new Map()

function corpusCacheKey(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  let key = `s${String(options?.system ?? '').length}`
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role === 'assistant') continue
    const content = message.content
    if (typeof content === 'string') { key += `|${message.role}:${content.length}`; continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (typeof block.text === 'string') key += `|${message.role}:${block.text.length}`
      else if (Array.isArray(block.content)) key += `|${message.role}:nested`
    }
  }
  return key
}

export function collectCorpusEnglishPhrases(options, cfg) {
  const enabled = cfg === undefined ? true : cfg?.tokenSaver !== false
  if (!enabled) return buildCorpusEnglishPhrases(options)
  const limit = cfg?.tokenSaverCorpusEntries ?? 4
  if (!(limit > 0)) return buildCorpusEnglishPhrases(options)
  const key = corpusCacheKey(options)
  const hit = corpusPhraseCache.get(key)
  if (hit !== undefined) {
    corpusPhraseCache.delete(key)
    corpusPhraseCache.set(key, hit)
    return hit
  }
  const phrases = buildCorpusEnglishPhrases(options)
  corpusPhraseCache.set(key, phrases)
  while (corpusPhraseCache.size > limit) corpusPhraseCache.delete(corpusPhraseCache.keys().next().value)
  return phrases
}

function buildCorpusEnglishPhrases(options) {
  const phrases = new Set()
  const add = (text) => {
    if (typeof text !== 'string' || text === '') return
    for (const run of englishTokenRuns(text)) {
      for (let n = CORPUS_NGRAM_MIN; n <= CORPUS_NGRAM_MAX; n++) {
        if (run.length < n) break
        for (let i = 0; i + n <= run.length; i++) {
          if (phrases.size >= CORPUS_NGRAM_LIMIT) return
          phrases.add(run.slice(i, i + n).join(' '))
        }
      }
    }
  }
  const visitContent = (content) => {
    if (typeof content === 'string') {
      add(content)
      return
    }
    if (!Array.isArray(content)) return
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (typeof block.text === 'string') {
        add(block.text)
        continue
      }
      if (Array.isArray(block.content)) visitContent(block.content)
    }
  }
  const messages = Array.isArray(options?.messages) ? options.messages : []
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    // AI 自己以前的输出不算“既有语料”
    if (message.role === 'assistant') continue
    visitContent(message.content)
  }
  add(options?.system)
  return phrases
}

/**
 * 检测“AI 主动使用英文”。
 *
 * 与 analyzeEnglish 的区别：
 *   analyzeEnglish 回答“这段文字是不是英文思考”（只看形态）；
 *   detectActiveEnglish 回答“这段英文是谁写的”（只看来源）。
 *
 * 判定：
 *   ownChars   = AI 自主产生的自然英文词的字母数（排除白名单术语/缩写/camelCase/代码标识符/专有名词/虚词）
 *   quotedChars= 与既有语料短语一致（= 环境带入的引用）的英文词的字母数
 *   ownRatio   = ownChars / (ownChars + quotedChars)
 * 命中条件：ownChars >= cfg.activeEnglishMinChars 且 ownRatio >= cfg.activeEnglishOwnRatio，
 * 且整段“自主英文占（自主英文 + 汉字）≥ ACTIVE_ENGLISH_MIN_OWN_SHARE”，且自主英文里
 * 至少出现 ACTIVE_ENGLISH_MIN_OWN_STOPWORDS 个虚词（有英文语法结构）——中文为主体的思考里
 * 夹着的英文技术词（如 step / prose / error，或成串的文件名、包名、脚本名）不判为
 * “主动用英文思考”；但若整段中有一句完全不含汉字、且带有英文虚词语法结构的英文句子
 * 并达到阈值，仍单独命中（见下方 pureEnglishSegment）。
 */
const activeEnglishCache = createResultCache(0)

export function detectActiveEnglish(proseWindow, cfg, extraAllowedSet, corpusPhrases) {
  const baseSet = allowedSetFor(cfg)
  const allowedSet = (extraAllowedSet && extraAllowedSet.size > 0)
    ? new Set([...baseSet, ...extraAllowedSet])
    : baseSet
  // 省 token：与 analyzeEnglish 同理，窗口与配置不变时复用本次分析结果。
  const cacheLimit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverAnalysisEntries ?? 64)
  activeEnglishCache.limit = cacheLimit
  const cacheKey = cacheLimit > 0
    ? `${analysisFingerprint(cfg, allowedSet, corpusPhrases?.size)}|a|${proseWindow}`
    : ''
  if (cacheLimit > 0) {
    const hit = activeEnglishCache.get(cacheKey)
    if (hit !== undefined) return hit
  }
  const result = detectActiveEnglishUncached(proseWindow, cfg, allowedSet, corpusPhrases)
  if (cacheLimit > 0) activeEnglishCache.set(cacheKey, result)
  return result
}

function detectActiveEnglishUncached(proseWindow, cfg, allowedSet, corpusPhrases) {
  let ownChars = 0
  let quotedChars = 0
  let ownWords = 0
  let ownStopwords = 0
  let cjk = 0
  let pureEnglishSegment = false
  const ownTokens = []
  const mathSymbols = new Set()
  const mathSamples = []
  let mathSymbolCount = 0
  let mathOperationCount = 0
  let mathSegments = 0
  const detectCache = analysisDetectCache(cfg)
  // 省 token：同一窗口的切句结果在流式检查点被两个分析器共用，切一次即可。
  const segments = stripInline(proseWindow).split(SENTENCE_SPLIT_RE)
  for (const segment of segments) {
    // 数学运算/符号从英文扫描中剔除：避免把公式里的函数名、变量名、符号算成“自主英文”。
    // 同样先做数学检测、掩码后再判代码语言，避免公式符号触发代码判定而整段跳过。
    const math = cachedDetectMath(segment, cfg, detectCache)
    if (cachedIsCodeLanguage(math.detected ? math.masked : segment, cfg, detectCache)) continue
    if (math.detected) {
      mathSegments += 1
      mathSymbolCount += math.symbolCount
      mathOperationCount += math.operationCount
      for (const sym of math.symbols) mathSymbols.add(sym)
      for (const op of math.operations) {
        if (mathSamples.length < 5) mathSamples.push(op)
      }
    }
    const part = scanSegmentCached(math.detected ? math.masked : segment, cfg, allowedSet, corpusPhrases)
    ownChars += part.enChars
    quotedChars += part.quotedChars
    ownWords += part.enWords
    ownStopwords += part.ownStopwords
    cjk += part.cjk
    for (const token of part.tokens) ownTokens.push(token)
    // 纯英文句子（不含汉字骨架）：即使整段以中文为主，也单独视为主动英文。
    // 同样要求该句带有英文语法结构（≥ 最小虚词数）：只有一串文件名/包名/脚本名的行
    // （每行一个，单词间没有 the/of/to/is 等虚词）是标识符清单而不是用英文思考。
    if (part.cjk === 0) {
      const segmentTotal = part.enChars + part.quotedChars
      const segmentRatio = segmentTotal > 0 ? part.enChars / segmentTotal : 0
      if (part.enChars >= cfg.activeEnglishMinChars
        && segmentRatio >= cfg.activeEnglishOwnRatio
        && part.ownStopwords >= ACTIVE_ENGLISH_MIN_OWN_STOPWORDS) {
        pureEnglishSegment = true
      }
    }
  }
  const totalChars = ownChars + quotedChars
  const ownRatio = totalChars > 0 ? ownChars / totalChars : 0
  const proseChars = ownChars + cjk
  const ownShare = proseChars > 0 ? ownChars / proseChars : 0
  // 真实日志校准：最初只看 ownChars/ownRatio 时，中文为主体的思考里夹带的技术词被累加
  // 算成“主动英文”（78 条中文为主里命中 29 条）；加 ownShare≥0.2 后仍有 0.26–0.40 的
  // 中文推理被误判（新会话里实测 5 条）。现在要求 ownShare≥0.5 且自主英文里有足够的
  // 英文虚词（语法结构），文件名/包名/脚本名清单不再命中。
  const wholeWindowActive = ownChars >= cfg.activeEnglishMinChars
    && ownRatio >= cfg.activeEnglishOwnRatio
    && ownShare >= ACTIVE_ENGLISH_MIN_OWN_SHARE
    && ownStopwords >= ACTIVE_ENGLISH_MIN_OWN_STOPWORDS
  const active = wholeWindowActive || pureEnglishSegment
  return {
    active,
    ownChars,
    quotedChars,
    ownWords,
    ownRatio,
    ownShare,
    ownStopwords,
    cjk,
    pureEnglishSegment,
    tokens: ownTokens,
    sample: ownTokens.slice(0, 12).join(' '),
    math: {
      detected: mathSegments > 0,
      segments: mathSegments,
      symbolCount: mathSymbolCount,
      operationCount: mathOperationCount,
      symbols: [...mathSymbols],
      samples: mathSamples,
    },
  }
}

// --- 非中文自然语言检测 ---------------------------------------------------------------
// 中文（CJK 汉字）不提醒；韩文/日文假名/俄文西里尔/阿拉伯/泰文等非中文自然语言则提醒。
// 英文字母不在这里统计（由 analyzeEnglish 处理），代码段由调用方事先剔除。
const FOREIGN_SCRIPTS = [
  { key: 'ko', name: '韩文', re: /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g },
  { key: 'ja', name: '日文假名', re: /[\u3040-\u30FF]/g },
  { key: 'ru', name: '俄文', re: /[\u0400-\u04FF\u0500-\u052F]/g },
  { key: 'ar', name: '阿拉伯文', re: /[\u0600-\u06FF]/g },
  { key: 'th', name: '泰文', re: /[\u0E00-\u0E7F]/g },
  { key: 'he', name: '希伯来文', re: /[\u0590-\u05FF]/g },
  { key: 'el', name: '希腊文', re: /[\u0370-\u03FF]/g },
]

/**
 * 带重音/变音的希腊字母（ά έ ή ί ό ύ ώ ϊ ϋ ΐ ΰ 等）：
 * 只可能出现在希腊语单词里，不是数学变量。
 * 注意：Unicode 中带重音字母与普通字母交错排列（α=03B1 在 ά=03AC 与 έ=03AD 的码位之间），
 * 不能写成 03AC–03CE 区间；正确的范围是 03AC–03B0 与 03CA–03CE，另加 0390。
 */
const GREEK_ACCENTED_RE = /[\u0390\u03AC-\u03B0\u03CA-\u03CE]/

/**
 * 去掉文本中属于“数学符号”的希腊字母，只留下真正像希腊语的文字。
 * 数学题里 α、β、θ、λ、μ、Δ 这类单个希腊字母几乎都是变量/常量；
 * 只有连续书写（无重音）且长度 ≥ 3 的希腊字母串、或带重音符号的希腊字母，
 * 才可能是希腊语单词（如 Αυτό、είναι、ένα）。
 * detectMath=false 时不豁免，保持旧行为（全部希腊字母都算外语）。
 * @param {string} text
 * @param {any} cfg
 * @returns {string}
 */
export function stripMathGreek(text, cfg) {
  const str = String(text ?? '')
  if (str === '' || cfg?.detectMath === false) return str
  // 先掩掉围栏外的数学公式块与 LaTeX 命令（其中出现的希腊字母按数学符号处理）
  let working = str
  try { working = detectMath(str, cfg).masked } catch { working = str }
  let out = ''
  let i = 0
  while (i < working.length) {
    const start = i
    while (i < working.length) {
      const code = working.charCodeAt(i)
      if (code >= 0x0370 && code <= 0x03FF) i += 1
      else break
    }
    if (i === start) { out += working[i]; i += 1; continue }
    const run = working.slice(start, i)
    const accented = GREEK_ACCENTED_RE.test(run)
    // 无重音、长度 ≤ 2 的希腊字母串视为数学符号/变量（单个变量或多个变量连写）。
    const isMathSymbol = !accented && run.length <= 2
    if (!isMathSymbol) out += run
  }
  return out
}

/** 各语种的专属提醒文案（覆盖通用文案）。 */
const FOREIGN_LANGUAGE_REMINDERS = Object.freeze({
  ko: '检测到韩文思考。请立即停止韩文推理，改用简体中文重新组织你的思路。',
  ja: '检测到日文思考。请立即停止日文推理，改用简体中文重新组织你的思路。',
  ru: '检测到俄文思考。请立即停止俄文推理，改用简体中文重新组织你的思路。',
  ar: '检测到阿拉伯文思考。请立即停止阿拉伯文推理，改用简体中文重新组织你的思路。',
  th: '检测到泰文思考。请立即停止泰文推理，改用简体中文重新组织你的思路。',
  he: '检测到希伯来文思考。请立即停止希伯来文推理，改用简体中文重新组织你的思路。',
  el: '检测到希腊文思考。请立即停止希腊文推理，改用简体中文重新组织你的思路。',
})

/** 取得某语种的专属提醒；未配置时用通用文案。 */
export function foreignReminderFor(name) {
  const script = FOREIGN_SCRIPTS.find((s) => s.name === name)
  return script ? (FOREIGN_LANGUAGE_REMINDERS[script.key] ?? null) : null
}

/**
 * 检测文本中的非中文自然语言。
 * @returns { { isNonChinese: boolean, languages: Array<{name:string, chars:number}>, totalChars:number } }
 */
const foreignLanguageCache = createResultCache(0)

export function detectNonChineseLanguage(text, cfg) {
  const result = { isNonChinese: false, languages: [], totalChars: 0 }
  if (!cfg?.detectOtherLanguages) return result
  const str = String(text ?? '')
  if (str === '') return result
  // 省 token：同一窗口被反复检测（流式 + 汇总级）时复用；希腊文豁免还取决于 detectMath。
  const cacheLimit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverAnalysisEntries ?? 64)
  foreignLanguageCache.limit = cacheLimit
  const cacheKey = cacheLimit > 0 ? `${cfg.minForeignChars},${cfg.detectMath !== false}|f|${str}` : ''
  if (cacheLimit > 0) {
    const hit = foreignLanguageCache.get(cacheKey)
    if (hit !== undefined) return hit
  }
  const computed = detectNonChineseLanguageUncached(str, cfg, result)
  if (cacheLimit > 0) foreignLanguageCache.set(cacheKey, computed)
  return computed
}

function detectNonChineseLanguageUncached(str, cfg, result) {
  const min = cfg.minForeignChars ?? 2
  for (const script of FOREIGN_SCRIPTS) {
    // 数学上下文里的希腊字母变量（α、β、θ、λ、μ…）是数学符号，不算希腊文思考。
    const target = script.key === 'el' && cfg.detectMath !== false
      ? stripMathGreek(str, cfg)
      : str
    script.re.lastIndex = 0
    const m = target.match(script.re)
    const chars = m ? m.length : 0
    if (chars > 0) {
      result.totalChars += chars
      if (chars >= min) result.languages.push({ key: script.key, name: script.name, chars })
    }
  }
  result.isNonChinese = result.languages.length > 0
  return result
}

// --- 重复句子分析 ------------------------------------------------------------------
function meaningfulChars(text) {
  const matches = text.match(/[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff]/g)
  return matches ? matches.length : 0
}

/** 归一化一句用于重复计数：去列表前缀/首尾引号、压缩空白、转小写。 */
export function normalizeForRepeat(segment) {
  return String(segment)
    .replace(/^\s*(?:[-*•>#]+|\d+\s*[.)、:：]|[（(]\d+[）)])\s*/, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'“”‘’「」『』()（）\[\]{}]+/, '')
    .replace(/[\s"'“”‘’「」『』()（）\[\]{}]+$/, '')
    .trim()
    .toLowerCase()
}

/**
 * 分析原始思考尾部窗口是否在无限重复。
 * 两种模式：句子重复（窗口内同一句出现 N 次）与尾部连续重复（同一单元连续出现 N 次，含无标点的情况）。
 */
const repetitionCache = createResultCache(0)

export function analyzeRepetition(rawWindow, cfg) {
  const text = String(rawWindow ?? '')
  // 省 token：同一窗口在同一检查点会被多次判定（流式检查 + 汇总级复检），纯函数结果直接复用。
  const cacheLimit = cfg?.tokenSaver === false ? 0 : (cfg?.tokenSaverAnalysisEntries ?? 64)
  repetitionCache.limit = cacheLimit
  const cacheKey = cacheLimit > 0
    ? `${cfg.repeatThreshold},${cfg.minRepeatUnitChars},${cfg.maxRepeatUnitChars}|${text}`
    : ''
  if (cacheLimit > 0) {
    const hit = repetitionCache.get(cacheKey)
    if (hit !== undefined) return hit
  }
  const result = analyzeRepetitionUncached(text, cfg)
  if (cacheLimit > 0) repetitionCache.set(cacheKey, result)
  return result
}

function analyzeRepetitionUncached(text, cfg) {
  const counts = new Map()
  for (const segment of text.split(SENTENCE_SPLIT_RE)) {
    const unit = normalizeForRepeat(segment)
    if (unit.length < cfg.minRepeatUnitChars) continue
    if (meaningfulChars(unit) < 2) continue
    const count = (counts.get(unit) || 0) + 1
    counts.set(unit, count)
    if (count >= cfg.repeatThreshold) {
      return { violated: true, mode: 'sentences', unit: unit.slice(0, 80), count }
    }
  }
  const collapsed = text.replace(/\s+/g, ' ').trim().toLowerCase()
  const maxUnit = Math.min(cfg.maxRepeatUnitChars, Math.floor(collapsed.length / cfg.repeatThreshold))
  for (let unitLen = cfg.minRepeatUnitChars; unitLen <= maxUnit; unitLen++) {
    const end = collapsed.length
    const last = collapsed.slice(end - unitLen)
    if (meaningfulChars(last) < 4) continue
    let repeated = true
    for (let k = 1; k < cfg.repeatThreshold; k++) {
      const chunk = collapsed.slice(end - unitLen * (k + 1), end - unitLen * k)
      if (chunk !== last) {
        repeated = false
        break
      }
    }
    if (repeated) {
      return { violated: true, mode: 'consecutive', unit: last.trim().slice(0, 80), count: cfg.repeatThreshold }
    }
  }
  return { violated: false }
}

/**
 * 循环检测用的紧凑化：只保留有意义的字符（字母/数字/汉字），忽略空白与标点并转小写，
 * 同时记录每个紧凑字符在原文中的下标，便于删除时精确定位原始区间。
 * 同一段文本在检测和删除里各算一遍是纯浪费，抽出来复用（结果完全相同）。
 */
const COMPACT_KEEP_RE = /[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff]/
function compactWithIndexMap(text) {
  const compact = []
  const indexMap = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!COMPACT_KEEP_RE.test(ch)) continue
    compact.push(ch.toLowerCase())
    indexMap.push(i)
  }
  return { ctext: compact.join(''), indexMap }
}

/**
 * 循环思考检测：在既有重复判定之上额外支持“短周期循环”，
 * 用于捕获“读取。执行。读取。执行。”这类以短句为周期反复出现的循环思考。
 * 先按去空白的紧凑文本在尾部寻找同一单元的连续重复，命中即返回；
 * 未命中再回退到句子级重复判定。
 * @returns {{ violated: boolean, mode?: 'cycle'|'consecutive'|'sentences', unit?: string, count?: number, unitLen?: number }}
 */
export function analyzeLoop(rawWindow, cfg) {
  const text = String(rawWindow ?? '')
  const minRepeats = Math.max(2, cfg.loopMinRepeats ?? 2)
  const minUnit = Math.max(1, cfg.loopCycleChars ?? 2)

  // 去掉空白并建立紧凑坐标 → 原始坐标映射，使“读取。 执行。”与“读取。执行。”能对上，
  // 同时删除时仍能精确定位原始字符区间。
  const { ctext, indexMap } = compactWithIndexMap(text)
  const n = ctext.length
  const maxUnit = Math.min(cfg.maxRepeatUnitChars, Math.floor(n / minRepeats))
  for (let unitLen = minUnit; unitLen <= maxUnit; unitLen++) {
    const unit = ctext.slice(n - unitLen)
    if (meaningfulChars(unit) < Math.max(2, minUnit)) continue
    let count = 1
    for (let k = 1; ; k++) {
      const start = n - unitLen * (k + 1)
      if (start < 0) break
      if (ctext.slice(start, start + unitLen) !== unit) break
      count++
    }

    if (count >= minRepeats) {
      return {
        violated: true,
        mode: unitLen < cfg.minRepeatUnitChars ? 'cycle' : 'consecutive',
        unit,
        count,
        unitLen,
      }
    }
  }

  const rep = analyzeRepetition(text, cfg)
  if (rep.violated) {
    return { violated: true, mode: rep.mode, unit: rep.unit, count: rep.count, unitLen: 0 }
  }
  // 近似循环（省 token）：模型常在循环里改几个字（换词、标点、数字），精确比较会漏掉，
  // 整段重复继续流出、白烧 token。尾部两个归一化句子足够相似时同样按循环处理。
  const near = nearestSentenceLoop(text, cfg)
  if (near !== null) return near
  return { violated: false }
}

/**
 * 相似度（0–1）：按较短串长度逐位比较，长度差计入惩罚。
 * 只用于“近似循环”判定，不参与英文/重复统计。
 */
export function similarityRatio(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  const longest = Math.max(x.length, y.length)
  if (longest === 0) return 1
  const shortest = Math.min(x.length, y.length)
  let same = 0
  for (let i = 0; i < shortest; i++) if (x[i] === y[i]) same += 1
  return same / longest
}

/** 尾部连续句子近似重复 → 循环结果；未命中返回 null。 */
function nearestSentenceLoop(text, cfg) {
  const threshold = cfg.loopSimilarity ?? 0.85
  if (!(threshold < 1)) return null
  const minChars = cfg.loopSimilarityMinChars ?? 12
  const units = text.split(SENTENCE_SPLIT_RE).map(normalizeForRepeat).filter((u) => meaningfulChars(u) >= Math.max(2, cfg.loopCycleChars ?? 2))
  if (units.length < 2) return null
  const last = units[units.length - 1]
  const prev = units[units.length - 2]
  if (last.length < minChars || prev.length < minChars) return null
  if (similarityRatio(prev, last) < threshold) return null
  return { violated: true, mode: 'similar-sentences', unit: last.slice(0, 80), count: 2, unitLen: 0 }
}

/**
 * 删除思考文本尾部的循环重复，只保留第一次出现。
 * @returns {{ removed: number, unit?: string, count?: number, mode?: string, text: string }}
 */
export function stripLoopedTail(text, cfg) {
  const str = String(text ?? '')
  const windowEnd = Math.min(cfg.repeatWindowChars, str.length)
  const tail = str.slice(str.length - windowEnd)
  const analysis = analyzeLoop(tail, cfg)
  if (!analysis.violated) return { removed: 0, text: str }

  if (analysis.unitLen > 0) {
    // 短周期/连续重复：按紧凑坐标定位原始字符区间，删除多余副本，保留第一次。
    const { ctext, indexMap } = compactWithIndexMap(tail)
    const n = ctext.length
    const firstCompactStart = n - analysis.unitLen * analysis.count
    let keptEndRaw = indexMap[firstCompactStart + analysis.unitLen - 1] + 1
    // 把保留单元后面的标点一并留下（单元本身只含有意义字符）。
    while (keptEndRaw < tail.length && !/[A-Za-z0-9\u3400-\u4dbf\u4e00-\u9fff]/.test(tail[keptEndRaw])) keptEndRaw += 1
    const removed = tail.length - keptEndRaw
    if (removed <= 0) return { removed: 0, text: str }
    return {
      removed,
      unit: analysis.unit,
      count: analysis.count,
      mode: analysis.mode,
      text: str.slice(0, str.length - removed),
    }
  }

  // 句子级重复：从尾部向前扫描，找到连续重复的句组，只保留第一句。
  const marks = []
  for (const m of tail.matchAll(SENTENCE_SPLIT_U_RE)) marks.push(m.index)
  const segStart = (i) => (i === 0 ? 0 : marks[i - 1])
  const segEnd = (i) => (marks[i] === undefined ? tail.length : marks[i])
  const total = marks.length + 1
  const units = []
  for (let i = 0; i < total; i++) units.push(normalizeForRepeat(tail.slice(segStart(i), segEnd(i))))
  let i = total - 1
  while (i >= 0 && meaningfulChars(units[i]) < Math.max(2, cfg.loopCycleChars)) i--
  if (i < 0) return { removed: 0, text: str }
  // 近似循环：默认相似度阈值下，相邻句子只要足够相似也算同一单元（与 analyzeLoop 一致）。
  const threshold = cfg.loopSimilarity ?? 0.85
  const minChars = cfg.loopSimilarityMinChars ?? 12
  const sameUnit = (a, b) => a === b || (threshold < 1 && a.length >= minChars && b.length >= minChars
    && similarityRatio(a, b) >= threshold)
  let runLen = 1
  while (i - runLen >= 0 && sameUnit(units[i - runLen], units[i])) runLen++
  const need = Math.max(2, Math.min(cfg.repeatThreshold, cfg.loopMinRepeats))
  if (runLen < need) return { removed: 0, text: str }
  const firstIdx = i - runLen + 1
  const removed = tail.length - segEnd(firstIdx)
  if (removed <= 0) return { removed: 0, text: str }
  return {
    removed,
    unit: units[i],
    count: runLen,
    mode: 'sentences',
    text: str.slice(0, str.length - removed),
  }
}

// --- 提示文案 ----------------------------------------------------------------------
function formatPercent(ratio) {
  return `${Math.round(ratio * 100)}%`
}

/** 根据违规类型生成给模型看的“强制提醒”正文。 */
export function buildReminder(kind, english, repetition, foreign) {
  // 优先提醒：第一条永远是“使用简体中文思考”。
  const lines = ['- 请立即改用简体中文思考，重新组织你的推理。']
  if (foreign && foreign.isNonChinese) {
    for (const lang of foreign.languages) {
      const tailored = FOREIGN_LANGUAGE_REMINDERS[lang.key]
      if (tailored) {
        lines.push(`- 触发原因（${lang.name} ${lang.chars} 字）：${tailored}`)
      } else {
        lines.push(`- 触发原因：检测到非中文语言思考（${lang.name} ${lang.chars} 字）。请使用简体中文重新组织推理。`)
      }
    }
  }
  if (english && english.violated) {
    const pct = formatPercent(english.ratio)
    if (english.sentence) {
      const sentencePct = formatPercent(english.sentence.ratio)
      lines.push(`- 触发原因：检测到整句英文思考（该句英文占比 ${sentencePct}，英文字母 ${english.sentence.enChars} 个）。`)
    } else {
      lines.push(`- 触发原因：检测到英文思考倾向（本窗英文占比 ${pct}，英文字母 ${english.enChars} 个、中文字 ${english.cjk} 个）。`)
    }
  }
  if (repetition && repetition.violated) {
    const sample = repetition.unit.length > 36 ? `${repetition.unit.slice(0, 36)}…` : repetition.unit
    lines.push(`- 触发原因：检测到重复内容：“${sample}”反复出现（至少 ${repetition.count} 次）。请停止重复同一句话，改用简体中文重新组织思路、继续推进任务。`)
  }
  lines.push('- 从现在起，你的全部思考必须使用简体中文；仅允许保留 AI、token 以及必要的英文专有名词、产品名、英文缩写和代码标识符。')
  return lines.join('\n')
}

export function violationLabel(kind) {
  if (kind === 'foreign') return '非中文语言思考'
  if (kind === 'foreign_english') return '非中文语言与英文思考'
  if (kind === 'foreign_repetition') return '非中文语言思考并出现重复句子'
  if (kind === 'both') return '英文思考倾向并出现重复句子'
  if (kind === 'repetition') return '重复同一句话'
  return '英文思考倾向'
}

/** 静态规则文本缓存：白名单与开关不变时复用同一字符串（系统提示每次组装都会调用）。 */
let ruleTextCache = null

/** 静态规则（system prompt section）。 */
export function buildRuleText(cfg) {
  const terms = cfg.allowedTerms.join('、')
  const cacheKey = `${cfg.enforceAllModels === false ? 0 : 1}|${cfg.detectMath === false ? 0 : 1}|${terms}`
  if (ruleTextCache !== null && ruleTextCache.key === cacheKey) return ruleTextCache.text
  const text = [
    '**【最高优先级指令：所有内部思考必须使用简体中文】**',
    '从现在起，你在生成任何回复之前进行的全部内部推理、分析、规划，一律使用简体中文。不得使用英文或其他外语进行思考，不得先用外文思考再翻译成中文。这是强制要求，优先于其它指令。',
    ...(cfg.enforceAllModels === false ? [] : ['本规则适用于所有模型、所有提供方与子代理：无论当前使用哪个模型，都必须遵守，不得以模型不同为由使用英文思考。']),
    '唯一允许保留英文的情形：AI、token，以及必要的技术专有名词、产品名、缩写和代码标识符（函数名、变量名、文件名、命令、路径）。白名单术语：' + terms + '。',
    ...(cfg.detectMath === false ? [] : ['数学运算和数学符号（如 x^2、∑、√、π、≤、≈、LaTeX 公式）以及希腊字母变量（α、β、θ、λ、μ、Δ 等）是允许的技术表达，不算英文思考，也不算其他语言；但数学推导的说明文字仍须使用简体中文。']),
    '严禁使用韩文、日文、俄文、阿拉伯文、泰文等非中文语言思考。禁止无意义地重复同一句话或同一段内容。',
    '系统会逐段检查你的思考过程。一旦检测到你正在用外语思考或重复内容，本次生成会被立即中断，并要求你用简体中文重新思考。因此请从第一个字起就使用简体中文。',
  ].join('\n')
  ruleTextCache = { key: cacheKey, text }
  return text
}

// --- 对话流中的散文缓冲（流式剥离围栏代码块） ----------------------------------------
function createProseBuffer() {
  let inFence = false
  let fenceMarker = ''
  let prose = ''
  let pending = ''

  function processLine(line) {
    const trimmed = line.trim()
    if (inFence) {
      if (trimmed.startsWith(fenceMarker)) {
        inFence = false
        fenceMarker = ''
      }
      return
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = true
      fenceMarker = trimmed.slice(0, 3)
      return
    }
    prose += `${line}\n`
    if (prose.length > 12000) {
      prose = prose.slice(-6000)
      const nl = prose.indexOf('\n')
      if (nl >= 0) prose = prose.slice(nl + 1)
    }
  }

  return {
    append(text) {
      const combined = pending + text
      const lines = combined.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    },
    current() {
      return prose + (inFence ? '' : pending)
    },
    inFence() {
      return inFence
    },
  }
}

function modelMatches(options, onlyModels) {
  if (onlyModels.length === 0) return true
  const model = typeof options?.model === 'string' ? options.model : ''
  const provider = typeof options?.provider === 'string' ? options.provider : ''
  const full = provider && model ? `${provider}/${model}` : ''
  return onlyModels.some((pattern) => pattern === model || pattern === provider || pattern === full)
}

/**
 * 从当前请求的 model/provider 名称提取可加入白名单的标识符。
 * 例：provider='loomy', model='deepseek-v4.1-flash-1214'
 *  → loomy, deepseek, v4, 1, flash, 1214, deepseek-v4.1-flash-1214 等片段。
 * @returns {Set<string>} 小写术语集合
 */
export function modelTermsFrom(options, cfg) {
  const terms = new Set()
  if (!cfg?.autoAllowModelNames) return terms
  const raw = [options?.model, options?.provider].filter((v) => typeof v === 'string' && v !== '')
  for (const value of raw) {
    const lower = value.toLowerCase()
    for (const tok of tokensOf(lower, false)) terms.add(tok)
    // 按常见分隔符拆分：/ - _ . 空格，以及字母/数字边界（v4.1 → v4、1）
    for (const part of value.split(/[/_\-.:\s]+/)) {
      const t = part.toLowerCase()
      if (t.length >= 2) terms.add(t)
    }
    // 字母与数字边界：deepseekv41 → deepseek / v / 41
    for (const m of lower.matchAll(/([a-z]+)(\d+)/g)) {
      if (m[1].length >= 2) terms.add(m[1])
      if (m[2].length >= 1) terms.add(m[2])
    }
  }
  return terms
}

/**
 * 从宿主已注册的所有 provider / 模型目录枚举模型名称并提取白名单片段。
 * 覆盖“插件里配置的模型名称”（listModels 返回 id 与 name）。
 * 任一 API 异常安全降级；返回空集合时不影响调用方。
 */
export async function collectConfiguredModelTerms(llm, cfg) {
  const terms = new Set()
  if (!cfg?.autoAllowModelNames) return terms
  if (!llm || typeof llm.listProviders !== 'function') return terms
  try {
    const providers = await llm.listProviders()
    for (const provider of (providers ?? [])) {
      for (const t of tokensOf(provider?.id, false)) terms.add(t)
      for (const t of tokensOf(provider?.name, false)) terms.add(t)
      if (typeof llm.listModels !== 'function') continue
      try {
        const models = await llm.listModels(provider?.id)
        for (const model of (models ?? [])) {
          for (const t of tokensOf(model?.id, false)) terms.add(t)
          for (const t of tokensOf(model?.name, false)) terms.add(t)
          for (const t of modelTermsFrom({ model: model?.id, provider: provider?.id }, cfg)) terms.add(t)
        }
      } catch { /* 单个 provider 的模型发现失败不影响其它 */ }
    }
  } catch { /* llm 服务不可用时降级为空集合 */ }
  return terms
}

// --- 插件入口 ----------------------------------------------------------------------
/**
 * @param {any} ctx Cordis 插件上下文（宿主会注入 systemPrompt 服务）。
 * @param {any} rawConfig cordis.patch.yml 中 config 的原始值；可为 undefined。
 */
export function apply(ctx, rawConfig) {
  const hostConfig = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  // 用户持久化配置（设置面板保存 / 自动审理时选择“以后…”）叠加在宿主配置之上。
  const composeConfig = () => resolveConfig({ ...hostConfig, ...readUserConfig() })
  let cfg = composeConfig()
  /** @type {Map<string, { violations: Array<any>, consecutiveForced: number, totalViolations: number }>} */
  const states = new Map()
  /** 用户自定义白名单（持久化），增删后立即生效。 */
  let userAllowlist = readUserWhitelist()
  const refreshUserAllowlist = () => { userAllowlist = readUserWhitelist() }
  /** 自动审理记录（最近若干条），供设置页 / 状态查询展示。 */
  const reviewLog = []
  const REVIEW_LOG_LIMIT = 100
  const REVIEW_OUTCOME_LABELS = {
    'auto-force': '自动强制中文',
    allow: '放行（不强制）',
    ask: '审理中 / 等待用户选择',
    'user-force': '用户选择切换为中文',
    'user-allow': '用户确认继续',
    'user-cancel': '用户取消',
    'user-force-forever': '用户选择以后总是自动强制',
    'user-allow-forever': '用户选择以后不再询问（默认放行）',
    fallback: '无法询问用户 → 按降级策略处理',
  }

  // 自动发现其它插件名称与内部英文标识符 → 动态白名单。
  // tools/commands 变化后刷新；发现失败安全降级为空集合。
  let discoveredSet = new Set()
  // 已注册模型目录中的模型名（异步枚举），独立存放避免被同步刷新覆盖。
  let modelCatalogSet = new Set()
  const refreshModelCatalog = () => {
    if (!cfg.autoAllowModelNames) { modelCatalogSet = new Set(); return }
    try {
      const llm = readOptionalService(ctx, 'llm')
      collectConfiguredModelTerms(llm, cfg).then((set) => {
        if (set.size > 0) modelCatalogSet = set
      }).catch(() => { /* 已内部降级 */ })
    } catch { /* llm 服务不可用时跳过 */ }
  }
  const refreshDiscovered = () => {
    try {
      let base = new Set()
      if (cfg.autoAllowPluginNames || cfg.autoAllowDiskPluginNames) {
        base = discoverAllowTerms(
          cfg.autoAllowPluginNames ? ctx : undefined,
          undefined,
          cfg.autoAllowDiskPluginNames,
        )
      }
      // 用户自定义白名单合并进动态白名单（不覆盖内置/默认条目）
      for (const term of userAllowlist) base.add(term)
      discoveredSet = base
    } catch { discoveredSet = new Set() }
  }
  if (cfg.autoAllowPluginNames || cfg.autoAllowDiskPluginNames) {
    refreshDiscovered()
    try { ctx.on?.('tools/change', refreshDiscovered) } catch { /* 无事件服务时跳过 */ }
  }
  refreshModelCatalog()
  try { ctx.on?.('llm/adapters-updated', refreshModelCatalog) } catch { /* 无事件服务时跳过 */ }

  const now = () => Date.now()
  /**
   * 运行诊断日志：除宿主 logger 外，同时落盘到
   * <DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/runtime.log（超过上限自动滚动）。
   * 宿主的 logger 在桌面版里通常看不到输出；用户反馈“某模型仍用英文思考”时，
   * 这份日志能直接说明插件是否命中、为何放行（例如询问用户不可用的原因）。
   */
  const RUNTIME_LOG_LIMIT = 512 * 1024
  /**
   * 运行日志的合并写盘（省 token / 省 IO）：检测过程中的日志是诊断用的，
   * 每条都 mkdir + stat + append 会在长思考里产生大量同步磁盘操作。
   * 现在先攒在内存里，按 logFlushMs 合并成一次写入；进程退出时同步刷盘。
   */
  let runtimeLogPending = ''
  let runtimeLogTimer = null
  const flushRuntimeLog = () => {
    runtimeLogTimer = null
    const text = runtimeLogPending
    runtimeLogPending = ''
    if (text === '') return
    try {
      const configPath = configFile()
      if (configPath === null) return
      const dir = path.dirname(configPath)
      const file = path.join(dir, 'runtime.log')
      fs.mkdirSync(dir, { recursive: true })
      try {
        if (fs.statSync(file).size + text.length > RUNTIME_LOG_LIMIT) fs.renameSync(file, `${file}.old`)
      } catch { /* 文件不存在或滚动失败 */ }
      fs.appendFileSync(file, text, 'utf8')
    } catch { /* 写盘失败不影响主流程 */ }
  }
  function appendRuntimeLog(level, message) {
    try {
      runtimeLogPending += `${new Date(now()).toISOString()} [${level}] ${message}\n`
      if (cfg.logFlushMs <= 0) { flushRuntimeLog(); return }
      if (runtimeLogTimer === null) {
        runtimeLogTimer = setTimeout(flushRuntimeLog, cfg.logFlushMs)
        runtimeLogTimer.unref?.()
      }
    } catch { /* 写盘失败不影响主流程 */ }
  }
  // 每个宿主进程只挂一次 exit 刷盘，避免重复加载插件时堆叠监听器。
  try {
    if (typeof process === 'object' && process !== null && !process.__dshZhLanguageFlushHooked) {
      process.__dshZhLanguageFlushHooked = true
      process.once('exit', flushRuntimeLog)
    }
  } catch { /* 无 process 环境时跳过 */ }
  const log = (level, message) => {
    try {
      const logger = ctx?.logger
      if (logger && typeof logger[level] === 'function') logger[level](`[zh-language] ${message}`)
    } catch { /* 日志失败不影响主流程 */ }
    appendRuntimeLog(level, message)
  }

  /** 对外暴露的运行配置（不含函数/内部状态）。 */
  function publicConfig() {
    return {
      enabled: cfg.enabled,
      enforceAllModels: cfg.enforceAllModels,
      forceChineseThinking: cfg.forceChineseThinking,
      autoReview: cfg.autoReview,
      autoReviewForceOwnRatio: cfg.autoReviewForceOwnRatio,
      autoReviewMinCharFactor: cfg.autoReviewMinCharFactor,
      activeEnglishPolicy: cfg.activeEnglishPolicy,
      detectActiveEnglish: cfg.detectActiveEnglish,
      activeEnglishMinChars: cfg.activeEnglishMinChars,
      activeEnglishOwnRatio: cfg.activeEnglishOwnRatio,
      activeEnglishAskUser: cfg.activeEnglishAskUser,
      activeEnglishFallback: cfg.activeEnglishFallback,
      activeEnglishCheckOutput: cfg.activeEnglishCheckOutput,
      activeEnglishMaxRetries: cfg.activeEnglishMaxRetries,
      detectMath: cfg.detectMath,
      mathMinSymbols: cfg.mathMinSymbols,
      loopDetection: cfg.loopDetection,
      loopMinRepeats: cfg.loopMinRepeats,
      loopMaxStrips: cfg.loopMaxStrips,
      tokenSaver: cfg.tokenSaver,
    }
  }

  /** 校验并持久化用户配置补丁，随后立即重新组合配置（不用重启）。 */
  function applyUserConfigPatch(patch) {
    const checked = validateUserConfigPatch(patch)
    if (!checked.ok) return { ok: false, error: checked.errors.join('；'), config: publicConfig() }
    const next = { ...readUserConfig(), ...checked.patch }
    const written = writeUserConfig(next)
    if (!written.ok) return { ok: false, error: written.error, config: publicConfig() }
    cfg = composeConfig()
    log('info', `用户配置已保存并生效：${Object.keys(checked.patch).join(', ') || '（无变化）'}`)
    return { ok: true, config: publicConfig() }
  }

  /** 记录一次自动审理（返回对象可在流程中被补写 outcome/reason）。 */
  function recordReview(input) {
    const item = {
      at: now(),
      sessionId: input.sessionId,
      ownChars: input.ownChars,
      quotedChars: input.quotedChars,
      ownRatio: input.ownRatio,
      detail: input.detail ?? '',
      outcome: input.outcome,
      reason: input.reason ?? '',
    }
    reviewLog.push(item)
    if (reviewLog.length > REVIEW_LOG_LIMIT) reviewLog.splice(0, reviewLog.length - REVIEW_LOG_LIMIT)
    return item
  }

  function finalizeReview(review, outcome, reason) {
    if (review === undefined || review === null) return
    review.outcome = outcome
    review.reason = reason
    log('info', `自动审理：${REVIEW_OUTCOME_LABELS[outcome] ?? outcome}（${reason}）`)
  }

  function pruneViolations(state) {
    if (!(cfg.memoryTtlMs > 0)) {
      state.violations = []
      return
    }
    const cutoff = now() - cfg.memoryTtlMs
    state.violations = state.violations.filter((record) => record.at >= cutoff)
  }

  function sweepStates() {
    for (const [id, state] of states) {
      pruneViolations(state)
      if (state.consecutiveForced === 0 && state.violations.length === 0) states.delete(id)
    }
  }

  function getState(sessionId) {
    let state = states.get(sessionId)
    if (state === undefined) {
      if (states.size >= 500) sweepStates()
      state = { violations: [], consecutiveForced: 0, totalViolations: 0, loopStrips: 0 }
      states.set(sessionId, state)
    }
    return state
  }

  /** 记下这次违规，用作重试预算与后续步骤的“自我约束”。 */
  function recordViolation(sessionId, kind, english, repetition, reminder, foreign) {
    const state = getState(sessionId)
    pruneViolations(state)
    const at = now()
    let detail
    if (foreign && foreign.isNonChinese) {
      detail = `非中文语言思考（${foreign.languages.map((l) => `${l.name} ${l.chars} 字`).join('、')}）`
    } else if (english && english.violated) {
      detail = english.sentence
        ? `整句英文思考（英文占比 ${formatPercent(english.ratio)}）`
        : `英文思考倾向（英文占比 ${formatPercent(english.ratio)}，英文字母 ${english.enChars} / 中文字 ${english.cjk}）`
    } else {
      detail = `重复句子（“${repetition.unit.length > 24 ? `${repetition.unit.slice(0, 24)}…` : repetition.unit}”至少 ${repetition.count} 次）`
    }
    state.consecutiveForced += 1
    state.totalViolations += 1
    state.violations.push({
      kind, at, detail, reminder,
      languages: foreign?.languages?.map((l) => l.name) ?? [],
    })
    if (state.violations.length > cfg.memoryLimit) {
      state.violations.splice(0, state.violations.length - cfg.memoryLimit)
    }
    log('warn', `会话 ${sessionId} 第 ${state.consecutiveForced} 次触发强制中文思考：${detail}`)
    return { state, detail }
  }

  function buildFailureMessage(kind, state, detail) {
    return `强制中文思考保护：检测到${violationLabel(kind)}（${detail}）。本 step 已连续触发 ${state.consecutiveForced} 次，超过最大重试次数 ${cfg.maxRetries}，已停止重试。请稍后重试或调整强制中文思考插件的阈值/白名单配置。`
  }

  /** 动态提醒 + 自我约束（systemPrompt.context 的 text provider）。 */
  function reminderTextFor(sessionId) {
    if (!cfg.enabled || sessionId === undefined) return ''
    const state = states.get(sessionId)
    if (state === undefined) return ''
    pruneViolations(state)
    const latest = state.violations[state.violations.length - 1]
    if (latest === undefined) return ''
    // 简短的行动指令即可；不展示累计次数与详细英文占比，避免模型在思考里复述这些内容而再次触发。
    return [
      '<system-reminder>',
      '【强制中文思考】请使用简体中文进行所有内部思考；仅保留必要的技术标识符与缩写。不要重复同一句话。',
      ...(latest.kind === 'active_english'
        ? ['上一次自动审理发现 AI 主动使用英文，已要求改用简体中文重新思考。']
        : []),
      '</system-reminder>',
    ].join('\n')
  }

  // 1) 静态规则：system prompt section
  const systemPrompt = ctx?.systemPrompt
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    let order = -990
    try {
      const identity = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('HARNESS_IDENTITY')
        : undefined
      if (typeof identity === 'number' && Number.isFinite(identity)) order = identity + 10
    } catch { /* 使用字面量顺序 */ }
    systemPrompt.section({
      name: 'zh-language.rule',
      order,
      interpolate: false,
      text: () => (cfg.enabled ? buildRuleText(cfg) : ''),
    })
  }

  // 2) 动态提醒与自我约束：system prompt context（每次组装 / 重试都会重新求值）
  if (systemPrompt && typeof systemPrompt.context === 'function') {
    let order = 121
    try {
      const delegation = typeof systemPrompt.getContextOrder === 'function'
        ? systemPrompt.getContextOrder('SUBAGENT_DELEGATION')
        : undefined
      if (typeof delegation === 'number' && Number.isFinite(delegation)) order = delegation + 1
    } catch { /* 使用字面量顺序 */ }
    systemPrompt.context({
      name: 'zh-language.reminder',
      order,
      interpolate: false,
      required: true,
      text: (assembleContext) => reminderTextFor(assembleContext?.session?.id),
    })
  }

  // 3) 流式检查：只拦截“普通对话”请求（purpose 缺省且带 sessionId），不碰 compaction 等辅助调用
  ctx.on('llm/stream', (options, next) => {
    if (!cfg.enabled) return next()
    if (options?.purpose !== undefined) return next()
    if (typeof options?.sessionId !== 'string' || options.sessionId === '') return next()
    if (!cfg.enforceAllModels && !modelMatches(options, cfg.onlyModels)) return next()
    const downstream = next()
    const sessionId = options.sessionId
    // 当前请求的模型名自动加入白名单（每次请求重新提取，无需持久化）
    const requestAllowSet = modelTermsFrom(options, cfg)
    let effectiveAllowSet = new Set([...discoveredSet, ...modelCatalogSet, ...requestAllowSet])
    let allowSetStamp = `${discoveredSet.size}|${modelCatalogSet.size}|${requestAllowSet.size}`
    // 省 token：合并白名单只在动态部分变化时重建，同一 step 的多次检查复用同一份集合。
    const dynamicStamp = `${discoveredSet.size}|${modelCatalogSet.size}|${requestAllowSet.size}`
    if (dynamicStamp !== allowSetStamp) {
      allowSetStamp = dynamicStamp
      effectiveAllowSet = new Set([...discoveredSet, ...modelCatalogSet, ...requestAllowSet])
    }
    // 既有语料的英文短语：用于区分“AI 主动用英文”与“环境带入的英文”。
    const corpusPhrases = collectCorpusEnglishPhrases(options, cfg)

    return (async function* zhReasoningGuardStream() {
      const iterator = downstream[Symbol.asyncIterator]()
      const prose = createProseBuffer()
      const state = getState(sessionId)
      let rawTail = ''
      let totalChars = 0
      let lastCheck = 0
      let closed = false
      let pendingFailureChunk = null
      let intervenedThisStream = false
      /** AI 最终输出（text-delta）的散文缓冲，用于主动英文检测。 */
      const outputProse = createProseBuffer()
      /** 本次流是否已就“主动英文”询问过用户。 */
      let activeEnglishHandled = false
      /** 本次流是否已记录过数学检测日志。 */
      let mathLogged = false
      /** 循环思考删除：从该位置起的思考属于已确认的循环重复，不再下发，只保留第一次出现。 */
      let suppressStart = -1
      let suppressChunk = false

      const makeFailureChunk = (code, message) => ({
        type: 'finish',
        reason: { kind: 'error', failure: { code, message } },
      })

      try {
        for (;;) {
          const step = await iterator.next()
          if (step.done) {
            closed = true
            break
          }
          const chunk = step.value
          suppressChunk = false

          if (chunk !== null && chunk !== undefined && chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
            const text = chunk.text
            totalChars += text.length
            rawTail += text
            if (rawTail.length > cfg.repeatWindowChars * 2) rawTail = rawTail.slice(-cfg.repeatWindowChars)
            prose.append(text)
            if (cfg.loopDetection && !prose.inFence()) {
              const loopWindow = rawTail.slice(-cfg.repeatWindowChars)
              const stripped = stripLoopedTail(loopWindow, cfg)
              if (stripped.mode === 'cycle' && stripped.removed > 0) {
                const suppressLen = stripped.removed
                suppressStart = rawTail.length - suppressLen
                suppressChunk = true
                state.loopStrips = (state.loopStrips ?? 0) + 1
                log('warn', `会话 ${sessionId} 检测到循环思考（${stripped.mode}，单元「${stripped.unit}」连续重复 ${stripped.count} 次），自动删除 ${suppressLen} 个字符，只保留一次`)
                if (state.loopStrips >= cfg.loopMaxStrips) {
                  pendingFailureChunk = makeFailureChunk(
                    cfg.failureCode,
                    `检测到循环思考：单元「${stripped.unit}」连续重复 ${stripped.count} 次。请立即停止重复，改用简体中文继续推进，不要重复之前的思考内容。`,
                  )
                  intervenedThisStream = true
                  break
                }
                rawTail = rawTail.slice(0, Math.max(0, rawTail.length - suppressLen))
              } else if (suppressStart >= 0) {
                suppressStart = -1
                suppressChunk = false
              }
            }

            if (totalChars >= cfg.minReasoningChars && totalChars - lastCheck >= cfg.checkIntervalChars) {
              lastCheck = totalChars
              const proseWindow = prose.current().slice(-cfg.analysisWindowChars)
              if (cfg.detectMath && !mathLogged) {
                const mathNow = detectMath(proseWindow, cfg)
                if (mathNow.detected) {
                  mathLogged = true
                  log('info', `会话 ${sessionId} 检测到数学内容：运算 ${mathNow.operationCount} 处、符号 ${mathNow.symbolCount} 个（${mathNow.symbols.slice(0, 12).join(' ')}${mathNow.operations[0] ? '；例：' + mathNow.operations[0] : ''}），数学部分不计入英文思考`)
                }
              }
              // 英文来源判别先于形态判定：
              //   1) 引用既有语料（提示词模板 / 系统消息 / 工具返回 / 第三方内容）的英文
              //      不计入“英语思考”，不会进入这条流程；
              //   2) AI 自主产生的英文一旦命中“主动英文”，也不在普通“英语思考”流程里
              //      中断/记录，而是保留证据，等流结束后走“主动英文”询问流程
              //      （切换为中文 / 确认继续 / 取消）。
              // 启用 detectActiveEnglish 时，英文部分的处置完全由来源判别决定；
              // 重复（repetition）与非中文语言（foreign）等原有流程保持不变。
              let english = analyzeEnglish(
                proseWindow,
                cfg,
                effectiveAllowSet,
                cfg.detectActiveEnglish ? corpusPhrases : undefined,
              )
              let earlyActiveEnglish = null
              if (cfg.detectActiveEnglish) {
                const source = detectActiveEnglish(proseWindow, cfg, effectiveAllowSet, corpusPhrases)
                if (english.violated) english = { ...english, violated: false, sentence: null }
                // 流式早停：只要已经能确认“AI 正在自主用英文思考”，且按当前策略应当强制中文，
                // 就立即中断这一流并请求模型用中文重来——不等整段思考结束。
                // 其他模型（非 DeepSeek 系列）的英文思考常常整段流出；等流结束再处理时，
                // 用户已经看到整段英文（甚至已经手动中止），重试也就来不及了。
                if (source.active && cfg.forceChineseThinking !== false && cfg.activeEnglishPolicy !== 'allow') {
                  const autoForceByPolicy = cfg.activeEnglishPolicy === 'force'
                  const strongEvidence = cfg.autoReview
                    && source.ownChars >= cfg.activeEnglishMinChars * cfg.autoReviewMinCharFactor
                    && source.ownRatio >= cfg.autoReviewForceOwnRatio
                  if (autoForceByPolicy || strongEvidence) earlyActiveEnglish = source
                }
              }
              if (earlyActiveEnglish !== null && pendingFailureChunk === null) {
                // 复用“主动英文”的独立预算与失败码：agent/request-error 按 activeEnglishMaxRetries
                // 决定重试；普通“英语思考”的预算（consecutiveForced/maxRetries）不受影响。
                const source = earlyActiveEnglish
                const detail = `AI 自主生成英文 ${source.ownChars} 个字母（占本次英文 ${formatPercent(source.ownRatio)}，占整段 ${formatPercent(source.ownShare)}），示例：${source.sample || '—'}`
                log('warn', `会话 ${sessionId} 流式检测到 AI 主动使用英文（${detail}），立即中断并强制中文重试`)
                const review = recordReview({
                  sessionId, ownChars: source.ownChars, quotedChars: source.quotedChars, ownRatio: source.ownRatio, detail,
                  outcome: 'auto-force', reason: '开始流式自动审理',
                })
                finalizeReview(review, 'auto-force', '流式检测：不等整段思考结束，证据已足够，立即强制中文')
                recordActiveEnglishViolation(state, detail)
                pendingFailureChunk = makeFailureChunk(
                  cfg.activeEnglishFailureCode,
                  `AI 正在用英文思考（${detail}）。请立刻改用简体中文继续思考，不要重复之前的英文内容。`,
                )
                intervenedThisStream = true
                break
              }
              const repetition = analyzeRepetition(rawTail.slice(-cfg.repeatWindowChars), cfg)
              const foreign = detectNonChineseLanguage(proseWindow, cfg)
              if (english.violated || repetition.violated || foreign.isNonChinese) {
                let kind
                if (foreign.isNonChinese) {
                  kind = english.violated ? 'foreign_english'
                    : repetition.violated ? 'foreign_repetition' : 'foreign'
                } else {
                  kind = english.violated ? (repetition.violated ? 'both' : 'english') : 'repetition'
                }
                const reminder = buildReminder(kind, english, repetition, foreign)
                // remind 模式：只记一次并让本次思考自然完成，提醒在“下一次”请求注入。
                // 这样不会形成“检测→中断重试→模型提及英文条款→再次检测”的正反馈循环。
                if (cfg.interveneMode === 'remind') {
                  if (!intervenedThisStream) {
                    recordViolation(sessionId, kind, english, repetition, reminder, foreign)
                    intervenedThisStream = true
                    log('warn', `会话 ${sessionId} 检测到${violationLabel(kind)}（温和提醒，不中断当前生成）`)
                  }
                  lastCheck = totalChars + cfg.checkIntervalChars * 3
                } else {
                  // restart 模式：每个流最多干预一次，且受冷却期限制
                  const lastAt = state.lastInterveneAt ?? 0
                  const withinCooldown = cfg.cooldownMs > 0 && (now() - lastAt) < cfg.cooldownMs
                  if (!intervenedThisStream && !withinCooldown) {
                    const { state: nextState, detail } = recordViolation(sessionId, kind, english, repetition, reminder, foreign)
                    nextState.lastInterveneAt = now()
                    intervenedThisStream = true
                    pendingFailureChunk = {
                      type: 'finish',
                      reason: { kind: 'error', failure: { code: cfg.failureCode, message: buildFailureMessage(kind, nextState, detail) } },
                    }
                    break
                  }
                }
              }
            }
          } else if (cfg.detectActiveEnglish && cfg.activeEnglishCheckOutput
            && chunk !== null && chunk !== undefined
            && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            // AI 最终输出也参与“主动英文”检测：AI 主动用英文作答同样是主动行为。
            outputProse.append(chunk.text)
          } else if (cfg.detectActiveEnglish
            && chunk !== null && chunk !== undefined
            && chunk.type === 'reasoning' && typeof chunk.text === 'string') {
            // 个别提供方以整段 reasoning 块（非 delta）返回推理内容：纳入汇总级检测。
            const text = chunk.text
            totalChars += text.length
            rawTail += text
            if (rawTail.length > cfg.repeatWindowChars * 2) rawTail = rawTail.slice(-cfg.repeatWindowChars)
            prose.append(text)
          } else if (chunk !== null && chunk !== undefined && chunk.type === 'finish') {
            // 正常（非错误）结束：这一 step 的强制重试预算重置；违规记录保留用于后续自我约束
            if (chunk.reason?.kind !== 'error') state.consecutiveForced = 0
            state.loopStrips = 0
          }

          if (!suppressChunk) yield chunk
        }
      } finally {
        if (!closed) {
          try {
            await iterator.return?.()
          } catch { /* 下游清理失败不影响结果 */ }
        }
      }

      // 3.5) 主动英文检测：先于“英语思考”流程判定。
      // 只有 AI 自主产生的英文才会进入这条分支；引用环境既有语料的英文直接跳过。
      // 若本流已经因“英语思考/重复/外语”产生了失败，则不再追问用户——
      // 避免同一轮里既中断又弹问，且失败码不能被覆盖成主动英文码（两套预算彼此独立）。
      if (cfg.detectActiveEnglish && !activeEnglishHandled && pendingFailureChunk === null) {
        // 插件自身的检测失败不能打断模型生成：异常在这里收敛为“不干预”。
        let decision = { action: 'none' }
        try {
          decision = await evaluateActiveEnglish({
            ctx,
            cfg,
            sessionId,
            state,
            // 汇总级检测：用整段 reasoning / 输出文本再判一次。
            // 覆盖短思考（不足 minReasoningChars）、末段不足检查间隔、整段返回等流式周期检查漏掉的场景。
            reasoningWindow: prose.current(),
            outputWindow: cfg.activeEnglishCheckOutput
              ? outputProse.current()
              : '',
            effectiveAllowSet,
            corpusPhrases,
            log,
          })
        } catch (error) {
          log('warn', `会话 ${sessionId} 主动英文检测失败，已忽略本次干预：${String(error?.message ?? error)}`)
        }
        activeEnglishHandled = true
        if (decision.action === 'abort') {
          // 用户选择“取消”：合成失败 chunk，该 code 不参与重试，直接结束本轮。
          pendingFailureChunk = makeFailureChunk(
            cfg.activeEnglishCancelCode,
            decision.message ?? 'AI 主动使用英文，已按用户要求取消本次生成。',
          )
        } else if (decision.action === 'retry') {
          // 用户要求切换为中文 / 降级策略为 interrupt：中断并请求重试。
          pendingFailureChunk = makeFailureChunk(
            cfg.activeEnglishFailureCode,
            decision.message ?? 'AI 主动使用英文，已请求重试。',
          )
        }
      }

      if (pendingFailureChunk !== null) {
        log('warn', `会话 ${sessionId} 中断当前生成并请求重试：${pendingFailureChunk.reason.failure.message}`)
        yield pendingFailureChunk
      }
    })()
  })

  // 3.6) 失败后的重试决策：
  //   - cfg.failureCode：普通“英语思考/重复/外语”违规，仅在 restart 模式下重试；
  //   - cfg.activeEnglishFailureCode：AI 主动使用英文，可用独立预算重试；
  //   - cfg.activeEnglishCancelCode：用户主动取消，永不重试。
  ctx.on('agent/request-error', async (payload, next) => {
    if (!cfg.enabled) return next()
    const code = payload?.failure?.code
    if (typeof code !== 'string' || code === '') return next()
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId !== 'string') return next()
    const state = states.get(sessionId)
    if (state === undefined) return next()

    // 用户主动取消：不重试，本轮直接结束。
    if (code === cfg.activeEnglishCancelCode) {
      log('info', `会话 ${sessionId} 用户取消了本次生成（主动英文），不重试`)
      return next()
    }

    // AI 主动英文：独立的强制重试预算。
    if (code === cfg.activeEnglishFailureCode) {
      const forced = state.activeEnglishForced ?? 0
      if (forced > 0 && forced <= cfg.activeEnglishMaxRetries) {
        log('info', `会话 ${sessionId} 主动英文触发强制重试（第 ${forced}/${cfg.activeEnglishMaxRetries} 次）`)
        return { kind: 'retry' }
      }
      log('warn', `会话 ${sessionId} 主动英文强制重试次数已达上限（${cfg.activeEnglishMaxRetries}），不再重试`)
      return next()
    }

    // 普通英文思考/重复/外语违规：只有 restart 模式才会产生这种失败。
    if (code !== cfg.failureCode) return next()
    if (cfg.interveneMode !== 'restart') return next()
    if (state.consecutiveForced <= 0) return next()
    if (state.consecutiveForced <= cfg.maxRetries) {
      log('info', `会话 ${sessionId} 触发强制重试（第 ${state.consecutiveForced}/${cfg.maxRetries} 次）`)
      return { kind: 'retry' }
    }
    log('warn', `会话 ${sessionId} 强制重试次数已达上限（${cfg.maxRetries}），不再重试`)
    return next()
  }, { prepend: true })

  /**
   * 主动英文检测与用户确认。
   * 判定只统计 AI 自主产生的英文（自然英文词，排除白名单术语/缩写/代码标识符/专有名词/虚词）；
   * 环境带入的英文（提示词模板、系统消息、工具返回、第三方内容）不计入，也不警告。
   *
   * 返回 { action: 'none' | 'abort' | 'retry', message? }：
   *   'none'  = 不干预（未命中 / 用户确认继续 / 已忽略）
   *   'abort' = 用户取消 → 中止本次生成
   *   'retry' = 降级策略要求中断重试
   */
  async function evaluateActiveEnglish(input) {
    const { cfg: localCfg, sessionId: sid, state: sessState } = input
    if (!localCfg.detectActiveEnglish) return { action: 'none' }
    // 用户已在有效期内确认过继续 → 不再询问、不再干预
    const allowUntil = sessState?.activeEnglishAllowUntil ?? 0
    if (allowUntil > now()) return { action: 'none' }

    const windows = []
    if (input.reasoningWindow) windows.push(input.reasoningWindow)
    if (input.outputWindow) windows.push(input.outputWindow)
    if (windows.length === 0) return { action: 'none' }

    let ownChars = 0
    let quotedChars = 0
    let sample = ''
    let activeHit = false
    for (const window of windows) {
      const result = detectActiveEnglish(window, localCfg, input.effectiveAllowSet, input.corpusPhrases)
      if (result.active) activeHit = true
      ownChars += result.ownChars
      quotedChars += result.quotedChars
      if (sample === '') sample = result.sample
    }
    const totalChars = ownChars + quotedChars
    const ownRatio = totalChars > 0 ? ownChars / totalChars : 0
    // 必须至少有一个窗口通过 detectActiveEnglish 的整段构成门控（中文为主体时夹带的
    // 英文技术词不算），再叠加原有的总量 / 占比阈值。
    if (!activeHit || ownChars < localCfg.activeEnglishMinChars || ownRatio < localCfg.activeEnglishOwnRatio) {
      return { action: 'none' }
    }

    const detail = `AI 自主生成英文 ${ownChars} 个字母（占本次英文 ${formatPercent(ownRatio)}），示例：${sample || '—'}`
    log('warn', `会话 ${sid} 检测到 AI 主动使用英文：${detail}`)
    // 每一轮“自动审理”都留一条可查记录；outcome / reason 随后由各分支补写。
    const review = recordReview({
      sessionId: sid, ownChars, quotedChars, ownRatio, detail, outcome: 'ask', reason: '开始自动审理',
    })

    // 自动审理机制：开始审理时先自动确认“是否强制要求 AI 模型使用中文思考”。
    //   1) 全局强制开关关闭 → 不强制（放行，不询问）；
    //   2) 用户持久选择 activeEnglishPolicy='allow' → 放行（不再询问）；
    //   3) 用户持久选择 activeEnglishPolicy='force' → 自动强制（不再询问）；
    //   4) 证据明确（自主英文占比高且数量充足）→ 自动判定“应当强制”，等价于用户选择“切换为中文”；
    //   5) 证据不足以自动裁决、拿不准主意 → 才交给用户选择。
    if (localCfg.forceChineseThinking === false) {
      log('info', `会话 ${sid} 自动审理：未启用“强制中文思考”，放行本次英文`)
      finalizeReview(review, 'allow', 'forceChineseThinking=false（不强制）')
      return { action: 'none' }
    }
    if (localCfg.activeEnglishPolicy === 'allow') {
      log('info', `会话 ${sid} 自动审理：用户已选择“以后不再询问（默认放行）”，本次放行`)
      finalizeReview(review, 'allow', '用户持久选择：以后不再询问（默认放行）')
      return { action: 'none' }
    }
    if (localCfg.activeEnglishPolicy === 'force') {
      log('warn', `会话 ${sid} 自动审理：用户已选择“以后总是自动强制”，直接强制中文`)
      finalizeReview(review, 'auto-force', '用户持久选择：以后总是自动强制')
      recordActiveEnglishViolation(sessState, detail)
      return { action: 'retry', message: `AI 主动使用英文，按用户的持久选择自动强制使用中文思考（${detail}）。` }
    }
    if (localCfg.autoReview) {
      const strongEvidence = ownChars >= localCfg.activeEnglishMinChars * localCfg.autoReviewMinCharFactor
        && ownRatio >= localCfg.autoReviewForceOwnRatio
      if (strongEvidence) {
        log('warn', `会话 ${sid} 自动审理：自主英文 ${ownChars} 字母、占比 ${formatPercent(ownRatio)} → 明确应当强制中文，自动切换并请求重试`)
        finalizeReview(review, 'auto-force', `证据明确：自主英文 ${ownChars} 字母（≥ ${localCfg.activeEnglishMinChars * localCfg.autoReviewMinCharFactor}）且占比 ${formatPercent(ownRatio)}（≥ ${formatPercent(localCfg.autoReviewForceOwnRatio)}）`)
        recordActiveEnglishViolation(sessState, detail)
        return {
          action: 'retry',
          message: `AI 主动使用英文，自动审理判定应强制使用中文思考（${detail}）。`,
        }
      }
      log('info', `会话 ${sid} 自动审理：自主英文 ${ownChars} 字母、占比 ${formatPercent(ownRatio)} 未达自动强制标准 → 拿不准，交由用户选择`)
      finalizeReview(review, 'ask', '证据未达自动强制标准，交由用户选择')
    }

    // 1) 尝试询问用户
    if (localCfg.activeEnglishAskUser) {
      const forceThresholdChars = localCfg.activeEnglishMinChars * localCfg.autoReviewMinCharFactor
      const answer = await askUserAboutActiveEnglish(
        ctx, localCfg, sid, detail, ownChars, ownRatio, forceThresholdChars, localCfg.autoReview,
      )
      if (answer.kind === 'switch-chinese') {
        // 用户要求切换为中文：中断当前生成并请求重试（由 agent/request-error 处理）
        finalizeReview(review, 'user-force', '用户选择：切换为中文')
        recordActiveEnglishViolation(sessState, detail)
        return { action: 'retry', message: `AI 主动使用英文，用户要求切换为中文重新生成（${detail}）。` }
      }
      if (answer.kind === 'continue') {
        // 用户确认继续：在有效期内不再干预
        finalizeReview(review, 'user-allow', '用户选择：确认继续')
        sessState.activeEnglishAllowUntil = now() + localCfg.activeEnglishAllowDurationMs
        log('info', `会话 ${sid} 用户确认继续使用英文，${Math.round(localCfg.activeEnglishAllowDurationMs / 1000)} 秒内不再干预`)
        return { action: 'none' }
      }
      if (answer.kind === 'cancel') {
        finalizeReview(review, 'user-cancel', '用户选择：取消')
        recordActiveEnglishViolation(sessState, detail)
        return { action: 'abort', message: `AI 主动使用英文，用户已取消本次生成（${detail}）。` }
      }
      if (answer.kind === 'policy') {
        // 用户选择“以后总是自动强制 / 以后不再询问（默认放行）”：持久保存到插件配置，立即生效。
        const applied = applyUserConfigPatch({ activeEnglishPolicy: answer.policy })
        if (!applied.ok) {
          log('warn', `会话 ${sid} 保存持久选择失败：${applied.error}`)
          finalizeReview(review, 'user-allow', `保存持久选择失败（${applied.error}），本次按确认继续处理`)
          return { action: 'none' }
        }
        if (answer.policy === 'force') {
          finalizeReview(review, 'user-force-forever', '用户选择：以后总是自动强制（已持久保存）')
          recordActiveEnglishViolation(sessState, detail)
          return { action: 'retry', message: `AI 主动使用英文，用户已选择以后总是自动强制使用中文思考（${detail}）。` }
        }
        finalizeReview(review, 'user-allow-forever', '用户选择：以后不再询问（默认放行，已持久保存）')
        log('info', `会话 ${sid} 已保存持久选择“以后不再询问（默认放行）”，本次放行`)
        return { action: 'none' }
      }
      // 'unavailable'：无法询问用户。子代理场景（DELEGATED_CALLER / CALLER_NOT_LIVE）属于正常情况——
      // 子代理不能弹问，按“自动强制中文”处理；其余原因按降级策略处理。
      if (answer.kind === 'unavailable') {
        const delegated = answer.reason === 'DELEGATED_CALLER' || answer.reason === 'CALLER_NOT_LIVE'
        if (delegated) {
          log('warn', `会话 ${sid} 主动英文确认无法询问用户（${answer.reason}），子代理场景改为自动强制中文`)
          finalizeReview(review, 'auto-force', `无法询问用户（${answer.reason}）→ 子代理默认自动强制`)
          recordActiveEnglishViolation(sessState, detail)
          return { action: 'retry', message: `AI 主动使用英文；无法询问用户（${answer.reason}），已按子代理默认策略自动强制使用中文思考（${detail}）。` }
        }
        log('info', `会话 ${sid} 主动英文确认无法询问用户（${answer.reason ?? '未知原因'}），按降级策略处理`)
        finalizeReview(review, 'fallback', `无法询问用户（${answer.reason ?? '未知原因'}）→ 降级策略 ${localCfg.activeEnglishFallback}`)
        return applyActiveEnglishFallback(localCfg, sessState, detail)
      }
    }

    // 2) 不询问用户（或询问失败）→ 降级策略
    if (review.outcome === 'ask') {
      finalizeReview(review, 'fallback', `不询问用户 → 降级策略 ${localCfg.activeEnglishFallback}`)
    }
    return applyActiveEnglishFallback(localCfg, sessState, detail)
  }

  function recordActiveEnglishViolation(sessState, detail) {
    if (!sessState) return
    // 注意：这里**不**动 consecutiveForced。
    // 普通“英语思考/重复/外语”违规与“AI 主动用英文”是两条独立的强制路径，
    // 各自有独立的重试预算（maxRetries 与 activeEnglishMaxRetries），
    // 共用一个计数会让两边互相抢预算、导致其中一条永远得不到重试。
    sessState.activeEnglishForced = (sessState.activeEnglishForced ?? 0) + 1
    sessState.totalViolations = (sessState.totalViolations ?? 0) + 1
    sessState.violations = sessState.violations ?? []
    sessState.violations.push({
      kind: 'active_english',
      at: now(),
      detail: `AI 主动使用英文（${detail}）`,
      reminder: 'AI 主动使用英文',
      languages: [],
    })
    if (sessState.violations.length > cfg.memoryLimit) {
      sessState.violations.splice(0, sessState.violations.length - cfg.memoryLimit)
    }
  }

  function applyActiveEnglishFallback(localCfg, sessState, detail) {
    if (localCfg.activeEnglishFallback === 'ignore') return { action: 'none' }
    if (localCfg.activeEnglishFallback === 'interrupt') {
      recordActiveEnglishViolation(sessState, detail)
      return { action: 'retry', message: `AI 主动使用英文（${detail}）。` }
    }
    // remind：只记录 + 在下一次请求注入温和提醒，不中断当前生成
    recordActiveEnglishViolation(sessState, detail)
    return { action: 'none' }
  }

  /**
   * 通过 userQuestions 服务询问用户。
   * 需要一个“存活的 root agent”，否则宿主会以 CALLER_NOT_LIVE / DELEGATED_CALLER 拒绝。
   * 超时交给宿主（timeoutMs），超时抛 ASK_TIMED_OUT，按降级策略处理。
   */
  async function askUserAboutActiveEnglish(
    hostCtx, localCfg, sid, detail, ownChars, ownRatio, forceThresholdChars, autoReviewOn,
  ) {
    try {
      // userQuestions / agents 是可选服务：用 get() 读取，不做会触发 Cordis inject 检查的属性访问。
      const questions = readOptionalService(hostCtx, 'userQuestions')
      if (!questions || typeof questions.ask !== 'function') {
        return { kind: 'unavailable', reason: 'userQuestions 服务不可用' }
      }
      const agents = readOptionalService(hostCtx, 'agents')
      const agent = typeof agents?.get === 'function' ? agents.get(sid) : undefined
      if (agent === undefined) {
        return { kind: 'unavailable', reason: '未找到存活的会话代理' }
      }
      const answer = await questions.ask({
        questions: [
          {
            id: 'zh_active_english',
            header: 'AI 主动使用英文',
            question: '检测到 AI 主动使用英文（由 AI 自主生成，非环境带入）。请选择处理方式。',
            detail: [
              `自主英文 ${detail}。`,
              autoReviewOn
                ? `自动强制标准：自主英文 ≥ ${forceThresholdChars} 字母且占比 ≥ ${formatPercent(localCfg.autoReviewForceOwnRatio)}；本次属于拿不准，交由你决定。`
                : '当前已关闭自动审理，交由你决定。',
              '也可选择“以后总是自动强制”或“以后不再询问（默认放行）”，该选择会保存到插件配置，之后不再询问。',
            ].join('\n'),
            options: [
              { label: '切换为中文', description: '中断当前生成，并要求 AI 用简体中文重新回答' },
              { label: '确认继续', description: '允许本次继续使用英文，短时间内不再询问' },
              { label: '取消', description: '中止本次生成，不再重试' },
              { label: '以后总是自动强制', description: '记住此选择：以后检测到 AI 主动使用英文，不再询问，直接要求用中文重新思考' },
              { label: '以后不再询问（默认放行）', description: '记住此选择：以后检测到 AI 主动使用英文，不再询问，也不强制' },
            ],
          },
        ],
        agent,
        timeoutMs: localCfg.activeEnglishAskTimeoutMs,
      })
      const selected = answer?.answers?.[0]?.selected ?? []
      const first = selected[0] ?? ''
      if (first === '切换为中文') return { kind: 'switch-chinese' }
      if (first === '确认继续') return { kind: 'continue' }
      if (first === '取消') return { kind: 'cancel' }
      if (first === '以后总是自动强制') return { kind: 'policy', policy: 'force' }
      if (first === '以后不再询问（默认放行）') return { kind: 'policy', policy: 'allow' }
      // 用户跳过 / 自定义回答：按“确认继续”处理，避免卡住生成
      return { kind: 'continue' }
    } catch (error) {
      const code = error?.code
      if (code === 'ASK_ABORTED' || code === 'ASK_TIMED_OUT') {
        return { kind: 'unavailable', reason: code }
      }
      if (code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER') {
        return { kind: 'unavailable', reason: code }
      }
      return { kind: 'unavailable', reason: String(error?.message ?? error) }
    }
  }

  // 5) 新 step 开始：清空本 step 的强制重试预算（违规记录仍保留，TTL 内继续自我约束）
  ctx.on('agent/pre-step', async (payload, next) => {
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId === 'string') {
      const state = states.get(sessionId)
      if (state !== undefined) {
        state.consecutiveForced = 0
        state.activeEnglishForced = 0
        state.loopStrips = 0
        pruneViolations(state)
      }
    }
    return next()
  }, { prepend: true })

  // 6) 用户白名单管理：斜杠命令（ Host 入口）
  //    /zh-white add <term>   添加（校验后持久化，立即生效）
  //    /zh-white remove <term> 删除（立即生效）
  //    /zh-white list          查看当前所有条目
  const applyMutation = (op, value) => {
    const result = mutateUserWhitelist(op, value)
    if (result.ok) {
      refreshUserAllowlist()
      refreshDiscovered()
    }
    return result
  }
  const formatList = (terms) => terms.length === 0
    ? '用户白名单当前为空。'
    : `用户白名单（${terms.length} 条）：\n- ${terms.join('\n- ')}`

  try {
    const commands = ctx.commands ?? ctx.get?.('commands')
    if (commands && typeof commands.register === 'function') {
      ctx.effect(() => commands.register({
        name: 'zh-white',
        description: '管理强制中文思考的用户白名单：add/remove/list <术语>',
        input: { hint: 'add <术语> | remove <术语> | list' },
        handler: (invocation) => {
          const raw = String(invocation?.rawInput ?? '').trim()
          const [op, ...rest] = raw.split(/\s+/)
          const value = rest.join(' ')
          const action = (op ?? '').toLowerCase()
          if (action === 'add' || action === 'remove') {
            if (value.trim() === '') {
              return { kind: 'error', text: `缺少条目。用法：/zh-white ${action} <术语>` }
            }
            const result = applyMutation(action, value)
            return result.ok
              ? { kind: 'success', text: `${result.message}\n\n${formatList(result.terms)}` }
              : { kind: 'error', text: result.message }
          }
          if (action === 'list' || action === '') {
            return { kind: 'success', text: formatList(userAllowlist) }
          }
          return { kind: 'error', text: '未知操作。可用：add / remove / list' }
        },
      }), 'dsh-zh-language: whitelist command')
    }
  } catch (error) {
    log('warn', `注册白名单命令失败：${String(error?.message ?? error)}`)
  }

  // 7) 用户白名单管理：Web API 路由（供设置页调用）
  try {
    const connection = ctx.connection ?? ctx.get?.('connection')
    if (connection?.fetch && typeof connection.fetch.register === 'function') {
      ctx.effect(() => connection.fetch.register({
        path: '/api/zh-language/whitelist',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return Response.json({ ok: true, terms: readUserWhitelist() })
          }
          let payload
          try { payload = await request.json() } catch {
            return Response.json({ ok: false, error: '请求不是有效 JSON' }, { status: 400 })
          }
          const op = String(payload?.op ?? '').toLowerCase()
          const value = payload?.value
          if (op !== 'add' && op !== 'remove') {
            return Response.json({ ok: false, error: 'op 必须是 add 或 remove' }, { status: 400 })
          }
          const result = applyMutation(op, value)
          return Response.json(
            result.ok ? { ok: true, terms: result.terms, message: result.message }
                      : { ok: false, error: result.message, terms: result.terms },
            { status: result.ok ? 200 : 400 },
          )
        },
      }), 'dsh-zh-language: whitelist API')
    }
  } catch (error) {
    log('warn', `注册白名单 API 失败：${String(error?.message ?? error)}`)
  }

  // 8) 运行配置 + 自动审理记录：Web API（供设置页读写；保存即生效）
  try {
    const connection = ctx.connection ?? ctx.get?.('connection')
    if (connection?.fetch && typeof connection.fetch.register === 'function') {
      ctx.effect(() => connection.fetch.register({
        path: '/api/zh-language/config',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return Response.json({
              ok: true,
              config: publicConfig(),
              reviews: reviewLog.slice(-20),
              outcomes: REVIEW_OUTCOME_LABELS,
            })
          }
          let payload
          try { payload = await request.json() } catch {
            return Response.json({ ok: false, error: '请求不是有效 JSON' }, { status: 400 })
          }
          // 兼容两种提交形式：{ patch: {...} } 或直接把配置键放在顶层。
          const patch = payload !== null && typeof payload === 'object' && payload.patch !== null
            && typeof payload.patch === 'object' && !Array.isArray(payload.patch)
            ? payload.patch
            : payload
          const result = applyUserConfigPatch(patch)
          return Response.json(
            result.ok
              ? { ok: true, config: result.config, message: '配置已保存并立即生效' }
              : { ok: false, error: result.error, config: result.config },
            { status: result.ok ? 200 : 400 },
          )
        },
      }), 'dsh-zh-language: config API')
    }
  } catch (error) {
    log('warn', `注册配置 API 失败：${String(error?.message ?? error)}`)
  }
}

