// The assistant connection is off unless the build says so. Next.js reads
// NEXT_PUBLIC_* at build time, so a deployment that does not set it ships
// none of the feature: no button, no registrations, and the code behind
// AgentButton and AgentHost is never downloaded.
export const AGENT_ENABLED = process.env.NEXT_PUBLIC_AGENT === "1";
