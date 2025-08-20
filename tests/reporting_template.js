import http from 'k6/http';
import { check, sleep, group } from 'k6';
import { htmlReport } from 'https://jslib.k6.io/k6-summary/0.0.4/index.js';
import { jUnit } from 'https://jslib.k6.io/k6-summary/0.0.4/junit.js';

// ====== 환경변수 ======
const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const ENV_TOKEN = __ENV.K6_TOKEN || ''; // 있으면 그대로 사용
const TEST_LOGIN_PATH = __ENV.TEST_LOGIN_PATH || '/auth/test-login'; // 없으면 사전 토큰 사용
const TEST_LOGIN_BODY = __ENV.TEST_LOGIN_BODY || JSON.stringify({ username: 'loadtest@local', password: 'dummy' });

// ====== 옵션(부하 시나리오 + 임계치) ======
export const options = {
  scenarios: {
    smoke: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '15s', target: 5 },
        { duration: '30s', target: 10 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '10s',
    },
  },
  // 태그 기반 임계치: 엔드포인트별(name 태그)로도 줄 수 있음
  thresholds: {
    'http_req_failed': ['rate<0.01'],
    'http_req_duration': ['p(95)<800', 'p(99)<1500'],

    // 예) 특정 엔드포인트의 p95 제약
    'http_req_duration{name:GET /api/health}': ['p(95)<300'],
  },
  // CLI에서 --summary-trend-stats=p(90),p(95),avg,min,max 같은 옵션도 사용 가능
};

// ====== 공용 헤더 빌더 ======
function authHeaders(token) {
  return { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

// ====== 토큰 준비 (setup에서 1회 실행) ======
export function setup() {
  if (ENV_TOKEN) {
    return { token: ENV_TOKEN };
  }
  const res = http.post(`${BASE_URL}${TEST_LOGIN_PATH}`, TEST_LOGIN_BODY, { headers: { 'Content-Type': 'application/json' } });
  const ok = check(res, { 'login 200': r => r.status === 200 });
  if (!ok) throw new Error(`Login failed: ${res.status} ${res.body}`);
  const token = res.json('accessToken') || res.json('token') || res.json('jwt');
  if (!token) throw new Error('Token not found in login response');
  return { token };
}

// ====== 실제 시나리오 ======
export default function (data) {
  const token = data.token;
  // name 태그를 명시적으로 부여하면 리포트에서 엔드포인트별 집계가 깔끔하게 나온다.
  group('read-only flows', () => {
    let r1 = http.get(`${BASE_URL}/api/health`, { tags: { name: 'GET /api/health' } });
    check(r1, { 'health 200': r => r.status === 200 });

    let r2 = http.get(`${BASE_URL}/api/users?page=0&size=10`, {
      ...authHeaders(token),
      tags: { name: 'GET /api/users' },
    });
    check(r2, { 'users list ok': r => r.status === 200 });
  });

  group('write flows', () => {
    const body = JSON.stringify({ name: `k6_${__VU}_${Date.now()}` });
    let r3 = http.post(`${BASE_URL}/api/users`, body, {
      ...authHeaders(token),
      tags: { name: 'POST /api/users' },
    });
    check(r3, { 'create 2xx': r => r.status === 200 || r.status === 201 || r.status === 409 /* idempotency 대비 */ });
  });

  sleep(1);
}

// ====== 리포트 파일 생성 (외부 시스템 無) ======
export function handleSummary(data) {
  // 간단 CSV 생성: 엔드포인트(name 태그)별 성능 지표 요약
  const csv = buildCsvByName(data);

  return {
    'out/summary.json': JSON.stringify(data, null, 2),             // 전체 원시 요약 (머신가독)
    'out/summary.html': htmlReport(data),                          // 보기 좋은 HTML
    'out/summary-junit.xml': jUnit(data),                          // CI 연동용 JUnit
    'out/endpoint-stats.csv': csv,                                 // 사람이 엑셀로 보기 쉬운 CSV
  };
}

// name 태그 기준으로 p50/p95/p99/avg/count/failed 비율을 뽑아 간단 CSV로 만든다
function buildCsvByName(data) {
  const trends = extractHttpReqDurationByName(data);
  const failed = extractFailedByName(data);

  const header = 'name,p50_ms,p95_ms,p99_ms,avg_ms,count,failed_rate\n';
  const lines = [];

  for (const name of Object.keys(trends)) {
    const t = trends[name];
    const f = failed[name] || { count: 0, total: t.count, rate: 0 };
    lines.push([
      name,
      (t.p(50) || 0).toFixed(2),
      (t.p(95) || 0).toFixed(2),
      (t.p(99) || 0).toFixed(2),
      (t.avg || 0).toFixed(2),
      t.count || 0,
      f.rate.toFixed(6),
    ].join(','));
  }
  return header + lines.sort().join('\n') + '\n';
}

// k6 summary 객체에서 name 태그별 http_req_duration 통계를 뽑아오기
function extractHttpReqDurationByName(data) {
  // data.metrics['http_req_duration'] 안에 values만 있고, 태그별 분리는 기본 summary에 직접 노출되지 않아
  // 대신 data.root_group 내 request 별로 end_of_test_stats가 name 태그 단위로 존재함
  const map = {};
  walk(data.root_group, (req) => {
    const s = req.stats;
    if (!s || !req.name) return;
    // req.name은 우리가 tags.name으로 지정한 문자열
    map[req.name] = {
      count: s.count,
      avg: s.avg,       // ms
      p: (q) => (s[`p(${q})`] ?? null),
    };
  });
  return map;
}

function extractFailedByName(data) {
  const map = {};
  walk(data.root_group, (req) => {
    const s = req.stats;
    if (!s || !req.name) return;
    const total = s.count || 0;
    const fails = (req.checks || []).reduce((acc, c) => acc + (c.fails || 0), 0);
    const rate = total ? (fails / total) : 0;
    map[req.name] = { total, count: fails, rate };
  });
  return map;
}

function walk(group, fn) {
  // group.groups: 하위 그룹, group.checks: 체크 요약, group.name
  // group.endpoints: 요청 단위의 요약이 아니라, group 내 steps로 요청이 들어감
  // k6 0.50 기준 data.root_group.groups[*].groups[*].checks / stats 구조를 순회
  if (!group) return;
  if (group.name && group.stats) fn(group);
  if (group.groups) group.groups.forEach(g => walk(g, fn));
}

