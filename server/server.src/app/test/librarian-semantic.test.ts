import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  disambiguateTerm,
  expandSemanticQuery,
  SemanticRulePackRegistry,
  LEXICON_VERSION,
} from '../../../src/librarian/index.js';

test('Deterministic Semantic Librarian: disambiguates "load" by domain context (freight vs computing vs electrical)', () => {
  const freight = disambiguateTerm('load', 'Tanker trailer milk pickup dispatch BOL');
  assert.equal(freight.status, 'disambiguated');
  assert.equal(freight.selectedSense?.domain, 'freight');

  const computing = disambiguateTerm('load', 'API server CPU latency and database benchmark');
  assert.equal(computing.status, 'disambiguated');
  assert.equal(computing.selectedSense?.domain, 'computing');

  const electrical = disambiguateTerm('load', 'Check reefer voltage breaker and transformer amperage');
  assert.equal(electrical.status, 'disambiguated');
  assert.equal(electrical.selectedSense?.domain, 'electrical');
});

test('Deterministic Semantic Librarian: abstains when "load" or "wash" is ambiguous (never forces wrong domain)', () => {
  const ambiguous = disambiguateTerm('load', 'Check the load now');
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.selectedSense, null);

  const expansion = expandSemanticQuery('load', { mode: 'semantic', contextHint: 'check it' });
  assert.equal(expansion.terms[0].matchType, 'abiguous_abstained');
  assert.deepEqual(expansion.terms[0].expandedTokens, ['load']);
});

test('Deterministic Semantic Librarian: exact mode never expands synonyms', () => {
  const exact = expandSemanticQuery('wash', { mode: 'exact', contextHint: 'tanker CIP PMO 96h' });
  assert.equal(exact.terms[0].matchType, 'exact');
  assert.deepEqual(exact.terms[0].expandedTokens, ['wash']);

  const semantic = expandSemanticQuery('wash', { mode: 'semantic', contextHint: 'tanker CIP PMO 96h' });
  assert.equal(semantic.terms[0].matchType, 'synonym');
  assert.equal(semantic.terms[0].domain, 'dairy_sanitation');
  assert.ok(semantic.terms[0].expandedTokens.includes('sanitize'));
  assert.ok(!semantic.terms[0].expandedTokens.includes('laundry'));
});

test('Deterministic Semantic Librarian: flywheel requires independent corroboration and supports rollback', () => {
  const registry = new SemanticRulePackRegistry(2);

  // Single observation stays pending_review (anti-poisoning gate)
  const p1 = registry.proposeSynonym('wash', 'concept:dairy_sanitation:cip_wash', 'sterilize', 'trace-1');
  assert.equal(p1.status, 'pending_review');
  assert.equal(registry.getActivePromotions().length, 0);

  // Duplicate trace from same source does NOT promote
  const p1Dup = registry.proposeSynonym('wash', 'concept:dairy_sanitation:cip_wash', 'sterilize', 'trace-1');
  assert.equal(p1Dup.status, 'pending_review');

  // Second independent trace promotes deterministically
  const p2 = registry.proposeSynonym('wash', 'concept:dairy_sanitation:cip_wash', 'sterilize', 'trace-2');
  assert.equal(p2.status, 'promoted');
  assert.equal(registry.getActivePromotions().length, 1);

  // Rollback reverts cleanly and logs audit entry
  assert.equal(registry.rollback(p2.proposalId), true);
  assert.equal(registry.getActivePromotions().length, 0);
  assert.equal(registry.getAuditLog().length, 2);
});
