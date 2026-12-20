// 强制中文思考插件 —— 自动化测试（node --test 兼容的最简自实现，零依赖）
// 运行：node test/guard.test.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  apply,
  inject,
  resolveConfig,
  analyzeEnglish,
  analyzeRepetition,
  analyzeLoop,
  stripLoopedTail,
  buildReminder,
  DEFAULT_ALLOWED_TERMS,
  discoverAllowTerms,
  discoverDiskPluginNames,
  isCodeLanguage,
  detectMath,
  detectNonChineseLanguage,
  foreignReminderFor,
  normalizeUserTerm,
  mutateUserWhitelist,
  readUserWhitelist,
  modelTermsFrom,
  collectConfiguredModelTerms,
  collectCorpusEnglishPhrases,
  detectActiveEnglish,
  englishTokenRuns,
  buildRuleText,
  validateUserConfigPatch,
  readUserConfig,
  writeUserConfig,
  configFile,
  USER_CONFIG_KEYS,
  ACTIVE_ENGLISH_POLICIES,
} from '../index.js'

// 测试隔离：白名单与用户配置都落在一次性临时 profile 目录，避免读写真实工作环境。
process.env.DSH_PROFILE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-guard-profile-'))
const TEST_PROFILE_DIR = process.env.DSH_PROFILE_DIR
/** 清除测试 profile 里持久化的用户配置（用于测试之间互不影响）。 */
const resetUserConfig = () => {
  const file = configFile(TEST_PROFILE_DIR)
  if (file && fs.existsSync(file)) fs.rmSync(file)
}

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failed += 1
    console.error(`  ✗ ${name}`)
    console.error(String(error?.stack || error).split('\n').slice(0, 8).join('\n'))
  }
}

// ---------------------------------------------------------------------------
// 测试用宿主替身：捕获事件监听器与 systemPrompt 注册项
// ---------------------------------------------------------------------------
function createHarness(rawConfig, services = {}, options = {}) {
  const listeners = new Map()
  const sections = new Map()
  const contexts = new Map()
  const logs = []
  const baseCtx = {
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
    },
    systemPrompt: {
      getSectionOrder: (name) => ({ DEPLOYMENT_PERSONA_SUFFIX: 10200 }[name] ?? 100),
      getContextOrder: (name) => ({ SUBAGENT_DELEGATION: 120 }[name] ?? 100),
      section: (section) => {
        sections.set(section.name, section)
        return () => sections.delete(section.name)
      },
      context: (context) => {
        contexts.set(context.name, context)
        return () => contexts.delete(context.name)
      },
    },
    on: (name, listener, options) => {
      const list = listeners.get(name) ?? []
      if (options?.prepend) list.unshift(listener)
      else list.push(listener)
      listeners.set(name, list)
      return () => {
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      }
    },
    // 真实 Cordis 中可选服务通过 ctx.get(name) 读取（未 inject 的属性访问会抛错）。
    get: (name) => services[name],
    ...services,
  }
  // strictCordisServices=true 时模拟 Cordis 4 的 inject 检查：
  // 对未在 inject 中声明的服务做属性访问会抛 “cannot get property "x" without inject”。
  const ctx = options.strictCordisServices
    ? new Proxy(baseCtx, {
        get(target, prop, receiver) {
          if (typeof prop === 'string' && !inject.includes(prop) && prop in services) {
            throw new Error(`cannot get property "${prop}" without inject`)
          }
          return Reflect.get(target, prop, receiver)
        },
      })
    : baseCtx
  apply(ctx, rawConfig)
  return { ctx, listeners, sections, contexts, logs }
}

/** 造一个 userQuestions 服务替身：按 script 依次返回应答，并记录收到的请求。 */
function createQuestionsStub(script) {
  const calls = []
  const answers = Array.isArray(script) ? [...script] : [script]
  const toAnswer = (request, next) => {
    const id = request.questions?.[0]?.id
    if (next instanceof Error) throw next
    const selected = Array.isArray(next) ? next : [next]
    return { answers: [{ question: id, selected, custom: '' }] }
  }
  return {
    calls,
    ask: async (request) => {
      calls.push(request)
      const next = answers.shift()
      if (next === undefined) return toAnswer(request, [])
      if (typeof next === 'function') return next(request)
      return toAnswer(request, next)
    },
  }
}

/** 造一个 agents 服务替身：按 sessionId 返回 agent。 */
function createAgentsStub(sessionIds) {
  const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
  return {
    get: (id) => (ids.includes(id) ? { id, session: { id } } : undefined),
  }
}

/** 造一个 connection 服务替身：记录 fetch 路由注册，供测试直接调用 route.fetch。 */
function createConnectionStub() {
  const routes = new Map()
  return {
    routes,
    fetch: {
      register: (route) => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
}

function makeDownstream(chunks) {
  const state = { returnCalled: false, yielded: 0 }
  const iterable = {
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        async next() {
          if (i < chunks.length) {
            state.yielded += 1
            return { done: false, value: chunks[i++] }
          }
          return { done: true, value: undefined }
        },
        async return() {
          state.returnCalled = true
          return { done: true, value: undefined }
        },
      }
    },
  }
  return { iterable, state }
}

async function runStream(harness, options, chunks) {
  const list = harness.listeners.get('llm/stream') ?? []
  const { iterable, state } = makeDownstream(chunks)
  const terminal = () => iterable
  const run = (index) => (index >= list.length ? terminal() : list[index](options, () => run(index + 1)))
  const stream = await run(0)
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return { out, state }
}

async function requestError(harness, payload, terminalValue = undefined) {
  const list = harness.listeners.get('agent/request-error') ?? []
  const run = (index) => (index >= list.length ? Promise.resolve(terminalValue) : list[index](payload, () => run(index + 1)))
  return run(0)
}

async function preStep(harness, payload) {
  const list = harness.listeners.get('agent/pre-step') ?? []
  const run = (index) =>
    index >= list.length
      ? Promise.resolve({ kind: 'enter', messages: [] })
      : list[index](payload, () => run(index + 1))
  return run(0)
}

const BASE_TEST_CONFIG = {
  checkIntervalChars: 40,
  minReasoningChars: 40,
  minEnglishChars: 16,
  minEnglishSentenceChars: 24,
  minConsecutiveRunChars: 8,
  repeatThreshold: 3,
  minRepeatUnitChars: 6,
  maxRetries: 1,
  memoryTtlMs: 60000,
  // 这些流程测试验证的是“中断并重试”行为（restart 模式）。
  // 生产默认已改为更温和的 remind 模式，故测试显式指定。
  interveneMode: 'restart',
  cooldownMs: 0,
}

const errPayload = (sessionId, code = 'ZH_REASONING_GUARD') => ({
  agent: { session: { id: sessionId } },
  failure: { code, message: 'guard failure' },
  provider: 'p',
  turn: 1,
  step: 1,
  retryPolicy: undefined,
  signal: new AbortController().signal,
})

// ---------------------------------------------------------------------------

console.log('配置与白名单')
await test('默认配置包含 AI/token 白名单及合理阈值', () => {
  const cfg = resolveConfig({})
  assert.equal(cfg.enabled, true)
  assert.ok(cfg.allowedTerms.includes('AI'))
  assert.ok(cfg.allowedTerms.includes('token'))
  assert.equal(cfg.englishRatioThreshold, 0.6)
  assert.equal(cfg.sentenceRatioThreshold, 0.7)
  assert.equal(cfg.minConsecutiveRunChars, 15)
  assert.equal(cfg.maxRetries, 2)
  assert.equal(cfg.checkIntervalChars, 100)
  assert.equal(cfg.interveneMode, 'restart')
  assert.equal(cfg.cooldownMs, 0)
  assert.ok(DEFAULT_ALLOWED_TERMS.length > 10)
})
await test('allowedTerms 替换默认列表，extraAllowedTerms 追加', () => {
  const cfg = resolveConfig({ allowedTerms: ['Foo'], extraAllowedTerms: ['Bar', 'Foo'] })
  assert.deepEqual(cfg.allowedTerms, ['Foo', 'Bar'])
})
await test('非法阈值回退默认值并夹紧范围', () => {
  const cfg = resolveConfig({ checkIntervalChars: 'bad', englishRatioThreshold: 5, maxRetries: -3 })
  assert.equal(cfg.checkIntervalChars, 100)
  assert.equal(cfg.englishRatioThreshold, 1)
  assert.equal(cfg.maxRetries, 0)
})
await test('配置解析对 null/undefined 容错', () => {
  assert.equal(resolveConfig(null).enabled, true)
  assert.equal(resolveConfig(undefined).enabled, true)
})

