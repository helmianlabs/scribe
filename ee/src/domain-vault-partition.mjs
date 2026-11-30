// Scribe Enterprise Edition (EE) - Scribe Domain Vault & Hardware Flash Drive Partitioning
// (c) 2026 DairyForge LLC / Helmian Labs. Enterprise License Required.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

/**
 * Enterprise Scribe Domain Vault & Flash Drive Partition Engine.
 * Provides physical and cryptographic hardware partition boundaries for Scribe memories.
 * Allows companies to bind sensitive agent memories (accounting, intellectual property, credentials)
 * to an air-gapped or removable hardware flash drive vault key.
 */
export class DomainVaultPartitionEngine {
  constructor({
    vaultPath = process.env.SCRIBE_EE_VAULT_PATH,
    hardwareMountPath = process.env.SCRIBE_EE_FLASH_DRIVE_PATH,
    tenantId = 'default-tenant',
    logger = console
  } = {}) {
    this.vaultPath = vaultPath;
    this.hardwareMountPath = hardwareMountPath;
    this.tenantId = tenantId;
    this.logger = logger;
    this.partitions = new Map();
  }

  /**
   * Verify hardware flash drive presence and read partition authentication key.
   */
  async verifyHardwareKey(keyFileName = '.scribe-vault-key') {
    if (!this.hardwareMountPath) {
      return { ok: false, hardwareAttached: false, reason: 'NO_FLASH_DRIVE_PATH_CONFIGURED' };
    }

    const keyFilePath = `${this.hardwareMountPath}/${keyFileName}`.replace(/\/+/g, '/');
    if (!existsSync(keyFilePath)) {
      return { ok: false, hardwareAttached: false, reason: 'HARDWARE_VAULT_KEY_NOT_FOUND' };
    }

    try {
      const rawKey = await readFile(keyFilePath, 'utf8');
      const hash = createHash('sha256').update(rawKey.trim()).digest('hex');
      return { ok: true, hardwareAttached: true, keyFingerprint: hash.substring(0, 16) };
    } catch (err) {
      return { ok: false, hardwareAttached: false, error: err.message };
    }
  }

  /**
   * Register a memory domain partition with access policies.
   */
  registerDomainPartition(domainName, { restricted = true, requiredRole = 'admin', hardwareBound = false } = {}) {
    if (!domainName || typeof domainName !== 'string') {
      throw new Error('domainName is required');
    }

    this.partitions.set(domainName, {
      domainName,
      restricted,
      requiredRole,
      hardwareBound,
      registeredAt: new Date().toISOString()
    });

    return this.partitions.get(domainName);
  }

  /**
   * Check whether an agent session has clearance to read or write memories in a domain partition.
   */
  async checkDomainClearance(domainName, { agentRole = 'standard', hardwareVerified = false } = {}) {
    const partition = this.partitions.get(domainName);
    if (!partition) {
      // Default domain: standard clearance
      return { allowed: true, domain: domainName, partition: 'default' };
    }

    if (partition.hardwareBound && !hardwareVerified) {
      return {
        allowed: false,
        domain: domainName,
        reason: 'HARDWARE_FLASH_DRIVE_KEY_REQUIRED',
        status: 403
      };
    }

    if (partition.restricted && agentRole !== partition.requiredRole && agentRole !== 'root') {
      return {
        allowed: false,
        domain: domainName,
        reason: 'INSUFFICIENT_ROLE_CLEARANCE',
        requiredRole: partition.requiredRole,
        status: 403
      };
    }

    return { allowed: true, domain: domainName, partition: partition.domainName };
  }
}
