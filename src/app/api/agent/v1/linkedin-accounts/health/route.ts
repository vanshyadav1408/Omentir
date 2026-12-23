import { NextRequest, NextResponse } from "next/server";
import { requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { getLinkedInHealthResource } from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  try {
    return NextResponse.json(await getLinkedInHealthResource(auth.context));
  } catch (error) {
    return agentApiCaught(error);
  }
}