console.log('英文思考检测')
const cfg = resolveConfig({})
// 低阈值配置：用于验证“检测能力本身”——确保真正的英文思考仍能被抓到。
// 生产默认值已调高以降低误判，故这些能力测试显式使用宽松阈值。
const detectCfg = resolveConfig({
  englishRatioThreshold: 0.5, sentenceRatioThreshold: 0.5,
  minConsecutiveRunChars: 8, minEnglishChars: 16, minEnglishSentenceChars: 24,
  // 能力测试：关闭“中文主体保护”，确保检测逻辑本身仍能抓到中英混合里的英文
  minCjkToSuppress: 0, minSentenceCjkSkeleton: 0,
})
await test('整段英文思考触发', () => {
  const r = analyzeEnglish('Let me think about the problem step by step. I need to inspect the code first.', detectCfg)
  assert.equal(r.violated, true)
  assert.ok(r.enChars >= detectCfg.minEnglishChars)
})
await test('纯中文思考不触发', () => {
  const r = analyzeEnglish('我先检查一下项目的文件结构，再决定接下来修改哪些地方。', cfg)
  assert.equal(r.violated, false)
})
await test('AI/token 与 camelCase 标识符允许保留', () => {
  const r = analyzeEnglish('我先检查一下 token 数量和 AI 模型配置，再调用 systemPrompt 的 section 方法。', cfg)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 'section'.length)
})
await test('中文思考中夹整句英文触发（句子级规则）', () => {
  const r = analyzeEnglish('好的，我先看看文件内容。Actually I should read the whole file before making any changes to the configuration.', detectCfg)
  assert.equal(r.violated, true)
  assert.ok(r.sentence !== null)
})
await test('非句首专有名词允许保留', () => {
  const r = analyzeEnglish('这个问题可以参考 GitHub 上的 DeepSeek 文档和 TypeScript 的实现。', cfg)
  assert.equal(r.violated, false)
})
await test('关闭 allowProperNouns 后专有名词不再被自动豁免', () => {
  const strict = resolveConfig({ allowProperNouns: false })
  const r = analyzeEnglish('这个问题可以参考 Minecraft 上的设计。', strict)
  assert.ok(r.enChars > 0)
  // 白名单中的 DeepSeek 与 camelCase 标识符（GitHub 形似代码标识符）仍不受影响
  const r2 = analyzeEnglish('这个问题可以参考 GitHub 上的 DeepSeek 文档。', strict)
  assert.equal(r2.enChars, 0)
})
await test('句首大写英文单词不会被误判为专有名词', () => {
  const r = analyzeEnglish('Configuration needs to be updated in the project.', detectCfg)
  assert.equal(r.violated, true)
})
await test('行内代码与 URL 不计入英文', () => {
  const r = analyzeEnglish('我先看一下 `const value = function () { return true }` 这个写法是否可行，然后再继续检查。', cfg)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
  const r2 = analyzeEnglish('可以参考 https://github.com/example/repository/blob/main/README.md 这个链接里的说明。', cfg)
  assert.equal(r2.violated, false)
})
await test('提醒文案中的百分比格式正确（不出现 %% ）', () => {
  const english = { violated: true, ratio: 0.62, enChars: 47, cjk: 38, sentence: null }
  const tendency = buildReminder('english', english, null)
  assert.ok(tendency.includes('62%'))
  assert.ok(!tendency.includes('%%'))
  const both = buildReminder(
    'both',
    { ...english, sentence: { ratio: 0.8, enChars: 40, cjk: 8 } },
    { violated: true, unit: '重复的一句话内容', count: 4 },
  )
  assert.ok(both.includes('80%'))
  assert.ok(both.includes('重复的一句话内容'))
  assert.ok(!both.includes('%%'))
})
await test('提醒首行优先提示使用简体中文思考', () => {
  const text = buildReminder('english', { violated: true, ratio: 0.62, enChars: 47, cjk: 38, sentence: null }, null)
  const firstLine = text.split('\n')[0]
  assert.ok(firstLine.includes('简体中文思考'))
  assert.ok(text.includes('触发原因'))
})
await test('专业英文术语不计入英文占比', () => {
  const r = analyzeEnglish('我先检查一下这个 prompt 和 schema 的配置，再确认 session 与 plugin 的 context，然后继续处理 stream 与 config。', cfg)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
})
await test('全大写缩写与连字符术语不计入英文占比', () => {
  const r = analyzeEnglish('我再看一下 README 与 reasoning-delta 的实现，然后核对 UUID 和 HTTP 的状态。', cfg)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
})
await test('多领域专业术语中文句不误判（医学/金融/物理数学）', () => {
  const medical = analyzeEnglish('我先看一下这份 DNA 和 RNA 的测序结果，再核对 PCR 的扩增效率是否正常。', cfg)
  assert.equal(medical.violated, false)
  const finance = analyzeEnglish('这个项目的 ROI 和 NPV 都要重新算，另外 EBITDA 和 KPI 的口径也要统一。', cfg)
  assert.equal(finance.violated, false)
  const physics = analyzeEnglish('把 pH 值和 NaCl 浓度记下来，再用 FFT 分析信号的 SNR 和 RMS。', cfg)
  assert.equal(physics.violated, false)
})
await test('白名单扩充后真正整句英文仍触发（不漏判）', () => {
  const r = analyzeEnglish('Let me think about how to solve this problem step by step. I will inspect the codebase first.', detectCfg)
  assert.equal(r.violated, true)
  assert.ok(r.maxRun >= 12)
})
await test('默认白名单包含多领域术语与缩写', () => {
  for (const term of ['DNA', 'PCR', 'ROI', 'GDP', 'EBITDA', 'ISO', 'IEEE', 'WiFi', 'GPS', 'MRI', 'ETF', 'NASA', 'FPS', 'IELTS']) {
    assert.ok(DEFAULT_ALLOWED_TERMS.includes(term), `缺少术语 ${term}`)
  }
  assert.ok(DEFAULT_ALLOWED_TERMS.length >= 300)
})
await test('自动发现：工具名/参数名/命令名/插件名进入白名单', () => {
  const ctx = {
    tools: { getAll: () => [
      { name: 'read_file', parameters: { properties: { file_path: {}, max_lines: {} } }, description: 'Read a file from disk.' },
      { name: 'vision-router', parameters: {}, description: '' },
    ] },
    commands: { list: () => [{ name: 'compact' }, { name: 'model-select' }] },
    agents: { list: () => [{}] },
    plugins: { 'blockbench-agent': {} },
  }
  const set = discoverAllowTerms(ctx)
  for (const term of ['read_file', 'file_path', 'max_lines', 'vision', 'router', 'compact', 'model', 'select', 'blockbench', 'agent']) {
    assert.ok(set.has(term), `未发现术语 ${term}`)
  }
  assert.ok(set.size > 0)
})
await test('自动发现：宿主 API 缺失/异常时安全降级（仍可做磁盘发现）', () => {
  // 关闭磁盘发现后，无宿主 API 应为空集合
  assert.equal(discoverAllowTerms(undefined, undefined, false).size, 0)
  assert.equal(discoverAllowTerms({}, undefined, false).size, 0)
  const ctx = { tools: { getAll: () => { throw new Error('boom') } } }
  assert.equal(discoverAllowTerms(ctx, undefined, false).size, 0)
  // 默认开启磁盘发现时，即使无宿主 API 也不抛异常（返回集合，大小取决于磁盘）
  assert.ok(discoverAllowTerms({}) instanceof Set)
})
await test('自动发现术语作为动态白名单传入后消除误判', () => {
  const ctx = {
    tools: { getAll: () => [{ name: 'read_file', parameters: { properties: { file_path: {} } }, description: '' }] },
    commands: { list: () => [{ name: 'compact' }] }, agents: { list: () => [{}] },
  }
  const set = discoverAllowTerms(ctx)
  const text = '我用 read_file 工具读取 file_path，再用 compact 命令处理一下。'
  const r = analyzeEnglish(text, cfg, set)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
})
await test('autoAllowPluginNames=false 时配置可关闭自动发现', () => {
  assert.equal(resolveConfig({ autoAllowPluginNames: false }).autoAllowPluginNames, false)
  assert.equal(resolveConfig({}).autoAllowPluginNames, true)
})
await test('磁盘目录发现：未注册到宿主的插件名进入白名单', () => {
  // 用真实 profile 的 node_modules；至少能发现本机已安装的若干插件片段
  const dir = process.env.USERPROFILE + '\\.dsh\\profiles\\desktop\\node_modules'
  const set = discoverDiskPluginNames(dir)
  if (set.size > 0) {
    // 断抽样：这些都在本机磁盘目录里（含 link: 安装的本地插件）
    const found = [...set]
    assert.ok(found.some((t) => /dsh|vision|modlens|context|blockbench|codex|gpu/.test(t)), '应发现至少一个本机插件名片段')
  }
  // 不存在目录安全降级
  assert.equal(discoverDiskPluginNames('Z:\\__no_such_dir__').size, 0)
})
await test('discoverAllowTerms 可关闭磁盘发现', () => {
  const ctx = { tools: { getAll: () => [{ name: 'read_file', parameters: {}, description: '' }] } }
  const withDisk = discoverAllowTerms(ctx, undefined, true)
  const noDisk = discoverAllowTerms(ctx, undefined, false)
  assert.ok(withDisk.has('read_file'))
  assert.ok(noDisk.has('read_file'))
  // 关闭磁盘后集合应更小或相等（磁盘不会贡献额外术语）
  assert.ok(noDisk.size <= withDisk.size)
})
await test('autoAllowDiskPluginNames 配置默认开启且可关闭', () => {
  assert.equal(resolveConfig({}).autoAllowDiskPluginNames, true)
  assert.equal(resolveConfig({ autoAllowDiskPluginNames: false }).autoAllowDiskPluginNames, false)
})
console.log('模型名自动白名单')
await test('模型名自动提取：provider 与 model 的片段进入白名单', () => {
  const cfg = resolveConfig({})
  const terms = modelTermsFrom({ provider: 'loomy', model: 'deepseek-v4.1-flash-1214' }, cfg)
  for (const t of ['loomy', 'deepseek', 'v4', 'flash', '1214']) {
    assert.ok(terms.has(t), `未提取模型片段 ${t}`)
  }
})
await test('模型名提取可关闭', () => {
  const off = resolveConfig({ autoAllowModelNames: false })
  assert.equal(modelTermsFrom({ provider: 'loomy', model: 'm' }, off).size, 0)
})
await test('模型名片段加入白名单后不被误判', () => {
  const base = resolveConfig({ englishRatioThreshold: 0.5, sentenceRatioThreshold: 0.5, minConsecutiveRunChars: 8, minEnglishChars: 16, minEnglishSentenceChars: 24 })
  const terms = modelTermsFrom({ provider: 'loomy', model: 'deepseek-v4.1-flash-1214' }, base)
  const r = analyzeEnglish('我用 deepseek v4.1 和 flash 1214 处理这个事情。', base, terms)
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
})
await test('模型目录枚举：插件/配置里定义的模型名进入白名单', async () => {
  const cfg = resolveConfig({})
  const llm = {
    listProviders: async () => [{ id: 'loomy', name: 'Loomy Provider' }],
    listModels: async () => [
      { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek V4.1 Flash' },
      { id: 'gpt-4o', name: 'GPT-4o' },
    ],
  }
  const terms = await collectConfiguredModelTerms(llm, cfg)
  for (const t of ['loomy', 'deepseek', 'v4', 'flash', '1214', 'gpt', '4o']) {
    assert.ok(terms.has(t), `未提取模型目录术语 ${t}`)
  }
})
await test('模型目录枚举：无 llm 服务或异常时降级为空', async () => {
  const cfg = resolveConfig({})
  assert.equal((await collectConfiguredModelTerms({}, cfg)).size, 0)
  const broken = { listProviders: async () => { throw new Error('boom') } }
  assert.equal((await collectConfiguredModelTerms(broken, cfg)).size, 0)
})
await test('代码语言检测：JS/Python/SQL 代码被识别为代码', () => {
  assert.equal(isCodeLanguage('const result = await fetch(url); console.log(result);', cfg), true)
  assert.equal(isCodeLanguage('def foo(x):\n    return x + 1', cfg), true)
  assert.equal(isCodeLanguage('SELECT id, name FROM users WHERE id = 1', cfg), true)
})
await test('代码语言检测：普通英文句不被误判为代码', () => {
  assert.equal(isCodeLanguage('Let me think about how to solve this problem step by step and inspect the code.', cfg), false)
})

await test('\u7701 token\uff1a\u4ee3\u7801\u5224\u5b9a\u5355\u904d\u626b\u4e0e\u5206\u800c\u6cbb\u4e4b\u7ed3\u679c\u4e00\u81f4\uff08\u542b\u8fb9\u754c\u4e0e\u91cd\u590d\u547d\u4e2d\uff09', () => {
  const cases = [
    'const a = 1',
    'function foo() { return 1 }',
    'class A extends B',
    'if (x) { for (const y of z) do(y) }',
    'SELECT * FROM t WHERE id = 1',
    'return return return',
    'constructor',
    'this is normal English prose about a class of problems',
    'let us consider the case where the value is undefined',
    'definitely not code',
    'constellation of stars',
    'const \u5e38\u91cf function \u51fd\u6570 return \u8fd4\u56de',
    'abc',
    '',
    'public static void main(String[] args) { }',
  ]
  for (const text of cases) {
    const first = isCodeLanguage(text, cfg)
    // \u540c\u4e00\u6587\u672c\u91cd\u590d\u5224\u5b9a\u5fc5\u987b\u7ed9\u51fa\u76f8\u540c\u7ed3\u679c\uff08\u5355\u904d\u626b\u4e0d\u6cc4\u9732 lastIndex\uff09
    assert.equal(isCodeLanguage(text, cfg), first)
    assert.equal(isCodeLanguage(text, cfg), isCodeLanguage(text, cfg))
  }
})
await test('\u7701 token\uff1a\u91cd\u590d\u5220\u9664\u590d\u7528\u9884\u7f16\u8bd1\u5207\u53e5\u6b63\u5219\uff0c\u7ed3\u679c\u4e0d\u53d8', () => {
  const text = '\u5f00\u5934\u8bf4\u660e\u3002\u91cd\u590d\u7684\u53e5\u5b50\u5185\u5bb9\u8f83\u957f\u4e00\u4e9b\u3002\u91cd\u590d\u7684\u53e5\u5b50\u5185\u5bb9\u8f83\u957f\u4e00\u4e9b\u3002\u91cd\u590d\u7684\u53e5\u5b50\u5185\u5bb9\u8f83\u957f\u4e00\u4e9b\u3002'
  assert.equal(
    stripLoopedTail(text, resolveConfig({ tokenSaver: true })).removed,
    stripLoopedTail(text, resolveConfig({ tokenSaver: false })).removed,
  )
})
await test('代码语言不计入英文思考，普通英文仍计入', () => {
  const code = analyzeEnglish('const result = await fetch(url); console.log(result);', cfg)
  assert.equal(code.violated, false)
  assert.equal(code.enChars, 0)
  assert.ok(code.skippedCodeSegments >= 1)
  const en = analyzeEnglish('I need to carefully analyze the structure of these modules and decide the best approach to implement this feature properly.', cfg)
  assert.equal(en.violated, true)
  assert.ok(en.enChars > 0)
})
await test('detectCodeLanguage=false 时代码按普通文本处理', () => {
  const strict = resolveConfig({ detectCodeLanguage: false })
  assert.equal(isCodeLanguage('const result = await fetch(url);', strict), false)
})
// ---------------------------------------------------------------------------
// 数学运算与数学符号检测
// ---------------------------------------------------------------------------
await test('数学检测：运算、上下标、LaTeX、符号与百分数', () => {
  const cfg = resolveConfig({})
  const arith = detectMath('计算 2 + 3 × 4 = 14 即可。', cfg)
  assert.equal(arith.detected, true)
  assert.ok(arith.operationCount >= 1)
  assert.ok(arith.symbolCount >= 3)
  assert.ok(arith.symbols.includes('×'))
  assert.ok(arith.symbols.includes('='))
  assert.ok(!arith.masked.includes('+'))
  const power = detectMath('We know that x^2 + y^2 = r^2 and so on.', cfg)
  assert.equal(power.detected, true)
  assert.ok(power.symbols.includes('^'))
  assert.ok(power.symbols.includes('+'))
  assert.ok(!power.masked.includes('x^2'))
  const latex = detectMath('公式 \\frac{1}{2} 与 $a+b$ 都正确。', cfg)
  assert.equal(latex.detected, true)
  assert.ok(latex.symbols.some((s) => s.startsWith('\\')))
  assert.ok(!latex.masked.includes('\\frac'))
  assert.ok(latex.symbolCount >= 2)
  const unicode = detectMath('结果 √2 ≈ 1.414，误差 ±0.01。', cfg)
  assert.equal(unicode.detected, true)
  assert.ok(unicode.symbols.includes('√'))
  assert.ok(unicode.symbols.includes('≈'))
  const percent = detectMath('占比 50% 时 n = 10。', cfg)
  assert.equal(percent.detected, true)
  assert.ok(percent.symbols.includes('%'))
  assert.ok(percent.symbols.includes('='))
})
await test('数学检测：普通英文与技术标识符不误判', () => {
  const cfg = resolveConfig({})
  const text = 'Let me think about this problem carefully before taking any action.'
  const plain = detectMath(text, cfg)
  assert.equal(plain.detected, false)
  assert.equal(plain.masked, text)
  const identifier = '我用 read_file 工具读取 file_path，再用 compact 命令处理一下。'
  const snake = detectMath(identifier, cfg)
  assert.equal(snake.detected, false)
  assert.equal(snake.masked, identifier)
})
await test('数学检测可关闭，且 mathMinSymbols 控制证据门槛', () => {
  const off = resolveConfig({ detectMath: false })
  const r = detectMath('x^2 + y^2 = r^2', off)
  assert.equal(r.detected, false)
  assert.equal(r.masked, 'x^2 + y^2 = r^2')
  assert.equal(r.symbolCount, 0)
  const strict = resolveConfig({ mathMinSymbols: 100 })
  assert.equal(detectMath('2 + 3 = 5', strict).detected, false)
  const loose = resolveConfig({ mathMinSymbols: 1 })
  assert.equal(detectMath('2 + 3 = 5', loose).detected, true)
  assert.equal(resolveConfig({}).detectMath, true)
  assert.equal(resolveConfig({}).mathMinSymbols, 1)
})
await test('数学部分不计入英文思考，同一句中的其余英文照常统计', () => {
  const cfg = resolveConfig({})
  const zhMath = analyzeEnglish('使用 x^2 + y^2 = r^2 来计算。', cfg)
  assert.equal(zhMath.violated, false)
  assert.equal(zhMath.enChars, 0)
  assert.equal(zhMath.math.detected, true)
  assert.ok(zhMath.math.symbolCount >= 3)
  const enMath = analyzeEnglish('The proof starts from x^2 + y^2 = r^2 and continues with a detailed argument that needs many words to describe the full reasoning process carefully.', cfg)
  assert.equal(enMath.math.detected, true)
  assert.ok(enMath.enChars > 0)
  assert.equal(enMath.violated, true)
  const formulaOnly = analyzeEnglish('sqrt(x) + sin(y) = 2x', cfg)
  assert.equal(formulaOnly.enChars, 0)
  assert.equal(formulaOnly.violated, false)
})
await test('主动英文检测：纯公式不触发，英文说明仍会触发', () => {
  const cfg = resolveConfig({})
  const formula = detectActiveEnglish('计算 √2 ≈ 1.414 并验证 x^2 + y^2 = r^2 的正确性。', cfg)
  assert.equal(formula.math.detected, true)
  assert.equal(formula.ownChars, 0)
  assert.equal(formula.active, false)
  const en = detectActiveEnglish('I will carefully verify that x^2 + y^2 = r^2 holds for every point on the circle and then write the conclusion.', cfg)
  assert.equal(en.math.detected, true)
  assert.equal(en.active, true)
})
await test('用户配置：detectMath/mathMinSymbols 校验、读回与规则文案', () => {
  resetUserConfig()
  try {
    const checked = validateUserConfigPatch({ detectMath: false, mathMinSymbols: 50 })
    assert.equal(checked.ok, true)
    assert.deepEqual(checked.patch, { detectMath: false, mathMinSymbols: 50 })
    const badBool = validateUserConfigPatch({ detectMath: 'no' })
    assert.equal(badBool.ok, false)
    assert.ok(badBool.errors.some((e) => e.includes('detectMath')))
    const badNum = validateUserConfigPatch({ mathMinSymbols: 0 })
    assert.equal(badNum.ok, false)
    assert.ok(badNum.errors.some((e) => e.includes('mathMinSymbols')))
    assert.equal(writeUserConfig({ detectMath: false, mathMinSymbols: 50 }).ok, true)
    assert.equal(readUserConfig().detectMath, false)
    assert.equal(readUserConfig().mathMinSymbols, 50)
    assert.ok(buildRuleText(resolveConfig({})).includes('数学运算和数学符号'))
    assert.ok(!buildRuleText(resolveConfig({ detectMath: false })).includes('数学运算和数学符号'))
  } finally { resetUserConfig() }
})
await test('省 token：既有语料 n-gram 缓存复用（结果与不缓存一致）', () => {
  const options = {
    system: 'You are a helpful coding agent that edits files and runs commands.',
    messages: [
      { role: 'user', content: '请把 the quick brown fox jumps over the lazy dog 这句话翻译成中文。' },
      { role: 'assistant', content: 'AI 自己以前的输出不应计入既有语料。' },
    ],
  }
  const first = collectCorpusEnglishPhrases(options)
  const second = collectCorpusEnglishPhrases(options)
  // 缓存命中返回同一份集合（不可变，复用不改变判定）
  assert.equal(first, second)
  const uncached = collectCorpusEnglishPhrases(options, resolveConfig({ tokenSaver: false }))
  assert.deepEqual([...first].sort(), [...uncached].sort())
  // 内容变化 → 键变化 → 重新计算
  const changed = { ...options, system: `${options.system} extra words here` }
  const third = collectCorpusEnglishPhrases(changed)
  assert.notEqual(third, first)
})

await test('省 token：tokenSaver 默认开启且可关闭，设置页 API 可保存', () => {
  assert.equal(resolveConfig({}).tokenSaver, true)
  assert.equal(resolveConfig({ tokenSaver: false }).tokenSaver, false)
  assert.ok(USER_CONFIG_KEYS.includes('tokenSaver'))
  const checked = validateUserConfigPatch({ tokenSaver: false })
  assert.equal(checked.ok, true)
  assert.deepEqual(checked.patch, { tokenSaver: false })
})

await test('省 token：数学/代码缓存不改变检测结论', () => {
  const text = '先算 velocity = 12 / 3 再检查 const x = 1;'
  for (const tokenSaver of [true, false]) {
    const cfg = resolveConfig({ tokenSaver })
    const r = analyzeEnglish(text, cfg, new Set(), collectCorpusEnglishPhrases({}, cfg))
    const active = detectActiveEnglish(text, cfg, new Set(), collectCorpusEnglishPhrases({}, cfg))
    assert.equal(r.enChars, 0)
    assert.equal(active.active, false)
  }
})

await test('省 token：句段扫描缓存与关闭时结果一致', () => {
  const prose = '先检查配置项 config 与 token 的用法。Then read the file and run the test suite again to confirm. 最后再总结一遍结果。'
  const window = `${prose}\n${prose}\n${prose}`
  const allow = new Set(['config', 'token'])
  const corpus = collectCorpusEnglishPhrases({ system: 'read the file and run the test suite' })
  for (const key of ['enChars', 'cjk', 'enWords', 'maxRun', 'quotedChars', 'ownStopwords']) {
    const on = analyzeEnglish(window, resolveConfig({ tokenSaver: true }), allow, corpus)[key]
    const off = analyzeEnglish(window, resolveConfig({ tokenSaver: false }), allow, corpus)[key]
    assert.equal(on, off)
    const onActive = detectActiveEnglish(window, resolveConfig({ tokenSaver: true }), allow, corpus)[key]
    const offActive = detectActiveEnglish(window, resolveConfig({ tokenSaver: false }), allow, corpus)[key]
    assert.equal(onActive, offActive)
  }
})

await test('省 token：段级缓存条数可配置', () => {
  assert.equal(resolveConfig({}).tokenSaverSegmentEntries, 512)
  assert.equal(resolveConfig({ tokenSaverSegmentEntries: 0 }).tokenSaverSegmentEntries, 0)
  assert.equal(resolveConfig({ tokenSaverSegmentEntries: 99999 }).tokenSaverSegmentEntries, 8192)
})

await test('省 token：近似循环（只改几个字）也能识别并只保留一次', () => {
  const cfg = resolveConfig({})
  const head = '先读取文件内容。'
  const unit = '我需要检查配置文件里的路径是否正确'
  const near = '我需要检查配置文件里的路径是否错了'
  const text = `${head}${unit}。${near}。`
  assert.equal(analyzeLoop(text, cfg).violated, true)
  assert.ok(stripLoopedTail(text, cfg).removed > 0)
  // 严格模式（相似度 1）下近似副本不算循环
  assert.equal(analyzeLoop(text, resolveConfig({ loopSimilarity: 1 })).violated, false)
  assert.equal(stripLoopedTail(text, resolveConfig({ loopSimilarity: 1 })).removed, 0)
})

await test('省 token：日志合并写盘（logFlushMs 可配置）', () => {
  assert.equal(resolveConfig({}).logFlushMs, 1000)
  assert.equal(resolveConfig({ logFlushMs: 0 }).logFlushMs, 0)
  assert.equal(resolveConfig({ logFlushMs: -5 }).logFlushMs, 0)
})

await test('省 token：窗口级分析缓存与关闭时结果一致（英文 / 主动英文 / 重复 / 外语）', () => {
  const window = '先检查 the scheduler retries 逻辑：Then read the file and run the test suite again to confirm the fix. 最后总结结果。\n이 문장은 한국어입니다. 需要确认重复检测。'
  const corpus = collectCorpusEnglishPhrases({ system: 'read the file and run the test suite' })
  const allow = new Set(['scheduler'])
  const keys = ['enChars', 'cjk', 'enWords', 'maxRun', 'quotedChars', 'ownStopwords', 'violated', 'ratio']
  for (const key of keys) {
    assert.deepEqual(
      analyzeEnglish(window, resolveConfig({ tokenSaver: true }), allow, corpus)[key],
      analyzeEnglish(window, resolveConfig({ tokenSaver: false }), allow, corpus)[key],
    )
  }
  for (const key of ['active', 'ownChars', 'quotedChars', 'ownWords', 'ownRatio', 'ownShare', 'ownStopwords', 'cjk', 'pureEnglishSegment']) {
    assert.deepEqual(
      detectActiveEnglish(window, resolveConfig({ tokenSaver: true }), allow, corpus)[key],
      detectActiveEnglish(window, resolveConfig({ tokenSaver: false }), allow, corpus)[key],
    )
  }
  const repeated = '重复的句子。重复的句子。重复的句子。重复的句子。'
  assert.deepEqual(
    analyzeRepetition(repeated, resolveConfig({ tokenSaver: true })),
    analyzeRepetition(repeated, resolveConfig({ tokenSaver: false })),
  )
  assert.deepEqual(
    detectNonChineseLanguage(window, resolveConfig({ tokenSaver: true })),
    detectNonChineseLanguage(window, resolveConfig({ tokenSaver: false })),
  )
  // 缓存命中返回同一份结果对象（不可变复用，不改变判定）
  const cfg = resolveConfig({})
  assert.deepEqual(analyzeRepetition(repeated, cfg), analyzeRepetition(repeated, cfg))
})

await test('省 token：窗口级缓存条数可配置', () => {
  assert.equal(resolveConfig({}).tokenSaverAnalysisEntries, 64)
  assert.equal(resolveConfig({ tokenSaverAnalysisEntries: 0 }).tokenSaverAnalysisEntries, 0)
  assert.equal(resolveConfig({ tokenSaverAnalysisEntries: 99999 }).tokenSaverAnalysisEntries, 4096)
})

await test('多语言检测：纯中文不提醒', () => {
  const r = detectNonChineseLanguage('我先检查一下项目的结构和现有实现，再决定下一步修改哪些代码。', cfg)
  assert.equal(r.isNonChinese, false)
  assert.equal(r.languages.length, 0)
})
await test('多语言检测：韩文/日文/俄文被识别', () => {
  assert.equal(detectNonChineseLanguage('이 문제를 해결하기 위해 코드를 먼저 확인해야 합니다.', cfg).isNonChinese, true)
  const ja = detectNonChineseLanguage('この問題を解決するためにコードを確認します。', cfg)
  assert.equal(ja.isNonChinese, true)
  assert.ok(ja.languages.some((l) => l.name === '日文假名'))
  const ru = detectNonChineseLanguage('Для решения этой задачи нужно сначала проверить код.', cfg)
  assert.equal(ru.isNonChinese, true)
  assert.ok(ru.languages.some((l) => l.name === '俄文'))
})
await test('多语言检测：中英混合与单个外语字符不误报；2 个字符触发', () => {
  assert.equal(detectNonChineseLanguage('让我看看这个 config 和 token 的配置是否正确。', cfg).isNonChinese, false)
  assert.equal(detectNonChineseLanguage('参考一个 단 字用法即可。', cfg).isNonChinese, false)
  const two = detectNonChineseLanguage('参考一个 단어 用法即可。', cfg)
  assert.equal(two.isNonChinese, true)
  assert.ok(two.languages.some((l) => l.name === '韩文'))
})
await test('多语言检测：数学题中的希腊字母变量不算希腊文思考', () => {
  // 真实误报：思考里用了 α、β、γ、θ、μ 等变量，被统计成“希腊文 N 字”触发保护
  for (const text of [
    '设 α、β 是方程的两个根，由韦达定理可知 α + β = -b/a。',
    '令 θ 为夹角，则 λ = 2π/θ，再代入 μ 的表达式。',
    '由 Δ 的符号判断根的个数，并记 σ 为标准差。',
    '计算 αβ + γδ 的值，其中每个变量均为正数。',
  ]) {
    const r = detectNonChineseLanguage(text, cfg)
    assert.equal(r.isNonChinese, false, `不应误报：${text}`)
    assert.equal(r.languages.length, 0)
  }
  // 真正的希腊语句子仍被识别
  const greek = detectNonChineseLanguage('Αυτό είναι ένα δύσκολο πρόβλημα, αλλά θα το λύσω σωστά.', cfg)
  assert.equal(greek.isNonChinese, true)
  assert.ok(greek.languages.some((l) => l.name === '希腊文' && l.chars >= 2))
  // 关闭数学检测时保持旧行为：希腊字母一律算外语
  const off = resolveConfig({ detectMath: false })
  assert.equal(detectNonChineseLanguage('设 α、β 是方程的两个根。', off).isNonChinese, true)
  // 公式块里的希腊字母同样不算外语
  assert.equal(detectNonChineseLanguage('推导 $\\alpha + \\beta = \\pi$ 的结果。', cfg).isNonChinese, false)
})
await test('多语言检测可关闭，且提醒含语言名', () => {
  const off = resolveConfig({ detectOtherLanguages: false })
  assert.equal(detectNonChineseLanguage('이 문제를 해결하기 위해 코드를 확인합니다.', off).isNonChinese, false)
  const reminder = buildReminder('foreign', null, null, { isNonChinese: true, languages: [{ name: '韩文', chars: 30 }] })
  assert.ok(reminder.includes('韩文'))
  assert.ok(reminder.includes('简体中文'))
})
await test('minForeignChars 默认值为 2', () => {
  assert.equal(resolveConfig({}).minForeignChars, 2)
})
await test('不同语言有不同专属提醒文案', () => {
  const expected = {
    '이 문제': '韩文推理',
    'この問題': '日文推理',
    'Для задачи': '俄文推理',
    'يجب حل': '阿拉伯文推理',
    'ต้องแก้': '泰文推理',
  }
  for (const [text, phrase] of Object.entries(expected)) {
    const foreign = detectNonChineseLanguage(text, cfg)
    assert.equal(foreign.isNonChinese, true, `未检测到：${text}`)
    const reminder = buildReminder('foreign', null, null, foreign)
    assert.ok(reminder.includes(phrase), `文案缺少“${phrase}”：${reminder}`)
  }
})
await test('foreignReminderFor 按语言名返回专属文案', () => {
  assert.ok(foreignReminderFor('韩文').includes('韩文'))
  assert.ok(foreignReminderFor('俄文').includes('俄文'))
  assert.equal(foreignReminderFor('不存在的语言'), null)
})
console.log('用户白名单管理')
const tempProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-guard-test-'))
await test('用户条目归一化：trim + 小写；非法输入拒绝', () => {
  assert.equal(normalizeUserTerm('  MyTerm  '), 'myterm')
  assert.equal(normalizeUserTerm('A-B_C.1'), 'a-b_c.1')
  assert.equal(normalizeUserTerm('   '), null)
  assert.equal(normalizeUserTerm('含中文'), null)
  assert.equal(normalizeUserTerm('has space'), null)
  assert.equal(normalizeUserTerm('x'.repeat(101)), null)
  assert.equal(normalizeUserTerm(123), null)
})
await test('用户白名单：新增→查看→重复拒绝→删除→持久化', () => {
  const a = mutateUserWhitelist('add', 'MyTerm', tempProfile)
  assert.equal(a.ok, true)
  assert.deepEqual(a.terms, ['myterm'])
  const dup = mutateUserWhitelist('add', 'MYTERM', tempProfile)
  assert.equal(dup.ok, false)
  assert.ok(dup.message.includes('已存在'))
  const list = readUserWhitelist(tempProfile)
  assert.deepEqual(list, ['myterm'])
  const bad = mutateUserWhitelist('add', 'has space', tempProfile)
  assert.equal(bad.ok, false)
  assert.ok(bad.message.includes('无效'))
  assert.deepEqual(readUserWhitelist(tempProfile), ['myterm'], '非法输入不应写入')
  const removed = mutateUserWhitelist('remove', 'myterm', tempProfile)
  assert.equal(removed.ok, true)
  assert.deepEqual(readUserWhitelist(tempProfile), [])
  const missing = mutateUserWhitelist('remove', 'myterm', tempProfile)
  assert.equal(missing.ok, false)
  assert.ok(missing.message.includes('不存在'))
})
await test('用户白名单条目被合并进英文检测（不误判）', () => {
  mutateUserWhitelist('add', 'Zyxterm', tempProfile)
  const base = resolveConfig({ englishRatioThreshold: 0.5, sentenceRatioThreshold: 0.5, minConsecutiveRunChars: 8, minEnglishChars: 16, minEnglishSentenceChars: 24 })
  const terms = new Set(readUserWhitelist(tempProfile))
  const withTerms = analyzeEnglish('我用 zyxterm 和 config 处理这个事情。', base, terms)
  assert.equal(withTerms.violated, false)
  assert.ok(withTerms.enChars < withoutTermsEnChars(base))
  fs.rmSync(tempProfile, { recursive: true, force: true })
})
function withoutTermsEnChars(cfg) {
  return analyzeEnglish('我用 zyxterm 和 config 处理这个事情。', cfg).enChars
}
await test('降低误判：中文句子中散落多个短技术词不触发', () => {
  const r = analyzeEnglish('我先分析一下这个 plugin 的 output，然后确认 config 里的 cache 是否需要调整，最后再检查 token 的数量是否合适。', cfg)
  assert.equal(r.violated, false)
  assert.ok(r.maxRun < 12, '最长连续英文块应低于 minConsecutiveRunChars')
})
await test('降低误判：中文技术讨论（async/await/callback/const）不触发', () => {
  const r = analyzeEnglish('我用 async 和 await 处理这个 Promise，把 callback 改成 async 函数，再检查 const 和 let 的使用是否规范。', cfg)
  assert.equal(r.violated, false)
})
await test('降低误判：中文夹英文短语里的虚词不计入占比', () => {
  // the / of / to / and / is 等虚词不计入英文字母，也不打断连续块
  const r = analyzeEnglish('我先看看这个文件的内容，then I will check the config and see if it works properly in this case.', cfg)
  assert.equal(r.violated, false)
  assert.ok(r.enChars < cfg.minEnglishChars)
})
await test('虚词透明：大段英文思考（虚词夹在实词间）仍触发，不漏判', () => {
  const r = analyzeEnglish('Let me carefully think about how to solve this problem step by step. I need to inspect the codebase first, then analyze the structure of these modules and decide which approach would be the most efficient one to implement properly.', cfg)
  assert.equal(r.violated, true)
  assert.ok(r.maxRun >= cfg.minConsecutiveRunChars)
})
await test('检测准确性：中文夹整句英文仍触发，且 maxRun 达标', () => {
  const r = analyzeEnglish('好的，我先看看文件内容。Actually I should read the whole file before making any changes to the configuration.', detectCfg)
  assert.equal(r.violated, true)
  assert.ok(r.maxRun >= 12)
  assert.ok(r.sentence !== null)
})
await test('降低误判：中文为主夹英文从句不触发（中文主体保护）', () => {
  const r = analyzeEnglish('我需要先看一下这个文件的结构。Let me check the implementation details and see how the error handling works in this particular module before making any changes to the code.', cfg)
  assert.equal(r.violated, false)
  assert.ok(r.cjk >= 8)
})
await test('纯英文思考仍触发（无中文主体时不保护）', () => {
  const r = analyzeEnglish('Let me think about how to implement this feature step by step, and I need to check the current code structure first.', cfg)
  assert.equal(r.violated, true)
  assert.equal(r.cjk, 0)
})
await test('连续英文块阈值可配置：调高后短英文块不再触发', () => {
  const strict = resolveConfig({ minConsecutiveRunChars: 200, minEnglishChars: 10, minEnglishSentenceChars: 10 })
  const r = analyzeEnglish('Let me think about this carefully.', strict)
  // 单句英文 len ~34 < 200，整体 maxRun 也不达标，因此不触发
  assert.equal(r.violated, false)
})
await test('性能：长文本单遍扫描耗时在线性范围（10 倍文本 < 30 倍耗时）', () => {
  const base = '我先分析一下这个 plugin 的 output，然后确认 config 里的 cache 是否需要调整，最后检查 token 数量。'.repeat(20)
  const long = base.repeat(10)
  const time = (text) => {
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < 50; i++) analyzeEnglish(text, cfg)
    return Number(process.hrtime.bigint() - t0) / 1e6
  }
  const t1 = Math.max(time(base), 0.01)
  const t10 = time(long)
  // 线性算法：10 倍输入耗时应低于 30 倍（旧 O(n²) 会远超此值）
  assert.ok(t10 < t1 * 30, `10x text took ${t10.toFixed(1)}ms vs base ${t1.toFixed(1)}ms`)
})

