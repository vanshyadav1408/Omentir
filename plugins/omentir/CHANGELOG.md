# Changelog

All notable changes to this plugin will be documented here.

## Unreleased

- Agents can create and delete workspaces, manage teammates and restrictions, edit queued messages, import a LinkedIn people search, and turn all outreach off. The MCP server lists the new tools by itself.
- Agents can disconnect a LinkedIn account or delete stored LinkedIn data, after an explicit yes.
- They still cannot change billing, connect LinkedIn, or mint API keys.

## 1.2.0 - Claude directory

- Added a Claude plugin manifest (`.claude-plugin/plugin.json`) that reuses the same `mcp.json` and skill.
- README now lists exactly what the plugin runs and sends, plus a privacy section.

## 1.1.0 - workspace switch

- Agents can list the owner's workspaces and rebind the same token with `omentir_switch_workspace`.
- They still cannot create or delete a workspace, change billing, connect LinkedIn, or mint API keys.

## 1.0.0 - initial release

- Added the `omentir` MCP server pointing at `https://omentir.com/api/agent/v1/mcp`.
- Auth uses OAuth 2.1 with dynamic client registration and PKCE. No API key or client ID to configure.
- Added the `linkedin-outreach` skill so Grok Bot works through Omentir instead of signing into LinkedIn on the Bot computer.
