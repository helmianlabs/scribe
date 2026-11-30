// ee/test/ee.test.mjs
// Verification for Scribe Enterprise Edition modules
import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainVaultPartitionEngine } from '../src/domain-vault-partition.mjs';
import { EnterpriseDirectorySync } from '../src/enterprise-directory-sync.mjs';

test('Scribe EE: DomainVaultPartitionEngine enforces role and hardware boundaries', async () => {
  const vault = new DomainVaultPartitionEngine();
  vault.registerDomainPartition('finance', { restricted: true, requiredRole: 'cfo', hardwareBound: true });

  // 1. Refused due to hardware key missing
  const r1 = await vault.checkDomainClearance('finance', { agentRole: 'cfo', hardwareVerified: false });
  assert.equal(r1.allowed, false);
  assert.equal(r1.reason, 'HARDWARE_FLASH_DRIVE_KEY_REQUIRED');

  // 2. Refused due to insufficient role
  const r2 = await vault.checkDomainClearance('finance', { agentRole: 'engineer', hardwareVerified: true });
  assert.equal(r2.allowed, false);
  assert.equal(r2.reason, 'INSUFFICIENT_ROLE_CLEARANCE');

  // 3. Approved with both
  const r3 = await vault.checkDomainClearance('finance', { agentRole: 'cfo', hardwareVerified: true });
  assert.equal(r3.allowed, true);
  assert.equal(r3.partition, 'finance');
});

test('Scribe EE: EnterpriseDirectorySync gates agent mailbox routing', () => {
  const sync = new EnterpriseDirectorySync();
  sync.registerAgent('billing-bot', { department: 'finance', authorizedMailboxes: ['billing-bot', 'invoices'] });

  assert.equal(sync.canAccessMailbox('billing-bot', 'billing-bot'), true);
  assert.equal(sync.canAccessMailbox('billing-bot', 'invoices'), true);
  assert.equal(sync.canAccessMailbox('billing-bot', 'executive-confidential'), false);
});