console.log('重复句子检测')
const rcfg = resolveConfig({ repeatThreshold: 4, minRepeatUnitChars: 6 })
await test('同一句重复 4 次触发', () => {
  const text = '让我检查一下这个文件的内容。'.repeat(4)
  const r = analyzeRepetition(text, rcfg)
  assert.equal(r.violated, true)
  assert.equal(r.mode, 'sentences')
})
await test('同一句只出现 3 次不触发', () => {
  const text = '让我检查一下这个文件的内容。'.repeat(3)
  const r = analyzeRepetition(text, rcfg)
  assert.equal(r.violated, false)
})
await test('无标点的连续重复也能检出', () => {
  const r = analyzeRepetition('我们需要检查配置'.repeat(5), rcfg)
  assert.equal(r.violated, true)
  assert.equal(r.mode, 'consecutive')
})
await test('短句（低于 minRepeatUnitChars）不单独构成句子级重复', () => {
  // 4 次“好的。”不足以形成长度 >= minRepeatUnitChars 的连续周期块，因此不触发
  const r = analyzeRepetition('好的。'.repeat(4), rcfg)
  assert.equal(r.violated, false)
  // 但重复次数足够多、能形成更长周期块时，仍会被连续重复模式（consecutive）捕获
  const heavy = analyzeRepetition('好的。'.repeat(10), rcfg)
  assert.equal(heavy.violated, true)
  assert.equal(heavy.mode, 'consecutive')
})

