import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_FOOTER_LINKS, isYoutubeLink, parseFooterLinks, validateFooterLinks } from '../src/lib/footerLinks.ts';

test('바닥글 링크: http(s) 주소만 받는다', () => {
  // javascript: 주소가 저장되면 모든 방문자 화면에 그대로 링크로 걸린다
  assert.ok('error' in validateFooterLinks([{ label: '나쁜 링크', url: 'javascript:alert(1)' }]));
  assert.ok('error' in validateFooterLinks([{ label: '', url: 'https://example.com' }]));
  assert.ok('error' in validateFooterLinks({ label: '배열 아님', url: 'https://example.com' }));
  assert.ok('error' in validateFooterLinks(Array.from({ length: 9 }, (_, i) => ({ label: `링크${i}`, url: `https://example.com/${i}` }))));
  assert.deepEqual(validateFooterLinks([{ label: ' 유튜브 ', url: ' https://youtu.be/x ' }]), { links: [{ label: '유튜브', url: 'https://youtu.be/x' }] });
});

test('바닥글 링크: 저장된 값이 없거나 깨졌으면 null — 화면은 기본 링크를 쓴다', () => {
  assert.equal(parseFooterLinks(undefined), null);
  assert.equal(parseFooterLinks('not json'), null);
  assert.equal(parseFooterLinks('[]'), null);
  assert.equal(parseFooterLinks('[{"label":"x","url":"ftp://x"}]'), null);
  assert.deepEqual(parseFooterLinks(JSON.stringify(DEFAULT_FOOTER_LINKS)), DEFAULT_FOOTER_LINKS);
});

test('바닥글 링크: 유튜브 주소는 유튜브 아이콘을 쓴다', () => {
  assert.equal(isYoutubeLink('https://www.youtube.com/@saupsin89'), true);
  assert.equal(isYoutubeLink('https://youtu.be/abc'), true);
  assert.equal(isYoutubeLink('https://notyoutube.com.example.org/'), false);
});
