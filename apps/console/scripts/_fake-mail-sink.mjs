/**
 * 临时脚本：一个假的收信服务。给本机的控制面当「邮件服务商」用，这样注册和找回密码的验证码真的会「发」出来，
 * 测试再从这里把验证码取出来填进页面。只监听本机，不往任何真实地址发信。
 *
 *   node scripts/_fake-mail-sink.mjs [端口，默认 4790]
 *   POST /send            收信（控制面配 MESHIELD_EMAIL_API_URL 指到这里）
 *   GET  /last?to=邮箱     发给这个邮箱的最后一封
 *   GET  /count           一共收了几封
 */

import { createServer } from 'node:http';

const PORT = Number(process.argv[2] ?? 4790);
const TOKEN = process.env.FAKE_MAIL_TOKEN ?? 'test-token';
const mails = [];

createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  if (req.method === 'POST' && url.pathname === '/send') {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'invalid token' });
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let mail;
      try {
        mail = JSON.parse(body);
      } catch {
        return send(400, { error: 'bad json' });
      }
      const record = { at: new Date().toISOString(), ...mail, to: (mail.to ?? []).join(',') };
      mails.push(record);
      console.log(`收到第 ${mails.length} 封：发给 ${record.to}，标题「${record.subject}」`);
      send(200, { success: true, emailId: `fake-${mails.length}` });
    });
    return undefined;
  }
  if (req.method === 'GET' && url.pathname === '/last') {
    const to = (url.searchParams.get('to') ?? '').toLowerCase();
    const found = [...mails].reverse().find((m) => m.to.toLowerCase() === to);
    return found ? send(200, found) : send(404, { error: 'no mail' });
  }
  if (req.method === 'GET' && url.pathname === '/count') return send(200, { count: mails.length });
  return send(404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`假收信服务在 http://127.0.0.1:${PORT}`));
