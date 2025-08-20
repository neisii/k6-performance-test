import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';

// 패턴 A: 환경변수 토큰 사용
const ENV_TOKEN = __ENV.K6_TOKEN;

// 패턴 B: setup에서 발급받을 때 토큰 저장
export function setup() {
  if (ENV_TOKEN) {
    return { token: ENV_TOKEN }; // 환경변수 우선
  }
  // 테스트용 로그인: 응답이 {accessToken: "..."} 형태라고 가정
  const res = http.post(`${BASE_URL}/auth/test-login`, JSON.stringify({
    username: 'loadtest@local', password: 'dummy'
  }), { headers: { 'Content-Type': 'application/json' }});

  const ok = check(res, { 'login 200': r => r.status === 200 });
  if (!ok) {
    throw new Error(`Login failed: ${res.status} ${res.body}`);
  }
  const token = res.json('accessToken');
  return { token };
}

export const options = {
  vus: 5,
  duration: '30s',
  thresholds: {
    http_req_failed: ['rate<0.01'],     // 실패율 < 1%
    http_req_duration: ['p(95)<500'],   // 95% < 500ms
  },
};

export default function (data) {
  const token = data.token;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // 샘플 엔드포인트 호출
  let res = http.get(`${BASE_URL}/api/health`, { headers });
  check(res, { 'health 200': r => r.status === 200 });

  // 필요 시 POST 예시
  res = http.post(`${BASE_URL}/api/users`, JSON.stringify({ name: 'k6-user' }), { headers });
  check(res, { 'create 201/200': r => r.status === 201 || r.status === 200 });

  sleep(1);
}

