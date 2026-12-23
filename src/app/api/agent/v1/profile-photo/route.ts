import { NextRequest, NextResponse } from "next/server";
import { readAgentApiJsonBody, requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { updateProfilePhotoResource } from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function PUT(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  const body = await readAgentApiJsonBody(request);
  if (!body.ok) return body.response;

  try {
    return NextResponse.json(await updateProfilePhotoResource(auth.context, body.body));
  } catch (error) {
    return agentApiCaught(error);
  }
}
