// 배당·분배금 문자 수신함 (Cloudflare Worker + KV, 무료 플랜)
//
// 휴대폰 MacroDroid(새 문자)와 PC 스크립트(scripts/sms-backfill.mjs, 지난 문자)가 문자를 POST로 넣고,
// 앱(index.html 배당 관리)이 열릴 때 GET으로 가져가 입금 기록을 채운 뒤 DELETE로 지운다.
//
// 개인정보 최소화:
//  - 배당/분배 + 입금/지급 안내 문자만 저장 (그 외 문자는 저장하지 않고 버림)
//  - 저장 전에 이름·상담 안내·링크 줄을 지움 (은행이 이미 가린 계좌번호는 계좌 구분용으로 남김)
//  - 30일 뒤 자동 만료 (앱을 오래 안 열어도 남지 않음)
//  - 모든 요청에 비밀 키 필요 (Worker 비밀값 INBOX_KEY)
//
// 바인딩: KV 네임스페이스 INBOX, 비밀값 INBOX_KEY

const TTL_SECONDS = 30 * 24 * 3600;
const MAX_TEXT = 2000;
const ALLOWED_ORIGINS = ['https://ssangku2-tech.github.io', 'http://localhost:8765'];

const isDividendSms = t =>
  /배당|분배/.test(t) && /입금|지급/.test(t) && /\d[\d,]*\s*원/.test(t) &&
  t.length < 1200 && !/시황|유의사항|리포트|NEWS/i.test(t);

const CONTACT = /☎|문의|상담|수신거부|https?:\/\/|www\./i;
const DIVIDEND_INFO = /배당|분배|입금|지급|\d\s*원/;

function redact(text) {
  return String(text)
    .split(/\r?\n/)
    // 이름은 지움 (홍길동 고객님 / 이*구님 → 고객님). 낱말 앞에서만, 배당·입금 같은 낱말은 건드리지 않음
    // (예전에는 '배당금입금 고객님' → '배고객님'처럼 배당 내용까지 지워졌다). 은행이 가린 계좌번호는 계좌 구분용으로 남김
    .map(l => l.replace(/(^|[^가-힣*])([가-힣*]{2,4})\s*(고객)?님/g,
      (m, pre, word) => DIVIDEND_INFO.test(word) ? m : `${pre}고객님`))
    // 상담·문의 안내와 링크: 그것만 있는 줄은 지우고, 배당 내용과 한 줄에 섞여 있으면(줄바꿈 없는 문자)
    // 링크·전화번호·안내 낱말만 지운다. 예전에는 줄째 지워서 배당 내용이 사라진 문자를 앱이 조용히 버렸다.
    .map(l => !CONTACT.test(l) ? l
      : !DIVIDEND_INFO.test(l) ? ''
      : l.replace(/(https?:\/\/|www\.)\S+/gi, ' ')
         .replace(/(☎|고객센터|문의|상담|수신거부)[\s:：]*(\(?\d{2,4}\)?[\s.\-]?\d{3,4}[\s.\-]?\d{4}|\d{4}[\s.\-]?\d{4})?/g, ' ')
         .replace(/\s{2,}/g, ' '))
    .filter(l => l.trim())
    .join("\n")
    .trim()
    .slice(0, MAX_TEXT);
}

function cors(req) {
  const origin = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Inbox-Key',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

const json = (req, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(req) } });

// 길이가 달라도 같은 시간에 비교 (키 추측 방지)
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0 && a.length > 0;
}

// 채팅+(RCS) 카드 JSON({message:{generalPurposeCard:{content:{title,description}}}})이 그대로 오면 글만 꺼낸다
function rcsCardText(o) {
  const parts = [];
  const walk = x => {
    if (!x || typeof x !== 'object') return;
    if (x.content && typeof x.content === 'object' && (x.content.title || x.content.description)) {
      parts.push([x.content.title, x.content.description].filter(Boolean).join('\n'));
      return;
    }
    Object.values(x).forEach(walk);
  };
  walk(o);
  return parts.join('\n');
}

