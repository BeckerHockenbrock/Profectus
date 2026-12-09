import { handleRemoteRequest } from "profectus-mcp/remote";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleRemoteRequest("mcp", request);
}

export const GET = POST;
export const DELETE = POST;
