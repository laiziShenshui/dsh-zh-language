# 强制中文思考（dsh-zh-language）

一个 DeepSeek Harness（DSH）本地插件：约束模型的**内部思考（reasoning / thinking）使用简体中文**，允许保留 AI、token 以及专有名词、英文缩写、代码标识符等例外；检测到英文思考倾向或重复同一句话时，立即**强制提醒**并让宿主**自动重新思考**（重试当前 step）。

纯 ESM、零第三方依赖，只通过 DSH 的 `systemPrompt` 服务与 `llm/stream`、`agent/request-error`、`agent/pre-step` 事件工作。

## 这个插件有什么用

### 它解决什么问题

默认情况下，模型的**内部思考（reasoning）**可能全程用英文进行，即使最终回答是中文——思维过程与表达脱节，也容易出现英文思维惯性、整句英文思考，甚至陷入同一句话的无限重复。本插件的作用就是**把"想"的过程也拉回简体中文**：

- **强制中文思考**：所有模型（含子代理）的内部思考都使用简体中文，AI、token、专有名词、英文缩写、代码标识符等例外照常保留。
- **检测并打断违规思考**：发现英文思考倾向、其它非中文语言，或机械重复同一句话时，立即**强制提醒**，并让宿主在**同一个 step 自动重新思考**，丢弃尚未写完的违规思考。
- **纠正行为而非改写内容**：它只约束模型本次请求新产生的内心思考，不会改动你的对话内容，也不替代内容审查。

### 典型用途

- 你用中文提问，希望模型**用中文思考**，而不是"英文思考、中文作答"。
- 防止模型在长思考里**整段英文**或**复读同一句**，导致响应拖沓、内容失控。
- 在**多模型、多提供方、子代理**混用的环境里，统一约束所有模型的中文思考。
- 需要把英文技术术语、代码、数学公式、URL 与普通英文叙述区分开，**只对真正的英文思考干预**，避免误伤。

### 作用范围

- **只作用于本次请求新产生的 `reasoning-delta` / `reasoning`**：历史对话里的英文不会计入后续任何一次请求；每次请求都从零统计。
- **白名单与豁免**：内置约 425 项术语、全大写缩写、camelCase/含数字下划线的标识符、行内代码、URL、代码段、数学公式与符号都不计入英文统计。
- **两种干预方式**：默认 `restart`（当场中断并重试），也可切到 `remind`（只记录并在下轮注入提醒，不打断生成）。
- **配置即生效**：规则通过 `systemPrompt` 注入，禁用插件后规则与提醒随之消失，不残留。

### 它不做什么

- 不翻译、不改写模型已生成的正文内容，也不做内容合规审查。
- 不持久化会话记忆（违规记录仅存于宿主进程内，重启/重载即清空）。
- 不拦截白名单、代码、数学与引用语料中的英文，也不会因为界面/系统提示词里的英文而误报。

## 功能一览

1. **静态规则**：通过 `systemPrompt.section` 注入“【强制中文思考】”规则，说明必须使用简体中文思考、允许保留的英文例外以及禁止重复。
2. **流式检测**：拦截普通对话的 `llm/stream`，边接收 `reasoning-delta` 边累计；每新增足够字符就检查一次：
   - 英文思考倾向（整段英文占比过高，或出现整句英文）；
   - 无限重复同一句话（同一句出现 N 次，或尾部连续重复同一片段）。
3. **强制提醒 + 自动重新思考**：命中后中断当前流，合成一个 `error` 类型的 `finish`（`code = ZH_REASONING_GUARD`）；宿主触发 `agent/request-error` 时返回 `{ kind: 'retry' }`，让 DSH 在同一个 step 重新请求模型。重试时动态 `systemPrompt.context` 会带上提醒与自我约束。
4. **自我约束（记住本次问题）**：违规记录保存在会话级的进程内记忆中（TTL 内后续 step 仍会注入提醒），要求后续持续使用简体中文思考。
5. **历史不计入**：每次 `llm/stream` 请求都从零开始统计，只分析**本次请求**新产生的 `reasoning-delta`；已有对话里的英文思考不会进入后续任何一次请求的英文占比。
6. **例外豁免**：白名单术语、独立的大写缩写、camelCase 标识符、含数字/下划线/连字符的代码标识符、非句首的大写专有名词、围栏代码块、行内代码与 URL 都不计入英文统计。
7. **自动发现白名单**：自动从宿主发现其它插件名称、工具名、参数名、命令名等英文标识符；并扫描磁盘 `node_modules` 目录，把**未注册到宿主的插件/包名**也纳入白名单，无需手工逐条配置。
8. **代码语言识别**：自动检测代码语言段落（关键字、语法符号密度、赋值/调用结构），代码不计入英文思考；普通英文叙述仍正常计入。
9. **数学运算与数学符号检测**：自动识别数学片段（LaTeX 公式块/命令、Unicode 数学符号、百分数、函数调用、上下标、隐式乘法、赋值与运算链），数学部分不计入英文思考；同一句中公式以外的英文说明仍照常统计，数学推导的中文说明文字也仍须用简体中文。命中时在运行日志记录运算/符号统计。
10. **多语言检测**：自动识别非中文自然语言（韩文、日文假名、俄文西里尔、阿拉伯文、泰文、希伯来文、希腊文）；中文不提醒，非中文自动提醒并记忆，且**不同语言使用不同的提醒文案**（如“停止韩文推理”“停止日文推理”“停止俄文推理”…）。英文仍由英文检测处理。
11. **用户自定义白名单**：用户可自行增删白名单条目，两个入口：① 斜杠命令 `/zh-white add|remove|list <术语>`；② DSH 设置页中的“强制中文思考”面板。条目 trim + 转小写、校验后持久化，增删后立即生效，重载后仍在，不覆盖内置/默认白名单。
12. **模型名自动白名单**：两层来源——① 每次请求从 `options.model` / `options.provider` 提取模型名片段（如 `deepseek`、`v4.1`、`flash`、`1214`、provider 名）；② 启动时及 `llm/adapters-updated` 时通过 `ctx.llm.listProviders()` + `listModels()` 枚举**插件/配置里定义的所有已注册模型名**（id 与 name），一并加入白名单。思考中提到这些名称不会被误判为英文。
13. **AI 主动使用英文检测**（可选，默认开启）：区分英文的**来源**——环境带入的英文（系统提示词、用户消息、工具返回、第三方内容）不告警、不干预；AI 自主写出的英文会**询问用户**如何处理（切换为中文 / 确认继续 / 取消）。判别方式为 **4–8 词 n-gram 与语料逐词一致**，而不是单词词频（系统提示词里几乎每个常见英文词都出现过，按词频豁免会把 AI 自主写的英文全部误判成引用）。
14. **自动审理机制**（默认开启）：每次开始审理“AI 主动使用英文”前，先自动确认“是否强制要求 AI 模型使用中文思考”。① 全局强制开关关闭（`forceChineseThinking: false`）→ 自动判定“不强制”，直接放行、不询问；② 证据明确（AI 自主英文占比高且字数充足）→ 自动判定“应当强制”，等价于用户选择“切换为中文”，记录违规并按独立预算重新思考；③ 证据不足、拿不准主意时 → 才弹出询问交给用户选择（切换为中文 / 确认继续 / 取消）。`autoReview: false` 可回到“命中即询问用户”的旧行为。证据达到自动强制标准时，**流式检查点（`reasoning-delta`）就会立即中断并强制重试（流式早停）**，不等整段思考流完；询问不可用时默认 `interrupt` 强制重试。
15. **全模型强制**（默认开启）：规则提示明确声明“本规则适用于所有模型、所有提供方与子代理”；`enforceAllModels: true` 时 `onlyModels` 不再拦截其它模型（设为 `false` 可恢复按模型白名单过滤）。

