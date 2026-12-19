import { requiresHostKeyVerification } from "../../utils/connectionProtocols.js";

export function validateJumpHosts(hops, connections, currentId, credentials) {
  for (const [index, hop] of hops.entries()) {
    const id = hop.connectionId?.trim();
    if (hop.source === "connection" || id) {
      if (id && id === currentId) return { index, key: "jumpHostSelfReference" };
      if (!id || !connections.some((c) => c.id === id && requiresHostKeyVerification(c.protocol)))
        return { index, key: "jumpHostSelectionRequired" };
      continue;
    }
    if (!hop.host?.trim()) return { index, key: "jumpHostsRequired" };
    if (!hop.user?.trim()) return { index, key: "jumpHostUsernameRequired" };
    if (hop.port && (!/^\d+$/.test(hop.port) || +hop.port < 1 || +hop.port > 65535))
      return { index, key: "portInvalid" };
    if (hop.authMethod === "key" && !hop.savedCredentialId && !hop.privateKey?.trim())
      return { index, key: "keyRequired" };
    if (hop.savedCredentialId || hop.authMethod === "saved") {
      if (!credentials.some((c) => c.id === hop.savedCredentialId))
        return { index, key: "jumpHostCredentialRequired" };
    }
  }
  return null;
}
