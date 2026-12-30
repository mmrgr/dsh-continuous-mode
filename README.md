# dsh-continuous-mode

**中文优先** · [English summary](#english-summary)

DeepSeek Harness 的 GPT 风格「持续模式 / 持续质量模式」插件。它把**模型入口、推理强度与持续开关**整合进同一个原生模型菜单：平时是普通的推理强度滑杆和一个独立的 `∞` 按钮；点下 `∞`，按钮融进轨道，轨道才展开成可以来回拖动的星云水晶管。

持续模式默认只由你手动开启，也可以按需打开「允许 AI 自主选择」。开启后由 **AI 自己判断任务是否值得持续投入，并亲自撰写原生 Goal**；普通闲聊、澄清和轻度追问不会被逐句变成目标。执行阶段按需调整当前会话的推理强度并联动原生智能体团队协作；工作完成后，必须经过**全新上下文的独立 reviewer 盲审**。reviewer 可在只读沙盒里检查真实产物、日志并运行不写入文件的验证；需要写入的构建或测试不会被偷偷执行，而是明确报告为验证边界。它把具体缺陷与可选的改进、创新建议分开交付；只有实质缺陷阻止通过。

![持续模式开关的四种状态](preview.png)

## 实测表现：30 分钟长文档深度研究与修订任务

在严格对齐的真实任务评测中（同一模型 `DeepSeek-V4.1-Flash`、同一宿主 DSH `0.4.0-alpha.1` headless、完全相同的提示词与 30 分钟时限，第 27 分钟提醒收尾、不设硬截断），开启 **`dsh-continuous-mode v4.4.0` 默认配置** 后，仅付出 **`1.51%`** 的门禁治理开销，便实现**总 Token 腰斩、思考量近半缩减、请求次数直降 40.8%**，并比无插件基线更早完成高质量交付（测试对象为某份 2.3 MB 行业研究报告草稿，含 27 张表、4 张图、约 2.36 万字，以下内容已脱敏）：

| 量化指标 | 无插件对照 | 持续模式 `v4.4.0` | 变化幅度 |
|---|---:|---:|---:|
| **总耗时** | `30m21s`（`1,821.2s`） | **`27m31s`（`1,651.3s`）** | **`-9.3%`** |
| **Assistant 消息数** | `157` | **`93`** | **`-40.8%`** |
| **工具调用总数** | `170` | **`134`** | **`-21.2%`** |
| **Input Tokens** | `431,694` | **`382,955`** | **`-11.3%`** |
| **Output Tokens** | `184,907` | **`101,019`** | **`-45.4%`** |
| **Cache Read Tokens** | `36,393,088` | **`17,632,512`** | **`-51.5%`** |
| **Total Tokens（provider 实报）** | `37,009,689` | **`18,116,486`** | **`-51.0%`** |
| **总思考长度（UTF-16 units）** | `269,002` | **`142,019`** | **`-47.2%`** |
| **单步峰值思考（UTF-16 units）** | `64,841` | **`40,225`** | **`-38.0%`** |
| **失控子代理数** | `0` | **`0`** | `0` |
| **门禁额外开销（`gateWasteRatio`）** | `0.00%`（无门禁） | **`1.51%`** | `+1.51 pp` |
| **对话最终总结字数** | `960 字` | **`1,227 字`** | **`+27.8%`** |

> 说明：上表全部为事件流与模型服务端实报的原始定量指标（不受不同时段计费倍率影响）。

**核心优势亮点**：

- **效率与成本双突破**：在零硬截断、无人工干预下，总 Token 由 `37.01M` 降至 `18.12M`（**节省 `51.0%`**），输出 Token 下降 **`45.4%`**，缓存读取下降 **`51.5%`**，以更少的上下文和请求轮次直达目标。
- **显著收敛小模型过量思考**：通过自适应推理降档、无损输出剪枝与纪律门禁，总思考长度压缩 **`47.2%`**，单步峰值思考从 `64,841` 压至 `40,225`（**`-38.0%`**），有效避免发散空想与早停空转（无插件对照在 `18m40s` 后提前停工闲置 `11m20s`）。
- **低损耗强治理，交付信息密度更高**：全程仅 **`1.51%`** 门禁治理开销、**`0`** 个失控子代理、**`0`** 账本误差（token 与额度精确对齐）、**`165/165`**（`100%`）采样持续上报 `contextPressure`；最终比无插件早 **`2m50s`** 收工，且总结更详尽（`1,227` 字 vs `960` 字，**`+27.8%`**），并完成了多项法条定性、异地案例误引、统计公报与产品手册参数校准。

## v4.4.0：根治已删临时文件写锁死锁与全链路遥测校准

- **写锁与 `dirty` 生命周期根治**：`artifacts.js` 仅在曾经存在过的真实文件变为 `missing` 时自动摘除 `dirty`/`artifacts` 与关联阻塞记录（不再误标脏、不影响纯内存单测）；`controller.js` 在 `delete_file`、`pwsh Remove-Item` 与 `read` 报 `ENOENT` 时自动清脏；工作区下划线临时辅助脚本（如 `_dump_*.py`、`_work/`）经读取或执行成功即可解债，正式业务文件仍严格要求完整读回至 EOF。
- **报错可操作化与防绕锁**：`[continuous:observe]` 明确列出待核文件路径与续读 `offset`；写锁状态下拦截试图“创建占位文件解除写锁”的子代理派生。
- **检索自动降档**：连续多步纯检索且无报错/待核修改时推荐切换 `economy` 档位。

## v4.3.0：子代理全量对账、上下文压力修复与盲审收敛

- **账本零误差**：`subagent-tracker.js` 适配 DSH 0.4.x `subagent/catalog.childId` 与 `meta.parentSession`，并严防将内置 `quality-review-*` 计入自主子代理；`delivery.credits` 并入顶层 `runtime.credits`，实测对账误差归零（`0 tokens / 0.00 credits`）。
- **`contextPressure` 与 PS here-string 修复**：对齐 DSH 0.4.x `resolveModelInfo().context.contextWindow` 与 `ctx.get('llm')`；`mutations.js` 与 `output-pruner.js` 跳过 PowerShell `@'...'@` / `@"..."@` here-string，消除 Python 内联脚本的只读与 `&&/||` 误拦；外部 OS `%TEMP%` 写入不污染工作区 `dirty`。
- **禁止自建重复审稿子代理 & `reviewEffort: 'auto'`**：在已有内置盲审时拦截主代理重复派生 `reviewer`；复核默认按首轮 `high`、复审/超预算 `low` 自动选档并提示定向复审收敛。

## v4.2.0：研究/文档任务全适配、自主子代理纳管与遥测断链修复

- **不再误暂停与僵尸态**：新增 `pause-fsm.js` 统一管理暂停/自动恢复，被人类消息或子代理回信唤醒时自动恢复可恢复暂停并重置窗口与纪律；为非代码任务新增三类进展信号（去重新来源检索、二进制交付物校验命令、子代理完成回传），并在等待活跃子代理时挂起 `no-progress` 窗口。
- **自主子代理全生命周期纳管**：新增 `subagent-tracker.js`，通过 `subagent/catalog`、`subagent/descriptor`、`header.parentSessionId` 自动追踪主会话自主派生的子代理，合并计入 `runtime.subagent`、`runtime.credits`、`runtime.total` 与 `budgetDecision()`；新增 `maxAutonomousSubagents`（默认 `2`）并发护栏，并同步启用子代理输出剪枝与流式循环监控。
- **修复三处遥测断链**：`runtimeView()` 顶层暴露 `credits`；`work-context.js` 写入真实 `byCategory` 分类桶；`contextPressure` 对齐 DSH `0.4.0-alpha.1` `TokenMeter.measure()` 的 `totalTokens / contextWindow` 契约。
- **思考纪律解耦、剪枝升级与时间收口**：`discipline.js` 解耦全工具思考开销监测（管线 A）与重复读批校验（管线 B），`pressure >= 1` 的高开销/折返步立即降档；`output-pruner.js` 新增超长 `web_fetch`/`web_search`、非测试大段 `pwsh`/`bash`、超大完整 `read` 折叠，并将 `tools/post-execute` 返回改为宿主规范 `{ kind: 'accept', content }`；`artifacts.js` 快照 diff 自动收敛脚本写入的 `unknown-write`；`contract.js` 解析用户时间预算并在收口期温和提醒、拦截新子代理（绝不硬截断）；`streamLoopAbort` 默认升级为 `'active'`；`client.js` 悬停补充 `cr:`、`ctx:`、`sub:` 遥测。
- [V4.2.0 实施记录](V4.2-PLAN.md)。

## 许可协议与致谢（MITNC-1.1）

- 本仓库的 v2.0–v4.2.0 改进与新增模块（`Copyright (c) 2026 mmrgr`）采用 **MIT + No Capture License (`MITNC-1.1`)**，SPDX：`LicenseRef-MITNC-1.1`（源可用协议，非 OSI 开源协议；源自 [the-shop/mitnc](https://github.com/the-shop/mitnc)，即原 MITNC "No Claude" 协议的 conduct-based 1.1 规范版）。普通个人、科研、团队与商业使用/二开均免费允许；禁止符合 Section 2(a) `Excluded Party` 条件的 AI 实验室将其用于采集、训练、蒸馏或评估。详见 [LICENSE](LICENSE)。
- 上游基础项目与版权保留见 [NOTICE](NOTICE)：本仓库基于 `KaFuuChino2006/dsh-continuous-mode`（MIT License，`Copyright (c) 2026 KaFuuChino2006`）演进；`contrib/dsh-task-reliability/` 保留原 MIT 协议。

## v4.1.0：消除假债务与死循环，前移控思考/控工具/降成本

- **不再制造假债**：新增 `paths.js` 统一 Windows/POSIX 路径身份，修复 `apply_patch` 反斜杠版本滞后与重复记录；PowerShell `2>$null` / `*>$null` 等空设备重定向不再误报未知写入；支持 `python -B -m unittest` 及可解释的 PowerShell 日志包装测试，日志写入与测试执行分别记账（限定 `-s` 范围不冒充全量通过）；事实核验先判主题再取数字，不再把 `RSS 下降 25%` / `有效唯一 75%` 当作测试通过率，同时支持 `48 项 unittest 全部通过`、`48/48 全绿` 等表述并保持假通过必拦。
- **统一决策与短环熔断**：新增 `evaluateDecision()` 统一门禁、行动卡与推理档位；按 `(revision, kind, target, epoch, reasonCode)` 追踪同因拒绝，无关的成功读操作不再清零计数，同一未变阻塞最多 2 次自动申请即停下并给出已验证/未核实边界说明；暂停状态下旧 Goal `revision` 提交返回 `[continuous:revision]` 引导。
- **控思考、前移控工具、双账本计量**：补齐 `reasoningTokens: 0` 路由的高思低产（`costly-overhead`）与语义折返（`reasoning-churn`）检测；新增 `tools/post-execute` 无损输出折叠（全绿长测试/宽检索折叠、保留失败栈）、Windows PS 5.1 `&&`/`||` 预检、大文件整篇 `write` 重写提醒、`ctx.tokenMeter` 与 `compaction/end` 感知；默认关闭 `enableTeams`，支持轻量 `mode: 'guard'` 守护档与完整 `mode: 'persistent'` 持续档；复核支持噪声 JSON 容错、行号/空白规范化引文匹配与重型数据分层。
- v4.1.0 聚焦离线确定性验证（历史计划文档已移出仓库归档）。

## v4.0.0：验收、进度和风险分开管理

- **验证什么**：明确要求“运行全部测试”时，筛选、跳过、只收集、零项和缺少通过数量的记录不能抵扣。支持识别的命令摘要不是对项目覆盖率的保证。报告数字发生冲突后，即使工作缓存淘汰或用户补充要求，也须完整核对报告才能解除。
- **下一步做什么**：报告缺读回时不建议重跑测试；重复截断读取提示下一行。相同文件出现新的实现及新增通过用例、失败被修复可计入进展；单靠写入或变更测试数量不计。默认最多提出两个由改动触发的可选风险探针，不自动执行，`improve: false` 可关闭建议。
- **如何恢复**：大集合按 128 条分块保存，读取旧版断点时兼容现有数据。恢复保留纯文本交付。大型复核按文件分组，最后检查模块间集成，受时间和额度限制。回退到 3.6 前先在 4.0 结束使用分块断点的任务，旧版无法读取新分块。
- **如何交付**：配置有限 Token 预算时，结束后不另唤醒主模型；打开模型菜单看结论，状态接口查看详细证据。未配置上限时可选择 `deliveryMode: status`。默认复核设施失败可点「继续」恢复。
- 历史工程路线与验收约定已移出仓库归档。

## v3.6.0：复核可续，报告和代码分开验

- **复核暂停时**：打开模型菜单，检查暂停原因后点「继续」。默认不为复核服务异常或无效裁决唤醒主模型。未通过的页仍需独立实查；只有目标、用户条款、分页、报告事件和全部目标文件身份都能复验时，才续接已过页。继续会重开一组有限尝试，不重置总时长与已用 Token。详情见状态接口 `reviewProgress` 和 `lastError`。
- **避免错误反例**：数量建议来自当前有效的用户原文。实验用「≥10 万行」不会被拆成产品要卡住第 10 行。首轮后续自主步骤也检查预算、工具、历史缺口和停滞，直接人工消息优先。
- **报告与测试**：对可识别的独立输出报告，保留原行为测试的事件和输入版本；报告另做原生读回、数字核对和独立复核。截断文件头、grep 和过滤测试不能代替整份核验。外部变化、声明的文档依赖及未知输入仍需重验。
  当前可分开计版的报告限于工作区根目录的 `README.md`、`DELIVERY.md`、`REPORT.md`、`TEST-RESULTS.md`，且已有识别到的无筛选 Python、Node 原生测试或 Go 测试通过记录。对声明的构建依赖、已观察到的文档读取代码和未知测试包装器，仍作保守失效处理。运行时动态拼装的依赖可能无法识别；若文档参与验收，请明确写出文件和检查命令。
- v3.6.0 历史实施计划已归档。

## v3.5.0：首轮也能识别空转，复核只补缺失的文件证据

在本机 WorkBuddy 实测中，一条用户消息后，模型在同一轮里走了 67 步。旧版把整轮当成用户直接操作，直到下一轮才开始防空转。现在用户新指令照常优先；**从其后的自主步骤开始检测**，不必等下一轮 Goal。若长时间思考后仅更新待办或查看目标，下一步提示直接交付。不会仅因一次长推理就暂停。

- **验收**：独立运行 `python -m unittest` 或 `python -m unittest discover`，也可用根目录的 `python run_tests.py`。后者需逐例显示成功、数量与非零摘要吻合、末尾为 OK；筛选命令、跳过、失败、并行写入和单独打印摘要不能抵扣整批验收。测试执行证据不等于每个文件都已通过终审。
- **复核**：同一审查者修正同一页的引文时，已按绝对路径核实且版本未变的文件可保留原引文，其他条目须重新取证。仍要求完整裁决，关闭 `selectiveReview` 后不复用。空文件引用原生读取的 EOF 标记。
- v3.5.0 历史实测与计划已归档。

## v3.4.0：少做无效推理，少调重复工具

例如每轮读取 A、B、C，只有 C 还在更新。第 3 批会提示模型优先跟进 C，保留必要核验。只有连续 5 批**整批**本地读取的参数和结果都没变，而且没有新进展，才因重复读取暂停。明确要求轮询、刷新或每轮重读时不触发这条规则。

- **给定文本直接交付**：像“请润色以下文字：……”这样的单段任务，连续 3 步只检索、没有正文或进展，就暂停确认。涉及文件、查证或多条要求时不按此规则暂停。要明确禁止工作工具，请把“不要调用任何工具，”放在指令开头；持续模式的 Goal 和待办管理仍可使用。
- **区分深思和空转**：连续两步出现精确重复推理，且只有计划或没有正文、没有工具动作或进展，才因此暂停。长推理本身只用于提醒和按条件调低后续档位。检测不打断正在生成的请求，也不伪造工具结果。
- **需要继续时**：说明还需核对哪一项，或明确提出轮询，再点「继续」。暂停保留原预算消耗和验证欠项，恢复后重新计数。状态中的 `runtime.governance` 提供原因、连续次数和重复位置，`runtime.liveSignal` 仅表示流内观察；检测窗口不写入插件断点。

v3.4.0 历史实施方案与离线对照已归档。

## v3.3.0：自动串起输入输出，核对报告中的事实

不想手写阶段图时，可以直接说：

~~~text
根据 `schema.json` 生成 `types.ts`。
根据 `types.ts` 和 `defaults.json` 生成 `client.ts`，再运行 `npm test`。
~~~

插件从这两句话识别出同一个 `types.ts`，要求先读输入，生成后另一步读回，再执行下游检查。上游重写会重新打开下游。路径请用反引号包裹，每句只说一个转换，多个输入用“和”连接。还可以写“将 `a.json` 转换为 `b.csv`”。有歧义、同文件就地改写或更复杂的业务关系，请保留人工验收，或用下方阶段语法指定独立的输入、输出。

读到 JS/TS 文件中的本地相对引用时，插件也会记录可能的影响链。例如改了 `dep.ts`，可能需要复核引用它的 `lib.ts` 和间接使用它的 `entry.ts`。这只影响核查建议和前审观察能否复用，不会自动执行命令、要求改文件或擅自扩大任务。

**如果报告被拦下**，先按提示更正，不必为了证明一句话而重跑。例如 `pytest` 只返回 `3 passed`，报告写成 30 项，行动卡会指出事件号和 3 项。可以回复“更正：pytest 3 项通过。”或“更正：该结果尚未确认。”如用户本身要求运行检查，撤回报告不能抵消这项义务。

- 事实检查覆盖常见命令的通过声明、明确通过数、限定参数、可识别的跳过项、事件号、原生文件读写和完整读取的 `package.json` 版本。缺少证据和真实失败分开处理；命令未带参数不等于覆盖完整。
- 更正用户要求后，旧待办不再作为指令注入，但未结项仍须核对后更新。越权建议、无证自述和工具输出不能升级为用户契约。工具任务断点保存结构化事实和待核声明；纯文本交付保留正文。
- 新的状态字段：`runtime.inferred`（推断出的硬阶段数）、`affected`（待复查引用方数）、`factCount`、`disputed`、`quarantined`。`review.outcomes` 给出可引用的近期执行记录。
- 规则只覆盖能识别的陈述；不审查持续模式关闭后主对话自由生成的每句话。

### v3.2.0：让下一步取决于仍然有效的证据

“先运行 `npm run build`，再运行 `pytest`。”会按先后顺序验收。提前跑、同一批并行跑、重新构建后没再测，都不满足要求。没有顺序要求时，仍用“和”或“或”。

跨文件任务可以在用户消息里每行写一个阶段，例如：

~~~text
阶段 A：读回 `schema.json`
阶段 B 依赖 A：生成 `generated.ts`
阶段 C：读回 `fixtures.json`
阶段 D 依赖 B,C：运行 `npm run build`
阶段 E 依赖 D：运行 `npm test`
~~~

A 和 C 可以独立完成。B 要有写入，再**另一步读回同一文件**。如果 A 后来变了，B、D、E 的原记录就不能沿用，C 不必重做。阶段名用不含空格的字母、数字、中文、下划线或短横线；最多 128 项。只支持示例中的三种操作和下方列出的直接命令。缺前置、重名或环需要更正原要求。不要把同一文件同时作为上游输入和下游生成目标，请用不同的输出路径。插件不会自行执行消息里的命令，也不会从模型的计划推断授权。

遇到换词空搜、换工具仍然缺权限或只反复说下一步计划，会在第 3、6 个连续自动步骤提示换方法；高置信模式持续 9 步会暂停。原有拒绝等守卫可能更早生效。交替改读同一文件、同一套件反复报错只会触发短期提醒，仍受长期窗口约束。

整改后会新审目标、整改要求和语义判断。只有明确指向文件的整改，才可能沿用同一任务前审已通过页面中、版本与前置证据均未变化的文件观察。单独一条“必须运行 `pytest`。”也可以用当前版本的直接调用记录核销；“运行并解释结果”仍要新审。关闭 `selectiveReview` 可恢复逐项全审。

### v3.1.0：明确告诉模型还差哪一项

例如你说“交付前必须运行 `npm test` 和 `pytest`”。只跑后者时，行动票会写明 pytest 成功的事件号和缺少的 npm test。用 `npm test -- small` 不能代替完整的 `npm test`。如果两项任选其一，用“或”连接；限定参数的命令请用反引号括起。插件识别要求并核对结果，不会自行执行用户原文中的命令。

连续三个自动步骤各有写入又没有核实，下一次写入会被拦下。先单独读回对应文件，或跑获准的相关检查。补充要求立即生效，但不会把停滞清零。多文件复核优先使用同一页的剩余位置，仍要逐文件引证。

*(v3.1.0 历史计划与对照文档已归档。)*

### v3.0.0：读过、测过和验收通过分开记

例如你要求“修复导入器并运行测试”。模型改完只读回文件，插件会拦下完成请求。测试失败后，读 README 或另跑一个更窄的测试都不能清除原失败。测试成功后若行为输入变化，旧结论失效。即使绕过执行阶段直接把 Goal 标为完成，独立复核前还会再检查一次。

工作提示每次给出一张行动票：要求版本、当前缺口和下一步。自动步骤重复换词、换查询却没有新证据时，先换验证方法，再暂停。用户可以随时插话。

**本地试用**：使用与 DSH 0.4 宿主匹配的 CLI 安装本地打包产物（`npm pack` 生成），随后重启桌面端：

```sh
npm pack
dsh plugin --profile desktop add ./dsh-continuous-mode-4.4.0.tgz
```

## 安装

要求 DeepSeek Harness `0.4.0-alpha.1` 或更新版本。旧版 DSH Desktop `0.3.0-rc.4` 请继续使用 `v1.13.2`。插件没有第三方运行时依赖，也没有安装脚本。

`v1.14.0` 已在实际安装的 Windows 版 DSH Desktop `0.4.0-alpha.1` 上验证宿主加载、隔离启动与状态路由；模型选择、Goal、Agent Teams、reviewer 登记及历史归档所用接口也已按该版本重新核对。界面仍使用 DSH 原生模型菜单插槽，不依赖旧版固定菜单位置。

```sh
dsh plugin add github:KaFuuChino2006/dsh-continuous-mode
```

也可以从 [GitHub Releases](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases) 下载带版本号的 `dsh-continuous-mode-<版本>.tgz`，例如 [v1.14.0](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases/download/v1.14.0/dsh-continuous-mode-1.14.0.tgz)。安装后刷新或重新打开 DSH 桌面端，在输入框的模型菜单中使用；插件设置位于 **设置 → 插件 → dsh-continuous-mode**。

## 更新

插件不会自行覆盖本机文件。已经安装的用户更新到最新 `main`：

```sh
dsh plugin --profile desktop update dsh-continuous-mode
```

Web / CLI 用户把 `desktop` 换成实际使用的 profile 名称，例如 `web`。更新完成后完全退出并重新打开 DSH（Web / CLI 重启对应的 `dsh web` 进程）。只安装主插件即可使用跨轮提醒与复核校验；随 Release 附带的 `dsh-task-reliability-<版本>.tgz` 是配套可靠性补丁的独立打包，不参与主插件的自动更新。

如果 GitHub 源的旧版本没有随 `update` 前进，可以先卸载再重新安装：

```sh
dsh plugin --profile desktop remove dsh-continuous-mode
dsh plugin --profile desktop add github:KaFuuChino2006/dsh-continuous-mode
```

也可以在 [Releases](https://github.com/KaFuuChino2006/dsh-continuous-mode/releases) 下载指定版本的 `dsh-continuous-mode-<版本>.tgz` 后，用 `dsh plugin --profile desktop add <本地 tgz 路径或下载地址>` 安装。更新后打开模型菜单并开启持续模式：旧版下方的阶段、耗时、审查与配套诊断面板已移除，开启状态下只显示「暂停」或「继续」按钮。

## 界面与操作

- **普通状态（未持续）**：菜单显示普通的推理强度滑杆，包含最低档 `Off`（中文界面为「关闭思考」）以及右侧独立的圆形 `∞` 按钮。滑杆有离散强度刻度，可以实时左右拖动，松手吸附并应用档位；方向键、Home、End 也可操作。未点 `∞` 之前，不会出现星云玻璃管。
- **点击 `∞` 开启持续**：按钮融进轨道，轨道展开成深紫水晶管，白色 `∞` 拇指滑到最右端。玻璃管使用与宣传片同源的实时 Canvas 场景：两群星尘反向漂移并闪烁，间有柔光云团、十字星芒和一束缓慢扫过的高光。
- **从玻璃管退出**：按住右端 `∞` 拇指向左拖。拖动时旋钮即时跟手；越过持续阈值后，星云与玻璃立即隐去，实时预览普通蓝色强度滑杆，松手才应用预览的普通档位并恢复独立 `∞` 按钮。拖回最右端则恢复水晶管并保持持续；键盘在持续态按左方向键也能退出到最高普通档。
- **实时与回滚**：指针移动只改变预览，松手才提交。指针取消或捕获意外丢失时只回滚，不提交。开启或关闭期间重复点击、旧握手响应、跨会话轮询都会被忽略。
- **原生模型菜单整合**：插件会折叠原生重复的「推理等级」行，关闭菜单后恢复原界面；输入框仍显示当前模型与状态标识。

## 持续模式的工作方式

### 1. 默认仅手动开启，AI 自主启用需要你授权

默认情况下，只有你能在模型菜单点击 `∞` 或在输入框拖动开启。到 **设置 → 插件 → dsh-continuous-mode** 打开 **「允许 AI 自主选择」**（配置项 `autoEnable`，默认关闭，修改即时生效）后，AI 才会在复杂任务中出现 `continuous_mode_enable` 工具，并能用自己撰写的成果目标一次性开启持续模式、创建原生 Goal。

- 简单问答、翻译、润色、小改、一次性查询不会自动开启。
- 你手动 OFF 后，当前会话会记下停用偏好，AI 不能在该会话再次自动开启；手动重新打开会清除这项偏好。
- 阻塞、用户中止、外部暂停、替换或删除 Goal 都按停止处理；一轮工作自然完成不算拒绝，下次遇到新的复杂任务仍可按需开启。

### 2. 目标由 AI 自己设定和维护

- 手动打开后先进入「等待 AI 理解任务并设定目标」，不会把你之后的每一句话直接转换成 Goal。
- AI 判断是实质任务时自行撰写目标并调用 `create_goal`；闲聊、澄清、轻度追问只正常回答，开关保持待机。
- 只有 AI 主动调用 `update_goal` 编辑目标才算真正调整；原生自动轮次不会重建或覆盖目标。
- 提醒：模型若在持续开启前已经调用过原生 `create_goal`，原生层可能提示该 Goal 已存在；插件会接管现有 Goal，不会替代你修改目标。

### 3. 每一步如何决定继续、检查或暂停

续轮仍由原生 Goal 驱动，插件不反复发送“继续”，也不额外调用模型总结历史。它从会话事件增量重建任务状态，再按当前缺口给出下一步。

- **防偏离**：回溯本次建 Goal 前的规划对话，到上一个目标边界或明确的“新任务：”为止。只接收来源为用户的实质文字，自动续轮、注入通知和压缩替代消息不能改要求。普通补充立即进入编号清单。撤销具体旧约束可写“替换 U38.2：现在允许编辑。”（事件 38 的第 2 个分句）或“更正 U38：…”（整条）。未精确指明时保留旧来源；若遇到旧禁令仍生效，请指定编号更正。长摘录优先首尾和约束，复核依据未撤销的原文。
- **权限**：自动轮不能改目标。只读、禁止联网、禁止测试等明确措辞会拦截部分可识别工具；这是保守的关键词规则，不能替代宿主审批、网络隔离和沙箱。Deep PTC 预设使用另一套任务控制，须切换到支持原生 Goal 的预设再开启。
- **推进工作**：优先显示原生待办中的进行项。连续检索后要求验证反例；改动后先读回或跑测试，再按任务类型提示一个容易漏掉的边界。额外建议不产生新任务。
- **完成前检查**：尚有未结待办、已识别的原生写入缺少后续观察，或试图把完成与其他工具同批提交时，插件拒绝该次完成请求。可在下一步单独读回相应文件或执行可识别的测试。工具调用成功不等于命令成功；后台任务、超时和非零退出码不能作为成功检查。文件读回只说明观察过，不能代替功能测试。
- **指定检查**：支持常见 npm/pnpm/yarn/bun test、pytest、node --test、go test、cargo test 等直接调用。请分开执行；管道、复合命令、只列清单、零用例、后台未完成及明确失败的摘要不记为通过。分项判断基于命令和可识别输出，实际覆盖范围仍需独立复核。旧 3.0 快照不会凭一条“测试通过”自动抵扣具名要求。
- **脱离循环**：重复失败的相同调用会被拦截，提示换输入或查前置条件；持续重复短答、拒绝或失败循环达到阈值会暂停。先检查缺失条件，再点「继续」。恢复不会重置已耗预算或清除未验改动。
- **自适应推理**：`adaptiveEffort` 默认开启。优先保留手选档位。只有主动模式、没有固定档位、宿主能说明默认档和可选档时，才对后续请求临时调节。连续低产出且无待验改动、失败检查或事实争议时可降档；同类检查反复失败才尝试升至 high 或 medium。权限不足、空回复和复核本身不会升到 max。关闭该设置会启用旧版全程最高档。

| 设置 | 默认值 | 作用 |
| --- | ---: | --- |
| `governance` | `active` | `off` 关闭本版检测；`shadow` 只显示信号；`assist` 增加建议；`active` 可暂停自动续步和调档。原有预算、失败守卫和明确禁令独立生效 |
| `selectiveReview` | true | 允许精确的执行记录和未变化的前审文件观察抵扣对应条目，不省略独立终审 |
| `improve` | true | 提示一个任务范围内的边界反例；关闭后只提示必要验收，不取消守卫和终审 |
| `maxTokens` | 0 | 仅记账；正数启用累计准入，缺少用量时暂停自动工作 |
| `reserveTokens` | 4096 | 每次自动调用前所需余量，不是请求输出上限 |
| `reviewPercent` | 12 | 为独立复核保留的总额度百分比 |
| `windowSteps` | 15 | 一个无进展窗口的自动步骤数 |
| `windowTokens` | 50000 | 无进展时的非缓存输入与输出 Token 数（硬预算仍含缓存），先到任一窗口限额即换策略，连续三窗无进展暂停 |
| `stallLimit` | 4 | 重复暂停阈值，可设 3–16 |
| `maxAutomaticSteps` | 2048 | 自动工作模型步骤，计入同一轮中的多次工具往返 |
| `maxTotalRounds` | 1024 | 跨整改累计的自动工作轮数 |
| `maxWallMinutes` | 1440 | 一次持续任务的墙钟时间上限（分钟） |
| `maxIterations` | 48 | 最多启动的整改轮数 |
| `maxReviewFailures` | 3 | 每组自动复核的累计失败上限，跨页不重置 |
| `reviewFailureDelivery` | `status` | 复核设施失败时暂停并通知；`agent` 沿用关闭并唤醒主模型的旧行为，会额外消耗额度 |
| `deliveryMode` | `auto` | `status` 不唤醒主模型，`auto` 仅在无硬预算时可由主模型汇总 |
| `reviewTimeoutMinutes` | 20 | 单次复核等待上限（分钟） |

用量按宿主已上报的输入、输出及独立缓存项计入执行和复核两本账；缺报单列。不能中断已发请求，也不包含其他插件、独立团队成员或用户另开会话的开销。

轮数或步骤用尽时不再开新自动工作。最后一步已完成的成果仍可复核，但不能再开整改。人工直接消息不受自动步数拦截。

### 4. 全新独立盲审：真实复验，也提供改进与创新建议

工作 Goal 完成后，插件不再让同一个 AI 自己给自己打满分，也不会再启动旧式的「同会话复查 Goal」。正确流程是：

1. 插件通过 DSH 原生 Agent 工厂创建一个**全新上下文**的 reviewer，继承主会话的模型与预设，并给它一个全新的只读临时目录。发布前就在 reviewer 会话里写入合法的 `subagent/descriptor`（v3、`one-shot`）、`sandbox/mode = read-only` 与 `approval/policy = never`；任何登记或策略写入失败都拒绝该次复核，不降级成可写或等待审批的会话。父会话同时登记 `subagent/catalog`，并把 reviewer 标题固定为「独立质量复核」，所以 DSH 的「子智能体」面板能列出并正常打开它。
2. reviewer 保留读取、检索、看图与受限的 `pwsh` / `bash` 只读检查能力；它不能写入原始工作区、临时目录或构建缓存，也不能申请提权。直接编辑文件、桌面控制、委派、修改 Goal 或团队状态仍被禁用，审批请求会按 `never` 确定性拒绝。真实产物、日志和非修改性检查仍是有效证据；需要写入文件的构建、测试或安装会明确记为只读策略下的验证限制。
3. reviewer 返回结构化 JSON：`verdict`、`summary`、`issues`、`evidence`，以及独立的 `improvements` 和 `innovations`。改进建议描述用户可见的打磨机会；创新提案描述贴合原目标的新能力、交互或做法，并说明观察依据、收益、落地方式与成本/风险。建议即使存在也不会把 `pass` 变成 `revise`，没有好点子时允许留空。
4. 扣除可追溯的执行和前审观察后，复核按当前目标 `G`、整改要求 `R`、尚未见相同调用成功重跑的检查 `F序号` 和用户原文 `U序号` 分页，每页最多 8 个片段。每页返回 `checks`，通过须覆盖本页所有 ID，引用本次成功工具输出的 8–240 个字符（短于 8 则全文；看图用 `@image`）。单个已知改动文件须在首页引用原路径读取；多个文件优先填入最后一页验收材料的剩余空间，每页最多 6 个路径，逐个绑定引文。每 3 页更换复核会话。无工具、未截断的纯文本可直接引用交付正文。同页引文修复只保留符合上述版本和路径条件的文件观察；缺页、伪造引文或其他跨轮借用均不能通过；超过 12 页时增加跨模块集成复核，不截去后续条款。引文能否证明结论仍由复核者判断。
5. `pass` 且期间没有新的用户反馈时，持续模式关闭并恢复原推理档位与团队状态；插件会立即把 reviewer 的最终裁决、关键证据和可选建议交还主 Agent，让它在原对话中写出面向用户的最终报告，而不是让界面停在「等待独立复核」。这些建议只是报告素材，不会开启整改 Goal、继续修改或追加复核轮次。
6. `revise` 会由插件创建一个独立的原生「复核整改」Goal，把阻塞问题和证据交给执行阶段修复；同份报告里的可选建议会明确标注为「不是未通过理由」，由执行 Agent 权衡顺手落实或说明取舍，不得为了清空建议而扩大范围。整改完成后必须由**新的** reviewer 重新盲审。
7. 复核不可用（含创建或隔离失败、超时、无效裁决）重试耗尽时默认暂停，状态接口与日志保留未通过提示。阻塞与预算耗尽默认走状态交付；最终通过依交付配置处理。手动暂停或关闭开关不额外插话。
8. 盲审请求返回无效裁决、提前结束或超时时，重试会复用同一个已登记、已有固定标题的 reviewer 会话，不重复新建子会话；最终通过或失败后释放它，并归档该 reviewer、删除只读临时目录，避免列表与日志无限累积。
9. 盲审期间你发来的新反馈不会丢：它会被保存并强制转入整改，避免 reviewer 基于旧版本误放行。
10. 插件不支持原生盲审所需能力时会拒绝开启；旧版持久化记录也会自动强制升级到盲审模式。重启后如果发现已落盘的整改意图缺少草稿，则安全关闭，而不是重审旧成果。

### 5. 停止、恢复与隐私

- **手动停止优先**：关闭开关、用户暂停/中止、阻塞、模型报错、Token 上限或异常轮次都会停止后续自动轮次。原生暂停可能终止当前正在运行的轮次。
- **推理强度恢复**：干预结束、暂停或关闭时恢复原选择（包括默认档）；用户若中途换模型或改档，优先保留新选择。
- **团队协作归属**：开启持续模式时会把当前根会话的团队协作打开。若原本就是开启状态，关闭后保持开启；只有协作是插件代为打开时才在关闭时恢复为关闭。进行中被手动关掉会被重新开启并记录归属；恢复失败会持久化待恢复记录，稍后重试；重启时尚未加载的会话也会在之后懒加载时补做恢复。
- **一个暂停按钮**：持续模式开启时，模型菜单只保留一个「暂停」按钮；暂停状态跨重启保留。点击「继续」即可恢复同一原生 Goal；若在盲审期间暂停，旧裁决作废，恢复后启动新复核。关闭持续模式后按钮隐藏，不在界面上显示其他诊断信息或额外操作。
- **状态接口保持完整**：界面保持简洁，但 `status` 接口仍返回阶段、整改轮次、独立审查结论、证据、失败次数、`improvements`、`innovations`，复用条目在 `review.coverage` 标出 `origin=executor`（执行事件）或 `prior`（前审，带 reviewer ID）。还提供 `progress`（`automaticSteps` 为原生 Goal 步数，`continuationSteps` 为同轮自主续步，`managedSteps` 为实际受限总数）、`pauseReason`、`review.coverage`（验收 ID、工具、事件序号），并附带只读的任务可靠性联动诊断（按 15 秒缓存）。另可通过 `runtime` 查看阶段总数与已完成数（`stages` / `stagesDone`）、图错误（`stageError`）、停滞类型和连续步数（`signal` / `signalSteps`）、要求版本、当前票、证据失效次数、恢复窗口、主流程及复核用量和剩余额度。
- **恢复和隐私**：`$DSH_HOME/continuous-mode/state.json` 是会话索引。运行和暂停时，`v3/<任务ID>.json` 本地明文检查点会包含用户要求原文、路径、待办、最近执行摘要、必要的整改草稿与验证状态。它不另存完整原始工具日志；正常关闭任务后删除该快照，留下不含任务正文的 `.jsonl` 诊断记录。崩溃或损坏可能留下文件。DSH 自己的会话保留规则另算。恢复时只接续连续事件；历史缺口或检查点损坏会阻止自动运行。
- **证据范围**：跟踪原生文件写入、常见 PowerShell 写入命令（Set-Content、Add-Content、Out-File 等）和简单的 Shell 文件重定向。一般脚本内部的修改无法可靠识别。工作区内不超过 8 MiB 的普通文件在验收边界比较内容，较大文件仅比元数据。任意 Shell 写入、工作区外产物、图片附件中的需求和未识别的测试命令不能得到同等保障。

## 视觉与交互细节

- 普通滑杆使用蓝灰填充和离散小圆点表示推理强度；持续态的星云水晶管与普通滑杆是两套清晰状态，不会在没有点击 `∞` 时显示玻璃管。
- Canvas 星云场景按设备像素比高清重绘，至少以 2× 内部分辨率渲染：六段紫色玻璃体渐变、宽幅内打光、9 团双向漂移柔光云、58 颗反向流动并闪烁的星尘（含远近层次与 5 颗十字星芒）、缓慢横扫的液态高光和连续的顶部镜面细线/底部体积暗部。
- 整幅场景是无缝的单一胶囊，不依赖 CSS 模糊、混合模式或亮度滤镜，不会出现内部暗色竖缝；低动态偏好（`prefers-reduced-motion`）时停在稳定的一帧。
- 切换有按钮消融、轨道展开和拇指轻微弹性吸附；真正拖动时取消弹性过渡，旋钮即时跟手。浅色、深色模式以及 `prefers-reduced-motion` 都有对应样式。

## 文件

- `discipline.js` — 推理流观察、只读批次比对、异常位置与续步建议。
- `index.js` — 服务端：状态账本、原生 Goal 接管、按需自动启用、推理强度提升/恢复、Agent Teams 联动/恢复、失败即关闭的隔离复验盲审门、沙箱策略钉定、证据与可选改进/创新校验、整改重试退避与安全恢复。
- `governor.js`、`usage.js` — 行动票、范围检查、无进展窗口与分账准入。
- `checks.js`、`mutations.js` — 分项验收与可识别的 Shell 写入。
- `artifacts.js`、`ledger.js` — 文件版本、检查点和诊断记录。
- `contract.js` — 用户事件索引、短摘录、原始验收材料分页。
- `work-context.js` — 增量重放会话、聚合步骤和轮次、选择下一步建议。
- `controller.js` — 解析工具结果，跟踪待办、改动后的检查、重复失败和暂停条件。
- `inference.js` — 连接自输入输出推断的阶段，追踪已观察模块的引用风险。
- `facts.js` — 从事件提取有限事实，判断执行和复核声明是否有当前依据。
- `memory.js` — 隔离过期待办、处理声明更正并限制派生信息的权限。
- `stages.js` — 解析明确阶段，按前置事件判定可执行项，撤销失效的下游证据。
- `semantics.js` — 归类每步的执行结果，按连续同因触发换策与暂停。
- `selective.js` — 按来源、文件身份与依赖记录选择需要新审的条目。
- `review-protocol.js` — 独立复核提示、最终裁决解析、逐项引文与改动路径校验。
- `client.js` — 浏览器端：原生模型菜单内的一体化强度滑杆、`∞` 开启按钮、Canvas 星云水晶管、实时拖动预览与菜单重复行折叠。
- `cordis.patch.yml` — DSH bundle 补丁。
- `preview.png` — 普通档、刚开启、持续工作、独立打磨四种状态预览。
- `test/` — 运行时任务摘录、轮次预算、暂停恢复、盲审证据与清理、客户端样式、配套任务可靠性及发布清单的回归测试。
- `contrib/dsh-task-reliability/` — 配套任务可靠性插件 `dsh-task-reliability@0.4.17` 的 MIT 源码与本地补丁：自动任务严格跟随一个存活的原生 Goal；在插话、完成度校验、重启恢复、停滞唤醒前都会复核 Goal，已完成则结案，已暂停、解除武装、被替换或失联则停止任务且不唤醒，热重载也会收束已唤醒过的陈旧活动任务。**当持续模式拥有当前会话时，可靠性插件的自动跟踪会主动让路**：已有自动任务收束为 `paused`（`stopReason=continuous-mode`），不再重复插话，也不再登记第二个自动任务；手动任务和独立使用不受影响。完成度校验区分 `pass` / `blocking` / `advisory`，只有阻塞项通过 `agent.steer(...)` 直接插话，可选打磨建议默认静默结案（可在设置关闭「静默可选建议」恢复严格提示）；自动跟踪按 `goalId` 幂等，并修复插件热重载时 `/task-reliability/api` 重复注册。可用 `npm pack ./contrib/dsh-task-reliability` 打包后在 DSH 中安装。

## 开发检查

主插件无第三方运行时依赖。首次运行配套插件测试前，在仓库根目录安装其声明的 `dsh-shared` 依赖：

```sh
npm --prefix ./contrib/dsh-task-reliability install --ignore-scripts --omit=dev --legacy-peer-deps --no-package-lock
node --check index.js
node --check work-context.js
node --test test/*.test.mjs
node test/guard-repro.mjs
```

## English summary

**English** · v4.4.0 runs a small-model control loop over native DSH events with research/document task support, exact autonomous subagent lifecycle/credit accounting, real DSH 0.4.x `contextPressure` tracking, safe cleanup of deleted/scratch helper files, PowerShell here-string awareness, anti-bypass write locks, `reviewEffort: 'auto'`, unified pause/auto-resume FSM, decoupled thinking discipline, extended lossless output pruning, and time-budget wrap-up guidance. On a 30-minute long-document deep research & revision benchmark (`DeepSeek-V4.1-Flash`, no hard cutoff), `v4.4.0` vs the no-plugin baseline cut total tokens by **51.0%** (`37.01M` → `18.12M`), output tokens by **45.4%**, cache reads by **51.5%**, total thinking by **47.2%**, peak thinking by **38.0%**, assistant messages by **40.8%**, and elapsed time by **9.3%** (`30m21s` → `27m31s`), with only **1.51%** gate overhead and **0** runaway subagents. The working view emphasizes constraints, the current task and one next action. Completion checks use outstanding todos, post-edit observations and automatic-step budgets. Repeated failures can suspend the goal without discarding progress. Explicit effort choices are respected by default. Repeated reasoning without progress and identical local reads can pause the next automatic step.

Ordered checks and declared input/output transformations are enforced across steps. Observed relative module imports trigger review hints, not write authorization. Reporting checks bind recognized claims to current evidence, and stale model notes are isolated after corrections. Rework may reuse unchanged, previously verified file observations, never a prior verdict. A fresh, read-only reviewer checks the remaining paged requests against cited tool output or a self-contained text deliverable. Passing every page is required. Only blocking defects trigger rework.

Use DSH 0.4.0-alpha.1 or newer; keep 1.13.2 on 0.3.0-rc.4. License: **MITNC-1.1** (`LicenseRef-MITNC-1.1`, see [LICENSE](LICENSE) and [NOTICE](NOTICE)). Upstream base: `KaFuuChino2006/dsh-continuous-mode` (MIT).