## 判定标准

- **检查时机**：本次请求累计 `reasoning` 字符数 ≥ `minReasoningChars`（默认 30），且距上次检查新增 ≥ `checkIntervalChars`（默认 100）时检查一次。
- **汇总级检测**：除了按 `checkIntervalChars` 的流式检查点外，流结束时还会对整段思考（含以非 delta 的 `reasoning` 块一次性返回的内容）再做一次汇总检测，覆盖“思考太短不足 `minReasoningChars`”“末段不足一个检查间隔”“整段一次性返回”等场景。
- **英文分析窗口**：本次请求的思考文本去掉围栏代码块后，取最后 `analysisWindowChars`（默认 600）个字符。
- **英文占比**：仅统计未被豁免的英文字母（`TOKEN_RE = /[A-Za-z][A-Za-z0-9_'’\-]*/`）。分母 = 非豁免英文字母数 + 汉字数；标点、数字、假名等不计入分母。
  - **代码语言段**（`detectCodeLanguage: true` 时）：通过“强证据关键字（`const`/`function`/`def`/`SELECT`…）+ 语法符号密度 + 赋值/调用结构”多证据判定为代码的段落，整段跳过、不计入英文思考；判定时刻意区分自然英文（如 `if you…`、`in the…` 不会被单独判为代码），避免把普通英文思考误当作代码放过。
  - **数学运算与数学符号**（`detectMath: true` 时）：识别 LaTeX 公式块/命令（`$…$`、`\\frac{…}{…}` 等）、Unicode 数学符号（∑、√、≈、≤、π…）、百分数、数学函数调用（`sqrt(x)`、`sin y`）、上下标（`x^2`、`x_1`、`a_{ij}`）、隐式乘法（`2x`）、赋值（`n = 10`）与运算链（`x^2 + y^2 = r^2`），把这些数学片段从英文扫描中剔除（掩码成空格），其余文字照常统计。为避免误伤 `file_path` 这类 snake_case 标识符，上下标只匹配独立的单字母变量；数学证据不足 `mathMinSymbols`（默认 1）时不掩码。检测到数学的片段不会被代码语言判定整段跳过。
  - **非中文语言**（`detectOtherLanguages: true` 时）：按 Unicode 字符区块识别韩文（Hangul）、日文假名、俄文（西里尔）、阿拉伯文、泰文、希伯来文、希腊文；某语种字符数达到 `minForeignChars`（默认 2）才提醒。中文（CJK 汉字）不提醒，英文字母不在此统计（由英文检测处理）。命中后记录语种与字数到会话记忆，并在后续请求注入**按语种区分的专属提醒**。
  - 整段倾向：非豁免英文字母 ≥ `minEnglishChars`（默认 30）且 占比 ≥ `englishRatioThreshold`（默认 0.6），并要求连续英文块 ≥ `minConsecutiveRunChars`（默认 15）。
  - 整句英文：按换行、`。！？!?；;` 与 `. ` 分句；单句非豁免英文字母 ≥ `minEnglishSentenceChars`（默认 60）且占比 ≥ `sentenceRatioThreshold`（默认 0.8）。
- **允许保留的英文例外**（不计入占比）：
  - `allowedTerms` 默认白名单（大小写不敏感）：AI、token、API、JSON、HTTP、URL、SDK、CLI、UI/UX、UX、LLM、npm/pnpm、git、Node.js、TypeScript、DeepSeek 等，以及 `reasoning`、`prompt`、`context`、`schema`、`config`、`plugin`、`stream`、`session`、`agent`、`provider`、`async`、`await`、`cache`、`buffer` 等常见开发术语（完整列表见 `index.js` 的 `DEFAULT_ALLOWED_TERMS`）；
  - 白名单已扩展到**多领域专业术语与缩写**（共约 425 项，完整列表见 `index.js` 的 `DEFAULT_ALLOWED_TERMS`）：
    - 医学/生命科学：DNA、RNA、PCR、MRI、HIV、WHO、FDA、protein、therapy …
    - 物理/化学/数学/统计：pH、SiO2、GHz、dB、eV、log、sin、PDF、RMSE、FFT、SNR …
    - 金融/经济/商业：GDP、CPI、ROI、NPV、EBITDA、ETF、IPO、KPI、SaaS、B2B、CEO …
    - 学术/科研/标准：PhD、IEEE、ACM、ISO、ISBN、DOI、arXiv、NASA、CERN …
    - 通信/网络：5G、WiFi、Bluetooth、NFC、VPN、QoS、FTP、SMTP、IPV6 …
    - 游戏/娱乐/媒体：RPG、MOBA、FPS、DLC、VR、AR、MP4、PNG、SVG、PDF …
    - 法律/安全/政府：FBI、CIA、GDPR、HIPAA、UN、EU、INTERPOL …
    - 汽车/航空/地理：SUV、EV、ABS、GPS、GIS、LIDAR、RADAR …
    - 教育/考试/通用：SAT、GRE、IELTS、TOEFL、FAQ、TODO、UTC、README …
  - 全大写缩写（2–10 个字母，如 AI、HTTP、UUID、README）；
  - 标识符形状：camelCase/PascalCase（含 `[a-z][A-Z]`）或含数字/下划线/连字符的 token（如 `reasoning-delta`、`token_count`、`v2`）；
  - 非句首、非停顿词的大写专有名词（`allowProperNouns: true` 时；如句中的 GitHub、Minecraft）；
  - **英文虚词**（the / of / to / and / is / in …，即 `STOPWORDS`）：不计入英文字母数，但对连续块透明（不打断），因此不会因中文句子里夹几个虚词而误判，也不会漏掉虚词夹在实词之间的整段英文思考。
  - **自动发现的术语**（`autoAllowPluginNames: true` 时）：插件启动时从宿主 `ctx.tools.getAll()` 的**工具名、参数名**、以及 `ctx.commands.list()` 的**命令名**、loader 暴露的**插件/包名**中抽取英文标识符，动态加入白名单（复合名如 `read_file`、`vision-router`、`model-select` 会拆出 `read`、`file`、`vision`、`router`、`model`、`select` 等子词）。工具集变化时（`tools/change`）自动刷新。任一宿主 API 缺失或异常都安全降级为空集合。
  - **磁盘插件名发现**（`autoAllowDiskPluginNames: true` 时）：从 `DSH_PROFILE_DIR/node_modules` 枚举所有包名（含 `@scope` 子包与 `link:` 安装的符号链接本地插件），把包名及拆分片段（如 `dsh-codex-reasoning-effort-slider` → `dsh`、`codex`、`reasoning`、`effort`、`slider`）加入白名单。只读取目录名、不读文件内容；目录不可读时安全降级为空集合。即便某插件未被宿主注册，只要它安装在磁盘上也会被纳入。
  - 反引号行内代码、`https://…` / `www.…` URL。
  - 可用 `extraAllowedTerms` 追加，或用 `allowedTerms` 替换默认白名单；`allowProperNouns: false` 可关闭专有名词自动豁免。
