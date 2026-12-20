# dsh-zh-language · 强制中文思考

一个 DeepSeek Harness（DSH）本地插件：**约束所有模型的内部思考（reasoning / thinking）使用简体中文**，同时保留 AI、token、专有名词、英文缩写、代码标识符、数学公式等必要例外。一旦检测到英文思考倾向、非中文语言思考或机械重复同一句话，插件会**强制提醒**并让宿主在**同一个 step 自动重新思考**，丢弃尚未写完的违规思考。

- **纯 ESM、零第三方依赖**，只通过 DSH 的 `systemPrompt` 服务与 `llm/stream`、`agent/request-error`、`agent/pre-step` 等事件工作。
- **纠正行为，不改写内容**：只约束本次请求新产生的内心思考，不改动对话内容，也不替代内容审查。
- **配置即生效**：规则通过 `systemPrompt` 注入，禁用插件后规则与提醒随之消失，不残留。

> 版本 `1.2.3` · MIT License

## 目录

- [这个插件有什么用](#这个插件有什么用)
- [核心能力](#核心能力)
- [判定标准](#判定标准)
- [干预方式](#干预方式)
- [AI 主动使用英文](#ai-主动使用英文)
- [自动审理机制](#自动审理机制)
- [记忆的存储与生命周期](#记忆的存储与生命周期)
- [配置](#配置)
- [安装与启用](#安装与启用)
- [用户白名单管理](#用户白名单管理)
- [设置页与配置 API](#设置页与配置-api)
- [测试与回归](#测试与回归)
- [已知限制](#已知限制)

## 这个插件有什么用

默认情况下，模型的**内部思考（reasoning）**可能全程用英文进行——即使最终回答是中文。思维过程与表达脱节，容易出现英文思维惯性、整句英文思考，甚至陷入同一句话的无限重复。本插件的作用，就是**把“想”的过程也拉回简体中文**。

### 它解决什么问题

- **强制中文思考**：所有模型（含子代理）的内部思考都使用简体中文，AI、token、专有名词、英文缩写、代码标识符等例外照常保留。
- **检测并打断违规思考**：发现英文思考倾向、其它非中文语言，或机械重复同一句话时，立即**强制提醒**，并让宿主在**同一个 step 自动重新思考**，丢弃尚未写完的违规思考。
- **纠正行为而非改写内容**：只约束模型本次请求新产生的内心思考，不改动你的对话内容，也不替代内容审查。

### 典型用途

- 你用中文提问，希望模型**用中文思考**，而不是“英文思考、中文作答”。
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

## 核心能力

| # | 能力 | 说明 |
| --- | --- | --- |
| 1 | 静态规则 | 通过 `systemPrompt.section` 注入「强制中文思考」规则，明确简体中文要求、英文例外与禁止重复。 |
| 2 | 流式检测 | 拦截 `llm/stream`，边接收 `reasoning-delta` 边累计，按 `checkIntervalChars` 周期检查英文倾向与重复。 |
| 3 | 强制提醒 + 自动重试 | 命中后中断当前流，合成 `error` 类型的 `finish`（`code = ZH_REASONING_GUARD`）；宿主触发 `agent/request-error` 时返回 `{ kind: 'retry' }`，在同一 step 重新请求模型。 |
| 4 | 自我约束 | 违规记录保存在会话级进程内记忆中（TTL 内后续 step 仍会注入提醒），要求后续持续使用简体中文思考。 |
| 5 | 历史不计入 | 每次请求从零统计，只分析本次新产生的 `reasoning-delta`。 |
| 6 | 例外豁免 | 白名单术语、全大写缩写、camelCase 标识符、含数字/下划线/连字符的标识符、非句首大写专有名词、围栏代码块、行内代码与 URL 不计入英文统计。 |
| 7 | 自动发现白名单 | 从宿主发现其它插件名称、工具名、参数名、命令名等英文标识符；并扫描磁盘 `node_modules`，把未注册到宿主的插件/包名也纳入白名单。 |
| 8 | 代码语言识别 | 多证据判定代码段落（关键字、语法符号密度、赋值/调用结构），代码不计入英文思考，普通英文叙述仍正常计入。 |
| 9 | 数学检测 | 自动识别 LaTeX 公式、Unicode 数学符号、百分数、函数调用、上下标、隐式乘法、赋值与运算链；数学部分不计入英文思考。 |
| 10 | 多语言检测 | 识别韩文、日文假名、俄文西里尔、阿拉伯文、泰文、希伯来文、希腊文；中文不提醒，非中文提醒并记忆，且**不同语言使用不同的提醒文案**。 |
| 11 | 用户自定义白名单 | 通过斜杠命令 `/zh-white add|remove|list <术语>` 或 Web 设置页增删，立即生效、持久化。 |
| 12 | 模型名自动白名单 | 从请求的 `options.model` / `options.provider` 及 `listProviders()` / `listModels()` 枚举模型名，加入白名单。 |
| 13 | AI 主动使用英文检测 | 区分英文**来源**：环境带入的英文不告警；AI 自主写出的英文询问用户处理方式（切换为中文 / 确认继续 / 取消）。 |
| 14 | 自动审理机制 | 每次审理“AI 主动使用英文”前，先自动确认是否强制中文思考：证据明确则自动强制，拿不准才询问用户。 |
| 15 | 全模型强制 | 规则明确“适用于所有模型、所有提供方与子代理”；`enforceAllModels: true` 时忽略 `onlyModels` 过滤。 |

## 判定标准

### 检查时机

- 本次请求累计 `reasoning` 字符数 ≥ `minReasoningChars`（默认 30），且距上次检查新增 ≥ `checkIntervalChars`（默认 100）时检查一次。
- 除按 `checkIntervalChars` 的流式检查点外，流结束时还会对整段思考再做一次**汇总级检测**，覆盖“思考太短”“末段不足一个检查间隔”“整段一次性返回”等场景。

### 英文分析窗口

- 取本次请求的思考文本去掉围栏代码块后的**最后 `analysisWindowChars`**（默认 600）个字符。
- 英文占比：分母 = 非豁免英文字母数 + 汉字数；标点、数字、假名等不计入分母。英文字母用 `TOKEN_RE = /[A-Za-z][A-Za-z0-9_'’\-]*/` 统计。

### 判定规则

| 判定项 | 条件 |
| --- | --- |
| 整段倾向 | 非豁免英文字母 ≥ `minEnglishChars`（默认 30）且占比 ≥ `englishRatioThreshold`（默认 0.6），并要求连续英文块 ≥ `minConsecutiveRunChars`（默认 15）。 |
| 整句英文 | 按换行、`。！？!?；;` 与 `. ` 分句；单句非豁免英文字母 ≥ `minEnglishSentenceChars`（默认 60）且占比 ≥ `sentenceRatioThreshold`（默认 0.8）。 |
| 代码语言段 | `detectCodeLanguage: true` 时，通过强证据关键字（`const` / `function` / `def` / `SELECT` …）+ 语法符号密度 + 赋值/调用结构多证据判定为代码，整段跳过；自然英文（`if you…`、`in the…`）不会被误判为代码。 |
| 数学运算与符号 | `detectMath: true` 时识别 LaTeX、Unicode 数学符号、百分数、函数调用、上下标、隐式乘法、赋值与运算链，从英文扫描中剔除；为避免误伤 `file_path` 等标识符，上下标只匹配独立的单字母变量；证据不足 `mathMinSymbols`（默认 1）时不掩码。 |
| 非中文语言 | `detectOtherLanguages: true` 时按 Unicode 区块识别韩文、假名、西里尔、阿拉伯文、泰文、希伯来文、希腊文；某语种字符数达到 `minForeignChars`（默认 2）才提醒，中文与英文不在此统计（英文由英文检测处理）。 |

### 允许保留的英文例外

以下内容**不计入英文占比**：

- `allowedTerms` 默认白名单（大小写不敏感），覆盖开发术语（AI、token、API、JSON、HTTP、URL、SDK、CLI、LLM、npm、git、Node.js、TypeScript、DeepSeek、reasoning、prompt、context、schema、config、plugin、stream、session、agent、provider、async、await、cache、buffer 等）以及多领域专业术语与缩写（共约 425 项，完整列表见 `index.js` 的 `DEFAULT_ALLOWED_TERMS`）：
  - 医学/生命科学：DNA、RNA、PCR、MRI、HIV、WHO、FDA、protein、therapy …
  - 物理/化学/数学/统计：pH、SiO2、GHz、dB、eV、log、sin、PDF、RMSE、FFT、SNR …
  - 金融/经济/商业：GDP、CPI、ROI、NPV、EBITDA、ETF、IPO、KPI、SaaS、B2B、CEO …
  - 学术/科研/标准：PhD、IEEE、ACM、ISO、ISBN、DOI、arXiv、NASA、CERN …
  - 通信/网络：5G、WiFi、Bluetooth、NFC、VPN、QoS、FTP、SMTP、IPV6 …
  - 游戏/娱乐/媒体：RPG、MOBA、FPS、DLC、VR、AR、MP4、PNG、SVG、PDF …
  - 法律/安全/政府：FBI、CIA、GDPR、HIPAA、UN、EU、INTERPOL …
  - 汽车/航空/地理：SUV、EV、ABS、GPS、GIS、LIDAR、RADAR …
  - 教育/考试/通用：SAT、GRE、IELTS、TOEFL、FAQ、TODO、UTC、README …
- 全大写缩写（2–10 个字母，如 AI、HTTP、UUID、README）。
- 标识符形状：camelCase/PascalCase（含 `[a-z][A-Z]`）或含数字/下划线/连字符的 token（如 `reasoning-delta`、`token_count`、`v2`）。
- 非句首、非停顿词的大写专有名词（`allowProperNouns: true` 时；如句中的 GitHub、Minecraft）。
- 英文虚词（the / of / to / and / is / in …，即 `STOPWORDS`）：不计入英文字母数，但对连续块透明（不打断），因此不会因中文句子里夹几个虚词而误判，也不会漏掉虚词夹在实词之间的整段英文思考。
- 自动发现的术语（`autoAllowPluginNames: true` 时）：从宿主工具名、参数名、命令名、插件/包名中抽取英文标识符，动态加入白名单；工具集变化时（`tools/change`）自动刷新。
- 磁盘插件名发现（`autoAllowDiskPluginNames: true` 时）：从 `DSH_PROFILE_DIR/node_modules` 枚举所有包名（含 `@scope` 子包与 `link:` 安装的符号链接本地插件），把包名及拆分片段加入白名单；只读目录名，不读文件内容。
- 反引号行内代码、`https://…` / `www.…` URL。
- 可用 `extraAllowedTerms` 追加，或用 `allowedTerms` 替换默认白名单；`allowProperNouns: false` 可关闭专有名词自动豁免。

### 重复检测

取本次请求原始思考最后 `repeatWindowChars`（默认 2000）个字符：

- 同一句（归一化后长度 ≥ `minRepeatUnitChars`，默认 6）出现 ≥ `repeatThreshold`（默认 4）次；
- 或尾部出现连续重复的同一单元（长度范围 `minRepeatUnitChars`…`maxRepeatUnitChars`，默认 6…300），无标点的连续重复也能检出（例如“我们需要检查配置”连写 5 遍）。

### 循环思考自动删除

除了“检测并中断”，插件还会在流式思考中**自动删除循环重复，只保留第一次**：

- 例：模型思考出“读取。执行。”后，又在同一段思考里反复生成“读取。执行。”——插件只保留第一条，后续重复副本直接不下发（用户与最终上下文里只看到一次）。
- 匹配时忽略空白与标点差异（“读取。执行。”与“读取，执行！”视为同一单元），按尾部窗口（`repeatWindowChars`）判定。
- 只针对**短周期循环**（单元有效字符数 ≥ `loopCycleChars`、连续重复 ≥ `loopMinRepeats` 次）；整句重复仍走上面的“重复检测 + 干预方式”流程，不会被静默删掉。
- 围栏代码块内的内容不参与自动删除（代码里的重复是正常写法）。
- 单个流最多删除 `loopMaxStrips` 次；达到上限说明模型陷入顽固循环，插件会中断并要求用简体中文继续推进，而不是无限删下去。
- 可用 `loopDetection: false` 关闭。
## 干预方式

插件由 `interveneMode` 控制两种干预方式。

### `restart`（默认，强制重新思考）

命中违规时：

1. 插件立即停止读取下游流（调用迭代器的 `return()` 关闭它），丢弃模型本次尚未写完的外语思考；
2. 输出合成的 `finish`：`{ type: 'finish', reason: { kind: 'error', failure: { code: 'ZH_REASONING_GUARD', message: '…' } } }`；
3. `agent/request-error` 流程触发；强制次数未超过 `maxRetries`（默认 2）时返回 `{ kind: 'retry' }`，同一 step 重新请求——模型必须用简体中文重新思考；
4. **每个流最多干预一次**（`intervenedThisStream`），不会一条响应里连续打断多次。

这是默认模式：检测到英文/外语思考会**当场中断并要求重想**，因此新对话里不会把整段英文思考输出给用户。

### `remind`（可选，温和提醒）

命中违规时**不中断当前生成**：只记录一次违规，在下一次请求的 `systemPrompt.context` 里注入简短提醒。适合不希望打断生成、只需事后提醒的场景。

> 早期版本曾把 `remind` 设为默认，但代价是英文思考会完整输出给用户——与“强制中文思考”的初衷相悖，故已改回 `restart` 默认，并通过冷却期（`cooldownMs` 默认 0）、单次干预和简化提醒文案来控制频率。若你更看重不打断生成，可切到 `remind`。

## AI 主动使用英文

“英语思考”与“主动英文”是**两件不同的事**：

- **“英语思考”**问的是“这段文字是不是英文”——只看形态（占比、连续块、整句）。这是传统检测通道，命中后按 `interveneMode` 处理。
- **“主动英文”**问的是“这段英文是谁写的”——只看来源。AI 主动用英文作答或推理（而不是引用环境里已有的英文）属于**行为选择**，因此不直接强制重写，而是先**问用户**。

> **来源判别先于形态判定**：`detectActiveEnglish` 默认开启。推理（`reasoning-delta`）与输出里的英文片段，先按来源分成“引用既有语料”与“AI 自主英文”——引用既不警告也不询问；AI 自主英文走“主动英文”通道（询问用户），**不再进入传统“英语思考”的违规/中断流程**（不会合成 `ZH_REASONING_GUARD`）。只有把 `detectActiveEnglish` 设为 `false` 时，英文才全部走传统通道、按 `interveneMode` 中断或提醒。重复句子、非中文语言等非英文检查保持原有逻辑，不受影响。

### 来源判别：n-gram 一致性

- **既有语料** = 本次请求带进来的、并非 AI 本次生成的英文：系统提示词（`options.system`）+ 非 assistant 角色消息（用户/开发者/系统/工具返回）。
- AI 自己的历史输出（`role=assistant`）**不算**既有语料——那是 AI 自己写的。
- 判别规则：把文本切成英文词序列（遇汉字、标点、换行断开），与语料片段**连续 ≥ 4 个词逐词一致**的连续片段判为“引用”，不计入自主英文统计；其余自然英文词算 AI 自主产生。
- 选 n-gram 而不是单词词频的原因：系统提示词里几乎每个常见英文词都出现过，按词频豁免会把 AI 自主写的英文全部误判为“引用”。

### 命中后的处理

0. **流式检查点早停**：`reasoning-delta` 命中 AI 自主英文时，若已达到“应当强制”的标准（`activeEnglishPolicy: 'force'`，或 `autoReview: true` 且 `ownChars ≥ activeEnglishMinChars × autoReviewMinCharFactor` 且 `ownRatio ≥ autoReviewForceOwnRatio`）→ 不等整段思考流完，立即合成 `ZH_ACTIVE_ENGLISH` 中断当前生成并请求重试（受独立重试预算约束）。
1. AI 自主英文 ≥ `activeEnglishMinChars`（默认 30 个字母）且占（自主 + 引用）英文的 `activeEnglishOwnRatio`（默认 0.4）以上 → 命中。
   - **误报门控**：整段构成要同时过两道门——① `ownShare = 自主英文字母数 / (自主英文字母数 + 汉字数)` ≥ 0.5；② 整段自主英文中至少有 2 个未被来源语料判为引用的英文虚词。否则以中文为主体的思考里夹带的技术词（step / prose / error / retry / fallback）或成串的英文文件名/包名/脚本名清单都不算主动英文。例外：整段中存在**不含任何汉字、且该句也带 ≥ 2 个自主英文虚词的纯英文句子**，仍判为主动英文。
2. `activeEnglishAskUser: true`（默认）时通过宿主 `userQuestions` 服务询问用户：
   - **切换为中文** → 中断当前生成，合成 `failure.code = ZH_ACTIVE_ENGLISH`，按 `activeEnglishMaxRetries`（默认 2）独立重试；
   - **确认继续** → 不中断，`activeEnglishAllowDurationMs`（默认 300000 毫秒 = 5 分钟）内不再询问也不再干预；
   - **取消** → 合成 `failure.code = ZH_ACTIVE_ENGLISH_CANCEL`，该失败**永不重试**，本轮直接结束。
3. 询问不可用（服务缺失、无存活代理、超时、宿主拒绝）→ 按 `activeEnglishFallback` 降级：`interrupt`（**默认**，中断重试）/ `remind`（只记录+后续提醒）/ `ignore`（忽略）。默认强制重试，保证没有可用应答者的环境或其他模型也能被纠正回中文。
4. **两套预算互不干扰**：普通违规用 `maxRetries` + `consecutiveForced`，主动英文用 `activeEnglishMaxRetries` + `activeEnglishForced`。
5. 同一流若已因“英语思考/重复/外语”产生失败，则不再弹问——避免一轮里既中断又追问，且失败码不被覆盖。

## 自动审理机制

每次 `evaluateActiveEnglish` 开始审理时，先自动确认“是否强制要求 AI 模型使用中文思考”，再决定是否交给人；判定顺序（命中一条即止）：

1. **全局强制开关**：`forceChineseThinking: false` → 自动判定“不强制中文思考”，本次放行（`action: 'none'`），不询问、不中断。
2. **用户持久选择**（`activeEnglishPolicy`，默认 `ask`）：
   - `allow` → 放行，不再询问；
   - `force` → 自动强制并请求重试，不再询问；
   - `ask` → 继续按下面的步骤审理。
3. **证据明确就自动强制**（`autoReview: true`，默认）：AI 自主英文满足 `ownChars ≥ activeEnglishMinChars × autoReviewMinCharFactor` 且 `ownRatio ≥ autoReviewForceOwnRatio` → 自动判定“应当强制使用中文思考”，记录一次 `active_english` 违规，按 `activeEnglishMaxRetries` 独立重试（失败码 `ZH_ACTIVE_ENGLISH`）。在流式检查点就已达标的，**不等流结束**——立即中断并强制重试（流式早停）。
4. **拿不准才问用户**：未达上述“明确”标准（例如自主英文刚过门槛但字数或占比不够高）→ 走询问流程，由用户选择：
   - 切换为中文 / 确认继续 / 取消（同上）；
   - **以后总是自动强制** → 把 `activeEnglishPolicy: 'force'` 写入插件配置并立即生效，本次按“切换为中文”重试；
   - **以后不再询问（默认放行）** → 把 `activeEnglishPolicy: 'allow'` 写入插件配置并立即生效，本次放行。
   询问不可用或超时按 `activeEnglishFallback` 降级（默认 `interrupt` → 中断并强制重试）；**子代理场景**（宿主返回 `DELEGATED_CALLER` / `CALLER_NOT_LIVE`，无法弹问）同样自动强制中文重试。
5. `autoReview: false` 时不做自动裁决，回到“命中主动英文就询问用户”的旧流程（仍受 `forceChineseThinking` 与持久策略约束）。

默认阈值：`autoReviewForceOwnRatio = 0.7`、`autoReviewMinCharFactor = 2`（即自主英文字母数需达到 `activeEnglishMinChars` 的 2 倍且占本次英文的 70% 以上才算证据明确）。

### 自动审理记录

- 每次进入 `evaluateActiveEnglish` 且命中主动英文时写入一条记录，字段：`at`（毫秒时间戳）、`sessionId`、`ownChars`、`quotedChars`、`ownRatio`、`detail`（含示例）、`outcome`、`reason`。
- `outcome` 取值与设置页显示：`auto-force`（自动强制中文）、`allow`（放行）、`ask`（审理中 / 等待用户选择）、`user-force`（用户选择切换为中文）、`user-allow`（用户确认继续）、`user-cancel`（用户取消）、`user-force-forever`（以后总是自动强制）、`user-allow-forever`（以后不再询问）、`fallback`（无法询问用户 → 按降级策略处理）。
- 存储：宿主进程内存 `reviewLog`（**非持久化**），最多保留 100 条；设置页显示最近 20 条；插件重载/重启后清空。

## 记忆的存储与生命周期

- **位置**：宿主进程内的 `Map<sessionId, state>`（`index.js` 的 `apply` 闭包中），不落盘、不写数据库。
- **每个会话的字段**：
  - `violations: Array<{ kind: 'english'|'repetition'|'both'|'active_english', at: number, detail: string, reminder: string }>` —— 最近的违规记录；
  - `consecutiveForced: number` —— 当前 step 已连续触发的强制次数（普通违规的重试预算）；
  - `activeEnglishForced: number` —— 当前 step 已连续触发的主动英文强制次数（独立预算，不与上面共用）；
  - `totalViolations: number` —— 本会话累计触发次数（仅用于显示）。
- **生命周期**：
  - 违规记录在 `memoryTtlMs`（默认 600000 毫秒 = 10 分钟）后过期；同一会话最多保留 `memoryLimit`（默认 5）条；
  - `agent/pre-step` 和正常 `finish` 清零 `consecutiveForced` 与 `activeEnglishForced`；
  - 进程退出/重载即丢失；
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
| `loopDetection` | `true` | 自动删除循环思考（只保留第一次出现） |
| `loopCycleChars` | `2` | 循环单元的最少有效字符数（忽略空白/标点后） |
| `loopMinRepeats` | `2` | 判定为循环所需的最少连续重复次数 |
| `loopGuardChars` | `800` | 流式删除时尾部保留暂不输出的字符数 |
| `loopMaxStrips` | `3` | 单个流最多自动删除次数，超过则中断并要求重试 |
| `maxRetries` | `2` | 每个 step 最多因强制提醒重试多少次（0–20） |
| `memoryTtlMs` | `600000` | 违规记录保留时长（毫秒，0–86400000；0 表示不保留记录） |
| `memoryLimit` | `5` | 每个会话最多保留的违规记录数（1–100） |
| `failureCode` | `ZH_REASONING_GUARD` | 合成错误 `failure.code`，也是 `agent/request-error` 识别本插件失败的标记 |
| `allowProperNouns` | `true` | 非句首大写非停顿词视为专有名词并允许保留 |
| `allowedTerms` | `DEFAULT_ALLOWED_TERMS` | 英文白名单；显式配置时**替换**默认列表（字符串数组） |
| `extraAllowedTerms` | `[]` | 追加到白名单（替换后或默认的）的额外术语 |
| `onlyModels` | `[]` | 仅对这些模型生效；元素可匹配 `options.model`、`options.provider` 或 `"provider/model"`；空数组 = 全部 |
| `enforceAllModels` | `true` | 强制所有模型、所有提供方与子代理遵循规则；`true` 时忽略 `onlyModels` 过滤，`false` 恢复按 `onlyModels` 过滤 |
| `forceChineseThinking` | `true` | 全局强制开关：自动审理开始时先确认是否强制 AI 使用中文思考；`false` 时自动判定“不强制”，放行 AI 的英文 |
| `autoReview` | `true` | 自动审理机制；`true` 时证据明确则自动强制并重试，拿不准才问用户；`false` 回到“命中即询问用户” |
| `autoReviewForceOwnRatio` | `0.7` | 自动判定“应当强制”所需的自主英文占比下限（0–1） |
| `autoReviewMinCharFactor` | `2` | 自动判定“应当强制”所需的自主英文字母数倍数：`ownChars ≥ activeEnglishMinChars × 该值`（1–20） |
| `autoAllowPluginNames` | `true` | 自动发现插件名称、工具名/参数名、命令名等英文标识符并加入白名单；`false` 关闭 |
| `autoAllowDiskPluginNames` | `true` | 从磁盘 `node_modules` 枚举插件/包名（含未注册到宿主的）并加入白名单；`false` 关闭 |
| `autoAllowModelNames` | `true` | 自动从当前请求的 model/provider 名称提取标识符加入白名单；`false` 关闭 |
| `detectCodeLanguage` | `true` | 自动检测代码语言段落，代码不计入英文思考；`false` 关闭 |
| `detectMath` | `true` | 自动检测数学运算与数学符号，数学部分不计入英文思考；`false` 关闭 |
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
| `activeEnglishPolicy` | `ask` | 自动审理的持久策略：`ask` 拿不准时问用户；`force` 总是自动强制中文；`allow` 不再询问、默认放行（由设置页或询问选项保存，也可直接写在这里） |
| `tokenSaver` | `true` | 省 token 机制：缓存复用既有语料 n-gram、数学/代码判定与静态规则文案，不改变任何判定结论；`false` 关闭 |
| `tokenSaverCorpusEntries` | `4` | 既有语料 n-gram 集合的请求级缓存条数（0–64，0 关闭该缓存） |
| `tokenSaverDetectEntries` | `256` | 数学/代码判定结果缓存条数（0–4096，0 关闭该缓存） |
| `tokenSaverSegmentEntries` | `512` | 句段英文分析结果缓存条数（0–8192，0 关闭该缓存） |
| `tokenSaverAnalysisEntries` | `64` | 窗口级分析结果（英文 / 主动英文 / 重复 / 外语）缓存条数（0–4096，0 关闭该缓存） |
| `loopSimilarity` | `0.85` | 近似循环判定的相似度阈值（0.5–1；1 表示只认完全相等） |
| `loopSimilarityMinChars` | `12` | 近似循环判定要求的最小单元长度（4–500） |
| `logFlushMs` | `1000` | 运行日志合并写盘的窗口毫秒数（0–60000；0 表示每条立即写盘） |

## 安装与启用

当前工作区中的插件目录：`plugins/dsh-zh-language`，包名 `@local/dsh-zh-language`。

1. 在 DSH profile 的 `package.json` 中把插件加入 `dependencies`（link 或本地路径），例如：
   ```json
   "@local/dsh-zh-language": "link:F:/dshss/plugins/dsh-zh-language"
   ```
2. 在 profile 的 `package.json` → `dsh.profile.bundles` 数组中加入 `"@local/dsh-zh-language"`（或通过 DSH 的插件管理器启用该 bundle）。
3. 在该 profile 目录安装依赖（如 `pnpm install --ignore-scripts`），然后重载/重启 DSH 使 host 插件加载。
4. 验证：从插件管理器（`plugin_manager list_plugins`）应看到 `@local/dsh-zh-language` 处于 enabled/active；system prompt 出现「强制中文思考」规则。当模型思考触发违规时，会出现「强制中文思考 · 自我约束提醒」，且本次请求被自动重试。

> 插件被禁用或从 `dsh.profile.bundles` 移除后，已注入的规则与动态提醒会随系统提示重建而消失，不再触发；重新启用后恢复。制作/调试期间建议先停用，完成后再启用。

## 用户白名单管理

两个入口，效果一致：

- **斜杠命令**（对话中输入）：
  - `/zh-white add MyTerm` —— 添加（校验通过后写入并立即生效）
  - `/zh-white remove MyTerm` —— 删除（立即生效）
  - `/zh-white list` —— 查看当前所有条目
- **Web 设置页**：DSH 设置 → 「强制中文思考」面板，输入框添加、列表查看、每条右侧「删除」按钮。

**规则**

- 条目类型：关键词/术语字符串（与内置白名单同类型）。
- 合法格式：trim 后 1–100 字符，仅 `A-Za-z0-9_\-.`；空输入、重复、非法字符一律拒绝并给出明确提示，不静默写入。
- 归一化：trim + 转小写（大小写不敏感匹配）。
- 匹配：精确词边界匹配，作为额外术语并入现有白名单；内置/默认白名单不受影响。
- 持久化：`<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/whitelist.json`（原子写入，单用户隔离；重载/重启后仍在）。
- 写入失败时保留用户输入并提示错误，不丢失数据。

Web 设置页通过 Host 路由 `/api/zh-language/whitelist`（GET 查看、POST `{op,value}` 增删）读写，与斜杠命令共享同一份持久化数据。

## 设置页与配置 API

- **持久化文件**：`<DSH_PROFILE_DIR>/plugin-data/dsh-zh-language/config.json`（与白名单文件同目录；只保存用户显式改过的键；读取时与宿主 `cordis.patch.yml` 的 `config` 合并，**用户配置优先**，再经 `resolveConfig` 归一化；写入采用临时文件 + rename 原子写）。
- **允许通过设置页/API 修改的键**：`enabled`、`enforceAllModels`、`forceChineseThinking`、`autoReview`、`autoReviewForceOwnRatio`、`autoReviewMinCharFactor`、`activeEnglishPolicy`、`activeEnglishMinChars`、`activeEnglishOwnRatio`、`activeEnglishAskUser`、`activeEnglishCheckOutput`、`activeEnglishMaxRetries`、`detectMath`、`mathMinSymbols`。其余键只能写在宿主配置里。
- **Web 设置页**：DSH 设置 → 「强制中文思考」面板，除白名单外，还能开关强制中文思考与自动审理、开关数学运算与符号检测并调整数学最少符号数、调整自动强制的占比/倍数/字数门槛、查看最近审理记录及每条的结论。
- **Host 路由** `/api/zh-language/config`（持久的“以后总是自动强制 / 以后不再询问”也走同一份配置）：
  - `GET` → `{ ok: true, config: {...}, reviews: [...最近 20 条...], outcomes: {id: 中文标签} }`；
  - `POST` → 请求体可以是 `{ "patch": { ... } }` 或直接是配置键对象；键名/类型/范围非法返回 400 与 `error`，成功返回 `{ ok: true, config, message: '配置已保存并立即生效' }`。
- 保存后立即重建运行配置（无需重启或重载插件）；无效的补丁整体拒绝，不写盘。
- 每次审理结论也会写入插件日志（`[zh-language] 自动审理：...`），便于排查“为什么这次被强制/放行”。

## 测试与回归

```powershell
cd <插件目录>
node test/guard.test.mjs
# 或：npm test
```

测试使用轻量 harness 模拟 `ctx.on`、`systemPrompt` 与下游流，零外部依赖。覆盖范围：

- **配置与白名单**：配置解析、默认值、白名单替换/追加、多领域术语、英文虚词豁免。
- **检测通道**：英文占比 / 整句英文 / 例外豁免、代码语言识别、数学运算与符号检测、多语言检测、重复检测、汇总级检测、误报门控。
- **干预与重试**：`restart` 中断 + `error` finish、`remind` 不中断、重试预算与 `pre-step` 重置、流式早停、历史英文不计入、单次干预保护。
- **主动英文**：来源判别（n-gram 引用豁免）、询问用户三种选择、取消码不重试、两套预算互不干扰、误报门控、流式早停、询问不可用默认强制。
- **自动审理**：证据明确自动强制、证据不足交用户选择、`forceChineseThinking: false` 放行、`autoReview: false` 回退、持久策略写入、子代理自动强制。
- **全模型与配置 API**：规则文案、忽略 `onlyModels`、关闭后恢复过滤、用户配置叠加、GET/POST `/api/zh-language/config` 保存即生效。
- **兼容性与健壮性**：Cordis 严格 `inject` 下可选服务安全读取、服务缺失降级、白名单增删与持久化、自动发现插件/工具/命令/磁盘包名、`enabled=false` 等。

当前回归：**131 passed, 0 failed**。

### 关键优化与修复记录

- **降低误判**：英文检测基于“连续非豁免英文字母块”（`minConsecutiveRunChars`）+ 句子级阈值（`sentenceRatioThreshold`）；白名单术语、全大写缩写、camelCase、含数字/下划线的标识符会打断连续英文块；英文虚词不计入字母数但对连续块透明。中文句子里散落的 `plugin / output / config / cache / token / async / await / callback` 不再触发，真正的整句英文仍稳定触发。
- **性能**：英文分析由 O(n²) 的“每个 token `slice` + `match` 建数组”重写为一次正则遍历 + `charCodeAt` 判断汉字（O(n)）；白名单由整串正则替换改为 O(1) 的 `Set` 查找。基准：20 段中文文本 0.060 ms/次，200 段 0.488 ms/次（耗时倍数 8.09，线性应 ≈10，原 O(n²) 会 ≈100）。
- **来源优先**：推理中的 AI 主动英文改走“主动英文”询问，引用系统提示词/模板/工具返回/界面等既有内容的英文不警告、不进入英语思考流程。
- **误报门控收紧**：`ACTIVE_ENGLISH_MIN_OWN_SHARE` 提高至 0.5，并新增 `ownStopwords ≥ 2` 门槛；用 821 条真实 reasoning 校准后，英文为主的命中基本无损，中文主导的误判显著减少。
- **其他模型强制纠正**：新增流式早停，并把询问不可用时的默认降级从 `remind` 改为 `interrupt`，`activeEnglishMaxRetries` 默认调为 2，非 DeepSeek 模型的英文思考也能被及时纠正。
- **可选服务安全读取**：新增 `readOptionalService`，避免 Cordis 4 下对未声明服务直接取属性导致每个 turn 失败；询问失败转为降级，不再让整个 turn 报错。

## 版本记录

### 1.2.3（2026-12-20）

**修复**

- 修复了插件 BUG

### 1.2.2（2026-12-20）

**新增**

- **省 token 机制再增强**（仍由 `tokenSaver` 总开关控制，不改任何判定结论）：
  - **窗口级分析缓存**：流式检查每前进一个间隔就把「英文 / 主动英文 / 重复 / 外语」在同一窗口上各跑一遍，窗口不动时直接复用上次结果；键由窗口文本与所有影响结论的配置组成（`tokenSaverAnalysisEntries`，默认 64）。
  - **循环检测去重**：检测与删除原先各自把尾部文本紧凑化、建坐标映射一遍，现抽出共用实现，只算一次。
  - **预处理去重**：英文分析窗口的行内代码剥离与切句各只做一次。
  - **切句结果共用**：主动英文分析复用同一份切句结果，不再重复 split。

**验证**：回归 140 项全部通过（新增 2 项窗口级缓存回归）。

### 1.2.1（2026-12-20）

**新增**

- **省 token 机制增强**：
  - **句段扫描缓存**：滑动窗口前进时大部分句段不变，英文 token 分类结果按「句段文本 + 白名单版本」缓存复用（`tokenSaverSegmentEntries`，默认 512）。
  - **白名单合并复用**：动态白名单（插件名/模型名/请求模型名）不变时不再每次检查都重建集合。
  - **近似循环识别**：循环里只改几个字（换词、标点、数字）也能识别并只保留一次（`loopSimilarity` 默认 0.85，`loopSimilarityMinChars` 默认 12；设为 1 恢复严格相等）。
  - **运行日志合并写盘**：检测日志先入内存，按 `logFlushMs`（默认 1000ms）合并为一次写入，进程退出时同步刷盘；设为 0 恢复逐条写盘。

**验证**：回归 138 项全部通过（新增 2 项省 token 回归）。

### 1.2.0（2026-12-20）

**新增**

- **省 token 机制**（`tokenSaver`，默认开启）：
  - 既有语料（系统提示词 / 用户消息 / 工具返回）的英文 n-gram 短语集合按请求缓存复用，同一 step 里多次检查不再重复构建；缓存条数由 `tokenSaverCorpusEntries` 控制（默认 4）。
  - 数学运算与代码语言的判定结果按段落内容缓存，同一窗口反复检查时直接复用；缓存条数由 `tokenSaverDetectEntries` 控制（默认 256）。
  - 静态规则文案（含白名单术语列表）在配置未变化时复用同一字符串，不再每次组装系统提示重复拼接。
  - 以上缓存只复用纯函数的结果，不改变任何判定结论；设置页可一键关闭。
**验证**：回归 134 项全部通过（新增 3 项省 token 回归）。

### 1.1.1（2026-12-20）

**修复**

- **设置页的专属分栏重新出现**：客户端插件此前用 `ctx.get('slots')` 取服务，服务尚未就绪时直接 `return`，导致「强制中文思考」分栏整体消失。现改为在插件定义里声明 `inject: ['slots']`，由 Cordis 在服务就绪后再调用 `apply`，分栏稳定注册。
- **插件安装恢复正常**：profile 依赖原先指向已删除的 `@local/dsh-zh-reasoning-guard`，启动时报 `cannot resolve profile bundle`。依赖与 bundle 列表已改为 `@local/dsh-zh-language`，锁文件同步更新。

**新增**

- **循环思考自动删除**：流式思考里短周期重复（如「读取。执行。」反复出现）只保留第一次，后续副本不再下发；匹配忽略空白与标点差异，围栏代码块内不处理，单个流最多删除 `loopMaxStrips` 次，超过则中断并要求用简体中文重试。可用 `loopDetection: false` 关闭。
- 新增配置项 `loopDetection`、`loopCycleChars`、`loopMinRepeats`、`loopGuardChars`、`loopMaxStrips`，并接入配置 API 与设置页。

**验证**：回归 131 项全部通过。

## 已知限制

- 中途拦截只对**流式**输出 `reasoning-delta` 的请求有效；若提供方以整段 `reasoning` 块返回思考内容，插件会把它纳入汇总级检测（无法中途拦截，只在流结束后按整套规则处理）；若提供方完全不返回思考内容（只有最终文本），则只能检测最终输出。
- 占比按“字符数”估算（英文字母 vs 汉字），不是 tokenizer 的真实 token 计数；重音拉丁字母、假名、韩文等不进入分母。
- 代码块（``` 围栏）内容与行内代码、URL 被排除在英文统计之外，但仍参与重复检测（原始文本）。重复检测可能对长文本中正常复述的句子敏感，可用 `repeatThreshold` 调高。
- 记忆仅在当前宿主进程内，重启 DSH 后清空。
- `purpose` 非空的辅助请求（如 compaction）完全跳过，不检查也不提醒。
- 当 `maxRetries` 用尽仍违规时，本次请求会以错误结束（这是有意为之，避免无限重试）。
- 主动英文检测覆盖 `reasoning-delta` 流式输出、整段 `reasoning` 块与（`activeEnglishCheckOutput: true` 时）最终文本输出，并在流结束时做汇总级复检；达到自动强制标准的英文思考在流式检查点即早停。询问用户依赖宿主的 `userQuestions` 服务与一个存活的 root agent；子代理场景下宿主会以 `DELEGATED_CALLER` / `CALLER_NOT_LIVE` 拒绝询问，此时同样自动强制中文重试；其余不可用原因按 `activeEnglishFallback` 降级（默认 `interrupt`）。
- “引用”的判定门槛是**连续 ≥ 4 个英文词**与既有语料逐词一致；AI 在思考/回答里复述界面或提示词里的短英文标签（不足 4 个词）不会被判为引用，可能计入 AI 自主英文。若误报，可把 `activeEnglishMinChars` 调高，或把该标签加入 `allowedTerms`。
