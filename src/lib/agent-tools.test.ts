import { describe, expect, test } from "bun:test";
import { agentMcpTools, agentToolInputSchemas } from "./agent-tools";

describe("agent MCP tools", () => {
  test("exposes the product UI actions that used to be app-only, so an API key can run the same workspace work", () => {
    const names = agentMcpTools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "omentir_draft_agent_setup",
        "omentir_analyze_website",
        "omentir_import_csv_leads",
        "omentir_export_leads",
        "omentir_delete_group",
        "omentir_run_scheduled_action_now",
        "omentir_stop_lead_outreach",
        "omentir_list_inbox",
        "omentir_get_chat_messages",
        "omentir_reply_to_chat",
        "omentir_complete_follow_up",
        "omentir_list_workspaces",
        "omentir_switch_workspace",
      ]),
    );
    expect(names).not.toContain("omentir_create_api_key");
    expect(names).not.toContain("omentir_connect_linkedin");
    // The owner's rule: Data controls and removing LinkedIn stay on the Settings
    // screen, so an assistant or a leaked token can never do either.
    expect(names.filter((name) => /disconnect_linkedin|delete_linkedin|delete_account/.test(name))).toEqual([]);
    expect(names.filter((name) => /billing|checkout|cancel_plan|create_account/.test(name))).toEqual([]);
  });

  test("covers Settings, Workspace, Assistants and Actions, so nothing but accounts, billing and LinkedIn connect needs a screen", () => {
    expect(agentMcpTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "omentir_get_agent",
        "omentir_edit_scheduled_message",
        "omentir_suggest_competitors",
        "omentir_find_linkedin_search_leads",
        "omentir_get_linkedin_health",
        "omentir_get_chat_attachment",
        "omentir_list_restrictions",
        "omentir_add_restrictions",
        "omentir_remove_restriction",
        "omentir_list_team",
        "omentir_invite_teammate",
        "omentir_cancel_team_invite",
        "omentir_remove_teammate",
        "omentir_create_workspace",
        "omentir_delete_workspace",
        "omentir_list_assistants",
        "omentir_disconnect_assistant",
        "omentir_update_profile_photo",
      ]),
    );
    expect(Object.keys(agentToolInputSchemas.omentir_update_settings.properties)).toEqual(
      expect.arrayContaining(["outreachPaused", "backfeedEnabled", "inviteWithdrawAfterDays", "appTheme"]),
    );
  });

  test("tools that cannot be undone are marked destructive, because assistants ask the user first based on that hint", () => {
    for (const name of [
      "omentir_delete_agent",
      "omentir_delete_group",
      "omentir_delete_workspace",
      "omentir_remove_teammate",
      "omentir_disconnect_assistant",
    ]) {
      expect(agentMcpTools.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }
  });

  test("writing instructions can be set on create and changed later, so a team can run its message style without the app", () => {
    expect(agentToolInputSchemas.omentir_create_agent.properties).toHaveProperty("writingInstructions");
    expect(agentToolInputSchemas.omentir_update_agent.properties).toHaveProperty("writingInstructions");
  });

  test("switch workspace rebinds the existing token because minting a second key is human-only", () => {
    expect(agentToolInputSchemas.omentir_switch_workspace.required).toEqual(["workspaceId"]);
    expect(agentMcpTools.find((tool) => tool.name === "omentir_switch_workspace")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });

  test("create agent accepts outreach-only and custom steps because those are how the wizard launches CSV campaigns", () => {
    const mode = agentToolInputSchemas.omentir_create_agent.properties.mode;
    expect(mode.enum).toContain("outreach");
    expect(agentToolInputSchemas.omentir_create_agent.properties.csvContents).toBeTruthy();
    expect(agentToolInputSchemas.omentir_create_agent.properties.steps).toBeTruthy();
  });

  test("list leads has offset because a 500-row fetch used to hide people the Leads page still showed", () => {
    expect(agentToolInputSchemas.omentir_list_leads.properties.offset).toBeTruthy();
  });
});
