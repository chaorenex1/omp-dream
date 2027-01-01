# OMP Dream Memory

OMP Dream Memory 是一个用 Bun 和 TypeScript 编写的 [Oh My Pi](https://github.com/can1357/oh-my-pi) 扩展。它从已结束的开发任务中提取有证据的项目约定、排错经验和协作偏好，在新会话开始处理相关任务时按需召回。

例如，修复订单导入时，你确认了“仓库编号必须保留前导零，缺失时抛出 `WMS-042`”。下次在同一项目修复退货导入时，Dream 可以把这条约定连同适用条件和证据引用提供给 OMP，无需重放上次对话。

## 快速开始

先在 OMP 中完成模型登录，确保当前配置档的 `@memory` 角色可用。以下安装和更新命令在终端中执行。

### 从 GitHub 安装

首次安装只需一条命令，无需克隆仓库或创建本地链接：

```sh
omp plugin install github:chaorenex1/omp-dream
```

**从本地链接切换到 GitHub**：如果之前用 `omp plugin link` 或本地目录安装过 Dream，先关闭使用 Dream 的会话，执行 `omp plugin uninstall omp-dream` 移除旧链接，再运行上面的安装命令。

### 更新插件

从 GitHub 安装后，关闭使用 Dream 的会话，执行以下命令获取仓库默认分支的最新提交。即使插件版本号没变，也可以更新代码。

```sh
omp plugin upgrade omp-dream
```

`omp update` 更新的是 OMP 本体，`/dream reinstall` 重装的是技能学习所需的 Python 依赖，两者都不会更新 Dream 插件。

### 验证安装或更新

在目标项目目录重新启动 `omp`，无需指定 `-e`。在持久主会话中输入 `/dream status`，看到“Dream 已启用”和项目标识，即表示扩展已绑定当前项目。不要用 `--no-session` 启动需要记忆的主会话。

完成一次有明确结果的开发任务后，可以依次执行：

```text
/dream nap
/dream deep
/dream report
```

小憩提取候选，深睡复核并发布，日记显示实际提交的阶段和变更。没有新材料时，命令不会重复请求模型。

## 配置与权限

Dream 沿用 OMP 当前配置档的设置，不替换记忆后端，也不要求迁移已有记忆。

| OMP 设置 | 作用 |
| --- | --- |
| `memory.backend` | 为 `off` 时停用 Dream；已有的非 `off` 后端可继续使用。 |
| `autolearn.enabled` | 记忆开启时，额外控制轮末技能提炼和七日技能评估。关闭它不影响普通记忆。 |
| `modelRoles.memory` | 由 OMP 解析 `@memory` 的实际模型。Dream 不改变主会话模型。 |

**只有技能学习需要 Python。** 启用自动学习前，请确保系统 `PATH` 中有基础 Python 和 [uv](https://docs.astral.sh/uv/)。两个开关都开启后，扩展首次加载时会在当前配置档内创建独立虚拟环境，安装 DSPy 和 GEPA。它不会自动下载 Python。安装失败不影响普通记忆；修复依赖后可执行 `/dream reinstall`。

Dream 遵循宿主的目录读写、子进程执行、技能管理和联网权限。若 `/dream status` 显示停用或受限，请先查看具体原因。离线时不发起梦境模型请求。

## 工作方式

- **轮末采集**：记录获准的任务证据，区分用户说明、工具结果和助手陈述。重复转述不算新的独立证据。明确偏好优先处理，行为推断出的偏好须经用户确认才生效。
- **工具结果**：保留已匹配调用的执行状态和脱敏输出片段，包括 Git 等命令的实际结果。与 OMP 原生记忆一样，跳过空输出和超过 32,000 字符的单条结果。收件箱中每条工具摘录保留最多 1,200 字符的内容；超过摘录或模型输入预算时保留前 60% 和后 40%，中间标记 `...[truncated]...`。配置文件仍只提取允许的字段，不收录技能正文。
- **浅睡与深睡**：空闲满 30 分钟后提取候选。切换会话、重新启动同一项目或跨日后的空闲时段可触发深睡。深睡先补齐遗漏的浅睡材料，再对候选进行反思、合并和证据校验。
- **按任务召回**：根据当前目标匹配标题和标签，再沿 Graphology 图谱中已验证的关系扩展一至两跳。候选和争议记录不作为生效事实召回。
- **技能学习**：每轮结束后按需生成隔离候选，每 7 天独立评估和回归。选版自动完成，只发布或更新 Dream 自己登记的技能，不接管用户手写或第三方技能。
- **记忆周评**：统计召回效果和误导案例。调整召回策略需要用户确认；试用 168 小时后，未确认保留则恢复原策略。该流程与技能选版相互独立。

OMP 退出后没有常驻调度进程。需要立即整理项目记忆时可手动执行 `/dream`，不会提前启动七日技能评估。

## 命令参考

| 命令 | 用途 |
| --- | --- |
| `/dream status` | 查看开关、项目范围、处理进度、环境状态和最近错误。 |
| `/dream nap` | 仅提取新增经历，写入短期候选。 |
| `/dream`、`/dream deep` | 补齐浅睡，反思并巩固项目记忆。 |
| `/dream report` | 查看最近一批的日记、模型、用量和变更依据。 |
| `/dream report weekly` | 查看最近一期记忆周评和召回策略建议。 |
| `/dream report weekly trial <id>` | 确认试用周评中的策略建议。 |
| `/dream report weekly keep <id>` | 在试用到期前确认保留策略。 |
| `/dream profile` | 分范围查看偏好、证据和生效状态。 |
| `/dream profile confirm <scope>:<id>` | 确认一条候选偏好。 |
| `/dream profile edit <scope>:<id> <新值>` | 确认后替换偏好。 |
| `/dream profile forget <scope>:<id>` | 撤回偏好，防止历史重放使其恢复。 |
| `/dream graph`、`/dream graph global` | 打开项目或全局的离线只读图谱。 |
| `/dream insights` | 查看技能候选和最近一次七日评估结果。 |
| `/dream reinstall` | 在新环境安装或升级技能依赖，成功后切换。 |
| `/dream undo` | 确认后恢复上一批项目记忆变更前的版本和处理进度。 |

画像命令中的 `<scope>` 为 `project` 或 `global`，请使用 `/dream profile` 显示的完整标识。策略命令使用周评中的建议 ID。

## 数据、隐私与恢复

数据保存在当前 OMP 配置档的 Agent 目录中，不写入业务项目。项目目录沿用 OMP 会话目录名，例如 `~/projects/minir-memory` 对应 `dreams/projects/-projects-minir-memory/`。升级前请先关闭同一项目的旧版会话。下次启用 Dream 时会自动迁移原哈希目录，保留版本、收件箱和技能进度。不同真实路径编码重名时追加 `-2` 等后缀，不合并记忆。

| 相对路径 | 内容 |
| --- | --- |
| `dreams/projects/<OMP 会话目录名>/` | 项目收件箱、版本、日记、图谱和技能评估状态。 |
| `dreams/global/` | 单独存放允许跨项目共享的记忆和画像。 |
| `dreams/runtime/python/` | 技能计算使用的独立 Python 环境。 |
| `managed-skills/` | OMP 发现已发布技能的目录。 |

记忆库的 `CURRENT` 指向 `versions/<版本>/`。其中 `CANDIDATES.md` 保存短期候选，`MEMORY.md` 和 `LESSONS.md` 保存事实与经验，`REFLECTION.md`、`META.md` 和 `PROFILE.md` 分别保存反思、适用边界和画像。`/dream undo` 不撤销全局修改、恢复已忘记的偏好或回滚已发布技能。

**本地存储不代表本地推理。** 梦境请求统一通过 `--model @memory` 发给 OMP 解析出的模型提供商，可能消耗模型额度。输入包括经过筛选和脱敏的任务片段、结果摘要、相关记忆或技能材料。模型只返回结构化建议，由程序校验证据和发布条件。后台推理禁用常规工具，不限制用户主会话正常使用工具。

每批浅睡最多处理 20 轮。画像、浅睡、深睡阶段分别最多启动 1、1、2 次模型推理，单次超时为 120 秒。技能搜索和评估另计；这些上限不是提供商的计费上限。推理失败时，未提交的阶段保留待办。

## 开发与测试

项目使用 [Bun](https://bun.sh/) 1.4.4，开发依赖锁定 OMP 19.8.14。若要调试本地源码，在仓库根目录安装依赖，并用项目自带的 OMP 加载扩展：

```sh
bun install --frozen-lockfile
bun run omp -e ./extensions/dream/index.ts
```

要在其他项目中调试，从目标项目目录启动已安装的 OMP，并将下面的路径替换为本仓库的绝对路径：

```sh
omp -e "/path/to/omp-dream/extensions/dream/index.ts"
```

在仓库根目录运行类型检查和单元测试：

```sh
bun run check
```

以下验收脚本使用隔离配置档、合成会话和测试模型响应，不代表真实模型质量评估：

```sh
bun tests/acceptance/host.ts
bun tests/acceptance/host-events.ts
bun tests/acceptance/host-faults.ts
bun tests/acceptance/runtime.ts
```

如需覆盖七日技能评估路径，给 `runtime.ts` 追加 `--python-env <路径>`，指向已安装 DSPy 和 GEPA 的虚拟环境目录。

## 设计与许可

- [记忆系统设计](docs/omp-dream-memory.md)：调度、证据、图谱、画像和回滚。
- [技能演化设计](docs/omp-dream-evolution.md)：轮末提炼、独立评估和发布规则。
- [OpenClaw 移植说明](docs/omp-dream-openclaw.md)：固定版本、源码映射及与上游的差异。

部分算法和提示词改编自 OpenClaw `v2026.12.20`。上游 MIT 许可及版权声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。运行本扩展无需安装 OpenClaw。
