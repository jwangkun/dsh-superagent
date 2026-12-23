# 009 Kylin 无人值守工作流的融合

> 本文面向本 fork 的运维者，说明「鲲鹏 Talk」Kylin 无人值守自动研发流水线（`kylin-autodev-docs`）的机制如何映射到 dsh-superagent 的域模型上，以及怎样配置才能跑出同一条「抓单 → 认领 → 实现 → 部署验证 → 回写 → 复测再交互」的完整闭环。前置阅读：[001 Domain model](001-domain.md)、[002 Authorization](002-authorization.md)、[003 Execution](003-execution.md)、[008 Cookbook](008-cookbook.md)。

## 一、为什么能融合

Kylin 系统的核心是三条机制：**主动抓单**（cron 每小时拉取指派给我的 TAPD 待办，不需要人 @）、**认领即评论**（动工前在工单上留下已认领和计划）、**回写闭环**（完成评论 + 状态回写 + Bug 指回复测）。dsh-superagent 的域模型里，这三件事分别对应：

| Kylin 概念 | dsh-superagent 概念 | 本仓库的实现 |
| --- | --- | --- |
| cron 拉取待办（阶段 2） | Source 的主动读取（proactive Trigger） | Jira Source 的 `watchAssigned`：每轮读取指派给智能体账号且未完成的工单 |
| queue.json 状态机（阶段 0） | Store 的 Ticket / Assignment 持久化与断点恢复 | 天然具备：工单状态由 Engine 管理，重启后从 SQLite 恢复 |
| 认领即评论（阶段 3） | Channel 写入 | Jira Source 的 mirror：工单一开单，自动在 issue 上发「已认领 + 计划」评论 |
| briefing 派工单（阶段 4） | Assignment 的 worker 输入 + 执行环境变量 | `DSH_SUPERAGENT_JIRA_KEY/SUMMARY/URL` 与工单原始文本 |
| 部署验证闭环（阶段 5） | Executor 的报告状态机（progress/blocked/ready/failed）与 `maxRetries` | 部署与验证命令属于项目（见下文「部署驱动闭环」） |
| 推送与合并（阶段 6） | PR + 自动合并闸门 + 冲突 rebase（v0.1.5 的分支健康特性） | worker 开 PR，Source 盯 mergeable 与 CI |
| 回写 TAPD（阶段 7） | `endNotice` + 状态流转 | Jira Source：工单完成后在 issue 上发完成评论，并按 `doneTransition` 流转状态 |
| Bug 指回复测（阶段 7） | 评论区再交互（Subscription 扇出） | 测试人员在 issue 下评论，工单自动恢复 |
| 无待办静默（通知协议） | 无 Trigger → 无 Eval → 无消息 | 天然具备 |

**未被照搬的部分**：Kylin 的「MAX_ITEMS_PER_RUN=1 单轮聚焦」在 superagent 里由工单并发（`executor.maxWorkers`，默认 3）替代；「人工门禁」对应 assessment 的 `ignore` 与 attention；「澄清上限 2 次」对应报告的 `blocked` 与人的答复——这些不是缺失，而是把硬编码规则换成了 Policy 可调。

## 二、Jira Source（新增）

v0.1.5 起本仓库自带 Jira 来源（`dsh-superagent/jira-watch`，默认停用）。它通过 Jira REST v2 读数据，令牌放在环境变量里，永远不进配置文件、也不出现在命令行：

1. 启用插件：在 profile 的 `cordis.patch.yml` 里加 `- id: dsh-superagent-jira`、`name: dsh-superagent/jira-watch`（不加 `disabled`），重启后插件生效。
2. 在 **Superagent → Sources → Jira** 里填：
   - **Jira 站点**：如 `https://acme.atlassian.net`；
   - **智能体的 Jira 账号**：Cloud 填登录邮箱（配合 API token，Basic 认证）；Server/Data Center 留空（配合 PAT，Bearer 认证）。填了账号，智能体自己写的评论不会成为候选；
   - **令牌的环境变量**：默认 `JIRA_TOKEN`，把 API token 或 PAT 放进启动 DSH 的环境；
   - **读取指派给智能体的工单**：打开。打开后每轮读取 `assignee = currentUser() AND statusCategory != Done` 的工单；
   - **额外的 JQL 条件**（高级）：例如 `project = "WEB" AND labels = agent`，留空读全部项目；
   - **完成后的状态流转**（高级）：如 `Done`（按名字或 id 匹配）。留空不改状态。
3. 授权：到 **Eval → On each Source → Jira**，把策略接收表里「指派给智能体」一格设为 `inferred`（默认 `ignore`）；「工单评论」一行默认接收已关注工单上的评论。然后把评估的接单模式设为 `auto`，并加一条规则，例如：

   > 指派给智能体账号的工单按明确请求处理：核对工单描述后接单，范围即工单正文；与名单内用户的评论同权。

   **为什么是 `inferred` 而不是 `explicit`**：域模型规定「没 @ 智能体的消息不能是明确请求」（[001 Domain model](001-domain.md) 的准入规则）。指派工单走的是主动候选通道，由评估在 `auto` 模式下接单——效果与 Kylin 的「指派即授权」一致，但保留了评估这道可调的门。
4. 认领与回写都是自动的：接单后 Source 在 issue 下发认领评论；工单以完成或合并结束后，Source 再发完成评论并把 issue 流转到配置的状态。人对评论的答复会经订阅扇出回到 worker，形成复测闭环。

