import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { claimDshReceiptCheck, dshReceiptCheckStatus, dshReceiptChecksMigration, finishDshReceiptCheck } from '../dist/core/dsh-receipt-checks.js';

const table = () => {
  const db = new DatabaseSync(':memory:');
  // The session-use foreign key belongs to the full schema; this test exercises the check plan alone.
  db.exec(dshReceiptChecksMigration.replace(/,\s*FOREIGN KEY[^)]*\)[^)]*\)/, ''));
  return db;
};
const target = (afterSeq, nativeSessionId = 'native-a') => ({ operationId: 'engineering:r1:1', sessionRef: 'session-a', nativeSessionId,
  checkpoint: { afterSeq, promptDigest: String(afterSeq % 10).repeat(64) } });

test('a receipt-check plan left by an earlier checkpoint is rebound to the current turn instead of blocking checks', () => {
  const db = table();
  const old = target(10);
  const first = claimDshReceiptCheck(db, 'owner', old, 1_000, false);
  assert.ok(first);
  assert.ok(finishDshReceiptCheck(db, 'owner', old, first, 1_001, 'unavailable'));
  assert.equal(dshReceiptCheckStatus(db, 'owner', old).automaticChecks, 1);

  const current = target(21, 'native-b');
  assert.ok(claimDshReceiptCheck(db, 'owner', current, 2_000, false), 'the current checkpoint gets its own automatic check');
  assert.equal(dshReceiptCheckStatus(db, 'owner', old), undefined);
  assert.equal(dshReceiptCheckStatus(db, 'owner', current).automaticChecks, 1);
});

test('a live claim on the earlier checkpoint is not taken over', () => {
  const db = table();
  const old = target(10);
  assert.ok(claimDshReceiptCheck(db, 'owner', old, 1_000, false));
  assert.equal(claimDshReceiptCheck(db, 'owner', target(21), 1_500, false), undefined);
  assert.ok(claimDshReceiptCheck(db, 'owner', target(21), 1_000 + 31_000, false), 'after the claim expires the plan moves on');
});
