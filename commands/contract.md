---
name: contract
description: Start contract-first parallel work. Write a contract, show an inline approval card with per-worker model and effort, then dispatch contract-worker subagents.
argument-hint: <task>
---

# Contract dispatch

Run the `contract-dispatch` skill for this task.

1. Read the workspace and write `.grok/contracts/<slug>.md` in the current project.
2. Call `list_contract_models`, then `show_contract_card`. A successful tool call is not enough: confirm the chat actually shows the approval card.
3. If the inline card is missing, open the returned `cardUrl` in the side browser and call `wait_for_contract_decision` until the user clicks. Use AskQuestion only if the side browser cannot open.
4. Only after approval, launch `contract-worker` subagents in parallel with the card's selected models.
5. Integrate, verify, and report.

If the user rejects, do not launch workers.
