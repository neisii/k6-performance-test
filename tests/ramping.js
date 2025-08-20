import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

export const options = {
  scenarios: {
    ramp_api: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 20 },  // 0 -> 20 VU
        { duration: '3m', target: 50 },  // 20 -> 50 VU
        { duration: '2m', target: 0 },   // 50 -> 0
      ],
      gracefulRampDown: '30s',
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800', 'p(99)<1500'],
  },
};

export function setup() {
  // 토큰 발급 로직 재사용 가능
  const res = http.post(`${BASE_URL}/auth/test-login`, JSON.stringify({
    username: 'loadtest@local', password: 'dummy'
  }), { headers: { 'Content-Type': 'application/json' }});
  const token = res.json('accessToken');
  return { token };
}

export default function (data) {
  const headers = { Authorization: `Bearer ${data.token}` };

  // 예: 인기 목록 폴링 대체 (실부하 패턴 반영)
  const r1 = http.get(`${BASE_URL}/api/debate-rooms/all?size=20&page=0`, { headers });
  check(r1, { 'list ok': r => r.status === 200 });

  // 예: 상세 조회
  const id = Math.floor(Math.random() * 1000) + 1;
  const r2 = http.get(`${BASE_URL}/api/debate-rooms/${id}`, { headers });
  check(r2, { 'detail ok or 404': r => r.status === 200 || r.status === 404 });

  sleep(1);
}

