#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getUserSession } from "./local-auth.js";
import { createMcpServer } from "./server.js";

await createMcpServer(getUserSession).connect(new StdioServerTransport());