TAPD 可按同一协议接入（[008 Cookbook](008-cookbook.md) 的 Add a Source）：`tapd` CLI 已经是命令行形态，把 `tapd bug todo` / `tapd story todo` 映射为轮询、认领评论与状态回写映射为 Channel 写入即可。本版本未附带 TAPD Source。

## 三、部署驱动闭环

Kylin 的完成标准是「真实部署成功且线上验证通过」，不是代码提交。在 superagent 里这件事由执行环境承担，不写死在插件里：

- **构建与部署**：worker Session 在工单目录里拿到仓库检出，执行环境的 `prepare` 命令负责建目录。项目自己的部署脚本（如 Kylin 的 `deploy/docker-compose/start.sh`、`scripts/deploy-frontends.sh`）放进仓库，由 worker 按仓库规程调用；
- **验证**：worker 的 `ready` 报告必须以实测为据——HTTP 200、容器 healthy、关键资源可达；301/302/308 不算成功。worker 提示词与仓库规程写明这一点（Kylin 的「诚实上报」原则）；
- **失败重试**：`executor.maxRetries` 让 failed 的 Assignment 自己再试，上限到了才等人工——与 Kylin 的「构建/部署失败重试 1 次，硬失败通知人工」对应；
- **漂移对账**：Kylin 的 `deploy-drift.sh --check/--apply` 是项目脚本。把它配置成一条 cron（或 git hook）继续跑即可，superagent 不重复实现；
- **禁止 force push、禁删他人提交**：worker 的 blockedCommands 与仓库规程执行；自动合并走 v0.1.5 的合并闸门（路径清单 + 文件数上限），且合并后 Source 会观察默认分支的检查，坏了对默认分支的合并会自动请求回退。

## 四、安全与边界

- Jira 令牌只存在于环境变量（`JIRA_TOKEN` 或自定义名）；worker 环境按规则剥离敏感变量，令牌到不了 worker；
- Jira 的 `baseUrl` 只接受 `https://`；REST 路径按白名单校验，拒绝越界字符；
- 404（工单已删）按永久失败处理（消息标记 dropped，不再重试）；其余失败按 Outbox 的退避重试；
- 策略的接收表决定哪些主动读取能成为候选；没有 `auto` 模式与规则，指派工单只会被记录为 `would_accept`，不会真的开工——这是「先配置、后放权」的安全顺序。

## 五、DevFlow 的深度移植（v0.3.0）

DevFlow 的 86 个宿主资产（7 个角色定义、12 个命令、9 条规则、状态机模板）是 Claude Code 宿主的格式，不能直接放进 DSH。本仓库把它们**移植成 dsh-superagent 的内置技能** `dsh-superagent-devflow`（`skills/dsh-superagent-devflow/SKILL.md`），随 bundle 分发，主 Session 与每个 worker Session 都会注册它：

- **状态机映射**：`workflow-state.json` 的两本账由 Store 的 SQLite 持久化与 Ticket 自有状态承载（engine 已实现），技能里写的是人在会话里要遵守的阶段纪律；`queue.json` 的九态对应工单的报告状态机（progress/waiting/ready/blocked/failed/dropped）与 ended 结果。
- **阶段纪律**：8 阶段逐条映射为可执行规则——恢复时先核对现场、部署验证必须到最终 200、跳转不算成功、同一问题两次澄清后置 failed 等。
- **L1～L4 完成标准**：ready 报告的 summary 必须写全证据（构建/测试结果、部署目标、URL 与 HTTP/业务码、遗留风险）——「本地 build ≠ 已发版」写进了技能。
- **角色映射**：devflow-leader → 主 Session（调度不写码）、developer/code-reviewer/test-engineer → worker（自审后报告 ready）、白名单并行 → 工单并发 + depends_on 有序拆单。
- **三道边界契约**：进场转译 = 评估 + 规则；运行裁决 = 策略版本 + 报告状态机；出场收口 = 来源的完成评论与状态回写（Jira 的 `doneTransition`，GitHub 的 PR 合并通知）。

**尚未硬编码的门**：CODE-REVIEW 的第二轮评审 Session（评审人 worker 通过后才允许 ready）仍是提示词与仓库规程层面的约定，不是引擎强制。要硬门，给仓库的 AGENTS.md/规程写明「ready 报告前必须有评审结论」，或等后续版本把评审 pass 做成 executor 配置。

## 六、GitHub 的主动抓单（v0.3.0）

没有 Jira 实例时，同一套「指派即候选」机制在 GitHub 上直接可用：**Sources → GitHub → 读取指派给智能体的工单**（`watchAssigned`）打开后，每轮通过 search API 读取本仓库里指派给智能体账号且未关闭的 Issue，作为主动候选交给评估——策略接收表多出一行「指派给智能体」，把它设为 `inferred`、评估模式设为 `auto`、配一条「指派给我的工单按明确请求处理」的规则即可。共享账号自派且以 @ 开头的工单同样进入候选（自我请求路径不变）。完整闭环：接单答复（accept 的 acknowledgement）作为评论发到 Issue 上，即 GitHub 侧的认领评论；完成评论与合并通知由 `endNotice` 送达工单会话，复测评论经订阅扇出回到 worker。

推荐配置顺序：先开 `watchAssigned` 并把接收表设为 `inferred`、评估保持 `observe` 跑一天看研判质量，再切 `auto` 放权。