async function readBody(req) {
  const type = req.headers.get('Content-Type') || '';
  const raw = await req.text();
  // JSON: { text, date } 또는 { items: [{ text, date }] } / 그 외: 본문 전체가 문자 1건
  if (type.includes('json') || /^\s*[\[{]/.test(raw)) {
    try {
      const j = JSON.parse(raw);
      const arr = Array.isArray(j) ? j : Array.isArray(j.items) ? j.items : [j];
      return arr.map(x => ({ text: String(x.text || rcsCardText(x) || ''), date: Number(x.date) || null }));
    } catch { /* 일반 텍스트로 처리 */ }
  }
  if (type.includes('form')) {
    const p = new URLSearchParams(raw);
    return [{ text: p.get('text') || '', date: Number(p.get('date')) || null }];
  }
  return [{ text: raw, date: null }];
}

// ── 펀드 기준가 (네이버 증권). 공개 시세라 키 없이 허용, 30분 캐시 ──
//   GET /fund?code=K55105CC7235 → { code, name, nav, date, change }
//   GET /fund?q=펀드이름        → { items: [{ code, name }] }
const NAVER_FUND = 'https://m.stock.naver.com/front-api';
async function naverJson(path) {
  const r = await fetch(NAVER_FUND + path, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://m.stock.naver.com/' },
    cf: { cacheTtl: 1800, cacheEverything: true },
  });
  if (!r.ok) throw new Error('naver ' + r.status);
  return r.json();
}
async function fundRoute(req, url) {
  try {
    const code = (url.searchParams.get('code') || '').trim().toUpperCase();
    if (code) {
      if (!/^K[0-9A-Z]{11}$/.test(code)) return json(req, { error: 'bad code' }, 400);
      const x = (await naverJson('/fund/detail?fundCode=' + code)).result;
      if (!x || !x.basePrice) return json(req, { error: 'no data' }, 404);
      return json(req, { code, name: x.fundName, nav: parseFloat(x.basePrice), date: x.tradeDate, change: x.changePrice ?? null });
    }
    const q = (url.searchParams.get('q') || '').trim().slice(0, 60);
    if (!q) return json(req, { error: 'code or q required' }, 400);
    const j = await naverJson('/search/autoComplete?target=fund&query=' + encodeURIComponent(q));
    const items = (j.result?.items || []).filter(i => i.typeCode === 'fund').map(i => ({ code: i.code, name: i.name }));
    return json(req, { items });
  } catch (e) {
    return json(req, { error: String(e.message || e) }, 502);
  }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    const url = new URL(req.url);
    if (url.pathname === '/fund' && req.method === 'GET') return fundRoute(req, url);
    if (url.pathname !== '/sms') return json(req, { error: 'not found' }, 404);

    // MacroDroid가 헤더를 못 넣는 경우를 위해 ?key= 도 허용
    // 키 뒤에 다른 글자(예: 자동화 앱 변수 {sms_message})가 붙어 와도 앞의 키 부분만 비교
    const key = ((req.headers.get('X-Inbox-Key') || url.searchParams.get('key') || '').match(/^[A-Za-z0-9_-]+/) || [''])[0];
    if (!safeEqual(key, env.INBOX_KEY)) { console.log(`401 ${req.method} (키 불일치)`); return json(req, { error: 'unauthorized' }, 401); }

    if (req.method === 'POST') {
      const items = await readBody(req);
      let stored = 0, ignored = 0;
      for (const it of items) {
        if (!isDividendSms(it.text)) { ignored++; continue; }
        const date = it.date && it.date > 1e12 ? it.date : Date.now();
        const id = `sms:${date}:${crypto.randomUUID().slice(0, 8)}`;
        await env.INBOX.put(id, JSON.stringify({ text: redact(it.text), date }), { expirationTtl: TTL_SECONDS });
        stored++;
      }
      console.log(`POST 저장 ${stored}건 · 배당 문자 아님 ${ignored}건`);   // 내용은 남기지 않고 건수만
      return json(req, { ok: true, stored, ignored });
    }

    if (req.method === 'GET') {
      const out = [];
      let cursor;
      do {
        const list = await env.INBOX.list({ prefix: 'sms:', cursor });
        // 한 건씩 기다리면 190건에 40초가 넘게 걸려 앱이 포기함 → 동시에 읽는다
        const vals = await Promise.all(list.keys.map(k => env.INBOX.get(k.name)));
        list.keys.forEach((k, i) => { if (vals[i]) out.push({ id: k.name, ...JSON.parse(vals[i]) }); });
        cursor = list.list_complete ? null : list.cursor;
      } while (cursor);
      return json(req, { items: out });
    }

    if (req.method === 'DELETE') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(id => id.startsWith('sms:'));
      await Promise.all(ids.map(id => env.INBOX.delete(id)));
      return json(req, { ok: true, deleted: ids.length });
    }

    return json(req, { error: 'method not allowed' }, 405);
  },
};
