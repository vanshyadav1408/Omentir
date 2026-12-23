import { NextRequest, NextResponse } from "next/server";
import { requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { getAgentResource } from "@/lib/server/agent-api-operations";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ agentId: string }> },
) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  try {
    const { agentId } = await params;
    return NextResponse.json(await getAgentResource(auth.context, { agentId }));
  } catch (error) {
    return agentApiCaught(error);
  }
}
