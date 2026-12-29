# Contract template

Write `.grok/contracts/<slug>.md` in the user's language. Keep identifiers, paths, and commands unchanged.

```markdown
# <任务短名>

## 目标
## 非目标
## 交付物
## 技术栈与约束
## 分工与文件归属
- worker-a: 只允许创建/修改 `a.js`；禁止改其他文件
- worker-b: 只允许创建/修改 `b.js`；禁止改其他文件
## 共享接口
## 集成顺序
## 验收
## 写作者报告格式
```

List models, then show the card:

```text
list_contract_models

show_contract_card
contractPath: .grok/contracts/<slug>.md
contractPreview: <300-1000 chars covering goal, split, interfaces, acceptance>
workers:
  - name: worker-a
    description: 实现 a.js
    files: a.js
    recommended: { model: grok-4.7, effort: high }
routes: <from list_contract_models>
```

The card writes `.grok/contracts/<slug>.approval.json` after the user clicks. If the inline card does not appear, open `cardUrl` in the side browser and call `wait_for_contract_decision` with `token`. The lead must not write that file when the card is available. Launch each worker with `selections[].slug`.

Worker prompt shape:

```text
先完整阅读契约文件 `.grok/contracts/<slug>.md`。
你是写作者 `worker-a`，只负责创建/修改 `a.js`；不得修改其他文件。
完成后用简洁中文报告：改动的文件、实现的接口、假设和需要主智能体验证的事项。
```
