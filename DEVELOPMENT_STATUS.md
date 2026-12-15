# AGY Native Development Status

## 交付版本

- 架构：Pi 插件 UI 与 Visor / Native 架构 v3
- 跨包协议：AGY Native ↔ Visor UI API v1
- Native 生产者 Stage：N0–N4 已完成（Native 独立自动化验收）
- 生产者实现范围：`local-packages/pi-agy-native/`。V5 收口只同步本状态文档，不改 Native 生产代码、测试、API v1 或共享夹具。

## API v1 生产者

- Discover channel：`pi-agy-native:ui-discover:v1`
- Ready channel：`pi-agy-native:ui-ready:v1`
- 兼容渠道：`pi-visor:external-tool`（无有效 API v1 claim 时发送）
- 公开服务方法：同步 `connect()`、`claim()`、`close()`、`decodeHistory()`
- 事件：同步 `onRequest(event)` 与 `onClose(reason)`；发现处理同步调用 `accept(api)`
- Scope/generation：会话/分支/重建切换刷新 scope；provider reload 重启 generation
- 快照：同 generation 内 sequence 单调递增；同 requestId 内 revision 从 1 单调递增；工具 order 按首次出现稳定分配；发布对象与嵌套 JSON args 在运行时冻结
- 历史：`pi-agy-native-tools` 新条目写入 `ui: { apiVersion: 1, request }`，保留旧 `modelId`、`mode`、`toolCalls`、`durationMs`
- Token usage：仅沿原 Pi assistant message `usage` 上报，API v1 不携带重复 token 增量

## 共享 Fixtures

以下文件在 `tests/fixtures/ui-api-v1/`，均为纯合成 JSON：

- `success.json`
- `parallel-error.json`
- `waiting-cancel.json`
- `late-update.json`
- `legacy-history.json`
- `truncated-output.json`

生成器：`tools/generate-fixtures.ts`，从生产者状态机驱动生成期望快照与历史转换结果。夹具自检确认字段与预期值一致，不含真实会话文本、sessionId、绝对用户目录或凭据。

## 改动文件

- `index.ts`
- `src/types.ts`
- `src/tool-bridge.ts`
- `src/ui-bridge.ts`（新增）
- `src/render.ts`
- `tests/extension.test.mjs`
- `tests/ui-bridge.test.mjs`（新增）
- `tests/render-history-fallback.test.mjs`（V5 定点回归新增）
- `tools/generate-fixtures.ts`（新增）
- `tests/fixtures/ui-api-v1/success.json`（新增）
- `tests/fixtures/ui-api-v1/parallel-error.json`（新增）
- `tests/fixtures/ui-api-v1/waiting-cancel.json`（新增）
- `tests/fixtures/ui-api-v1/late-update.json`（新增）
- `tests/fixtures/ui-api-v1/legacy-history.json`（新增）
- `tests/fixtures/ui-api-v1/truncated-output.json`（新增）
- `DEVELOPMENT_STATUS.md`（新增）

## 自动化测试结果

执行目录：`pi-agy-native/`

| 命令 | 结果 |
|---|---|
| `npm run check` | 通过，`tsc --noEmit` 零错误（包含 `erasableSyntaxOnly: true`） |
| `npm test` | V5 修复后通过，82/82；失败 0、跳过 0（原 N4 签收为 60/60） |
| `node --test tests/render-history-fallback.test.mjs` | 通过，22/22；失败 0、跳过 0 |
| `node --experimental-strip-types tools/generate-fixtures.ts` | 通过，生成 6 份共享夹具 |

覆盖包括：

- 原有 ACP wire、Extension 生命周期、会话隔离、恢复、权限、问卷与图片测试
- API v1 夹具回放、自检、历史解码五种分支与截断三态
- 同步 discover、connect 快照水位、claim 幂等、close 幂等
- A/B 两连接竞争：B 未取得 claim 后 close/回调异常不释放 A 的所有权；有效持有者释放才恢复 Native 状态
- scope 切换与旧 scope 延迟 close 隔离
- Working 与 legacy 事件 claim 门控
- Thinking 在工具开始前截断并重新开启
- 发布快照与嵌套 args 的运行时不可变性
- 正常结束、取消与 `session_shutdown` 共用 finalization guard；工具记录只追加一次且带 `ui.apiVersion = 1`
- Waiting 文案、取消 warning 色与 output truncation 说明

## 联调与宿主验收（分开记录）

- **Native 独立自动化**：上述未改动的基线 `npm run check` 和 **82/82**（含历史回退 **22/22**）通过。V5 契约＋真实双入口 **65/65** 是集中联调结果，不计入 Native 独立测试；联合流程使用合成 ACP，不冒充真实终端。六份共享 Fixtures 未变。
- **真实 Pi 1.5.2／AGY**：用户确认无工具状态与尾注、H01-B 动态场景、H02 修复后真实 `/reload` 三次、完全退出后重新打开同一会话及后续 Run 3。重载与退出恢复分别记录。集成范围的通过项及例外见 [Visor V5 收口记录](../pi-visor/V5_HOST_ACCEPTANCE.md)；问卷与取消不是 AGY 工具权限或 Auto Mode 权限通过证据。完整 V5 未作无例外签收。
- **锁定候选**：`agent/extension-backups/20261118-234813-paired-visor-native-working-alignment-confirmed/`。成对本体通过校验，现行代码、依赖、原软链及 settings 与候选一致；仅验收文档更新。未来恢复须单独授权、停实例并校验 staging，默认不恢复 settings。