- **重复检测**：取本次请求原始思考最后 `repeatWindowChars`（默认 2000）个字符：
  - 同一句（归一化后长度 ≥ `minRepeatUnitChars`，默认 6）出现 ≥ `repeatThreshold`（默认 4）次；
  - 或尾部出现连续重复的同一单元（长度范围 `minRepeatUnitChars`…`maxRepeatUnitChars`，默认 6…300），无标点的连续重复也能检出（例如“我们需要检查配置”连写 5 遍）。

## 干预方式

插件有两种干预方式，由 `interveneMode` 控制：

### `restart`（默认，强制重新思考）

命中违规时：

1. 插件立即停止读取下游流（调用迭代器的 `return()` 关闭它），丢弃模型本次尚未写完的外语思考；
2. 输出合成的 `finish`：`{ type: 'finish', reason: { kind: 'error', failure: { code: 'ZH_REASONING_GUARD', message: '…' } } }`；
3. `agent/request-error` 流程触发；强制次数未超过 `maxRetries`（默认 2）时返回 `{ kind: 'retry' }`，同一 step 重新请求——模型必须用简体中文重新思考。
4. 保护：**每个流最多干预一次**（`intervenedThisStream`），不会一条响应里连续打断多次。

这是默认模式：检测到英文/外语思考会**当场中断并要求重想**，因此新对话里不会把整段英文思考输出给用户。

### `remind`（可选，温和提醒）

命中违规时**不中断当前生成**：只记录一次违规，在下一次请求的 `systemPrompt.context` 里注入简短提醒。适合不希望打断生成、只需事后提醒的场景；配置 `interveneMode: remind` 启用。

> 早期版本曾把 `remind` 设为默认以缓解“频繁提醒”，但代价是英文思考会完整输出给用户——与“强制中文思考”的初衷相悖，故已改回 `restart` 默认，并通过冷却期（`cooldownMs` 默认 0）、单次干预和简化提醒文案来控制频率。若你更看重不打断生成，可切到 `remind`。

## AI 主动使用英文（与“英语思考”是两件事）

- **“英语思考”**问的是“这段文字是不是英文”——只看形态（占比、连续块、整句）。这是传统检测通道，命中后按 `interveneMode` 处理。
- **“主动英文”**问的是“这段英文是谁写的”——只看来源。AI 主动用英文作答或推理（而不是引用环境里已有的英文）属于**行为选择**，因此不直接强制重写，而是先**问用户**。

> **来源判别先于形态判定**：`detectActiveEnglish` 默认开启。推理（`reasoning-delta`）与输出里的英文片段，先按来源分成“引用既有语料”与“AI 自主英文”——引用既不警告也不询问；AI 自主英文走“主动英文”通道（询问用户），**不再进入传统“英语思考”的违规/中断流程**（不会合成 `ZH_REASONING_GUARD`）。只有把 `detectActiveEnglish` 设为 `false` 时，英文才全部走传统通道、按 `interveneMode` 中断或提醒。重复句子、非中文语言等非英文检查保持原有逻辑，不受影响。

### 来源判别：n-gram 一致性

- **既有语料** = 本次请求带进来的、并非 AI 本次生成的英文：系统提示词（`options.system`）+ 非 assistant 角色消息（用户/开发者/系统/工具返回）。
- AI 自己的历史输出（`role=assistant`）**不算**既有语料——那是 AI 自己写的。
- 判别规则：把文本切成英文词序列（遇汉字、标点、换行断开），与语料片段**连续 ≥ 4 个词逐词一致**的连续片段判为“引用”，不计入自主英文统计；其余自然英文词算 AI 自主产生。
- 选 n-gram 而不是单词词频的原因：系统提示词里几乎每个常见英文词都出现过，按词频豁免会把 AI 自主写的英文全部误判为“引用”。

### 命中后的处理

0. 流式检查点（`reasoning-delta`）命中 AI 自主英文时按策略分流：
   - 已达到“应当强制”的标准（`activeEnglishPolicy: 'force'`，或 `autoReview: true` 且 `ownChars ≥ activeEnglishMinChars × autoReviewMinCharFactor` 且 `ownRatio ≥ autoReviewForceOwnRatio`）→ **流式早停**：不等整段思考流完，立即合成 `ZH_ACTIVE_ENGLISH` 中断当前生成并请求重试（受独立的重试预算约束）；
   - 尚未达到自动强制标准 → 保留该证据，等本轮流结束后按自动审理 / 询问 / 降级流程处理；若流内在更早时已经因重复/外语产生失败，则不再弹问（见第 5 条）。
1. AI 自主英文 ≥ `activeEnglishMinChars`（默认 30 个字母）且占（自主 + 引用）英文的 `activeEnglishOwnRatio`（默认 0.4）以上 → 命中。
   - **误报门控**：整段构成要同时过两道门——① `ownShare = 自主英文字母数 / (自主英文字母数 + 汉字数)` 必须 ≥ 0.5（`ACTIVE_ENGLISH_MIN_OWN_SHARE`）；② 整段自主英文中至少有 2 个未被来源语料判为引用的**英文虚词**（the / of / to / is / and …，`ACTIVE_ENGLISH_MIN_OWN_STOPWORDS`）。否则以中文为主体的思考里夹带的技术词（step / prose / error / retry / fallback）或成串的英文文件名/包名/脚本名清单都不算主动英文。例外：整段中存在**不含任何汉字、且该句也带 ≥ 2 个自主英文虚词的纯英文句子**，该句自主英文字母数 ≥ `activeEnglishMinChars`、占该句英文的比例 ≥ `activeEnglishOwnRatio`，仍判为主动英文。
2. `activeEnglishAskUser: true`（默认）时通过宿主 `userQuestions` 服务询问用户：
   - **切换为中文** → 中断当前生成，合成 `failure.code = ZH_ACTIVE_ENGLISH`，按 `activeEnglishMaxRetries`（默认 2）独立重试；
   - **确认继续** → 不中断，`activeEnglishAllowDurationMs`（默认 300000 毫秒 = 5 分钟）内不再询问也不再干预；
   - **取消** → 合成 `failure.code = ZH_ACTIVE_ENGLISH_CANCEL`，该失败**永不重试**，本轮直接结束。
3. 询问不可用（服务缺失、无存活代理、超时、宿主拒绝）→ 按 `activeEnglishFallback` 降级：`interrupt`（**默认**，中断重试）/ `remind`（只记录+后续提醒）/ `ignore`（忽略）。默认强制重试，保证没有可用应答者的环境或其他模型也能被纠正回中文。
4. **两套预算互不干扰**：普通违规用 `maxRetries` + `consecutiveForced`，主动英文用 `activeEnglishMaxRetries` + `activeEnglishForced`，互不抢占。
5. 同一流若已因“英语思考/重复/外语”产生失败，则不再弹问——避免一轮里既中断又追问，且失败码不被覆盖。

### 自动审理机制（`autoReview`）

每次 `evaluateActiveEnglish` 开始审理时，先自动确认“是否强制要求 AI 模型使用中文思考”，再决定是否交给人；判定顺序（命中一条即止）：