console.log('主动英文检测（来源判别）')
await test('语料 n-gram：既有语料的英文被标记为引用，不计入自主英文', () => {
  const corpus = collectCorpusEnglishPhrases({
    system: 'You are a helpful assistant that follows the developer guidelines.',
  })
  assert.ok(corpus.has('you are a helpful'))
  const r = detectActiveEnglish(
    'You are a helpful assistant that follows the developer guidelines.',
    resolveConfig({}),
    undefined,
    corpus,
  )
  assert.equal(r.ownChars, 0)
  assert.ok(r.quotedChars > 0)
  assert.equal(r.active, false)
})
await test('语料 n-gram：AI 自主写的英文仍被计入', () => {
  const corpus = collectCorpusEnglishPhrases({ system: 'You are a helpful assistant.' })
  const r = detectActiveEnglish(
    'I will rewrite the scheduler so that retries never duplicate the notification payload.',
    resolveConfig({}),
    undefined,
    corpus,
  )
  assert.ok(r.ownChars > 30)
  assert.equal(r.active, true)
})
await test('误报门控：中文为主体的思考里夹着英文技术词，不判为主动英文', () => {
  const reasoning = '我需要先核对 step、prose、error、finish 的处理顺序，然后检查 retry 与 reminder 的分支，最后确认 fallback 的行为。'
    + '这段中文推理用来确认计划与实现保持一致。'.repeat(12)
  const r = detectActiveEnglish(reasoning, resolveConfig({}), new Set(), new Set())
  // 原始规则（只看 ownChars 与 ownRatio）会命中：41 个自主英文字母、占比 100%
  assert.ok(r.ownChars >= 30)
  assert.ok(r.ownRatio >= 0.4)
  assert.ok(r.cjk > 0)
  assert.ok(r.ownShare < 0.2)
  assert.equal(r.pureEnglishSegment, false)
  assert.equal(r.active, false)
})
await test('误报门控：整段中文为主，但其中有一句纯英文且达到阈值 → 仍判为主动英文', () => {
  const reasoning = '这段中文推理用来确认计划与实现保持一致，并且确保每个分支都能被正确处理，不遗漏任何边界情况。'.repeat(30)
    + 'I will rewrite the scheduler so that retries never duplicate the notification payload.'
  const r = detectActiveEnglish(reasoning, resolveConfig({}), new Set(), new Set())
  assert.ok(r.ownShare < 0.2)
  assert.equal(r.pureEnglishSegment, true)
  assert.equal(r.active, true)
})
await test('误报门控：中文思考里大量列举英文文件名/包名（无英文虚词）→ 不判为主动英文', () => {
  // 旧阈值 0.2 下这条 ownShare=0.76 会被判为主动英文；实际是中文推理 + 英文标识符清单
  const reasoning = '我需要核对 entries header 的顺序以及 tarball scripts packages 的字段，然后检查 vendor standalone clone 与 desktop selftest typecheck 的差异，最后确认 asar app 与 scope 的关系。'
  const r = detectActiveEnglish(reasoning, resolveConfig({}), new Set(), new Set())
  assert.ok(r.ownChars >= 30)
  assert.ok(r.ownShare >= 0.5)
  assert.equal(r.ownStopwords, 0)
  assert.equal(r.pureEnglishSegment, false)
  assert.equal(r.active, false)
})
await test('纯英文句兜底：换行分隔的英文标识符清单（无虚词）不判为主动英文', () => {
  const reasoning = '这段中文推理用来确认计划与实现保持一致，并且确保每个分支都能被正确处理，不遗漏任何边界情况。'.repeat(20)
    + '\nentries header tarball scripts packages vendor standalone clone desktop selftest typecheck\n'
  const r = detectActiveEnglish(reasoning, resolveConfig({}), new Set(), new Set())
  assert.equal(r.pureEnglishSegment, false)
  assert.equal(r.active, false)
})
await test('语法结构门控：自主英文虚词不足（只有 1 个 the）时仍不判为主动英文', () => {
  const reasoning = '我需要核对 entries header the 的顺序以及 tarball scripts packages 的字段，然后检查 vendor standalone clone 与 desktop selftest typecheck 的差异，最后确认 asar app 与 scope 的关系。'
  const r = detectActiveEnglish(reasoning, resolveConfig({}), new Set(), new Set())
  assert.ok(r.ownShare >= 0.5)
  assert.equal(r.ownStopwords, 1)
  assert.equal(r.active, false)
})
await test('语法结构门控：真正用英文思考（含 ≥2 个虚词）仍判为主动英文', () => {
  const r = detectActiveEnglish(
    'I will rewrite the scheduler so that retries never duplicate the notification payload.',
    resolveConfig({}),
    new Set(),
    new Set(),
  )
  assert.ok(r.ownStopwords >= 2)
  assert.ok(r.ownShare >= 0.5)
  assert.equal(r.active, true)
})
await test('语法结构门控：被来源语料判为引用的虚词不计入自主虚词', () => {
  const corpus = collectCorpusEnglishPhrases({ system: 'You are a helpful assistant that follows the developer guidelines.' })
  const r = detectActiveEnglish(
    'You are a helpful assistant that follows the developer guidelines.',
    resolveConfig({}),
    new Set(),
    corpus,
  )
  assert.equal(r.ownChars, 0)
  assert.equal(r.ownStopwords, 0)
  assert.equal(r.active, false)
})
await test('引用语料的英文不触发“英语思考”违规', () => {
  const corpus = collectCorpusEnglishPhrases({
    system: 'You are a helpful assistant that follows the developer guidelines.',
  })
  const r = analyzeEnglish(
    'You are a helpful assistant that follows the developer guidelines.',
    resolveConfig({}),
    undefined,
    corpus,
  )
  assert.equal(r.violated, false)
  assert.equal(r.enChars, 0)
})
await test('主动英文：用户选择“切换为中文”→ 合成 ZH_ACTIVE_ENGLISH 失败并可重试一次', async () => {
  const questions = createQuestionsStub(['切换为中文', '切换为中文'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, activeEnglishMaxRetries: 1, autoReview: false },
    { userQuestions: questions, agents: createAgentsStub('s-act') },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const options = { provider: 'p', model: 'm', sessionId: 's-act' }
  const { out } = await runStream(h, options, chunks)
  // 原有两个 chunk 透传 + 一个合成的失败 chunk
  assert.equal(out.length, 3)
  const last = out.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.equal(questions.calls.length, 1)
  assert.deepEqual(await requestError(h, errPayload('s-act', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })

  // 再来一次同样的主动英文：预算已用尽，不再重试
  await runStream(h, options, chunks)
  assert.equal(await requestError(h, errPayload('s-act', 'ZH_ACTIVE_ENGLISH'), 'downstream'), 'downstream')
})
await test('主动英文：用户选择“取消”→ 合成取消码，且永不重试', async () => {
  const questions = createQuestionsStub(['取消'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReview: false },
    { userQuestions: questions, agents: createAgentsStub('s-cancel') },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cancel' }, chunks)
  const last = out.at(-1)
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH_CANCEL')
  assert.equal(await requestError(h, errPayload('s-cancel', 'ZH_ACTIVE_ENGLISH_CANCEL'), 'downstream'), 'downstream')
})
await test('主动英文：用户选择“确认继续”→ 不中断，并在有效期内不再询问', async () => {
  const questions = createQuestionsStub(['确认继续'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReview: false },
    { userQuestions: questions, agents: createAgentsStub('s-allow') },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-allow' }, chunks)
  assert.equal(out.length, 2)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(questions.calls.length, 1)

  // 有效期内再发生同样的主动英文，不再询问、也不干预
  const again = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-allow' }, chunks)
  assert.equal(again.out.at(-1).reason.kind, 'stop')
  assert.equal(questions.calls.length, 1)
})
await test('主动英文：询问服务不可用时按降级策略处理（remind 不中断）', async () => {
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, activeEnglishFallback: 'remind', autoReview: false },
    { userQuestions: createQuestionsStub([]), agents: createAgentsStub('s-noask') },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-noask' }, chunks)
  assert.equal(out.at(-1).reason.kind, 'stop')
})
await test('主动英文：主动英文的强制预算与普通违规预算互不干扰', async () => {
  const questions = createQuestionsStub(['切换为中文'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, activeEnglishMaxRetries: 1, maxRetries: 1 },
    { userQuestions: questions, agents: createAgentsStub('s-both') },
  )
  // 先触发一次普通“重复句子”违规（restart 模式）：消耗的是普通预算，而非主动英文预算
  await runStream(h, { provider: 'p', model: 'm', sessionId: 's-both' }, [
    { type: 'reasoning-delta', index: 0, text: '让我检查一下这个文件的内容。'.repeat(4) },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.deepEqual(await requestError(h, errPayload('s-both'), 'downstream'), { kind: 'retry' })

  // 再触发主动英文：应拿到自己的独立预算，而不是被普通预算占满
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-both' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.deepEqual(await requestError(h, errPayload('s-both', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })
})
await test('主动英文：中文作答不触发询问', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-cn') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cn' }, [
    { type: 'text-delta', index: 0, text: '好的，我已经按你的要求用简体中文重写了调度器，并且补上了重试去重的测试。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(questions.calls.length, 0)
})
await test('误报门控：中文为主体的思考夹带英文技术词 → 不询问、不中断（真实日志回归）', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, autoReviewMinCharFactor: 2 },
    { userQuestions: questions, agents: createAgentsStub('s-cn-tech') },
  )
  const reasoning = '我需要先核对 step、prose、error、finish 的处理顺序，然后检查 retry 与 reminder 的分支，最后确认 fallback 的行为。'
    + '之前日志里英文词只是散落的技术术语，中文才是主体，不应该被判断成用英语在思考。'
    + '如果检测器只统计英文词的总量，却忽略同一段里汉字占了多少，就会把正常的中文技术讨论误伤。'
    + '因此除了英文总量与占比之外，还要看英文在整段散文中是否占据主体位置，这样才不会频繁打扰。'
    + '同时还要保留一个例外：如果整段中文为主，但其中有一句完全不含汉字的英文句子且达到阈值，仍要提醒。'
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cn-tech' }, [
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'text-delta', index: 0, text: '好的，已完成检查。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(questions.calls.length, 0)
})

console.log('插件完整流程（llm/stream -> request-error -> 提醒）')
await test('中文思考正常透传，不中断组件流', async () => {
  const h = createHarness(BASE_TEST_CONFIG)
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '我先检查一下项目的结构和现有插件的写法，然后再决定接下来怎么做。' },
    { type: 'reasoning-delta', index: 0, text: '这段内容全部是中文，不应该触发任何保护。' },
    { type: 'text-delta', index: 0, text: '好的。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-pass' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(state.returnCalled, false)
  const reminder = h.contexts.get('zh-language.reminder')
  assert.equal(reminder.text({ session: { id: 's-pass' } }), '')
})

await test('remind 模式：检测到英文不中断当前生成，也不请求重试', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, interveneMode: 'remind', maxRetries: 2, detectActiveEnglish: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'text-delta', index: 0, text: '好的，我继续用中文回答。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-remind' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(state.returnCalled, false)
  assert.equal(await requestError(h, errPayload('s-remind'), 'downstream'), 'downstream')
  const text = h.contexts.get('zh-language.reminder').text({ session: { id: 's-remind' } })
  assert.ok(text.includes('简体中文'))
  assert.ok(!text.includes('累计'))
})

await test('英文思考被中断并合成 error finish；下游流被关闭', async () => {
  // 主动英文检测关闭时，reasoning 里的英文走传统“英语思考”通道（interveneMode:'restart'）
  const h = createHarness({ ...BASE_TEST_CONFIG, detectActiveEnglish: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'text-delta', index: 0, text: 'I will...' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-eng' }, chunks)
  assert.equal(out.length, 1)
  const last = out[0]
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_REASONING_GUARD')
  assert.ok(typeof last.reason.failure.message === 'string' && last.reason.failure.message.includes('强制中文思考'))
  assert.equal(state.returnCalled, true)
  assert.equal(state.yielded, 1)

  const reminder = h.contexts.get('zh-language.reminder')
  const text = reminder.text({ session: { id: 's-eng' } })
  assert.ok(text.includes('<system-reminder>'))
  assert.ok(text.includes('强制中文思考'))
  assert.ok(text.includes('简体中文'))
  assert.ok(text.includes('简体中文'))

  const rule = h.sections.get('zh-language.rule')
  assert.ok(rule.text().includes('最高优先级指令'))
  assert.ok(rule.text().includes('token'))
  assert.ok(rule.text().includes('AI'))
  assert.equal(rule.interpolate, false)
  assert.equal(reminder.interpolate, false)
})

await test('request-error 在重试预算内返回 retry，耗尽后交还下游', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, maxRetries: 1, checkIntervalChars: 20, minReasoningChars: 20, minEnglishChars: 8, detectActiveEnglish: false })
  const englishChunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully and check everything.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const options = { provider: 'p', model: 'm', sessionId: 's-retry' }

  await runStream(h, options, englishChunks)
  assert.deepEqual(await requestError(h, errPayload('s-retry'), 'downstream'), { kind: 'retry' })

  await runStream(h, options, englishChunks)
  assert.equal(await requestError(h, errPayload('s-retry'), 'downstream'), 'downstream')

  // 无关失败码始终透传
  assert.equal(await requestError(h, errPayload('s-other', 'PROVIDER_ERROR'), 'downstream'), 'downstream')
})

