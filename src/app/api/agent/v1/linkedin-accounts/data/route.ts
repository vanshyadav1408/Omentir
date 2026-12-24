import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { deleteLinkedInDataResource } from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function DELETE(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await deleteLinkedInDataResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
