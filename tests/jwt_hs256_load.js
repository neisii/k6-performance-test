// 파일명: jwt_hs256_load.js
// 실행 예시:
//   # plain secret
//   k6 run -e BASE_URL=http://localhost:8080 -e JWT_SECRET=dev-secret jwt_hs256_load.js
//   # base64 secret (ex. jjwt Keys.hmacShaKeyFor(Base64.getDecoder().decode(...)) 쓴 경우)
//   k6 run -e BASE_URL=http://localhost:8080 -e JWT_SECRET_B64=ZGV2LXNlY3JldC0xMjM= jwt_hs256_load.js

import http from 'k6/http';
import encoding from 'k6/encoding';
import crypto from 'k6/crypto';
import { check, sleep } from 'k6';

// ===== 설정 =====
export const options = {
  vus: 20,
  duration: '1m',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<800'],
  },
};

function getSecretBytes() {
  if (__ENV.JWT_SECRET_B64) {
    // 서버에서 Base64 디코드해서 SecretKey 만들었다면 이걸로 맞춰야 함
    return encoding.b64decode(__ENV.JWT_SECRET_B64, 'std', 'binary');
  }
  if (__ENV.JWT_SECRET) {
    // plain 텍스트 시크릿(서버에서 바로 바이트로 사용)
    return __ENV.JWT_SECRET; // k6는 string도 허용. 필요 시 Buffer로 바꾸려면 TextEncoder 사용
  }
  throw new Error('JWT_SECRET 또는 JWT_SECRET_B64 환경 변수를 지정하세요.');
}

function b64url(input) {
  return encoding
    .b64encode(input, 'std')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function signHS256(headerObj, payloadObj, secret) {
  const header = b64url(JSON.stringify(headerObj));
  const payload = b64url(JSON.stringify(payloadObj));
  const data = `${header}.${payload}`;
  // crypto.hmac(alg, secret, data, outputEncoding)
  const sig = crypto.hmac('sha256', secret, data, 'binary');
  const sigEnc = b64url(sig);
  return `${data}.${sigEnc}`;
}

// ===== JWT 생성 (네 JwtProvider와 동일한 클레임 구조) =====
function mintJwt({ userId, username, roles = ['USER'], ttlSec = 1800 }) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    sub: username,          // JwtProvider.subject(principal.getUsername())
    userId: userId,         // claim("userId", ...)
    username: username,     // claim("username", ...)
    roles: roles,           // claim("roles", List<String>)
    iat: now,
    exp: now + ttlSec,
    // iss 등 추가 필요하면 여기에
  };
  return signHS256(header, payload, getSecretBytes());
}

// ===== k6 시나리오 =====
export function setup() {
  const base = __ENV.BASE_URL || 'http://localhost:8080';

  // 테스트용 사용자 페이로드 — 필요에 맞게 바꿔
  const token = mintJwt({
    userId: 42,
    username: 'goraeng',
    roles: ['ROLE_USER'], // 스프링 시큐리티에서 보통 ROLE_ 접두어 사용. 네 프로젝트 규칙에 맞춰 수정
    ttlSec: 3600,         // 부하 테스트 중 만료 안 나게 1시간
  });

  return { base, token };
}

export default function (data) {
  const headers = {
    Authorization: `Bearer ${data.token}`,
    'Content-Type': 'application/json',
  };

  // 보호된 엔드포인트 예시들
  const r1 = http.get(`${data.base}/api/auth/me`, { headers });
  check(r1, {
    'me 2xx': (r) => r.status >= 200 && r.status < 300,
  });

  // 필요 시 추가 호출
  // const r2 = http.get(`${data.base}/api/protected/whatever`, { headers });

  sleep(1);
}