await test('历史请求的英文思考不计入后续请求占比（每个请求独立窗口）', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, detectActiveEnglish: false })
  const options = { provider: 'p', model: 'm', sessionId: 's-history' }

  // 第一次请求：整段英文，触发保护
  const first = await runStream(h, options, [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(first.out.at(-1).reason.kind, 'error')

  // 第二次请求：中文思考达到检查阈值，但本请求内没有英文。
  // 若历史英文被累计进来，这里会因为占比过高被误判为违规。
  const second = await runStream(h, options, [
    { type: 'reasoning-delta', index: 0, text: '我先看一下这次的配置项，确认没有问题后继续处理后续的修改与验证工作。整个流程保持中文推理，不再使用英文大段思考。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(second.out.length, 2)
  assert.equal(second.out.at(-1).reason.kind, 'stop')
  assert.equal(await requestError(h, errPayload('s-history'), 'downstream'), 'downstream')
})

await test('pre-step 会为新的 step 重置重试预算', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, maxRetries: 1, checkIntervalChars: 20, minReasoningChars: 20, minEnglishChars: 8, detectActiveEnglish: false })
  const englishChunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully and check everything.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const options = { provider: 'p', model: 'm', sessionId: 's-step' }
  await runStream(h, options, englishChunks)
  assert.deepEqual(await requestError(h, errPayload('s-step')), { kind: 'retry' })

  await preStep(h, { agent: { session: { id: 's-step' } }, messages: [] })
  // 重置后没有新的违规：stale error 不再触发重试
  assert.equal(await requestError(h, errPayload('s-step'), 'downstream'), 'downstream')

  // 新 step 的新违规重新获得一次重试
  await runStream(h, options, englishChunks)
  assert.deepEqual(await requestError(h, errPayload('s-step')), { kind: 'retry' })
})

