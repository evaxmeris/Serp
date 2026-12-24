"""Temporary loopback-only US Ads verification. No credential storage or platform writes."""
import json
import secrets
import sys
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.parse import parse_qs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/amazon-ads-engine'))
from modules.auth import AmazonAdsAuth, ADVERTISING_API_BASE, AuthError

HOST = '127.0.0.1:5478'
nonce = secrets.token_urlsafe(32)
fields = [('client_id','Client ID'),('client_secret','Client Secret'),
          ('refresh_token','Refresh Token'),('profile','Profile ID（美国站）')]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def verify(values):
    if not all(values.get(k) for k,_ in fields) or not values['profile'].isascii() or not values['profile'].isdigit():
        return '请填写完整的四项信息，Profile ID 应为数字。'
    auth = AmazonAdsAuth(values)
    auth.set_profile_id(values['profile'])
    try:
        headers = auth.headers()
        headers.pop('Amazon-Advertising-API-Scope')
        request = urllib.request.Request(ADVERTISING_API_BASE + '/v2/profiles', headers=headers)
        with urllib.request.urlopen(request, timeout=20) as response:
            profiles = json.load(response)
        if not isinstance(profiles, list):
            return '未能识别广告账户列表，请重新核对。'
        if any(str(p.get('profileId')) == values['profile'] and p.get('countryCode') == 'US' for p in profiles):
            return '验证通过。亚马逊广告接口已返回美国站匹配的 Profile。未保存凭证或更改广告。'
        return '已连接广告 API，但美国站没有匹配的 Profile ID。'
    except AuthError:
        return '亚马逊 LWA 认证未通过，请检查网络和广告授权前三项。'
    except urllib.error.HTTPError as err:
        return f'认证通过，广告账户查询返回 HTTP {err.code}。'
    except Exception:
        return '连接异常，请检查网络后重试。'


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def page(self, message='', code=200):
        body = '<!doctype html><meta charset=utf-8><title>ERP · 广告接口验证</title>'
        body += '<style>body{max-width:510px;margin:6vh auto;font:16px/1.6 system-ui;color:#153449}input,button{display:block;width:100%;padding:10px;margin:4px 0 16px;box-sizing:border-box}button{background:#006957;color:white;border:0}b{color:#006957}</style>'
        body += '<h2>Amazon Ads · 美国站只读验证</h2><p>仅向亚马逊官方接口认证并查询广告账户。不会保存凭证、修改广告或产生投放。</p><b>'+message+'</b>'
        if not message.startswith('验证通过'):
            body += '<form method=post autocomplete=off><input type=hidden name=nonce value="'+nonce+'">'
            for k,label in fields:
                body += f'<label>{label}<input type=password autocomplete=off required name="{k}"></label>'
            body += '<button>验证美国站授权</button></form>'
        data = body.encode()
        self.send_response(code)
        self.send_header('Content-Type','text/html; charset=utf-8')
        self.send_header('Cache-Control','no-store')
        self.send_header('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get('Host') != HOST or self.path != '/':
            return self.send_error(404)
        self.page(self.server.result)

    def do_POST(self):
        if (self.headers.get('Host') != HOST or self.headers.get('Origin') != 'http://'+HOST
                or self.path != '/' or self.headers.get_content_type() != 'application/x-www-form-urlencoded'):
            return self.send_error(403)
        size = self.headers.get('Content-Length','')
        if not size.isdigit() or not 0 < int(size) <= 16384:
            return self.send_error(400)
        params = parse_qs(self.rfile.read(int(size)).decode('ascii','replace'))
        if params.get('nonce') != [nonce]:
            return self.send_error(403)
        self.server.result = verify({k:params.get(k,[''])[0].strip() for k,_ in fields})
        self.send_response(303)
        self.send_header('Location','/')
        self.end_headers()


if __name__ == '__main__':
    urllib.request.install_opener(urllib.request.build_opener(NoRedirect()))
    with HTTPServer(('127.0.0.1',5478), Handler) as server:
        server.timeout = 5
        server.result = ''
        deadline = time.monotonic()+3600
        while time.monotonic() < deadline:
            server.handle_request()
