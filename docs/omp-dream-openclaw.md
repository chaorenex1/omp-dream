# OMP Dream · OpenClaw Dreaming 移植来源

本仓库的 Dream 模块移植了 OpenClaw 的候选整理、晋升排序和巩固决策，不安装 OpenClaw，也不依赖 Gateway、Plugin SDK、Cron 或 Session Store。宿主入口是 `extensions/dream/index.ts`。完整行为以 [OMP 梦境记忆](./omp-dream-memory.md)和[技能提炼](./omp-dream-evolution.md)设计为准。

## 1. 固定版本与源码索引

使用 OpenClaw `v2026.12.20`。在 GitHub API 查询该标签，注解标签对象 `a747e4348b2adfc79c8c6ea1f7e4fce0328254a7` 指向提交 `23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd`。源码与许可证通过官方 `GET /repos/openclaw/openclaw/contents/{path}?ref=23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd`，以 `Accept: application/vnd.github.raw+json` 获取。完整版权与 MIT 声明见 [第三方声明](../THIRD_PARTY_NOTICES.md)。

| 固定提交中的上游源码 | OMP 移植 |
|---|---|
| [dreaming-sweep-phases.ts:96–101](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-sweep-phases.ts#L96-L101) | 保留阶段之间的成功依赖；省去 REM 摄取、准备和信号。`phases.ts` 直接处理已提交的浅睡候选，按需在深睡内部反思。 |
| [dreaming-phases.ts:1036–1073](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-phases.ts#L1036-L1073)、[dreaming-snippet-dedupe.ts:14–50](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-snippet-dedupe.ts#L14-L50) | 输入先排序、去重及截取，再生成带出处的暂存记录；在同范围保留第一项并聚合来源。不用片段相似度合并不同适用条件、相反结果或同一任务的复述。浅睡先处理最早未消费记录，避免新输入挤掉待办。 |
| [session-ingestion.ts:445–563](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/session-ingestion.ts#L445-L563) | 来源检查、稳定身份去重、每批上限及成功推进。以 OMP 持久主分支的脱敏事件和工具执行 ID 代替路径、行号和历史哈希；不扫描 OpenClaw 会话。 |
| [dreaming-consolidation-candidates.ts:17–24](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-consolidation-candidates.ts#L17-L24) | 宿主先限定交互来源，`promotion.ts` 再核对原始证据。上游 `owner` 或 `agent` 且 `interactive` 是来源准入，不等于该材料已被实测；助手文本只作背景。 |
| [short-term-promotion.ts:25–55,115–150](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/short-term-promotion.ts#L115-L150)、[short-term-promotion-utils.ts:286–287,471–480](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/short-term-promotion-utils.ts#L471-L480) | 保留加权组件、对数频率、观察间隔和 14 天半衰期。用独立原始观察和任务替代召回、天数信号及查询数；修正优先，按主题分散，同分按稳定 ID 排序。没有召回次数门槛、阶段奖励或按年龄丢弃。 |
| [dreaming-consolidation.ts:23–31,157–171,205–313](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-consolidation.ts#L205-L313) | `prompts/memory.ts` 保留每项唯一决策、精确旧引用、宿主写正文和不接受历史指令的约束。`consolidation.ts` 将精确全文 `priorEntries` 改成同项目冻结的 `priorIds`，复核决策覆盖、白名单、结论、条件和替代沿革。重复争用、伪造来源、额外正文均拒绝整份计划。 |
| [dreaming-narrative.ts:25–49](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-narrative.ts#L25-L49) | 不移植第一人称自由叙述或跨主题联想提示词。浅睡、反思与元记忆按 OMP 设计产出可验的结构化、带出处记录；日记报告实际变更。 |

## 2. 它的梦境代理究竟怎么工作

下图描述 OpenClaw 上游，不是 OMP 的实施清单。上游 Dreaming 由程序编排；OMP 跳过其中的 REM 分支，自主联想及其验证流程仅作[设计保留](./omp-dream-verification.md)。

```mermaid
flowchart TD
    A[历史会话与日常记忆] --> B[Light 浅睡]
    B --> C[去重、整理、生成候选]
    C --> D[REM 联想]
    D --> E[提取主题与重复模式]
    E --> F[Deep 深睡]
    F --> G{评分与来源校验}
    G -->|通过| H[无工具 LLM 判断]
    G -->|未通过| I[保留短期记忆]
    H --> J[新增、合并、替代]
    J --> K[程序校验并写入 MEMORY.md]
    K --> L[梦境日记 DREAMS.md]
```

上游将**模型决策与记忆写入分离**。在[固定版巩固提示词](https://github.com/openclaw/openclaw/blob/23b5b23cd946fc0ee2bdef0a5aed6b47a86b4ddd/extensions/memory-core/src/dreaming-consolidation.ts#L23-L31)中，模型只返回：

- `added`：新增记忆。
- `merged`：合并重复记忆。
- `superseded`：替代过时记忆。

模型不直接重写记忆文件，程序根据原始证据生成最终内容。

模型输出不是写入授权。OMP Worker 返回原始结构化答复，主线程用本批冻结的证据和基准再算一遍，只有通过校验的结果进入版本提交。

## 3. OMP 中的接入方式

```mermaid
flowchart TD
    A[OMP 主代理] <--> X[OMP 现有记忆后端]
    A -->|记忆开启| B[增量会话采集]
    B --> C[脱敏经历库]
    C --> D[Dream 调度器]

    D --> E[浅睡]
    E --> I[经历记忆]
    I --> F[深睡：反思、泛化和巩固]
    F --> J[长期知识]
    F --> L[错误与经验]

    I --> M[证据校验与版本管理]
    J --> M
    L --> M

    M --> N[Markdown 记忆库]
    N --> O[Graphology 知识图谱]
    O --> P[相关记忆召回]
    P --> A

    M --> U[项目与全局用户画像]
    U --> P
    C -->|自动学习开启且本轮结束| Q[DSPy 初稿与按需 GEPA 搜索]
    Q -->|每 7 天| R[复核有效约定、独立选版与回归]
    R -->|胜出且允许共享| S[受管理技能]
    S --> A
```

浅睡、深睡和反思由同一批 Bun Worker 编排，不是独立常驻进程。所有 Dream 模型请求统一使用 OMP 的 `@memory` 角色，各阶段只切换提示词和输入。Dream 与原记忆后端同时运行，`memory.backend` 为 `off` 时整体停止。`autolearn.enabled` 只决定 Dream 的技能分支，不影响画像或记忆召回。项目与全局图谱分别保存在当前配置档的 `dreams/projects/<会话目录名>/graph.json` 和 `dreams/global/graph.json`。

推理沿用设计中的无头调用：

```bash
omp -p --model @memory --no-tools --no-session --no-context-files \
  --no-skills --no-rules --output-schema dream-schema.json
```

由扩展负责传入材料、选择提示词、验证输出和保存结果。

## 4. 上游与 OMP 设计的差异

| 机制 | OpenClaw Dreaming | OMP Dream |
|---|---|---|
| 浅睡 | 整理近期材料 | 提取完整任务经历与结果 |
| 深睡 | 评分、合并、晋升 | 增加泛化、纠错、知识边界 |
| REM | 主题反思与强化信号 | 仅保留设计，不移植、不调度 |
| 记忆强化 | 召回次数、查询多样性等 | 区分召回频率与独立验证证据 |
| 遗忘 | 候选时效与过滤 | 失效、争议、替代、复核 |
| 技能进化 | 不属于上述三阶段的核心职责 | [轮末提炼、七日独立选版与回归、选后留出评估](./omp-dream-evolution.md) |
| 知识关联 | 主题与概念标签 | Graphology 显式关系图谱 |
| 效果评估 | 梦境处理报告 | 后续任务实际收益与误导统计 |

**同一次执行的分支副本、摘要和召回不计为新的验证。** 证据引用沿派生关系追到捕获的原始观察；来源缺失、撤回或循环时不晋升。如果新观察只有环境差异，先保留条件或复核旧结论；同条件冲突则暂停召回，不按打分选一方。只有带明确新纠正且同沿革的结论可替代。OMP 保留旧记录和映射，不按上游的 Markdown 删除比例判断安全。具体证据、权限和恢复契约见[主设计](./omp-dream-memory.md)第 02–03、06–08 节。
