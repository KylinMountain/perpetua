#!/usr/bin/env python3
"""Put one written article into a WeChat Official Account's draft box (草稿箱).

Runs on the publish host, the machine whose fixed IP is on the account's API allowlist.
Perpetua copies a directory here holding article.json, final.wx.html and the images the
HTML references, then runs:  python3 wechat_publish.py <directory>

Credentials never leave this host. They are read from the environment or from
~/.perpetua/wechat.env (WECHAT_APP_ID=..., WECHAT_APP_SECRET=...; keep it chmod 600).

It only creates a draft, or updates the draft named in an optional update.json (the same media id, new content).
Mass-sending stays a manual step in the WeChat admin page.
Prints one JSON line: {"mediaId": ..., "accountId": ..., "images": n} on success; failures also identify whether the draft write outcome is known.
Standard library only.
"""
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

# PERPETUA_WECHAT_API only exists so tests can point the script at a local fake.
API = os.environ.get('PERPETUA_WECHAT_API', 'https://api.weixin.qq.com/cgi-bin/')
IMAGE_LIMIT = 1024 * 1024  # media/uploadimg accepts jpg/png up to 1MB
CONTENT_LIMIT = 20000  # draft/add rejects content of 20,000 characters or more
URL_ALLOWANCE = 140  # a mmbiz.qpic.cn image URL is about this long


class PublishError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


class DraftOutcomeUnknown(PublishError):
    pass


def credentials():
    values = {}
    path = os.path.expanduser('~/.perpetua/wechat.env')
    if os.path.exists(path):
        with open(path, encoding='utf-8') as handle:
            for line in handle:
                line = line.strip()
                if line and not line.startswith('#') and '=' in line:
                    key, value = line.split('=', 1)
                    values[key.strip()] = value.strip().strip('"\'')
    app_id = os.environ.get('WECHAT_APP_ID') or values.get('WECHAT_APP_ID')
    secret = os.environ.get('WECHAT_APP_SECRET') or values.get('WECHAT_APP_SECRET')
    if not app_id or not secret:
        raise PublishError('发布主机上没有公众号凭据：请在 ~/.perpetua/wechat.env 里写 WECHAT_APP_ID 和 WECHAT_APP_SECRET')
    return app_id, secret


def call(path, body=None, files=None, limit=None):
    url = urllib.parse.urljoin(API, path)
    if files:
        boundary = uuid.uuid4().hex
        parts = []
        for field, (name, data) in files.items():
            kind = mimetypes.guess_type(name)[0] or 'application/octet-stream'
            parts.append(('--%s\r\nContent-Disposition: form-data; name="%s"; filename="%s"\r\nContent-Type: %s\r\n\r\n'
                          % (boundary, field, os.path.basename(name), kind)).encode('utf-8') + data + b'\r\n')
        payload = b''.join(parts) + ('--%s--\r\n' % boundary).encode('utf-8')
        headers = {'Content-Type': 'multipart/form-data; boundary=' + boundary}
    else:
        # ensure_ascii=False: WeChat stores \uXXXX escapes literally instead of decoding them.
        payload = json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers = {'Content-Type': 'application/json; charset=utf-8'}
    request = urllib.request.Request(url, data=payload, headers=headers, method='POST')
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            data = response.read() if limit is None else response.read(limit + 1)
            if limit is not None and len(data) > limit:
                raise PublishError('wechat_response_too_large')
            result = json.loads(data.decode('utf-8'))
    except urllib.error.URLError as error:
        raise PublishError('连不上公众号接口：%s' % error)
    if result.get('errcode'):
        raise PublishError('公众号接口 %s 返回 %s：%s' % (path.split('?')[0], result.get('errcode'), result.get('errmsg')),
                           result.get('errcode'))
    return result


def token(app_id, secret):
    # stable_token does not invalidate tokens other tools on the same account already hold.
    return call('stable_token', {'grant_type': 'client_credential', 'appid': app_id, 'secret': secret})['access_token']


def read_stats(account, day):
    try:
        app_id, secret = credentials()
        if account != app_id:
            return {'hostError': 'wechat_host_account_mismatch'}
        if not re.fullmatch(r'\d{4}-\d{2}-\d{2}', day):
            return {'hostError': 'wechat_read_date_invalid'}
        access = token(app_id, secret)
        query = urllib.parse.urlencode({'access_token': access})
        return call('../datacube/getarticletotaldetail?' + query,
                    {'begin_date': day, 'end_date': day}, limit=2 * 1024 * 1024)
    except PublishError as error:
        if isinstance(error.code, int):
            return {'errcode': error.code}
        return {'hostError': 'wechat_host_request_failed'}
    except (OSError, KeyError, ValueError):
        return {'hostError': 'wechat_host_request_failed'}


def read(directory, name):
    path = os.path.realpath(os.path.join(directory, name))
    if not path.startswith(os.path.realpath(directory) + os.sep):
        raise PublishError('图片路径越出了稿件目录：%s' % name)
    if not os.path.isfile(path):
        raise PublishError('稿件里引用的图片不存在：%s' % name)
    with open(path, 'rb') as handle:
        return handle.read()


