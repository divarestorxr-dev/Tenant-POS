import { defineConfig } from "vitest/config";
export default defineConfig({ test: { environment: "node", include: ["src/__tests__/billing-delivery-policy.test.ts"], env: { NODE_ENV: "test", DISABLE_WHATSAPP_SEND: "true" } } });
