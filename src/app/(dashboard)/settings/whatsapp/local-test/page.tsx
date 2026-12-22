import { notFound } from "next/navigation";
import { LocalTestClient } from "./LocalTestClient";

export const dynamic = "force-dynamic";

/**
 * M3: Hard-gated Server Component wrapper.
 * In production builds (or whenever WA_LOCAL_MOCK_MODE !== "true"), returns HTTP 404
 * so test sandbox UI is never exposed in production.
 */
export default function LocalWhatsAppTestSandboxPage() {
  if (process.env.NODE_ENV === "production" || process.env.WA_LOCAL_MOCK_MODE !== "true") {
    notFound();
  }
  return <LocalTestClient />;
}
