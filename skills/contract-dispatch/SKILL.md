---
name: contract-dispatch
description: Runs contract-first parallel implementation in Grok Build. Use when the user asks for 契约, 分包, 并行写作者, contract mode, or /contract, or when a task should be split across isolated workers after explicit approval.
when-to-use: 契约模式, 先写契约, 分包, 并行子智能体, contract dispatch, /contract
argument-hint: <task>
---

# Contract dispatch

Lead workflow for this Grok Build session. Write a contract, show an inline approval card in the chat stream, then dispatch `contract-worker` subagents. Do not launch workers before the card is approved.

## When to use

- The user asks for 契约 / 分包 / 并行写作者 / contract mode / `/contract`
- The work splits cleanly across independent files
- Skip this skill for small or tightly coupled edits; do those directly

## Workflow

1. Read the workspace first. Ask the user only for decisions that files cannot answer.
2. Write a self-contained contract to the current project at `.grok/contracts/<slug>.md`. Create the directory if needed. `<slug>` is lowercase letters, digits, and hyphens. Keep the contract and the later `.approval.json` in this project directory.
3. The contract must include: goal, non-goals, deliverables, stack and constraints, file ownership (one writer per file), shared interfaces, integration order, acceptance checks, and the worker report format. No secrets.
4. Call `list_contract_models` and use only those routes. Recommend a model and effort for each worker.
5. Call MCP tool `show_contract_card` with `contractPath`, `contractPreview`, `workers` (`name`, `description`, `files`, `recommended.model`, `recommended.effort`), and `routes` from `list_contract_models`. If the tool schema includes `workspaceRoot`, pass the absolute current project path. A successful tool call is not proof that a card appeared. The tool returns `cardUrl` and `token`.
6. Look at the conversation. A real inline card has model and thinking-level dropdowns plus 同意并派发 / 拒绝. If that card is visible, stop and wait for the click.
7. If the chat only shows the tool row, JSON arguments, or a sentence saying the card appeared, open `cardUrl` in the side browser: `browser_tabs` with `action: "new"`, the returned `cardUrl`, and `position: "side"`. Tell the user the approval card is in the side browser. Then call `wait_for_contract_decision` with the returned `token`. If `pending` is true, call it again. Do not write `.approval.json` yourself. The page writes it after the user clicks. Refreshing the card restores the saved decision and keeps the buttons locked.
8. If the side browser cannot open, fall back to AskQuestion: ask whether to approve, and ask each worker's model and effort. After the user approves in AskQuestion, write `.grok/contracts/<slug>.approval.json` with `approved: true` and `selections`. If the user rejects, stop.
9. Continue only after approval is recorded. Read `.grok/contracts/<slug>.approval.json` and use `selections`. If the user rejected, stop.
10. Launch one `contract-worker` Task per worker, in parallel, `run_in_background: true`. Set Task `model` to that worker's `selections[].slug` when slug is non-empty; omit `model` when the selection is `inherit`. Each prompt must include the contract path `.grok/contracts/<slug>.md`, the worker name as ``写作者 `<name>` ``, owned files, forbidden files, and the report format. Do not paste the parent conversation.
11. After workers finish, integrate and run the contract's acceptance checks. If the contract must change, update the contract and show a new card.
12. Report in the user's language: contract path, workers launched, each worker's actual model and effort, verification commands and results, and anything unverified.

## Hard rules

- Never launch `contract-worker` before the card approval. The `subagentStart` hook will deny the worker if the contract or approval file is missing, or if the launched model does not match the card selection.
- Never write `.approval.json` from the lead agent while a rendered card or side-browser card is waiting for a click.
- Never invent model ids. Use `list_contract_models` and the card or AskQuestion selections.
- If `show_contract_card` is unavailable, fall back to AskQuestion, then write the approval file only after the user approves.
- If the host does not render the inline card, open `cardUrl` in the side browser and wait with `wait_for_contract_decision`.
- Never tell the user the card is ready unless the conversation or the side browser actually contains the interactive card.
- The lead is the only integrator. Do not edit a worker-owned file while that worker is running.
- Workers cannot run tests or shell. Verification stays with the lead.

## Contract template

See [reference.md](reference.md).
