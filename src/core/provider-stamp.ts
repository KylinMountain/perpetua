// Some model relays append their own notice to every answer, fenced with invisible characters
// (for example "Using free-pi from another tool? Get your own API key at …"). It is not the model's
// answer: it would break a JSON receipt, and it must never be forwarded to the Owner or into an article.
const invisible = '[\\u200b-\\u200d\\u2060-\\u2064\\ufeff]';
const stamp = new RegExp(`\\s*${invisible}+[^\\u200b-\\u200d\\u2060-\\u2064\\ufeff]*?(?:https?://|www\\.)[^\\u200b-\\u200d\\u2060-\\u2064\\ufeff]*?${invisible}+\\s*$`, 'u');

export function withoutProviderStamp(text: string) {
  let current = text;
  for (let i = 0; i < 3 && stamp.test(current); i++) current = current.replace(stamp, '');
  return current;
}
