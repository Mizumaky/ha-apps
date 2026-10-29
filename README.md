# Mizumaky's Home Assistant apps

A Home Assistant app (add-on) repository.

## Apps

| Folder | What it does |
|---|---|
| [`reddit_mcp`](reddit_mcp/) | Read-only Reddit archive (Arctic Shift) served as an MCP endpoint for Claude. |

## Install

In Home Assistant: **Settings → Apps → App store → ⋮ → Repositories**, add
`https://github.com/Mizumaky/ha-apps`, then install the app from the store.

## Releasing a change

Bump `version` in the app's `config.yaml`. Home Assistant only offers an update when the version changes.
