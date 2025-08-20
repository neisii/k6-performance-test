import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';
import { Rate } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const TOKEN = __ENV.K6_TOKEN || '';

const okRate = new Rate('ok_rate');        // 2xx/3xx만 성공으로 카운트
const s5xxRate = new Rate('server_error'); // 5xx만 카운트

const endpoints = new SharedArray('endpoints', function () {
//  const text = open('../data/endpoints.csv'); // METHOD,PATH
  const text = open('../data/endpoints-get.csv'); // METHOD,PATH
  const lines = text.trim().split('\n').slice(1);
  return lines.map(l => {
    const [method, path] = l.split(',').map(s => s.trim());
    return { method, path };
  });
});

export const options = {
  vus: 1000, // 동시 실행 요청 수
  duration: '1m',
  thresholds: {
    // 운영 품질지표는 커스텀 ok_rate로 본다
    'ok_rate': ['rate>0.98'],
    // 서버측 에러율은 별도로 감시
    http_req_failed: ['rate<0.01'],
    // 참고로 http_req_failed 임계치는 잠시 끄거나 느슨하게 해도 됨
    // 'http_req_failed': ['rate<0.50'],
  },
};

export default function () {
  const { method, path } = endpoints[Math.floor(Math.random() * endpoints.length)];
  const url = BASE_URL + replacePlaceholders(path);
  const headers = TOKEN ? { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };

  let res;
  switch (method.toUpperCase()) {
    case 'GET':
      res = http.get(url, { headers });
      break;
    case 'POST':
      res = http.post(url, JSON.stringify(sampleBody(path)), { headers });
      break;
    case 'PUT':
      res = http.put(url, JSON.stringify(sampleBody(path)), { headers });
      break;
    case 'PATCH':
      res = http.patch(url, JSON.stringify(sampleBody(path)), { headers });
      break;
    case 'DELETE':
      res = http.del(url, null, { headers });
      break;
    default:
      return;
  }

  const is2xx3xx = res.status >= 200 && res.status < 400;
  const is5xx = res.status >= 500;

  okRate.add(is2xx3xx);
  s5xxRate.add(is5xx);

  check(res, { 'status OK-ish': r => r.status >= 200 && r.status < 500 });
  sleep(0.2);
}

function replacePlaceholders(p) {
  // {id}, {userId} 같은 플레이스홀더를 랜덤 값으로 치환
  return p.replace(/\{[a-zA-Z0-9_]+\}/g, () => String(Math.floor(Math.random() * 1000) + 1));
}

function sampleBody(path) {
  // 엔드포인트별 바디 템플릿을 간단히 분기
  if (path.includes('/api/users')) return { name: 'k6-user', email: `k6_${__VU}_${Date.now()}@local` };
  return {};
}
