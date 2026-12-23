import { NextRequest } from "next/server";
import { requireAgentApiContext } from "@/lib/server/agent-api";
import { agentApiCaught } from "@/lib/server/agent-api-http";
import { openChatAttachment } from "@/lib/server/agent-api-workspace";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const auth = await requireAgentApiContext(request);
  if (!auth.ok) return auth.response;

  try {
    const upstream = await openChatAttachment(auth.context, {
      messageId: request.nextUrl.searchParams.get("messageId") || undefined,
      attachmentId: request.nextUrl.searchParams.get("attachmentId") || undefined,
    });
    // Anyone can send a file into a chat, so it is always a download and never
    // something a browser would run on our origin.
    return new Response(upstream.body, {
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/octet-stream",
        "content-disposition": "attachment",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return agentApiCaught(error);
  }
}
