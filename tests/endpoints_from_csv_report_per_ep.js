import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Counter } from 'k6/metrics';

/**
 * ENV
 * BASE_URL   : http://localhost:8080 (기본)
 * K6_TOKEN   : Bearer 토큰 (예: ey...)
 * ONLY_METHOD: 특정 메서드만(예: GET) — 비우면 CSV대로
 * CSV_PATH   : ../data/endpoints.csv (헤더: METHOD,PATH)
 * VUS        : 10
 * DURATION   : 1m
 * SLEEP      : 0.2
 */
const BASE_URL    = __ENV.BASE_URL   || 'http://localhost:8080';
const TOKEN       = __ENV.K6_TOKEN   || '';
const ONLY_METHOD = (__ENV.ONLY_METHOD || '').toUpperCase();
const CSV_PATH    = __ENV.CSV_PATH   || '../data/endpoints.csv';
const VUS         = Number(__ENV.VUS || 10);
const DURATION    = __ENV.DURATION   || '1m';
const SLEEP_SEC   = Number(__ENV.SLEEP || 0.2);

// 품질 지표
const okRate      = new Rate('ok_rate');       // 2xx/3xx 성공률
const serverError = new Rate('server_error');  // 5xx 비율

// 참고 카운터(총합 지표 확인용)
const status2xx = new Counter('status_2xx');
const status3xx = new Counter('status_3xx');
const status4xx = new Counter('status_4xx');
const status5xx = new Counter('status_5xx');
const status0xx = new Counter('status_0xx'); // For network errors, etc.

// ===== init: CSV 로드 (options 설정보다 먼저 와야 함) =====
const CSV_TEXT = safeOpen(CSV_PATH);
const ALL_ENDPOINTS = parseCsv(CSV_TEXT);
const ENDPOINTS = ONLY_METHOD
  ? ALL_ENDPOINTS.filter(e => e.method === ONLY_METHOD)
  : ALL_ENDPOINTS;

// ===== 임계치 (반드시 CSV 로드 이후에 와야 함) =====
// 각 엔드포인트(태그)별로 상세 데이터를 수집하기 위해 동적으로 임계치 설정
function getDynamicThresholds() {
  const thresholds = {
    ok_rate: ['rate>0.98'],
    server_error: ['rate<0.01'],
  };
  const allNames = new Set(ALL_ENDPOINTS.map(e => tagName(e.method, e.path)));
  for (const name of allNames) {
    // k6가 태그별로 데이터를 집계하도록 더미 임계치를 추가합니다.
    // 태그 값에 공백이 있을 수 있으므로 따옴표로 감싸줍니다.
    thresholds[`status_2xx{name:"${name}"}`] = ['count>=0'];
    thresholds[`status_3xx{name:"${name}"}`] = ['count>=0'];
    thresholds[`status_4xx{name:"${name}"}`] = ['count>=0'];
    thresholds[`status_5xx{name:"${name}"}`] = ['count>=0'];
    thresholds[`status_0xx{name:"${name}"}`] = ['count>=0'];
  }
  return thresholds;
}

export const options = {
  vus: VUS,
  duration: DURATION,
  thresholds: getDynamicThresholds(),
};

// ===== Setup: 유효 ID 목록 미리 가져오기 =====
export function setup() {
  console.log('== Setup: Fetching debate room IDs ==');
  const url = `${BASE_URL}/api/debate-rooms/all`;
  const headers = TOKEN ? { headers: { Authorization: `Bearer ${TOKEN}` } } : {};
  const res = http.get(url, headers);

  if (res.status !== 200) {
    throw new Error(`Failed to fetch room IDs, status: ${res.status}, body: ${res.body}`);
  }

  const roomIds = res.json().map(room => room.roomId);
  if (!roomIds || roomIds.length === 0) {
    throw new Error('No room IDs found from /api/debate-rooms/all');
  }

  console.log(`Found ${roomIds.length} room IDs to use in test.`);
  return { roomIds: roomIds };
}


// 엔드포인트별 상태 집계(우리 직접 관리 → 버전 의존X)
const STATS = Object.create(null); // STATS[name] = { s2xx, s3xx, s4xx, s5xx }