1. **全局强制开关**：`forceChineseThinking: false` → 自动判定“不强制中文思考”，本次放行（`action: 'none'`），不询问、不中断。
2. **用户持久选择**（`activeEnglishPolicy`，默认 `ask`）：
   - `allow` → 放行，不再询问；
   - `force` → 自动强制并请求重试，不再询问；
   - `ask` → 继续按下面的步骤审理。
3. **证据明确就自动强制**（`autoReview: true`，默认）：AI 自主英文满足 `ownChars ≥ activeEnglishMinChars × autoReviewMinCharFactor` 且 `ownRatio ≥ autoReviewForceOwnRatio` → 自动判定“应当强制使用中文思考”，记录一次 `active_english` 违规，按 `activeEnglishMaxRetries` 独立重试（合成的失败码为 `ZH_ACTIVE_ENGLISH`）。在流式检查点就已达标的，**不等流结束**——立即中断并强制重试（流式早停，见“命中后的处理”第 0 条）。
4. **拿不准才问用户**：未达上述“明确”标准（例如自主英文刚过门槛但字数或占比不够高）→ 走询问流程，由用户选择：
   - 切换为中文 / 确认继续 / 取消（同上）；
   - **以后总是自动强制** → 把 `activeEnglishPolicy: 'force'` 写入插件配置并立即生效，本次按“切换为中文”重试；
   - **以后不再询问（默认放行）** → 把 `activeEnglishPolicy: 'allow'` 写入插件配置并立即生效，本次放行。
   询问不可用或超时按 `activeEnglishFallback` 降级（默认 `interrupt` → 中断并强制重试）；**子代理场景**（宿主返回 `DELEGATED_CALLER` / `CALLER_NOT_LIVE`，无法弹问）同样自动强制中文重试。
5. `autoReview: false` 时不做自动裁决，回到“命中主动英文就询问用户”的旧流程（仍受 `forceChineseThinking` 与持久策略约束）。

默认阈值：`autoReviewForceOwnRatio = 0.7`、`autoReviewMinCharFactor = 2`（即自主英文字母数需达到 `activeEnglishMinChars` 的 2 倍且占本次英文的 70% 以上才算证据明确）。

### 自动审理记录

- 每次进入 `evaluateActiveEnglish` 且命中主动英文时写入一条记录，字段：`at`（毫秒时间戳）、`sessionId`、`ownChars`、`quotedChars`、`ownRatio`、`detail`（含示例）、`outcome`、`reason`。
- `outcome` 取值与设置页显示：`auto-force`（自动强制中文）、`allow`（放行（不强制））、`ask`（审理中 / 等待用户选择）、`user-force`（用户选择切换为中文）、`user-allow`（用户确认继续）、`user-cancel`（用户取消）、`user-force-forever`（用户选择以后总是自动强制）、`user-allow-forever`（用户选择以后不再询问（默认放行））、`fallback`（无法询问用户 → 按降级策略处理）。
- 存储：宿主进程内存 `reviewLog`（**非持久化**），最多保留 100 条；设置页的“最近自动审理记录”显示最近 20 条；插件重载/重启后清空。

## “记住”的存储位置、字段与生命周期

- 位置：宿主进程内的 `Map<sessionId, state>`（`index.js` 的 `apply` 闭包中），不落盘、不写数据库。
- 每个会话的字段：
  - `violations: Array<{ kind: 'english'|'repetition'|'both'|'active_english', at: number, detail: string, reminder: string }>` —— 最近的违规记录；
  - `consecutiveForced: number` —— 当前 step 已连续触发的强制次数（普通违规的重试预算）；
  - `activeEnglishForced: number` —— 当前 step 已连续触发的主动英文强制次数（独立预算，不与上面共用）；
  - `totalViolations: number` —— 本会话累计触发次数（仅用于显示）。
- 生命周期：
  - 违规记录在 `memoryTtlMs`（默认 600000 毫秒 = 10 分钟）后过期；同一会话最多保留 `memoryLimit`（默认 5）条；
  - `agent/pre-step` 和正常 `finish` 清零 `consecutiveForced` 与 `activeEnglishForced`；
  - 进程退出/重载即丢失（当前会话的“记住”在重启后不保留）；
  - 会话数超过 500 时会清理已过期或空状态的会话。

## 配置

在 profile 的 `cordis.patch.yml`（或插件自己的 `cordis.patch.yml`）中给插件条目写 `config`。所有字段都可省略，省略时用默认值。