await test('正常完成会清空当前 step 的强制重试计数', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, maxRetries: 1, checkIntervalChars: 20, minReasoningChars: 20, minEnglishChars: 8, detectActiveEnglish: false })
  const options = { provider: 'p', model: 'm', sessionId: 's-ok' }
  await runStream(h, options, [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully and check everything.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.deepEqual(await requestError(h, errPayload('s-ok')), { kind: 'retry' })

  // 这一次是纯中文正常结束
  await runStream(h, options, [
    { type: 'reasoning-delta', index: 0, text: '我先仔细检查项目的结构和现有实现，再决定下一步应该修改哪些代码。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  // 违规记录仍在（自我约束保留），但 retry 预算已清零
  assert.ok(h.contexts.get('zh-language.reminder').text({ session: { id: 's-ok' } }).includes('简体中文'))
  assert.equal(await requestError(h, errPayload('s-ok'), 'downstream'), 'downstream')
})

await test('重复句子触发 error finish，并在提醒中说明重复', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, repeatThreshold: 3, minRepeatUnitChars: 6, minEnglishChars: 999 })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '让我检查一下这个文件的内容。'.repeat(4) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-rep' }, chunks)
  assert.equal(out.length, 1)
  assert.equal(out[0].reason.kind, 'error')
  assert.ok(out[0].reason.failure.message.includes('重复'))
  assert.ok(h.contexts.get('zh-language.reminder').text({ session: { id: 's-rep' } }).includes('简体中文'))
})

await test('围栏代码块内容不参与英文判断（跨多个检查点）', async () => {
  const h = createHarness({
    ...BASE_TEST_CONFIG,
    checkIntervalChars: 20,
    minReasoningChars: 20,
    minEnglishChars: 999,
    minEnglishSentenceChars: 999,
    repeatThreshold: 99,
  })
  const code = 'const value = function () { return async (await task) }\n'
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '我需要先看一下代码实现：\n```js\n' },
    { type: 'reasoning-delta', index: 0, text: code.repeat(5) },
    { type: 'reasoning-delta', index: 0, text: '```\n这段代码逻辑比较清楚，接下来继续检查其他文件。' },
    { type: 'reasoning-delta', index: 0, text: '整体来看没有发现明显问题，可以继续下一步。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-code' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(state.returnCalled, false)
})

await test('流式数学检测：公式不触发中断并写入运行日志；关闭后不再记录', async () => {
  const base = {
    ...BASE_TEST_CONFIG,
    checkIntervalChars: 20,
    minReasoningChars: 20,
    minEnglishChars: 999,
    minEnglishSentenceChars: 999,
    repeatThreshold: 99,
    detectActiveEnglish: false,
  }
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '接下来验证公式 x^2 + y^2 = r^2 的正确性，' },
    { type: 'reasoning-delta', index: 0, text: '并代入数值 3^2 + 4^2 = 5^2 检查结果是否一致。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const h = createHarness(base)
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-math' }, chunks)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.ok(h.logs.some(([level, message]) => level === 'info' && message.includes('检测到数学内容')))
  const off = createHarness({ ...base, detectMath: false })
  const offRun = await runStream(off, { provider: 'p', model: 'm', sessionId: 's-math-off' }, chunks)
  assert.equal(offRun.out.at(-1).reason.kind, 'stop')
  assert.ok(!off.logs.some(([, message]) => message.includes('检测到数学内容')))
})

await test('带 purpose 的辅助请求（如 compaction）完全跳过', async () => {
  const h = createHarness(BASE_TEST_CONFIG)
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-c', purpose: 'compaction' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(state.returnCalled, false)
  assert.equal(h.contexts.get('zh-language.reminder').text({ session: { id: 's-c' } }), '')
})

await test('onlyModels 不匹配时跳过', async () => {
  // 默认 enforceAllModels=true 会忽略 onlyModels；要验证过滤行为需显式关闭“强制所有模型”。
  const h = createHarness({ ...BASE_TEST_CONFIG, enforceAllModels: false, onlyModels: ['other-model', 'other-provider'] })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-model' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

await test('onlyModels 匹配 "provider/model" 时生效', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, onlyModels: ['p/m'], detectActiveEnglish: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-model2' }, chunks)
  assert.equal(out.length, 1)
  assert.equal(out[0].reason.kind, 'error')
})

await test('违规记忆在 TTL 过期后从提醒中消失', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, memoryTtlMs: 40, checkIntervalChars: 20, minReasoningChars: 20, minEnglishChars: 8, detectActiveEnglish: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully and check everything.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  await runStream(h, { provider: 'p', model: 'm', sessionId: 's-ttl' }, chunks)
  const reminder = h.contexts.get('zh-language.reminder')
  assert.ok(reminder.text({ session: { id: 's-ttl' } }).includes('简体中文'))
  await new Promise((r) => setTimeout(r, 70))
  assert.equal(reminder.text({ session: { id: 's-ttl' } }), '')
})

await test('maxRetries=0 时只强制一次、不重试', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, maxRetries: 0, checkIntervalChars: 20, minReasoningChars: 20, minEnglishChars: 8, detectActiveEnglish: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully and check everything.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  await runStream(h, { provider: 'p', model: 'm', sessionId: 's-zero' }, chunks)
  assert.equal(await requestError(h, errPayload('s-zero'), 'downstream'), 'downstream')
})

await test('enabled=false 时全部放行且不注册有效提醒', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, enabled: false })
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out, state } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-off' }, chunks)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(state.returnCalled, false)
  assert.equal(h.contexts.get('zh-language.reminder').text({ session: { id: 's-off' } }), '')
  assert.equal(h.sections.get('zh-language.rule').text(), '')
})

