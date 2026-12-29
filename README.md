# contract-dispatch

Grok Build 开源插件。先写契约，再出审批卡；用户为每个写作者选定模型和思考等级后，才并行派发隔离写作者。

适合把一件能拆开的实现任务，按文件边界分给多个 `contract-worker`。小改动、强耦合改动不要走这条流程。

## 它做什么

1. 主代理在当前项目写下 `.grok/contracts/<任务短名>.md`
2. 读取本机可用模型和思考等级
3. 展示审批卡。聊天流能画 MCP App 时，卡片出现在对话里；否则给出本机 `cardUrl`
4. 用户在卡片上改每个写作者的模型和思考等级，再点「同意并派发」或「拒绝」
5. 卡片把 `.approval.json` 写到当前项目的 `.grok/contracts/`
6. 批准后按卡片选择并行启动 `contract-worker`
7. `subagentStart` hook 在契约、审批文件缺失，或启动模型与卡片选择不一致时拒绝
8. 主代理集成并验证

审批结果会记住。刷新审批页、重新打开卡片或 MCP 重启后，已批准或已拒绝的状态会恢复，按钮保持锁定。

## 安装

这是 [Grok Build Plugin](https://cursor.com/docs/plugins)，清单在 `.cursor-plugin/plugin.json`。

从 GitHub 安装：

```powershell
git clone https://github.com/ahao0150/contract-dispatch.git "$env:USERPROFILE\.cursor\plugins\local\contract-dispatch"
```

然后：

1. 重载窗口，或运行 `Developer: Reload Window`
2. 打开侧栏 **自定义 → 插件**，确认 `contract-dispatch` 已出现
3. 再分别看 **技能 / 子智能体 / 命令 / 钩子 / MCP**，确认组件已加载

也可以在 **自定义 → 插件** 点 **+ 添加**，若出现从磁盘导入，选择本仓库目录。

安装后新开会话，使用 `/contract`，或直接说「按契约分包」。

## Tips

- 先确认任务能按文件拆开。一个人改同一批文件时，直接改比分包更快。
- 契约和审批文件属于当前项目，路径是 `<项目>/.grok/contracts/`。插件代码在用户插件目录，这两类文件分开存放。
- 聊天流里如果只有工具调用记录、没有带下拉框的审批卡，去看侧边浏览器里的 `cardUrl`。工具调用成功不等于卡片已经画出来。
- 审批卡刷新后会保持上次决定。要重新审批，先改契约内容，再出一张新卡。
- 每个写作者只改契约里划给自己的文件。验证、跑测试、合并结果留给主代理。
- 写作者启动模型必须和卡片选择一致，否则 hook 会拦住。
- 当前 Agents Window 可能不画聊天流卡片。这时用侧边浏览器审批即可。
- 侧边浏览器也打不开时，才回退到对话里的问答确认。
- 模型列表优先读本机 `~/.grok/build-desktop/model-catalog.json`；读不到时用内置回退列表。
- 改完插件代码后重载窗口，并新开一个会话，旧会话里的 MCP 进程不会自动换成新代码。

## 组成

| 路径 | 作用 |
| --- | --- |
| `.cursor-plugin/plugin.json` | Grok Build Plugin 清单 |
| `mcp.json` | 本地 MCP App 服务 |
| `mcp/server.mjs` | 模型目录、审批卡、本机审批页与写批准 |
| `mcp/models.mjs` | 读取本机模型目录并解析 Task slug |
| `mcp/card.html` | 审批卡页面，聊天流和侧边浏览器共用 |
| `skills/contract-dispatch/SKILL.md` | 主代理工作流 |
| `commands/contract.md` | `/contract` |
| `agents/contract-worker.md` | 隔离写作者 |
| `hooks/hooks.json` | 启动写作者前检查契约、审批和模型选择 |
| `scripts/gate-contract-worker.mjs` | hook 脚本 |

## 测试

```powershell
node test\gate-contract-worker.test.mjs
node test\mcp-server.test.mjs
```

## 限制

- 自定义卡片优先走 MCP Apps。宿主不画聊天流卡片时，插件提供本机审批页。
- 写作者靠提示词限制能力，不是操作系统级沙箱。
- 当前会话没有安装本插件时，卡片、技能和 hook 不会自动生效。

## License

[MIT](LICENSE)