## 模型目录 M0–M4

- **M0–M2**：验证 `agy models` 与 ACP 模型目录的对应关系；显式 `/agy on` 刷新目录，合并并发查询，失败保留上次成功结果。重复开启不主动替换 ACP 会话；宿主启动不等待目录刷新才发布 Visor ready。
- **M3**：菜单与 Tab 补全按 ACP 模型族去重，使用 AGY 公布的族名称。菜单只切模型，不指定思考等级；用户可在 Pi 中独立调整。保留 `/agy model <id> [effort]`。目录刷新不自动切换当前模型。
- **M4 Native 回归**：`npm run check` 零错误，`npm test` **93/93**（失败 0、跳过 0）。合成测试覆盖重复 `/agy on` 不替换 ACP、目录移除、同名模型按 ID 选择、菜单选模型不写档位、独立档位调整及 ACP 拒绝档位。六份共享 Fixtures 与 V5 备份逐文件一致。
- **M4 真实宿主（用户签收）**：用户确认目录刷新和菜单显示符合预期；重复 `/agy on` 后当前模型不变，原对话可继续；切换模型后可用 `Shift+Tab` 独立调整思考等级，测试请求正常完成。此处仅记录验收结果，不保存会话文本或标识。
- **结论**：模型目录 M0–M4 已完成。本次签收仅覆盖 Native 模型目录，不扩大 Visor V5 的签收范围。

## 审核意见修复

1. Permission/elicitation finally：先检查取消状态；取消时维持 `cancelling`；仍有重叠交互时恢复对应 `waiting_permission` / `waiting_answer`；否则恢复 `executing`。
2. 最终 append 前扫描当前 branch 的 custom entry，按 `customType` 与 `ui.request.requestId` 去重。
3. 非用户取消 shutdown 以 `interrupted` 结算请求与未完结工具；用户取消仍为 `cancelled`。Shutdown 只调用 `uiBridge.dispose()`，不额外刷新 scope。Provider reload 后以新 generation 重启服务。
4. 基础 renderer 展示 output truncation 说明、规范等待文案；`cancelled` 请求状态点使用 warning 颜色。

## V5 已解除的阻塞：malformed v1 历史的基础 renderer 回退

- 本次只修改 `src/render.ts`、新增 `tests/render-history-fallback.test.mjs`，并更新本文件；没有修改协议或其他生产功能。
- 原因：renderer 仅检查 ui.apiVersion 就直接使用 request，损坏 request.tools 导致渲染异常。
- 修复：采用 v1 前复用 `normalizeRequestSnapshot()`；malformed v1 / 未知版本回退到可渲染的 legacy toolCalls。回退后所有请求状态、phase、截断标记均不再来自损坏 request；无可用内容安全返回 undefined。
- 合法 v1 仍优先，合法空 tools 不复活旧工具；保留取消 warning 色、等待文案、outputTruncated 说明。
- 22 个新增回归覆盖折叠和展开：空 request、非数组 tools、null/缺字段成员、无可用 legacy、未知版本、损坏 phase 元数据隔离、合法 v1 优先与空 tools、等待文案及取消颜色。断言 legacy 名称实际显示，展开时断言 legacy 输出实际显示。
- 测试数据完全合成，六份共享 Fixtures 不改动；修复前后 SHA-256 一致。
- 修复前包内快照：`.repair-backups/20261117-115805-v5-render/`，含源码、测试、配置、此前状态文档及 BACKUP_MANIFEST.txt（含 Fixture 校验和、软链目标）。回退本次代码：从该快照恢复 `src/render.ts`；测试和文档为本次独立新增/更新。
- 本次执行 `npm run check && npm test` 通过，82/82；未运行 Visor 联合测试。用户提供的 V5 复现结果作为问题输入，不作为修复后跨包通过结论；当时等待审核官复跑联合测试；该阻塞后续已独立复核解除，当前联调结果见上节。

## 已知限制 / 需要 Visor 配合

- Visor 已验证上述六份共享 Fixtures、消费者 merge、历史抑制与回退；接口仍以公开 API v1 为边界。
- 当前工作没有修改共享 settings，也没有改动 `pi-visor/`。
- Native 自动化测试不证明真实 TUI 宿主挂载与交互验收通过。

## 备份与回滚

- Stage N0 备份：`~/.pi/agent/extension-backups/20261116-223811-pi-agy-native/`
- 包含：`index.ts`、`src/`、`tests/`、`package.json`、`tsconfig.json` 和 `BACKUP_MANIFEST.txt`
- 原 `node_modules` 软链目标：`../pi-direct-image/node_modules`；实施中未改变软链，未安装依赖。
- 回滚命令（在备份路径执行）：

  ```sh
  cp -R index.ts src tests package.json tsconfig.json <target-dir>/
  ```

- 备份未删除；是否清理由用户决定。
