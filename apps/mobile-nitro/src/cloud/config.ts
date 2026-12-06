import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

// Canicode ships without a hosted Connect deployment. Builds targeting one supply their own config.
export const CLERK_PUBLISHABLE_KEY = "";
export const CLERK_RELAY_JWT_TEMPLATE = "";
export const RELAY_URL = "";

export const hasCloudPublicConfig = Boolean(
  CLERK_PUBLISHABLE_KEY && CLERK_RELAY_JWT_TEMPLATE && normalizeSecureRelayUrl(RELAY_URL),
);