// ---------------------------------------------------------------------------
// 回归：Cordis 4 对未 inject 服务做属性访问会抛错，可选服务必须用 ctx.get() 读取
// （真实宿主错误：cannot get property "userQuestions" without inject → 每个 turn 失败）
// ---------------------------------------------------------------------------
await test('回归：严格 Cordis 下主动英文询问不抛错（未 inject 的 userQuestions/agents 走 ctx.get）', async () => {
  const questions = createQuestionsStub(['确认继续'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReview: false },
    { userQuestions: questions, agents: createAgentsStub('s-cordis') },
    { strictCordisServices: true },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cordis' }, chunks)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(questions.calls.length, 1)
})

await test('回归：严格 Cordis 下服务缺失时降级提醒，不抛错也不打断流', async () => {
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, activeEnglishFallback: 'remind', autoReview: false },
    { userQuestions: createQuestionsStub([]), agents: undefined },
    { strictCordisServices: true },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cordis-miss' }, chunks)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

await test('回归：严格 Cordis 下无 userQuestions 服务时按降级策略处理', async () => {
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, activeEnglishFallback: 'remind', autoReview: false },
    {},
    { strictCordisServices: true },
  )
  const chunks = [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cordis-noq' }, chunks)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

await test('回归：discoverAllowTerms 对未 inject 的 tools/agents 不抛错（通过 ctx.get）', () => {
  const ctx = {
    get: (name) => ({
      tools: { getAll: () => [{ name: 'read_file', parameters: { properties: { file_path: {} } }, description: '' }] },
      commands: { list: () => [{ name: 'compact' }] },
      agents: { list: () => [{}] },
    })[name],
    get tools() { throw new Error('cannot get property "tools" without inject') },
    get agents() { throw new Error('cannot get property "agents" without inject') },
  }
  const set = discoverAllowTerms(ctx, undefined, false)
  for (const term of ['read_file', 'file_path', 'compact']) assert.ok(set.has(term), `未发现术语 ${term}`)
})

// ---------------------------------------------------------------------------
// 来源优先：AI 自主英文（含推理中的主动英文）走“主动英文”询问流程；
// 引用系统提示词/工具返回/界面等既有英文不触发警告，也不进入“英语思考”流程。
// ---------------------------------------------------------------------------
await test('主动英文：推理中的英文由 AI 自主生成 → 流结束后询问，不走普通“英语思考”失败码', async () => {
  const questions = createQuestionsStub(['切换为中文'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-reason-ask') },
  )
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'text-delta', index: 0, text: '好的，我继续用中文回答。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-reason-ask' }, chunks)
  // 流式检查点不中断（英文属于主动英文通道），而是流结束后询问用户
  assert.equal(questions.calls.length, 1)
  const last = out.at(-1)
  assert.equal(last.type, 'finish')
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.deepEqual(await requestError(h, errPayload('s-reason-ask', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })
  // 普通“英语思考”失败码没有被记成可重试的违规
  assert.equal(await requestError(h, errPayload('s-reason-ask', 'ZH_REASONING_GUARD'), 'downstream'), 'downstream')
})

await test('主动英文：AI 中文思考 + 环境/界面含大量英文 → 不询问、不违规', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-env') },
  )
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: '我先读取这个界面文件，确认按钮上的标签是什么意思，然后再用中文向用户解释。' },
    { type: 'text-delta', index: 0, text: '这个界面上的文字只是软件自身的显示内容，我的推理和回答始终保持简体中文。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, {
    provider: 'p',
    model: 'm',
    sessionId: 's-env',
    system: 'You are a helpful assistant that follows the developer guidelines and responds in the user language.',
    messages: [
      { role: 'user', content: 'Please look at this UI screen: Save changes / Cancel / Settings / Preferences / Notifications.' },
      { role: 'tool', content: [{ type: 'text', text: 'Button label: Save changes. Tooltip: This will overwrite the existing configuration file and restart the service.' }] },
    ],
  }, chunks)
  assert.equal(questions.calls.length, 0)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(h.contexts.get('zh-language.reminder').text({ session: { id: 's-env' } }), '')
})

await test('主动英文：推理中引用系统提示词/工具返回的英文原文 → 不询问、不违规', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-quote') },
  )
  const systemLine = 'You are a helpful assistant that follows the developer guidelines.'
  const toolLine = 'The deployment finished successfully and the service is healthy now.'
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: `系统提示词里写着“${systemLine}”，工具返回里又写着“${toolLine}”。我核对完这两段引用后，继续用中文完成当前任务。` },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, {
    provider: 'p',
    model: 'm',
    sessionId: 's-quote',
    system: systemLine,
    messages: [{ role: 'tool', content: [{ type: 'text', text: toolLine }] }],
  }, chunks)
  assert.equal(questions.calls.length, 0)
  assert.equal(out.length, chunks.length)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(h.contexts.get('zh-language.reminder').text({ session: { id: 's-quote' } }), '')
})

await test('主动英文：中英混合时按来源区分——自主英文占主导才触发询问', async () => {
  const systemLine = 'You are a helpful assistant that follows the developer guidelines.'
  const englishParagraph = 'I will rewrite the scheduler so that retries never duplicate the notification payload.'

  // 1) 自主英文 + 引用混合，自主英文占主导 → 触发询问
  const qOwn = createQuestionsStub(['确认继续'])
  const hOwn = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: qOwn, agents: createAgentsStub('s-mix-own') },
  )
  const ownRun = await runStream(hOwn, { provider: 'p', model: 'm', sessionId: 's-mix-own', system: systemLine }, [
    { type: 'reasoning-delta', index: 0, text: `${systemLine} 我确认完这段引用，接下来还要重新设计调度模块。${englishParagraph}` },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(qOwn.calls.length, 1)
  assert.equal(ownRun.out.at(-1).reason.kind, 'stop')

  // 2) 引用占主导、自主英文极少 → 不询问
  const qQuote = createQuestionsStub([])
  const hQuote = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: qQuote, agents: createAgentsStub('s-mix-quote') },
  )
  const quoteRun = await runStream(hQuote, { provider: 'p', model: 'm', sessionId: 's-mix-quote', system: systemLine }, [
    { type: 'reasoning-delta', index: 0, text: `${systemLine} 我照抄了这段说明，接着继续用中文处理。I can help.` },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(qQuote.calls.length, 0)
  assert.equal(quoteRun.out.length, 2)
  assert.equal(quoteRun.out.at(-1).reason.kind, 'stop')
})

await test('主动英文：推理中主动英文 + 用户取消 → 不重试、不产生可重试的普通“英语思考”违规', async () => {
  const questions = createQuestionsStub(['取消'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-cancel-reason') },
  )
  const chunks = [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first.' },
    { type: 'text-delta', index: 0, text: '好的，我继续用中文回答。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-cancel-reason' }, chunks)
  assert.equal(questions.calls.length, 1)
  const last = out.at(-1)
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH_CANCEL')
  // 取消码不重试；普通英语思考码没有被记成可重试的违规
  assert.equal(await requestError(h, errPayload('s-cancel-reason', 'ZH_ACTIVE_ENGLISH_CANCEL'), 'downstream'), 'downstream')
  assert.equal(await requestError(h, errPayload('s-cancel-reason', 'ZH_REASONING_GUARD'), 'downstream'), 'downstream')
})

// ---------------------------------------------------------------------------
// 强化：强制所有模型遵循 + 自动审理机制
// ---------------------------------------------------------------------------
await test('默认配置开启强制所有模型、强制中文思考与自动审理', () => {
  const cfg = resolveConfig({})
  assert.equal(cfg.enforceAllModels, true)
  assert.equal(cfg.forceChineseThinking, true)
  assert.equal(cfg.autoReview, true)
  assert.equal(cfg.autoReviewForceOwnRatio, 0.7)
  assert.equal(cfg.autoReviewMinCharFactor, 2)
  // 其他模型（非 DeepSeek 系列）常常无法完成询问流程：默认必须强制重试而不是放行。
  assert.equal(cfg.activeEnglishFallback, 'interrupt')
  assert.equal(cfg.activeEnglishMaxRetries, 2)
})

await test('强制所有模型：规则提示明确适用于所有模型、提供方与子代理', () => {
  const text = buildRuleText(resolveConfig({}))
  assert.ok(text.includes('所有模型'))
  assert.ok(text.includes('所有提供方'))
  assert.ok(text.includes('子代理'))
  const off = buildRuleText(resolveConfig({ enforceAllModels: false }))
  assert.ok(!off.includes('所有模型、所有提供方'))
})

await test('强制所有模型：enforceAllModels 默认开启 → 忽略 onlyModels 过滤', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, onlyModels: ['other/provider'] },
    { userQuestions: questions, agents: createAgentsStub('s-all-models') },
  )
  const { out } = await runStream(h, { provider: 'any', model: 'unlisted-x', sessionId: 's-all-models' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  // 被检测到（自动审理直接强制）→ 合成 ZH_ACTIVE_ENGLISH
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
})

await test('强制所有模型：enforceAllModels=false 时恢复 onlyModels 过滤', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, enforceAllModels: false, onlyModels: ['other/provider'], activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-only-model') },
  )
  const { out } = await runStream(h, { provider: 'any', model: 'unlisted-x', sessionId: 's-only-model' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 0)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

await test('自动审理：证据明确（自主英文占比高且量足）→ 不询问，自动强制并重试', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-auto-force') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-auto-force' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 0)
  const last = out.at(-1)
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.deepEqual(await requestError(h, errPayload('s-auto-force', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })
})

await test('自动审理：推理中的明确主动英文同样自动强制（不询问用户）', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-auto-force-reason') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-auto-force-reason' }, [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about how to solve this problem step by step. I will inspect the codebase first and then rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 0)
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
})

await test('流式早停：英文思考还没流完就自动强制中文（其他模型的整段英文思考被及时打断）', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-early-stop') },
  )
  const pieces = [
    'Let me think about how to solve this problem step by step. ',
    'I will inspect the codebase first and then rewrite the scheduler ',
    'so that retries never duplicate the notification payload. ',
    'Then I will rerun every test and verify the behavior of the guard. ',
    'Finally I will summarize the changes for the user in the answer. ',
  ]
  const chunks = [
    ...pieces.map((text) => ({ type: 'reasoning-delta', index: 0, text })),
    { type: 'finish', reason: { kind: 'stop' } },
  ]
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-early-stop' }, chunks)
  assert.equal(questions.calls.length, 0)
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  // 没有等整段思考流完：finish chunk 没有被透传，后面的英文 delta 也没有全部流出。
  assert.ok(out.length < chunks.length, `期望流式早停（out=${out.length}, chunks=${chunks.length}）`)
  assert.equal(out.some((chunk) => chunk.type === 'finish' && chunk.reason?.kind === 'stop'), false)
})

