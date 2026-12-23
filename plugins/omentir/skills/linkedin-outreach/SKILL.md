---
name: linkedin-outreach
description: >
  Run LinkedIn prospecting and outreach through Omentir MCP. Use this when
  Claude, a Cursor agent, or Grok Bot should find people, score fit, draft
  messages, or check campaigns. Never sign into LinkedIn in a browser.
---

# LinkedIn outreach through Omentir

Omentir already holds the user's LinkedIn connection and daily send limits. Talk to that workspace over MCP. Do not open LinkedIn in the Bot browser. Do not ask the user to take over for a LinkedIn password, passkey, two-factor code, or CAPTCHA.

## First calls

1. `omentir_get_context`
2. `omentir_list_workspaces` if the user has more than one company, then `omentir_switch_workspace` after they pick
3. `omentir_get_product_profile`
4. `omentir_list_linkedin_accounts`
5. `omentir_list_agents`

If LinkedIn is not connected or Workspace is empty, stop and tell the user to finish that in Omentir. Do not guess ICP from a homepage.

## Finding people

- Classic finder: `omentir_create_agent` with a prompt plus titles, industries, locations, and keywords. `omentir_draft_agent_setup` fills those from Workspace. Show the config and wait for a yes before creating.
- Steal Customers: `mode: "steal_customers"` plus competitor or founder URLs. Workspace must already be set.
- Outreach only: `mode: "outreach"` plus `csvContents` or `omentir_import_csv_leads`. Pass `steps` for a custom sequence.
- LinkedIn search: `omentir_find_linkedin_search_leads` with a people search link, then import its `csv` with `importSource: "search"`.
- Never contact these people: `omentir_add_restrictions` with profile links, company names, or countries.
- After create, discovery can still be empty. Use `omentir_list_activity` before treating that as failure.
- Score from evidence on the lead. Rewrite a note that could fit two buyers.

## Sending

Default to research and drafts only. Do not send, enroll, or reply unless the user asks in this session.

If they do ask to send, Omentir's planner owns timing unless they ask to send now (`omentir_run_scheduled_action_now`). Read `omentir_list_scheduled_actions` for committed send times. Stay inside `omentir_get_context` remaining invite and message allowance. Stop one lead with `omentir_stop_lead_outreach`. Rewrite a queued message with `omentir_edit_scheduled_message` after the user approves the new text. If the user wants everything to stop, set `outreachPaused` with `omentir_update_settings`.

Replies go through `omentir_reply_to_lead` on a captured thread, or `omentir_reply_to_chat` on a live inbox chat (attachments allowed). List live chats with `omentir_list_inbox`.

## Grok Bot

Installed plugins are account-wide. Attach this plugin with `@omentir`. Tell the Bot this stop rule in chat and ask it to remember it: research and draft only. Never send. Never enroll. Never sign into LinkedIn.