```yaml
- insert:
    - id: dsh-zh-language
      name: '@local/dsh-zh-language'
      config:
        enabled: true
        maxRetries: 2
        englishRatioThreshold: 0.6
        checkIntervalChars: 100
        interveneMode: restart
        detectActiveEnglish: true
        activeEnglishAskUser: true
        activeEnglishFallback: interrupt
        activeEnglishMaxRetries: 2
        enforceAllModels: true
        forceChineseThinking: true
        autoReview: true
        autoReviewForceOwnRatio: 0.7
        autoReviewMinCharFactor: 2
        activeEnglishPolicy: ask
        extraAllowedTerms: ['Minecraft', 'Forge']
        onlyModels: []
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭后全部放行，规则 section 文本为空、不注册有效提醒 |
| `checkIntervalChars` | `100` | 每累计多少个 reasoning 字符检查一次（10–5000） |
| `minReasoningChars` | `30` | 本次请求累计思考达到多少字符后才开始检查 |
| `analysisWindowChars` | `600` | 英文分析窗口：本次思考文本尾部字符数（100–20000） |
| `englishRatioThreshold` | `0.6` | 英文占比阈值（0.05–1） |
| `minConsecutiveRunChars` | `15` | 连续非豁免英文字母块至少这么多字母才计入“英文思考”（1–1000） |
| `sentenceRatioThreshold` | `0.7` | 句子级判定的连续块占比阈值（0.05–1） |
| `minEnglishChars` | `30` | 整段英文倾向所需的最少非豁免英文字母数 |
| `minEnglishSentenceChars` | `40` | 整句英文所需的最少非豁免英文字母数 |
| `minSentenceCjkSkeleton` | `6` | 单个句段若含不少于该数量的汉字，视为有中文骨架，不按“整句英文”判违规（0 表示关闭该保护） |
| `minCjkToSuppress` | `8` | 整个分析窗口汉字数达到该值时视为“中文为主体”，单个英文从句不判违规（0 表示关闭该保护） |
| `interveneMode` | `restart` | `restart`（默认）：合成错误并强制重新用中文思考；`remind`：只注入提醒、不中断生成 |
| `cooldownMs` | `0` | 两次强制干预的最小间隔毫秒数（0–3600000），0 表示不限制 |
| `repeatThreshold` | `4` | 同一句（或连续重复单元）出现多少次视为重复（2–100） |
| `repeatWindowChars` | `2000` | 重复检测窗口（100–50000） |
| `minRepeatUnitChars` | `6` | 归一化后短于该值的句子不参与重复判定（2–500） |
| `maxRepeatUnitChars` | `300` | 连续重复检测允许的最大重复单元长度 |
| `maxRetries` | `2` | 每个 step 最多因强制提醒重试多少次（0–20） |
| `memoryTtlMs` | `600000` | 违规记录保留时长（毫秒，0–86400000；0 表示不保留记录） |
| `memoryLimit` | `5` | 每个会话最多保留的违规记录数（1–100） |
| `failureCode` | `ZH_REASONING_GUARD` | 合成错误 `failure.code`，也是 `agent/request-error` 识别本插件失败的标记 |
| `allowProperNouns` | `true` | 非句首大写非停顿词视为专有名词并允许保留 |
| `allowedTerms` | `DEFAULT_ALLOWED_TERMS` | 英文白名单；显式配置时**替换**默认列表（字符串数组） |
| `extraAllowedTerms` | `[]` | 追加到白名单（替换后或默认的）的额外术语 |
| `onlyModels` | `[]` | 仅对这些模型生效；元素可匹配 `options.model`、`options.provider` 或 `"provider/model"`；空数组 = 全部 |
| `enforceAllModels` | `true` | 强制所有模型、所有提供方与子代理遵循规则；`true` 时忽略 `onlyModels` 过滤，`false` 恢复按 `onlyModels` 过滤 |
| `forceChineseThinking` | `true` | 全局强制开关：自动审理开始时先确认是否强制 AI 使用中文思考；`false` 时自动判定“不强制”，放行 AI 的英文，不询问也不中断 |
| `autoReview` | `true` | 自动审理机制；`true` 时证据明确则自动强制并重试，拿不准才问用户；`false` 回到“命中即询问用户” |
| `autoReviewForceOwnRatio` | `0.7` | 自动判定“应当强制”所需的自主英文占比下限（0–1） |
| `autoReviewMinCharFactor` | `2` | 自动判定“应当强制”所需的自主英文字母数倍数：`ownChars ≥ activeEnglishMinChars × 该值`（1–20） |
| `autoAllowPluginNames` | `true` | 自动发现其它插件名称、工具名/参数名、命令名等英文标识符并加入白名单；`false` 关闭 |
| `autoAllowDiskPluginNames` | `true` | 从磁盘 `node_modules` 枚举插件/包名（含未注册到宿主的）并加入白名单；`false` 关闭 |
| `autoAllowModelNames` | `true` | 自动从当前请求的 model/provider 名称提取标识符加入白名单（每次请求自动生效）；`false` 关闭 |
| `detectCodeLanguage` | `true` | 自动检测代码语言段落，代码不计入英文思考；`false` 关闭 |
| `detectMath` | `true` | 自动检测数学运算与数学符号（LaTeX、上下标、赋值、运算链等），数学部分不计入英文思考；`false` 关闭 |
| `mathMinSymbols` | `1` | 判定为数学所需的最少证据数（符号或运算个数，1–1000）；证据不足时不掩码 |
| `codeKeywordHits` | `2` | 代码强证据关键字命中数达到该值即判为代码（1–20） |
| `codeSyntaxDensity` | `3` | 语法符号密度达到该值（每 100 字符）即判为代码（0–100） |
| `detectOtherLanguages` | `true` | 自动检测非中文自然语言（韩/日/俄等），中文不提醒、非中文提醒；`false` 关闭 |
| `minForeignChars` | `2` | 某非中文语种至少出现多少字符才算违规（1–1000），过滤零星借用词 |
| `detectActiveEnglish` | `true` | 启用“AI 主动使用英文”检测（区分英文来源，问用户如何处理）；`false` 关闭 |
| `activeEnglishCheckOutput` | `true` | 主动英文检测也覆盖 AI 的最终输出（`text-delta`），不只覆盖思考过程 |
| `activeEnglishMinChars` | `30` | AI 自主英文至少多少个字母才判定为“主动使用英文”（1–10000） |
| `activeEnglishOwnRatio` | `0.4` | 自主英文占（自主 + 引用）英文字母数的比例下限（0–1），低于该值视为“引用既有语料” |
| `activeEnglishAskUser` | `true` | 命中主动英文时是否询问用户（切换为中文 / 确认继续 / 取消） |
| `activeEnglishFallback` | `interrupt` | 无法询问用户时的降级策略：`interrupt` 中断重试（默认）；`remind` 只记录+后续提醒；`ignore` 忽略 |
| `activeEnglishAskTimeoutMs` | `120000` | 询问用户的等待上限（毫秒，1000–600000），超时按降级策略处理 |
| `activeEnglishAllowDurationMs` | `300000` | 用户选择“确认继续”后，在此时长内（毫秒，0–86400000）不再询问、不再干预 |
| `activeEnglishFailureCode` | `ZH_ACTIVE_ENGLISH` | 主动英文中断时的 `failure.code`，与普通违规码分开以隔离重试预算 |
| `activeEnglishCancelCode` | `ZH_ACTIVE_ENGLISH_CANCEL` | 用户主动取消时的 `failure.code`；该失败永不重试 |
| `activeEnglishMaxRetries` | `2` | 主动英文强制重试上限（0–20），独立于 `maxRetries` |
| `activeEnglishPolicy` | `ask` | 自动审理的持久策略：`ask` 拿不准时问用户；`force` 总是自动强制中文；`allow` 不再询问、默认放行（由设置页或询问选项保存，也可直接写在这里；保存到 `config.json` 的值优先） |

## 安装与启用

当前工作区中的插件目录：`plugins/dsh-zh-language`，包名 `@local/dsh-zh-language`。

1. 在 DSH profile 的 `package.json` 中把插件加入 `dependencies`（link 或本地路径），例如：
   ```json
   "@local/dsh-zh-language": "link:F:/dshss/plugins/dsh-zh-language"
   ```
2. 在 profile 的 `package.json` → `dsh.profile.bundles` 数组中加入 `"@local/dsh-zh-language"`（或通过 DSH 的插件管理器启用该 bundle）。
3. 在该 profile 目录安装依赖（如 `pnpm install --ignore-scripts`），然后重载/重启 DSH 使 host 插件加载。
4. 验证：从插件管理器（`plugin_manager list_plugins`）应看到 `@local/dsh-zh-language` 处于 enabled/active；system prompt 出现“【强制中文思考】”规则。当模型思考触发违规时，会出现“【强制中文思考 · 自我约束提醒】”，且本次请求被自动重试。

> 插件被禁用或从 `dsh.profile.bundles` 移除后，已注入的规则与动态提醒会随系统提示重建而消失，不再触发；重新启用后恢复。制作/调试期间建议先停用，完成后再启用。

## 用户白名单管理

两个入口，效果一致：

- **斜杠命令**（对话中输入）：
  - `/zh-white add MyTerm` —— 添加（校验通过后写入并立即生效）
  - `/zh-white remove MyTerm` —— 删除（立即生效）
  - `/zh-white list` —— 查看当前所有条目
- **Web 设置页**：DSH 设置 → “强制中文思考”面板，输入框添加、列表查看、每条右侧“删除”按钮。

**规则**
- 条目类型：关键词/术语字符串（与内置白名单同类型）。
- 合法格式：trim 后 1–100 字符，仅 `A-Za-z0-9_\-.`；空输入、重复、非法字符一律拒绝并给出明确提示，不静默写入。
- 归一化：trim + 转小写（大小写不敏感匹配）。
- 匹配：精确词边界匹配，作为额外术语并入现有白名单；内置/默认白名单不受影响。
- 持久化：`<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/whitelist.json`（原子写入，单用户隔离；重载/重启后仍在）。
- 写入失败时保留用户输入并提示错误，不丢失数据。

Web 设置页通过 Host 路由 `/api/zh-language/whitelist`（GET 查看、POST `{op,value}` 增删）读写，与斜杠命令共享同一份持久化数据。

## 运行配置与设置页（保存即生效）

- **持久化文件**：`<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/config.json`（与白名单文件同目录；只保存用户显式改过的键；读取时与宿主 `cordis.patch.yml` 的 `config` 合并，**用户配置优先**，再经 `resolveConfig` 归一化；写入采用临时文件 + rename 原子写）。
- **允许通过设置页/API 修改的键**：`enabled`、`enforceAllModels`、`forceChineseThinking`、`autoReview`、`autoReviewForceOwnRatio`、`autoReviewMinCharFactor`、`activeEnglishPolicy`、`activeEnglishMinChars`、`activeEnglishOwnRatio`、`activeEnglishAskUser`、`activeEnglishCheckOutput`、`activeEnglishMaxRetries`、`detectMath`、`mathMinSymbols`。其余键只能写在宿主配置里。
- **Web 设置页**：DSH 设置 → “强制中文思考”面板，除白名单外，还能开关强制中文思考与自动审理、开关数学运算与符号检测并调整数学最少符号数、调整自动强制的占比/倍数/字数门槛、查看最近审理记录及每条的结论。
- **Host 路由** `/api/zh-language/config`（持久的“以后总是自动强制 / 以后不再询问”也走同一份配置）：
  - `GET` → `{ ok: true, config: {...}, reviews: [...最近 20 条...], outcomes: {id: 中文标签} }`；
  - `POST` → 请求体可以是 `{ "patch": { ... } }` 或直接是配置键对象；键名/类型/范围非法返回 400 与 `error`，成功返回 `{ ok: true, config, message: '配置已保存并立即生效' }`。
- 保存后立即重建运行配置（无需重启或重载插件）；无效的补丁整体拒绝，不写盘。
- 每次审理结论也会写入插件日志（`[zh-language] 自动审理：...`），便于排查“为什么这次被强制/放行”。

## 测试

```powershell
cd <插件目录>
node test/guard.test.mjs
# 或：npm test
```

当前结果：**126 passed, 0 failed**（零外部依赖；测试用轻量 harness 模拟 `ctx.on`、`systemPrompt` 与下游流）。覆盖：配置解析与白名单、英文/整句/例外检测、重复检测、**流式早停（英文思考未流完即自动强制中文）**、**询问不可用默认强制（fallback=interrupt）**、代码语言识别（代码不计入、普通英文仍计入）、**数学运算与数学符号检测（LaTeX/上下标/函数/百分数/赋值/运算链、普通英文与 snake_case 标识符不误判、开关与阈值、数学不计入英文但其余英文照常统计、主动英文检测同样排除数学、流式运行日志、配置校验与规则文案）**、多语言检测（中文不提醒、韩/日/俄等提醒并记忆、各语言专属文案、默认阈值 2）、**主动英文来源判别（n-gram 引用豁免、询问用户三种选择、取消码不重试、两套预算互不干扰）**、**来源优先（推理中的主动英文进入询问、环境/界面含英文不触发、引用系统提示词/工具返回不触发、中英混合按来源区分、取消后不进入普通英语思考流程）**、**强制所有模型（规则文案、忽略 onlyModels、关闭后恢复过滤）**、**自动审理（明确证据自动强制并重试、也覆盖推理中的主动英文、证据不足交用户选择、forceChineseThinking=false 自动不强制、autoReview=false 回退、询问选项含“以后总是自动强制 / 以后不再询问（默认放行）”并持久保存、子代理被拒绝询问时自动强制）**、**运行配置（用户配置叠加在宿主配置之上、GET/POST `/api/zh-language/config` 保存即生效）**、**汇总级检测（短思考 / 非 delta 整段 reasoning / 早期英文末尾中文）**、**误报门控（中文为主体的思考夹带英文技术词不触发；整段纯英文句子仍触发；无虚词的英文标识符清单不触发；虚词不足时中文 + 英文术语不触发）**、流透传、remind 模式不中断、restart 模式中断+error finish、重试预算与 pre-step 重置、历史英文不计入后续请求、简短提醒文案、TTL 过期、`onlyModels`、`enabled=false`、**Cordis 严格 inject 下可选服务安全读取（+4 项回归）**，以及降误判、连续块阈值、线性耗时基准、多领域术语白名单、英文虚词豁免、自动发现其它插件/工具/命令名称与磁盘 node_modules 插件名（不误判且不漏判）。

### 最近一轮优化：降低误判 / 性能 / 检测准确性

- **降低误判**：英文检测基于“连续非豁免英文字母块”（`minConsecutiveRunChars`，默认 20）+ 句子级阈值（`sentenceRatioThreshold`，默认 0.8）。白名单术语、全大写缩写、camelCase、含数字/下划线的标识符会被视为“中文友好分隔符”，主动打断连续英文块；英文虚词（the/of/to/and/is…）不计入英文字母数但对连续块透明。效果：中文句子里散落的 `plugin / output / config / cache / token / async / await / callback` 以及英文短语里的虚词不再触发；真正的整句英文仍稳定触发。
- **性能**：英文分析由原来的“每个 token 都做 `slice(0, index)` + `match()` 建数组”（O(n²)）重写为一次正则遍历 + 直接 `charCodeAt` 判断汉字（O(n)）；白名单从整串正则替换改为 O(1) 的 `Set` 查找。基准：20 段中文文本 0.060 ms/次，200 段（10 倍输入）0.488 ms/次，耗时倍数 8.09（线性应 ≈10，原 O(n²) 会 ≈100）。
- **检测准确性**：`analyzeEnglish` 返回新增 `maxRun` 字段；整体判定与句子判定都要求连续块达标，既保留对整句英文的灵敏度，又避免零星英文词误报。

该轮回归测试增至 39 项（新增 5 项：短技术词不误判、中文技术讨论不误判、中文夹整句英文仍触发且 `maxRun` 达标、`minConsecutiveRunChars` 可配置、长文本线性耗时基准）。此后扩充多领域术语白名单（+3 项），并针对“触发过于频繁”再做一轮优化：英文虚词豁免 + 调高全部默认阈值（`checkIntervalChars 80→200`、`englishRatioThreshold 0.55→0.75`、`minConsecutiveRunChars 12→20`、`minEnglishChars 24→50`、`minEnglishSentenceChars 36→60`、`maxRetries 2→1`，`sentenceRatioThreshold` 保持 0.8），新增 2 项虚词相关测试。再新增“自动发现其它插件名称与英文标识符并加入白名单”（`discoverAllowTerms`，+4 项测试），继而新增“磁盘 node_modules 插件名发现（含未注册到宿主、link: 符号链接的本地插件）”（`discoverDiskPluginNames`，+3 项测试）。针对“使用时仍频繁触发”，把默认干预方式从“中断+重试（restart）”改为“温和提醒（remind）”：不中断当前生成、只注入简短行动指令、同一流只记录一次违规，并为 restart 模式增加冷却期与单次干预保护，新增 1 项 remind 模式测试。随后新增“代码语言识别（`isCodeLanguage`，多证据判定：强证据关键字 + 语法符号密度 + 赋值/调用结构），代码段不计入英文思考而普通英文仍计入”，新增 4 项测试。随后新增“多语言检测（`detectNonChineseLanguage`，按 Unicode 区块识别韩/日/俄/阿拉伯/泰/希伯来/希腊文；中文不提醒、非中文提醒并记录语种到会话记忆）”，新增 4 项测试。本轮把 `minForeignChars` 默认值由 4 调为 2，并为每个语种配置专属提醒文案（韩/日/俄/阿拉伯/泰/希伯来/希腊文各有不同文案，通过 `FOREIGN_LANGUAGE_REMINDERS` + `foreignReminderFor` 实现），新增 3 项测试。本轮新增“用户自定义白名单管理”（斜杠命令 + Web 设置页 + 持久化 + 校验/归一化/增删，新增 3 项测试），当前合计 **66 passed, 0 failed**。本轮新增“模型名自动白名单（`modelTermsFrom`，从 options.model/provider 提取 deepseek/v4/flash/1214 等片段并入白名单）”，新增 3 项测试。随后补充“插件/配置里定义的模型名也自动入白名单”（`collectConfiguredModelTerms`，通过 `ctx.llm.listProviders()`/`listModels()` 枚举全部已注册模型的 id 与 name，随 `llm/adapters-updated` 刷新），新增 2 项测试，当前合计 **71 passed, 0 failed**。

本轮新增“AI 主动使用英文”检测（`detectActiveEnglish`），并把英文**来源**判别从“单词词频配额”改为 **4–8 词 n-gram 逐词一致**（`collectCorpusEnglishPhrases` / `englishTokenRuns`）：既有语料（系统提示词、用户消息、工具返回）里的英文不再计入 AI 自主英文；AI 自主写出的英文改为**询问用户**（切换为中文 / 确认继续 / 取消），并用独立的失败码（`ZH_ACTIVE_ENGLISH` / `ZH_ACTIVE_ENGLISH_CANCEL`）与独立的重试预算（`activeEnglishMaxRetries`）与普通违规隔离；同时修正了 `remind` 模式下 `agent/request-error` 误触发重试的问题（改为按失败码分支）。新增 9 项测试，当前合计 **82 passed, 0 failed**。

### 修复：可选服务直接取属性导致每个 turn 失败（2026-12-19）

- 现象：插件启用后，每个 turn 都以 `turn/end reason.kind = error` 结束，错误 `cannot get property "userQuestions" without inject`。
- 根因：宿主运行在 Cordis 4 下，对未在 `export const inject` 里声明的服务做属性访问（例如 `ctx.userQuestions`、`ctx.agents`、`ctx.llm`、`ctx.tools`）会直接抛错。本插件把 `userQuestions`、`agents`、`llm`、`tools`、`commands`、`loader`、`pluginManager` 当作可选服务使用，但用直接属性访问读取它们。
- 修复：新增 `readOptionalService(ctx, name)`（先 `ctx.get(name)`，异常时回退 `ctx?.[name]` 再兜底 `undefined`），并把所有可选服务读取改为该函数；`llm/stream` 中的主动英文询问与 `discoverAllowTerms` 的自动术语发现都改为安全读取；询问失败在 `askUserAboutActiveEnglish` 内转成 `{ kind: 'unavailable' }` 按 `activeEnglishFallback` 降级，不再让整个 turn 失败。
- 测试：新增 4 个回归用例（严格 Cordis 代理：未 `inject` 的服务属性访问会抛错，验证询问、降级提醒、无服务、术语发现均不抛错）。`node test/guard.test.mjs` 结果 **86 passed, 0 failed**。
- 运行时验证：重新启用后，会话日志在启用时间点之后的 64 条事件（8 个 step、9 次模型调用）全部正常完成，`assistant/attempt` 无 error、无 `llm/retry`，系统提示中重新出现该插件的规则。

### 增强：来源优先——推理中的 AI 主动英文改走“主动英文”询问（2026-12-19）

- 需求：为现有插件增加“AI 主动使用英文”的自动检测；英文进入“英语思考”流程前先按来源区分——AI 主动生成/选择的英文才警告（提示用户切换中文或确认继续），引用系统提示词/模板/工具返回/界面等既有内容的英文不警告、不进入英语思考流程。并需测试：AI 主动生成英文触发警告、AI 中文但界面含英文不触发、引用预置模板/系统消息/工具返回不触发、中英文混合能区分来源、用户取消后不进入英语思考流程。
- 实现（`index.js` 的 `llm/stream` 处理）：在 reasoning 流式检查点，`detectActiveEnglish` 先于 `analyzeEnglish` 运行——命中的 AI 自主英文（`source.active`）记入 `activeEnglishEvidence` 并不再作为传统“英语思考”违规处理（不再合成 `ZH_REASONING_GUARD`）；流结束后 `evaluateActiveEnglish` 以该证据作为 `reasoningWindow` 走“主动英文”询问流程（切换为中文 → `ZH_ACTIVE_ENGLISH` 重试；确认继续 → 本轮放行并在一段时间内免问；取消 → `ZH_ACTIVE_ENGLISH_CANCEL` 不重试）。引用既有语料的英文被 n-gram 判为 quoted，既不警告也不询问。重复/非中文语言流程不变。
- 测试：把 8 个原本依赖“推理英文→普通 restart”的旧用例显式改为 `detectActiveEnglish: false`（继续覆盖传统通道）；新增 5 项来源优先用例。`node test/guard.test.mjs` → **91 passed, 0 failed**。

手工验证思路：
- 让模型在思考中主动使用大段英文 → 流结束后应弹出“AI 主动使用英文”的询问（说明 AI 自主生成英文的字母数与占比）；选择“切换为中文”后本次生成中断并以中文重试，选择“取消”后本轮直接结束；若显式配置 `detectActiveEnglish: false`，则看到强制中文思考提醒且该次响应被自动重新生成；
- 让模型在思考中夹入 `AI`、`token`、`README`、`reasoning-delta`、`prompt`、`config` 等术语 → 不应被误判；
- 先来一段英文（触发），下一轮正常中文思考 → 不因上一轮英文被误判（每个请求独立统计）；
- 让模型重复同一句 ≥ 4 次 → 触发重复提醒并重试；
- 让模型整段用英文作答 → 应弹出“AI 主动使用英文”的询问，选择“切换为中文”后本次生成被中断并以中文重试，选择“取消”后本轮直接结束；
- 用户消息或系统提示词里含大量英文、而模型全程用中文思考 → 不应出现任何询问或违规记录。

### 新增：自动审理的持久选择、配置 API 与误报门控（2026-12-19）

- 自动审理在原有“证据明确自动强制 / 拿不准问用户”基础上补齐“先自动确认是否强制中文思考”的完整链路：全局 `forceChineseThinking` → 用户持久策略 `activeEnglishPolicy`（`ask` / `force` / `allow`）→ 证据自动判定 → 问用户。询问选项新增“以后总是自动强制”“以后不再询问（默认放行）”，写入 `config.json` 并立即生效；子代理无法弹问时默认自动强制。
- 新增运行配置持久化与设置页 API：`GET/POST /api/zh-language/config`，保存即生效；白名单与配置都放在 `<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/`。
- 新增汇总级检测（整段 `reasoning` 块与非 delta 末尾）+ 误报门控：整段构成 `ownShare = ownChars / (ownChars + 汉字数)` < 0.2 时，中文为主体的思考里夹带英文技术词（step / prose / error / retry 等）不再被当作“主动英文”；但整段中若存在不含汉字的纯英文句子且达到 `activeEnglishMinChars` / `activeEnglishOwnRatio`，仍会判定。该阈值用当前会话 738 条真实 reasoning 校准：旧规则曾把 78 条“中文为主”的思考误判 29 条，加门控后降为 1 条；426 条“英文为主”仍命中 337 条。
- 回归测试 `node --test test/guard.test.mjs` → **112 passed, 0 failed**（新增误报门控 2 项单测 + 1 项真实日志回归 harness；自动审理持久选择、子代理自动强制、配置 API、汇总级检测均有用例覆盖）。

### 再次收紧误报门控：提高占比门槛 + 英文语法结构（2026-12-19）

- 现象：旧门控 `ownShare ≥ 0.2` 仍会误判中文为主的思考。审计最近两个会话日志发现本会话（`session-ad50af11-…`）有 5 条 `ZH_ACTIVE_ENGLISH` 失败是中文思考里夹着 asar 包条目、脚本名、包名（ownShare 分别为 0.28 / 0.26 / 0.40 / 0.35 / 0.28，全部 `pureEnglishSegment=false`）；另 2 条失败来自 `session-7deb158f-…` 的整段英文思考（Solar 模型），属正确拦截。
- 修复（`index.js` 的 `detectActiveEnglish` / `scanSegment`）：
  - `ACTIVE_ENGLISH_MIN_OWN_SHARE` 由 0.2 提高到 0.5；
  - `scanSegment` 新增 `ownStopwords` 计数（只计未被 n-gram 判为引用的虚词），`detectActiveEnglish` 的整段命中与 `pureEnglishSegment` 兜底都额外要求 `ownStopwords ≥ 2`（`ACTIVE_ENGLISH_MIN_OWN_STOPWORDS`）——用英文思考必然出现 the/of/to/is/and 等功能词，而“中文句子 + 英文标识符清单”几乎没有；
  - 返回值新增 `ownStopwords` 字段，便于调试与测试。
- 校准数据：821 条旧会话 reasoning 中，整段命中加“≥2 虚词”门槛后英文为主的 389 条 → 385 条（损失 4 条，其中 3 条实为中文夹英文标识符、1 条为极短英文碎片），中文主导的仍为 9 条（全部靠带虚词的纯英文句兜底）；新会话 5 条真实误判全部不再命中（active=false）。新增 5 项测试，`node --test test/guard.test.mjs` → **117 passed, 0 failed**。

### 修复：其他模型的英文思考不再放行——流式早停 + 询问不可用默认强制（2026-12-19）

- 现象：用其他 AI 模型（非 DeepSeek 系列，如 `our-free-model/kilo-auto/free`）时，模型仍用英文思考，插件没有把它纠正回中文。查会话日志（`session-298c5cc6-…`）发现：第一步是 355 字符的整段英文思考，但 `ownChars` 只有 38（大量词被白名单/引用计走）→ 未达 `autoReview` 的“明确”标准（`activeEnglishMinChars × autoReviewMinCharFactor` = 60 且 `ownRatio ≥ 0.7`）→ 进入询问流程 → 宿主 0.1 秒内返回 `unavailable`（没有可用应答者）→ 旧默认 `activeEnglishFallback: 'remind'` 只记一条提醒就放行；第二段思考 `ownChars=357` 本来会被自动强制，但等流结束再处理时用户已手动中止（`turn/end reason=aborted`），来不及纠正。
- 修复三处（`index.js`）：
  1. **流式早停**：在 `reasoning-delta` 的周期检查点，若 `detectActiveEnglish(...).active` 且（持久策略 `force`，或 `autoReview` 开启且 `ownChars ≥ activeEnglishMinChars × autoReviewMinCharFactor` 且 `ownRatio ≥ autoReviewForceOwnRatio`）且 `forceChineseThinking !== false`、`activeEnglishPolicy !== 'allow'` → 立即 `recordReview` / `finalizeReview(outcome: 'auto-force')`、`recordActiveEnglishViolation`、合成 `ZH_ACTIVE_ENGLISH` 失败并在流中途 `break`，不再等整段思考流完；预算仍走独立的 `activeEnglishForced` / `activeEnglishMaxRetries`。
  2. **默认降级改为强制**：`activeEnglishFallback` 默认 `'remind'` → `'interrupt'`。询问不可用（无 `userQuestions` 服务、无存活代理、`ASK_TIMED_OUT` 等）时默认中断当前生成并请求用中文重试，非子代理场景下也能纠正其他模型的英文思考。
  3. **重试预算**：`activeEnglishMaxRetries` 默认 `1` → `2`（其他模型对一次提醒常常不买账，第一次重试仍可能英文思考）。
- 测试新增 3 项：默认值断言（fallback=interrupt、maxRetries=2）、流式早停（多段 `reasoning-delta` 未流完即合成 `ZH_ACTIVE_ENGLISH`，`out.length < chunks.length` 且 `finish stop` 未透传）、询问不可用默认强制（无 `userQuestions` 服务时仍返回 `retry`）；另修正 `onlyModels 不匹配时跳过` 用例显式设置 `enforceAllModels: false`（此前依赖“放行不中断”侥幸通过）。`node --test test/guard.test.mjs` → **119 passed, 0 failed**。

## 已知限制

- 中途拦截只对**流式**输出 `reasoning-delta` 的请求有效；若提供方以整段 `reasoning` 块返回思考内容，插件会把它纳入汇总级检测（无法在中途拦截，只在流结束后按整套主动英文/违规规则处理）；若提供方完全不返回思考内容（只有最终文本），则只能检测最终输出。
- 占比按“字符数”估算（英文字母 vs 汉字），不是 tokenizer 的真实 token 计数；重音拉丁字母、假名、韩文等不进入分母。
- 代码块（``` 围栏）内容与行内代码、URL 被排除在英文统计之外，但仍参与重复检测（原始文本）。重复检测可能对长文本中正常复述的句子敏感，可用 `repeatThreshold` 调高。
- 记忆仅在当前宿主进程内，重启 DSH 后清空。
- `purpose` 非空的辅助请求（如 compaction）完全跳过，不检查也不提醒。
- 当 `maxRetries` 用尽仍违规时，本次请求会以错误结束（这是有意为之，避免无限重试）。
- 主动英文检测覆盖 `reasoning-delta` 流式输出、整段 `reasoning` 块与（`activeEnglishCheckOutput: true` 时）最终文本输出，并在流结束时做汇总级复检；达到自动强制标准的英文思考在流式检查点即早停，不再等整段流完。询问用户依赖宿主的 `userQuestions` 服务与一个存活的 root agent；子代理场景下宿主会以 `DELEGATED_CALLER` / `CALLER_NOT_LIVE` 拒绝询问，此时同样自动强制中文重试；其余不可用原因按 `activeEnglishFallback` 降级（默认 `interrupt`，即中断并强制重试）。
- “引用”的判定门槛是**连续 ≥ 4 个英文词**与既有语料逐词一致；AI 在思考/回答里复述界面或提示词里的短英文标签（不足 4 个词）不会被判为引用，可能计入 AI 自主英文。若误报，可把 `activeEnglishMinChars` 调高，或把该标签加入 `allowedTerms`。
