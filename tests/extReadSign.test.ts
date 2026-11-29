import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readAllowed, readCanonical, readPublicKey, signRead, EXT_READ_RULES, type ReadRule } from '../src/lib/extReadSign';

const rules: ReadRule[] = [{ site: 'wing', method: 'POST', path: /^\/tenants\/rfm\/settlements\/search$/, why: 'test' }];

test('허용 목록이 비어 있으면 아무것도 읽지 못한다', () => {
  assert.equal(EXT_READ_RULES.length >= 0, true);
  assert.equal(readAllowed('wing', { path: '/anything' }, []), false);
});
test('목록에 있는 주소·방식만 허용한다', () => {
  assert.equal(readAllowed('wing', { path: '/tenants/rfm/settlements/search?x=1', method: 'POST' }, rules), true);
  assert.equal(readAllowed('wing', { path: '/tenants/rfm/settlements/search', method: 'GET' }, rules), false);
  assert.equal(readAllowed('ads', { path: '/tenants/rfm/settlements/search', method: 'POST' }, rules), false);
  assert.equal(readAllowed('wing', { path: '/tenants/rfm/settlements/search/../../x', method: 'POST' }, rules), false);
  assert.equal(readAllowed('wing', { path: '//evil.com/tenants/rfm/settlements/search', method: 'POST' }, rules), false);
});
test('서명은 공개 키로 확인되고, 내용이 바뀌면 깨진다', () => {
  const secret = 'test-secret';
  const ask = { path: '/a/b?c=1', method: 'POST', body: '{"x":1}' };
  const { exp, sig } = signRead(secret, 'wing', ask, 1000);
  assert.equal(exp, 1000 + 300000);
  const pub = crypto.createPublicKey({ key: Buffer.from(readPublicKey(secret), 'base64'), format: 'der', type: 'spki' });
  const ok = (path: string, body: string) => crypto.verify('sha256', Buffer.from(readCanonical('wing', 'POST', path, body, exp)), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64'));
  assert.equal(ok('/a/b?c=1', '{"x":1}'), true);
  assert.equal(ok('/a/b?c=2', '{"x":1}'), false);
  assert.equal(ok('/a/b?c=1', '{"x":2}'), false);
  assert.equal(readPublicKey(secret), readPublicKey(secret));
  assert.notEqual(readPublicKey(secret), readPublicKey('other'));
});
