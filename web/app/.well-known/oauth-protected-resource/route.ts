import { handleRemoteRequest } from "profectus-mcp/remote";

export function GET(request: Request) {
  return handleRemoteRequest("protectedResource", request);
}