// ===== 유틸 =====
function safeOpen(path) {
  try { return open(path); } 
  catch (e) {
    console.error(`open(${path}) 실패: ${String(e)}`);
    return 'METHOD,PATH\n'; // 빈 CSV로 대체
  }
}

function parseCsv(text) {
  const lines = String(text || '').trim().split('\n');
  if (lines.length <= 1) return [];
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let [method, path] = line.split(',');
    method = cleanCsvCell(method);
    path   = cleanCsvCell(path);
    if (!method || !path) continue;
    out.push({ method: method.toUpperCase(), path });
  }
  return out;
}
function cleanCsvCell(s) {
  const v = String(s ?? '').trim();
  return v.replace(/^"+"|"+$/g, '');
}

function tagName(method, rawPath) {
  return `${String(method || '').toUpperCase()} ${String(rawPath || '')}`;
}

function recordStatus(name, status) {
  // 반드시 문자열 보장
  name = String(name || 'UNKNOWN');
  const t = { name }; // ← 여기! 태그로 name을 박아줌

  if (status >= 500) { status5xx.add(1, t); serverError.add(1); }
  else if (status >= 400) { status4xx.add(1, t); }
  else if (status >= 300) { status3xx.add(1, t); }
  else if (status >= 200) { status2xx.add(1, t); }
  else { status0xx.add(1, t); } // Catch-all for status 0, etc.

  // okRate / serverError는 위에서 그대로 유지
}

// ===== 메인 루프 =====
export default function (data) { // data 인자 추가
  if (!ENDPOINTS.length) { sleep(SLEEP_SEC); return; }

  const ep = ENDPOINTS[Math.floor(Math.random() * ENDPOINTS.length)];
  const method = (ep.method || 'GET').toUpperCase();

  // 아직은 GET만 활성화 (POST/PUT은 바디 매핑 후 확장)
  if (method !== 'GET') { sleep(SLEEP_SEC); return; }

  const pathRaw = ep.path;
  let path = pathRaw;

  // {roomId} 또는 {roomUUID}가 포함된 경로를 위한 ID 치환
  if (path.includes('{roomId}') || path.includes('{roomUUID}')) {
    if (data.roomIds && data.roomIds.length > 0) {
      const randomId = data.roomIds[Math.floor(Math.random() * data.roomIds.length)];
      path = path.replace(/\{roomId\}|\{roomUUID\}/g, randomId);
    } else {
      console.log('WARN: No room IDs available from setup, skipping request for ' + pathRaw);
      sleep(SLEEP_SEC);
      return;
    }
  }

  const url = BASE_URL + path;

  const headers = TOKEN
    ? { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json' };

  const name = tagName(method, pathRaw); // 보고용: 원본 path 기준
  const res = http.get(url, { headers, tags: { name } });

  const isOk = res.status >= 200 && res.status < 400;
  okRate.add(isOk);
  serverError.add(res.status >= 500);
  recordStatus(name, res.status);

  check(res, { 'status OK-ish': () => isOk });
  sleep(SLEEP_SEC);
}

// ===== 리포트 (외부 라이브러리 없이 자체 생성) =====
export function handleSummary(data) {
  // 메트릭에서 태그별 카운트 읽어와서 합치기
  const by2 = readCountsByNameFromMetric(data, 'status_2xx');
  const by3 = readCountsByNameFromMetric(data, 'status_3xx');
  const by4 = readCountsByNameFromMetric(data, 'status_4xx');
  const by5 = readCountsByNameFromMetric(data, 'status_5xx');
  const by0 = readCountsByNameFromMetric(data, 'status_0xx');
  const dropped = data.metrics.dropped_iterations ? data.metrics.dropped_iterations.values.count : 0;

  const csv = buildCsvFromTaggedCounts(by2, by3, by4, by5, by0);
  const html = buildSimpleHtmlReportFromTagged(by2, by3, by4, by5, by0, dropped);

  let json = '{}';
  try { json = JSON.stringify(data, null, 2); } catch (_) {}

  return {
    'out/status-by-endpoint.csv': csv,
    'out/summary.html': html,
    'out/summary.json': json,
  };
}

function readCountsByNameFromMetric(data, metricName) {
  const out = {}; // name -> count
  if (!data || !data.metrics) return out;

  const prefix = `${metricName}{`; // e.g., "status_2xx{"

  for (const key in data.metrics) {
    if (key.startsWith(prefix)) {
      const metric = data.metrics[key];
      const nameMatch = key.match(/name:\"([^\"]+)\"/);
      if (nameMatch && nameMatch[1]) {
        const name = nameMatch[1];
        const count = metric.values ? (metric.values.count || 0) : 0;
        out[name] = count;
      }
    }
  }
  return out;
}

function extractNameFromComboKey(combo) {
  // 지원: 'name=GET /x', 'name:"GET /x"', '{name:GET /x,...}', 'name=GET /x,foo=bar'
  const s = String(combo);
  // 따옴표 포함 패턴
  let m = s.match(/name\s*[:=]\s*\"([^\"]+)\"/);
  if (m && m[1]) return m[1];
  // 따옴표 없는 패턴
  m = s.match(/name\s*[:=]\s*([^,}]+)/);
  if (m && m[1]) return m[1].trim();
  return null;
}

function buildCsvFromTaggedCounts(by2, by3, by4, by5, by0) {
  const names = new Set([
    ...Object.keys(by2), ...Object.keys(by3),
    ...Object.keys(by4), ...Object.keys(by5), ...Object.keys(by0),
  ]);
  const rows = ['name,2xx,3xx,4xx,5xx,failed'];
  [...names].sort().forEach(n => {
    rows.push(`${n},${by2[n] || 0},${by3[n] || 0},${by4[n] || 0},${by5[n] || 0},${by0[n] || 0}`);
  });
  return rows.join('\n') + '\n';
}

function buildSimpleHtmlReportFromTagged(by2, by3, by4, by5, by0, dropped) {
  const names = new Set([
    ...Object.keys(by2), ...Object.keys(by3),
    ...Object.keys(by4), ...Object.keys(by5), ...Object.keys(by0),
  ]);
  let t2=0,t3=0,t4=0,t5=0,t0=0;
  [...names].forEach(n => {
    t2 += by2[n] || 0; t3 += by3[n] || 0; t4 += by4[n] || 0; t5 += by5[n] || 0; t0 += by0[n] || 0;
  });
  const total = t2+t3+t4+t5+t0;
  const okPct = total ? (((t2+t3)/total)*100).toFixed(2) : '0.00';
  const s5Pct = total ? ((t5/total)*100).toFixed(2) : '0.00';
  const failPct = total ? ((t0/total)*100).toFixed(2) : '0.00';

  const rows = [...names].sort().map(n => {
    return `<tr>\n      <td>${escapeHtml(n)}</td>\n      <td class="num">${by2[n] || 0}</td>\n      <td class="num">${by3[n] || 0}</td>\n      <td class="num">${by4[n] || 0}</td>\n      <td class="num">${by5[n] || 0}</td>\n      <td class="num">${by0[n] || 0}</td>\n    </tr>`;
  }).join('\n');

  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>k6 Summary</title>\n<style>\nbody{font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;margin:24px}\nh1{margin:0 0 8px}.kv{margin:6px 0}.muted{color:#666;font-size:12px}\ntable{border-collapse:collapse;width:100%;margin-top:16px}\nth,td{border:1px solid #ddd;padding:8px}th{background:#f7f7f7;text-align:left}td.num{text-align:right}\n</style></head>\n<body>\n<h1>k6 Summary</h1>\n<div class="kv"><b>Total requests</b>: ${total}</div>\n<div class="kv"><b>Dropped iterations</b>: ${dropped}</div>\n<div class="kv"><b>OK rate (2xx/3xx)</b>: ${okPct}%</div>\n<div class="kv"><b>5xx rate</b>: ${s5Pct}%</div>\n<div class="kv"><b>Other failed rate</b>: ${failPct}%</div>\n<div class="kv muted">VUs=${VUS}, Duration=${escapeHtml(DURATION)}, CSV=${escapeHtml(__ENV.CSV_PATH||"../data/endpoints.csv")}</div>\n<table><thead><tr><th>Endpoint (name tag)</th><th>2xx</th><th>3xx</th><th>4xx</th><th>5xx</th><th>Failed</th></tr></thead>\n<tbody>${rows}</tbody></table>\n</body></html>`;
}

function escapeHtml(s){
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
                  .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
