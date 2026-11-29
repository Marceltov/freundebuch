import { authRoute } from "@/backend";

// The OAuth server's steps that MCP clients go through (backend/oauth/routes.ts says which).
export { authRoute as GET, authRoute as POST, authRoute as OPTIONS };