# The API rejects an unrecognized media ID with 40007. Other errors leave the draft alone.
def update_target(directory):
    path = os.path.join(directory, 'update.json')
    if not os.path.isfile(path):
        return {}
    with open(path, encoding='utf-8') as handle:
        return json.load(handle)


def write_draft(path, payload):
    try:
        return call(path, payload)
    except PublishError as error:
        if error.code is not None:
            raise
        raise DraftOutcomeUnknown('公众号草稿操作未收到可核验的回执。') from error
    except (OSError, KeyError, ValueError, TypeError, AttributeError) as error:
        raise DraftOutcomeUnknown('公众号草稿操作未收到可核验的回执。') from error


def publish(directory):
    with open(os.path.join(directory, 'article.json'), encoding='utf-8') as handle:
        article = json.load(handle)
    target = update_target(directory)
    replace = target.get('mediaId')
    with open(os.path.join(directory, 'final.wx.html'), encoding='utf-8') as handle:
        html = handle.read()
    occurrences = [source for source in re.findall(r'<img\b[^>]*?\bsrc\s*=\s*["\']([^"\']+)["\']', html, flags=re.I)
                   if not re.match(r'^(https?:|data:)', source, flags=re.I)]
    local = list(dict.fromkeys(occurrences))
    # Fail before uploading anything when the body cannot fit, counting each image path as the URL it becomes.
    estimate = len(html) + sum(URL_ALLOWANCE - len(source) for source in occurrences)
    if estimate >= CONTENT_LIMIT:
        raise PublishError('正文排版后约 %d 字符，超过公众号草稿 %d 字符的上限，需要精简正文或排版样式' % (estimate, CONTENT_LIMIT))
    account_id, secret = credentials()
    if target.get('accountId') and target['accountId'] != account_id:
        raise PublishError('发布主机上的公众号与已有草稿不一致，未上传。')
    access = token(account_id, secret)

    if replace:
        # Only this lookup isolates the original draft ID from the cover and body media.
        try:
            existing = call('draft/get?access_token=' + access, {'media_id': replace})
        except PublishError as error:
            if error.code != 40007:
                raise
            replace = None
        else:
            items = existing.get('news_item')
            if not isinstance(items, list) or not items or not isinstance(items[0], dict):
                raise PublishError('未能确认原草稿状态，未上传。')

    uploaded = {}
    for source in local:
        data = read(directory, source)
        if len(data) > IMAGE_LIMIT:
            raise PublishError('图片超过 1MB，公众号正文图片传不上去：%s' % source)
        uploaded[source] = call('media/uploadimg?access_token=' + access, files={'media': (source, data)})['url']
    for source, url in uploaded.items():
        html = re.sub(r'(\bsrc\s*=\s*["\'])' + re.escape(source) + r'(["\'])', lambda m: m.group(1) + url + m.group(2), html)
    if len(html) >= CONTENT_LIMIT:
        raise PublishError('正文换成公众号图片地址后有 %d 字符，超过 %d 字符的上限' % (len(html), CONTENT_LIMIT))

    cover = article.get('cover') or (local[0] if local else None)
    if not cover:
        raise PublishError('稿件里没有图片，公众号草稿需要一张封面图')
    thumb = call('material/add_material?type=image&access_token=' + access,
                 files={'media': (cover, read(directory, cover))})['media_id']
    draft = {
        'title': article['title'],
        'author': article.get('author', ''),
        'digest': article.get('digest', ''),
        'content': html,
        'content_source_url': article.get('sourceUrl', ''),
        'thumb_media_id': thumb,
        'need_open_comment': 0,
        'only_fans_can_comment': 0,
    }
    if replace:
        # Never turn an update failure or an ambiguous receipt into a second write.
        result = write_draft('draft/update?access_token=' + access, {'media_id': replace, 'index': 0, 'articles': draft})
        if result.get('errcode') != 0:
            raise DraftOutcomeUnknown('公众号未返回可核验的草稿更新回执。')
        return {'mediaId': replace, 'accountId': account_id, 'images': len(uploaded), 'updated': True}
    result = write_draft('draft/add?access_token=' + access, {'articles': [draft]})
    if not isinstance(result.get('media_id'), str) or not result['media_id'].strip():
        raise DraftOutcomeUnknown('公众号未返回可核验的草稿 ID。')
    return {'mediaId': result['media_id'], 'accountId': account_id, 'images': len(uploaded)}


def main():
    if len(sys.argv) == 4 and sys.argv[1] == '--read-stats':
        print(json.dumps(read_stats(sys.argv[2], sys.argv[3]), ensure_ascii=False, separators=(',', ':')))
        return 0
    if len(sys.argv) != 2:
        print(json.dumps({'error': 'usage: wechat_publish.py <directory>'}))
        return 2
    try:
        print(json.dumps(publish(sys.argv[1]), ensure_ascii=False))
        return 0
    except DraftOutcomeUnknown as error:
        print(json.dumps({'error': str(error), 'outcome': 'unknown'}, ensure_ascii=False))
        return 1
    except (PublishError, OSError, KeyError, ValueError) as error:
        print(json.dumps({'error': str(error), 'outcome': 'not_written'}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.exit(main())
