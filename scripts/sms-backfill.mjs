// 휴대폰(USB 연결)의 지난 배당·분배금 문자를 문자 수신함(cloudflare/dividend-inbox)에 한 번에 올린다.
// 이후 앱에서 배당 관리를 열면 비어 있는 달이 자동으로 채워진다.
//
// 준비: 휴대폰 개발자 옵션 → USB 디버깅 켜기, USB로 PC 연결, PC에 adb(Android platform-tools) 설치
// 실행: node scripts/sms-backfill.mjs [--dry-run] [--days 400] [--since 2026-10-01]
//   INBOX_KEY 환경변수 또는 scripts/.inbox-key 파일에 수신함 키 (저장소에 올리지 않음)
//
// 문자는 PC 안에서 먼저 걸러서 배당·분배금 입금 안내만 보낸다. 나머지 문자는 어디에도 저장·전송하지 않는다.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const INBOX_URL = 'https://dividend-inbox.ssangku2.workers.dev/sms';
const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const DAYS = Number(args[args.indexOf('--days') + 1]) || 400;
const SINCE = args.includes('--since') ? Date.parse(args[args.indexOf('--since') + 1]) : null;
const ADB = process.env.ADB || 'adb';

const isDividendSms = t =>
  /배당|분배/.test(t) && /입금|지급/.test(t) && /\d[\d,]*\s*원/.test(t) &&
  t.length < 1200 && !/시황|유의사항|리포트|NEWS/i.test(t);

function adb(...a) {
  return execFileSync(ADB, a, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

// `content query` 출력: "Row: N col=val, col=val, ..." — 마지막 열(body/text)은 쉼표·줄바꿈을 포함할 수 있어
// 행 시작("Row: ")으로 나누고, 마지막 열은 끝까지 통째로 읽는다.
function parseRows(out, cols) {
  const rows = [];
  for (const chunk of out.split(/\r?\n(?=Row: \d+ )/)) {
    const m = chunk.match(/^Row: \d+ ([\s\S]*)$/);
    if (!m) continue;
    let rest = m[1].replace(/\r?\n$/, '');
    const row = {};
    for (let i = 0; i < cols.length; i++) {
      const prefix = `${cols[i]}=`;
      if (!rest.startsWith(prefix)) break;
      rest = rest.slice(prefix.length);
      if (i === cols.length - 1) { row[cols[i]] = rest; break; }
      const next = rest.indexOf(`, ${cols[i + 1]}=`);
      row[cols[i]] = rest.slice(0, next);
      rest = rest.slice(next + 2);
    }
    rows.push(row);
  }
  return rows;
}

// RCS 카드 JSON → 사람이 보는 글 (제목 + 설명). JSON이 아니면 그대로
function rcsText(body) {
  if (!body || body === 'NULL') return '';
  if (!/^\s*\{/.test(body)) return body;
  try {
    const parts = [];
    const walk = o => {
      if (!o || typeof o !== 'object') return;
      if (o.content && typeof o.content === 'object' && (o.content.title || o.content.description)) {
        parts.push([o.content.title, o.content.description].filter(Boolean).join('\n'));
        return;
      }
      Object.values(o).forEach(walk);
    };
    walk(JSON.parse(body));
    return parts.join('\n');
  } catch { return ''; }
}

function readSms(since) {
  // 일반 문자
  const sms = parseRows(adb('shell', 'content', 'query', '--uri', 'content://sms/inbox', '--projection', 'date:body'), ['date', 'body'])
    .map(r => ({ date: Number(r.date), text: r.body || '' }));
  // 장문(LMS/MMS): 본문은 part 테이블의 text 열 (date는 초 단위)
  let mms = [];
  try {
    const heads = parseRows(adb('shell', 'content', 'query', '--uri', 'content://mms/inbox', '--projection', '_id:date'), ['_id', 'date']);
    const parts = parseRows(adb('shell', 'content', 'query', '--uri', 'content://mms/part', '--projection', 'mid:ct:text'), ['mid', 'ct', 'text']);
    const byMid = new Map();
    parts.filter(p => p.ct === 'text/plain' && p.text && p.text !== 'NULL')
      .forEach(p => byMid.set(p.mid, (byMid.get(p.mid) ? byMid.get(p.mid) + '\n' : '') + p.text));
    mms = heads.map(h => ({ date: Number(h.date) * 1000, text: byMid.get(h._id) || '' }));
  } catch (e) {
    console.warn('장문(MMS) 문자를 읽지 못함 — 일반 문자만 처리:', e.message.split('\n')[0]);
  }
  // 채팅+(RCS) 메시지: 미래에셋 등은 2026년 10월부터 배당 안내를 일반 문자 대신 RCS 카드로 보낸다.
  // 삼성 메시지의 content://im/chat 에 있고, 본문은 카드 JSON(content.title/description) 또는 일반 글
  let rcs = [];
  try {
    const out = adb('shell', `content query --uri content://im/chat --projection date:body --where "date>${since}"`);
    rcs = parseRows(out, ['date', 'body']).map(r => ({ date: Number(r.date), text: rcsText(r.body) }));
  } catch (e) {
    console.warn('채팅+(RCS) 메시지를 읽지 못함 — 일반 문자만 처리:', e.message.split('\n')[0]);
  }
  return [...sms, ...mms, ...rcs].filter(m => m.date >= since && m.text);
}

async function main() {
  const key = process.env.INBOX_KEY || (existsSync(path.join(here, '.inbox-key')) ? readFileSync(path.join(here, '.inbox-key'), 'utf8').trim() : '');
  if (!key && !DRY) throw new Error('수신함 키가 없습니다 (INBOX_KEY 환경변수 또는 scripts/.inbox-key)');

  try { adb('get-state'); } catch { throw new Error('휴대폰이 연결되지 않았습니다. USB 디버깅을 켜고 연결한 뒤, 휴대폰에 뜨는 "USB 디버깅 허용"을 눌러 주세요.'); }

  const since = SINCE || Date.now() - DAYS * 24 * 3600 * 1000;
  const all = readSms(since);
  const picked = all.filter(m => isDividendSms(m.text)).sort((a, b) => a.date - b.date);
  console.log(`${new Date(since).toLocaleDateString('ko-KR')} 이후 문자 ${all.length}건 중 배당·분배금 입금 문자 ${picked.length}건`);
  picked.forEach(m => console.log(` - ${new Date(m.date).toLocaleDateString('ko-KR')} ${m.text.replace(/\s+/g, ' ').slice(0, 70)}`));
  if (DRY || !picked.length) return;

  for (let i = 0; i < picked.length; i += 50) {
    const res = await fetch(INBOX_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Inbox-Key': key },
      body: JSON.stringify({ items: picked.slice(i, i + 50) }),
    });
    if (!res.ok) throw new Error(`수신함 전송 실패 ${res.status}: ${await res.text()}`);
    console.log('전송:', await res.json());
  }
  console.log('완료 — 휴대폰에서 배당 관리를 열면 비어 있는 달이 채워집니다.');
}

main().catch(e => { console.error('오류:', e.message); process.exit(1); });
