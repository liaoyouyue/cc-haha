# 多智能体画布可视化增强提案（2026-11-19 调研结论）

## 现状
画布已有：成员卡（头像/状态色/进度条/正在做/最新输出一行/最近任务徽章）、按依赖深度分列的任务卡+泳道、图例、选中连线、编队区（lead 居中）。修复压字后布局：LANE_TOP=434。

## 数据管道已支持、画布没画的信息（零新增后端）
1. **消息时间戳**：TeamWorkbenchMessage.timestamp 全量存在 → 活动时间线/耗时全可算
2. **TeamTaskAnchor**：任务开始/结束锚点（messageId+timestamp）→ 任务耗时
3. **lastError**：成员失败原因 → 卡片错误提示
4. **sessionId/model/provider/effortLevel**：成员卡可显示"用的什么模型"
5. **消息 protocolType**：结构化协议消息可识别
6. **transcript parentToolUseId/toolUseResult**：工具调用在 transcript 层可得（需解析）

## 完全没有、要补采集的
- token 用量/上下文余量（claude-team-dashboard 的招牌功能）
- 结构化工具调用事件流（claude-ville 的"正在用什么工具"）
- 等待用户输入的聚合信号（AskUserQuestion 事件散在 transcript）

## 竞品精华对照（详见 memory/vis-research-competitors.md）
- claude-team-dashboard（82★）：token 轮换监控、依赖阻塞识别、实时消息流
- claude-ville（364★）：像素卡显示当前工具
- AI-company：swimlane 工作流、token 按成员归因、pending user 卡
- vibe-kanban（3.4k★）：卡片内嵌 live 终端、分支/进度上卡
- agency：消息噪声聚合管道
- LangGraph Studio：运行历史回放（时间旅行）

## 提案（按性价比排序）

### P1 纯前端即可做（数据已有）
- **A1 成员卡模型徽章**：model+effort 缩写徽章（如 "sonnet·h"），悬停 tooltip 显示全名+provider。改动小：MemberNode 加一行。
- **A2 任务耗时显示**：用 taskAnchors 时间戳在任务卡显示已进行/总耗时（如 "12m"）。找 in_progress 任务的 anchor 起点到现在。
- **A3 最新错误横幅**：lastError 存在时卡片顶部红条+错误摘要，重试中显示旋转图标。
- **A4 活动时间线（悬停）**：悬停成员卡显示最近 N 条带时间戳消息（数据已在 messages）。比最新输出一行强。
- **A5 任务吞吐小图标**：completed/total 之外，最近 10 分钟完成数（时间戳可算）。

### P2 需要解析 transcript/中等工程量
- **B1 工具活动指示**：解析成员 transcript 最新 tool_use，卡片显示"正在用 Bash/Read/Edit"（claude-ville 模式）。走 transcript API 已有字段。
- **B2 消息流面板（右侧抽屉）**：选中成员后右侧滑出时间线面板：消息列表（时间+方向+摘要+协议类型颜色），复用 A4 数据。claude-team-dashboard 核心功能。
- **B3 任务耗时条**：泳道任务卡加耗时进度指示（anchor 起点到现在 vs 同组平均）。

### P3 需要补数据采集（sidecar/electron 层）
- **C1 token 用量/上下文余量环**：每成员 context 剩余百分比环（claude-team-dashboard/AI-company 都有）。需要 sidecar 暴露 usage 事件——我们 electron 里目前只在 cloudflareTunnel 相关有 usage 关键词，需新增采集。
- **C2 等待用户输入聚合区**：画布顶部"需要你拍板"横条，聚合所有成员的 AskUserQuestion。需要识别该事件类型。
- **C3 团队健康度仪表**：整体进度+阻塞数+吞吐速率的汇总条。数据可从 P1 推，但做成仪表要设计。

### P4 大件（远期）
- **D1 运行历史回放**：时间轴拖动看任意时刻画布状态（LangGraph 时间旅行）。快照机制已有，缺 UI 和帧索引。
- **D2 消息噪声聚合**：agency 的"noise into action"管道，自动把消息流去重聚合成任务。

## 建议路线
第一批做 A1+A2+A3（都是卡片级小改动，一次 repack 验证）；第二批 B1+B2（transcript 解析）；C1 视 sidecar 采集成本单独评估。