await test('默认降级=强制：询问不可用时主动英文仍然中断并重试（不是只提醒）', async () => {
  // autoReviewMinCharFactor=20 → 自动强制门槛 400 字母，够不着；会进入询问。
  // 这里没有 userQuestions 服务 → unavailable → 默认 activeEnglishFallback='interrupt' → 强制重试。
  const h = createHarness({ ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReviewMinCharFactor: 20 })
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-fallback-force' }, [
    { type: 'reasoning-delta', index: 0, text: 'Let me think about this carefully. I will inspect the codebase first.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.deepEqual(await requestError(h, errPayload('s-fallback-force', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })
})

await test('自动审理：证据不足、拿不准 → 交由用户选择', async () => {
  // autoReviewMinCharFactor=20 → 自动强制门槛 400 字母，远超文本的 51 字母 → 不自动裁决
  const questions = createQuestionsStub(['确认继续'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReviewMinCharFactor: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-auto-unsure') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-auto-unsure' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 1)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

await test('自动审理：forceChineseThinking=false → 自动确认“不强制”，不询问也不中断', async () => {
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, forceChineseThinking: false },
    { userQuestions: questions, agents: createAgentsStub('s-no-force') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-no-force' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 0)
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.equal(h.contexts.get('zh-language.reminder').text({ session: { id: 's-no-force' } }), '')
})

await test('自动审理：autoReview=false 时恢复“命中即询问用户”', async () => {
  const questions = createQuestionsStub(['确认继续'])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReview: false },
    { userQuestions: questions, agents: createAgentsStub('s-no-review') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-no-review' }, [
    { type: 'text-delta', index: 0, text: 'I will rewrite the scheduler so that retries never duplicate the notification payload.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(questions.calls.length, 1)
  assert.equal(out.at(-1).reason.kind, 'stop')
})

// ---------------------------------------------------------------------------
// 用户配置持久化 + 配置 API + 自动审理记录 + 持久策略 + 子代理 + 汇总级检测
// ---------------------------------------------------------------------------
const ENGLISH_SAMPLE = 'I will rewrite the scheduler so that retries never duplicate the notification payload.'
const englishTextChunks = () => [
  { type: 'text-delta', index: 0, text: ENGLISH_SAMPLE },
  { type: 'finish', reason: { kind: 'stop' } },
]

await test('用户配置：校验拒绝未知键/非法值，写入后可读回且合并保留旧键', () => {
  resetUserConfig()
  const bad = validateUserConfigPatch({ activeEnglishPolicy: 'maybe', bogus: 1 })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((e) => e.includes('activeEnglishPolicy')))
  assert.ok(bad.errors.some((e) => e.includes('bogus')))
  assert.equal(readUserConfig().activeEnglishPolicy, undefined)
  assert.equal(writeUserConfig({ activeEnglishPolicy: 'force' }).ok, true)
  assert.equal(writeUserConfig({ autoReview: false, activeEnglishMinChars: 12 }).ok, true)
  assert.deepEqual(readUserConfig(), { activeEnglishPolicy: 'force', autoReview: false, activeEnglishMinChars: 12 })
  assert.equal(writeUserConfig({ autoReview: 'x' }).ok, false)
  assert.equal(writeUserConfig({ activeEnglishPolicy: 'invalid' }).ok, false)
  assert.ok(USER_CONFIG_KEYS.includes('activeEnglishPolicy'))
  assert.deepEqual([...ACTIVE_ENGLISH_POLICIES], ['ask', 'force', 'allow'])
  resetUserConfig()
})

await test('用户配置：持久值叠加在宿主配置之上（resolveConfig 默认 ask）', async () => {
  resetUserConfig()
  try {
    assert.equal(resolveConfig({}).activeEnglishPolicy, 'ask')
    writeUserConfig({ activeEnglishPolicy: 'force', autoReview: false })
    const questions = createQuestionsStub([])
    const h = createHarness(
      { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
      { userQuestions: questions, agents: createAgentsStub('s-config-overlay') },
    )
    const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-config-overlay' }, englishTextChunks())
    // 持久配置 force 生效：不询问，直接自动强制
    assert.equal(questions.calls.length, 0)
    assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  } finally { resetUserConfig() }
})

await test('配置 API：GET 返回运行配置与审理记录；POST 保存后立即生效', async () => {
  resetUserConfig()
  try {
    const connection = createConnectionStub()
    const questions = createQuestionsStub([])
    const h = createHarness(
      { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
      { userQuestions: questions, agents: createAgentsStub('s-api'), connection, effect: (fn) => fn() },
    )
    const route = connection.routes.get('/api/zh-language/config')
    assert.ok(route, '配置 API 应已注册')
    const getJson = async () => (await route.fetch(new Request('http://localhost/api/zh-language/config', { method: 'GET' }))).json()
    const postJson = async (body) => route.fetch(new Request('http://localhost/api/zh-language/config', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }))
    const get1 = await getJson()
    assert.equal(get1.ok, true)
    assert.equal(get1.config.activeEnglishPolicy, 'ask')
    assert.equal(get1.config.forceChineseThinking, true)
    assert.equal(get1.config.enabled, true)
    assert.equal(get1.config.activeEnglishMinChars, 20)
    const postRes = await postJson({ activeEnglishPolicy: 'force' })
    assert.equal(postRes.status, 200)
    const post = await postRes.json()
    assert.equal(post.ok, true)
    assert.equal(post.config.activeEnglishPolicy, 'force')
    assert.deepEqual(readUserConfig(), { activeEnglishPolicy: 'force' })

    const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-api' }, englishTextChunks())
    assert.equal(questions.calls.length, 0)
    assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')

    const get2 = await getJson()
    assert.ok(get2.reviews.length >= 1)
    const lastReview = get2.reviews.at(-1)
    assert.equal(lastReview.sessionId, 's-api')
    assert.equal(lastReview.outcome, 'auto-force')
    assert.ok(lastReview.ownChars > 0)
    assert.ok(lastReview.ownRatio > 0)
    assert.equal(typeof lastReview.reason, 'string')
    assert.ok(get2.outcomes['auto-force'].includes('强制'))

    const badRes = await postJson({ activeEnglishPolicy: 'bogus' })
    assert.equal(badRes.status, 400)
    assert.equal((await badRes.json()).ok, false)
    const badJsonRes = await route.fetch(new Request('http://localhost/api/zh-language/config', { method: 'POST', body: 'not json' }))
    assert.equal(badJsonRes.status, 400)
  } finally { resetUserConfig() }
})

await test('询问选项：包含两个持久选项；选择“以后总是自动强制”→ 保存 force，下一轮不再询问直接强制', async () => {
  resetUserConfig()
  try {
    const questions = createQuestionsStub(['以后总是自动强制'])
    const config = { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReviewMinCharFactor: 20 }
    const h = createHarness(config, { userQuestions: questions, agents: createAgentsStub('s-forever-force') })
    const first = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-forever-force' }, englishTextChunks())
    assert.equal(questions.calls.length, 1)
    const labels = questions.calls[0].questions[0].options.map((o) => o.label)
    assert.ok(labels.includes('以后总是自动强制'))
    assert.ok(labels.includes('以后不再询问（默认放行）'))
    assert.equal(first.out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
    assert.equal(readUserConfig().activeEnglishPolicy, 'force')
    // 持久选项生效后：下一轮不再询问，直接强制
    const second = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-forever-force' }, englishTextChunks())
    assert.equal(questions.calls.length, 1)
    assert.equal(second.out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
    // 提醒里带有“主动使用英文”的自我约束说明
    const reminder = h.contexts.get('zh-language.reminder').text({ session: { id: 's-forever-force' } })
    assert.ok(reminder.includes('主动使用英文'))
  } finally { resetUserConfig() }
})

await test('询问选项：选择“以后不再询问（默认放行）”→ 保存 allow，下一轮不再询问也不强制', async () => {
  resetUserConfig()
  try {
    const questions = createQuestionsStub(['以后不再询问（默认放行）'])
    const config = { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReviewMinCharFactor: 20 }
    const h = createHarness(config, { userQuestions: questions, agents: createAgentsStub('s-forever-allow') })
    const first = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-forever-allow' }, englishTextChunks())
    assert.equal(questions.calls.length, 1)
    assert.equal(first.out.at(-1).reason.kind, 'stop')
    assert.equal(readUserConfig().activeEnglishPolicy, 'allow')
    const second = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-forever-allow' }, englishTextChunks())
    assert.equal(questions.calls.length, 1)
    assert.equal(second.out.at(-1).reason.kind, 'stop')
  } finally { resetUserConfig() }
})

await test('子代理场景：宿主以 DELEGATED_CALLER 拒绝询问 → 自动强制中文并重试', async () => {
  resetUserConfig()
  const delegated = Object.assign(new Error('delegated caller cannot ask'), { code: 'DELEGATED_CALLER' })
  const questions = createQuestionsStub([delegated])
  const config = { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20, autoReviewMinCharFactor: 20 }
  const h = createHarness(config, { userQuestions: questions, agents: createAgentsStub('s-subagent') })
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-subagent' }, englishTextChunks())
  assert.equal(questions.calls.length, 1)
  const last = out.at(-1)
  assert.equal(last.reason.kind, 'error')
  assert.equal(last.reason.failure.code, 'ZH_ACTIVE_ENGLISH')
  assert.ok(last.reason.failure.message.includes('DELEGATED_CALLER'))
  assert.deepEqual(await requestError(h, errPayload('s-subagent', 'ZH_ACTIVE_ENGLISH'), 'downstream'), { kind: 'retry' })
})

await test('汇总级检测：早期出现主动英文、末尾大段中文（窗口外）仍能被发现并自动强制', async () => {
  resetUserConfig()
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, checkIntervalChars: 5000, minReasoningChars: 1, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-summary-early') },
  )
  const earlyEnglish = 'Let me carefully reason about how the streaming scheduler should deduplicate retried notification payloads and preserve ordering.'
  const chineseTail = '接下来我检查本地代码，确认所有分支都能正确处理，然后整理测试与文档。'.repeat(20)
  assert.ok(chineseTail.length > 600)
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-summary-early' }, [
    // 真实英文句子后面通常有空白或换行；这里用换行把纯英文句子与中文正文分开。
    { type: 'reasoning-delta', index: 0, text: earlyEnglish + '\n' + chineseTail },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
})

await test('汇总级检测：短思考（不足 minReasoningChars）也能被发现', async () => {
  resetUserConfig()
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, minReasoningChars: 200, activeEnglishMinChars: 6 },
    { userQuestions: questions, agents: createAgentsStub('s-summary-short') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-summary-short' }, [
    { type: 'reasoning-delta', index: 0, text: 'Let me inspect the scheduler now.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
})

await test('汇总级检测：整段 reasoning 块（非 delta）同样能被发现并自动强制', async () => {
  resetUserConfig()
  const questions = createQuestionsStub([])
  const h = createHarness(
    { ...BASE_TEST_CONFIG, activeEnglishMinChars: 20 },
    { userQuestions: questions, agents: createAgentsStub('s-reasoning-block') },
  )
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-reasoning-block' }, [
    { type: 'reasoning', index: 0, text: 'Let me carefully reason about how the streaming scheduler should deduplicate retried notification payloads and preserve ordering.' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.at(-1).reason.kind, 'error')
  assert.equal(out.at(-1).reason.failure.code, 'ZH_ACTIVE_ENGLISH')
})

console.log('循环思考自动删除')
await test('循环思考检测：短周期单元连续重复识别为 cycle 且只保留第一次', () => {
  const c = resolveConfig({ loopMinRepeats: 2, minRepeatUnitChars: 6, repeatThreshold: 99 })
  const text = '读取。执行。'.repeat(4)
  const r = analyzeLoop(text, c)
  assert.equal(r.violated, true)
  assert.equal(r.mode, 'cycle')
  assert.equal(r.count, 4)
  const stripped = stripLoopedTail(text, c)
  assert.ok(stripped.removed > 0)
  assert.equal(stripped.text, '读取。执行。')
})
await test('循环思考：流内自动删除循环副本，只保留一次并记录告警', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, loopMinRepeats: 2, minRepeatUnitChars: 6, repeatThreshold: 99 })
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-loop' }, [
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0].text, '读取。执行。')
  assert.equal(out[1].reason.kind, 'stop')
  assert.ok(h.logs.some(([level, msg]) => level === 'warn' && msg.includes('循环思考')))
})
await test('循环思考：关闭 loopDetection 后不删除循环副本', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, loopDetection: false, loopMinRepeats: 2, minRepeatUnitChars: 6, repeatThreshold: 99 })
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-loop-off' }, [
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  assert.equal(out.length, 4)
})
await test('循环思考：达到删除上限后中断并要求用简体中文重试', async () => {
  const h = createHarness({ ...BASE_TEST_CONFIG, loopMinRepeats: 2, loopMaxStrips: 2, minRepeatUnitChars: 6, repeatThreshold: 99 })
  const { out } = await runStream(h, { provider: 'p', model: 'm', sessionId: 's-loop-limit' }, [
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'reasoning-delta', index: 0, text: '读取。执行。' },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
  const last = out.at(-1)
  assert.equal(last.reason.kind, 'error')
  assert.ok(last.reason.failure.message.includes('循环思考'))
})
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
