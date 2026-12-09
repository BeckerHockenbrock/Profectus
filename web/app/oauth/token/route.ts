import { handleRemoteRequest } from "profectus-mcp/remote";

export function POST(request: Request) {
  return handleRemoteRequest("exchange", request);
}
