import { adminClient, organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

import { serverUrl } from "./server-url";

/**
 * Both `admin` (docs/adr/0003) and `organization` (ADR 0010) plugins are
 * enabled server-side, so the client registers both counterparts for typed
 * session fields (`user.role`, `session.activeOrganizationId`) and endpoints.
 */
export const authClient = createAuthClient({
  baseURL: new URL("/api/auth", serverUrl).toString(),
  plugins: [adminClient(), organizationClient()],
});
