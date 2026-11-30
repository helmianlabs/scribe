// Scribe Enterprise Edition (EE) - Enterprise Directory & Courier Mailbox Sync
// (c) 2026 DairyForge LLC / Helmian Labs. Enterprise License Required.

/**
 * Enterprise Directory & Mailbox Synchronization Engine.
 * Syncs corporate identity provider (SCIM/LDAP/Okta) user groups to Scribe agent mailboxes,
 * allowing organizational agents (e.g., dispatcher, safety-auditor, billing) to route
 * letters and memories strictly according to enterprise RBAC hierarchy.
 */
export class EnterpriseDirectorySync {
  constructor({
    directoryUrl = process.env.SCRIBE_EE_DIRECTORY_URL,
    directoryApiKey = process.env.SCRIBE_EE_DIRECTORY_KEY,
    logger = console
  } = {}) {
    this.directoryUrl = directoryUrl;
    this.directoryApiKey = directoryApiKey;
    this.logger = logger;
    this.agentDirectory = new Map();
  }

  /**
   * Register or update an agent's organizational profile.
   */
  registerAgent(agentName, { department, tier, authorizedMailboxes = [] }) {
    this.agentDirectory.set(agentName, {
      agentName,
      department: department || 'engineering',
      tier: tier || 'standard',
      authorizedMailboxes: Array.from(new Set([agentName, ...authorizedMailboxes])),
      updatedAt: new Date().toISOString()
    });
    return this.agentDirectory.get(agentName);
  }

  /**
   * Validate if an agent is authorized to send or read letters from a target mailbox.
   */
  canAccessMailbox(agentName, targetMailbox) {
    const profile = this.agentDirectory.get(agentName);
    if (!profile) {
      // Default self-access only
      return agentName === targetMailbox;
    }

    if (profile.tier === 'enterprise-admin' || profile.authorizedMailboxes.includes('*')) {
      return true;
    }

    return profile.authorizedMailboxes.includes(targetMailbox);
  }
}
