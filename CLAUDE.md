# 훈프로 AI (hoonproai.com)

Vite + React 화면(`src/`)과 Vercel 함수(`api/*.ts`), Supabase(DB)로 된 쿠팡 판매자 도구다.

## 확인 명령

```sh
npm run lint    # tsc --noEmit
npm test        # tsx --test tests/*.test.ts
npm run build   # vite build
```

## 알아 둘 것

- **Vercel 함수는 12개까지다.** `api/` 아래 파일 하나가 함수 하나다(지금 10개). 새 주소가 필요하면 파일을 늘리지 말고 기존 함수에 `action`으로 넣는다.
- `api/`와 `lib/`는 ESM으로 돈다. 상대 경로 import에는 `.js` 확장자를 붙인다. 빠지면 함수가 통째로 죽는다.
- DB 변경은 `supabase-schema.sql` 끝에 이어 적고, 운영 DB에는 운영자가 직접 실행한다.
- **카드 청구는 결제 줄을 먼저 만들고 한다**(`openPayment` → `tossCharge` → `closePayment`). 토스 답을 못 받은 결제를 실패로 적거나 곧바로 새로 청구하면 두 번 결제된다 — `src/lib/billingSafety.ts`. 결제 핸들러를 고치면 `tests/billingFlow.test.ts`(가짜 토스·DB로 핸들러째 돌린다)에 경우를 더한다.

## Mainplace 연결부

Mainplace 허브(여러 사이트를 한곳에서 살피는 관리 화면)가 이 사이트의 상태와 지표를 읽고, 공통 값(사업자 정보, 바닥글 링크)을 보내는 창구다.

- 주소: `GET|POST /api/mainplace` → `vercel.json`의 rewrites가 `/api/admin?action=mainplace`로 돌린다(함수 개수를 늘리지 않으려고).
- 매니페스트: `lib/mainplace/manifest.ts` — 허브에 내보내는 지표·처리할 일·상태 점검과, 받는 공통 값이 여기 정의돼 있다.
- 실제 연결: `api/admin.ts`의 `mainplaceSources` — 관리자 화면이 쓰는 핸들러를 그대로 불러 응답을 옮겨 담는다. 계산을 새로 만들지 않는다.
- 연결부 코드: `lib/mainplace/connector/` — 허브 저장소에서 가져온 것이라 고치지 않는다(폴더의 README 참고).
- 인증: 허브가 서명한 요청만 받는다. 환경변수 `MAINPLACE_SITE_ID`, `MAINPLACE_PUBLIC_KEY`가 없으면 POST는 전부 503으로 거절된다. 급히 끊으려면 `MAINPLACE_PUBLIC_KEY`를 지우고 다시 배포한다.
- 밖으로 나가는 것은 합계와 건수뿐이다. 회원 이름·이메일·전화, 결제 건별 내역은 내보내지 않는다.
- 허브가 요청한 변경은 `mainplace_audit` 표에 `mainplace:<운영자 이메일>`로 남는다.

**새 관리 항목이나 지표를 만들면 Mainplace 매니페스트(`lib/mainplace/manifest.ts`)에도 추가한다.** 크론을 추가하면 `src/lib/cronHeartbeat.ts`의 `CRON_JOBS`에 넣는다 — 상태 점검이 그 목록을 따른다.
