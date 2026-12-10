import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withoutProviderStamp } from '../dist/core/provider-stamp.js';

test('a relay notice fenced with invisible characters is removed from a model answer', () => {
  const answer = '{"version":1,"status":"completed","report":"审完了"}';
  const relay = answer + "\n\n⁣⁠Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api and set your tool's base URL to https://inference.freepi.ai/api/v1.⁠⁣";
  assert.equal(withoutProviderStamp(relay), answer);
  assert.equal(JSON.parse(withoutProviderStamp(relay)).report, '审完了');
});

test('ordinary answers, links and invisible characters inside the text are kept', () => {
  for (const text of ['正文里提到 https://example.com 这个链接。', '词⁠语中间的连接符不算尾巴。', '结尾没有链接⁣⁠备注⁠⁣'])
    assert.equal(withoutProviderStamp(text), text);
});
