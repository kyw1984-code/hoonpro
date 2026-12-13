# Mainplace connector (vendored)

vendored from kyw1984-code/workplace packages/connector @ fb88e8d — replace with the npm package once published

허브 저장소(`kyw1984-code/workplace`)의 `packages/connector/src`를 그대로 옮긴 것이다.
`@mainplace/connector`가 npm에 올라오면 이 폴더를 지우고 패키지를 설치한 뒤
`lib/mainplace/manifest.ts`, `api/admin.ts`, `tests/mainplace*.test.ts`의 import 경로만 바꾼다.

**이 폴더의 파일은 고치지 않는다.** 사이트에 맞추는 일은 `lib/mainplace/manifest.ts`에서 한다.
규격은 허브 저장소의 `docs/connector-spec.md`.

## 원본과 다른 곳

로직은 같다. 이 저장소에서 돌아가게 하려고 바꾼 것은 둘뿐이다.

1. **상대 경로 import에 `.js` 확장자를 붙였다** (`"./protocol"` → `"./protocol.js"`, 모든 파일).
   이 저장소는 ESM(`"type": "module"`)이라 Vercel 함수에서 확장자 없는 상대 경로를 못 찾는다.
2. **`core.ts`: `if (!auth.ok)` → `if (auth.ok === false)`** (한 줄).
   이 저장소의 `tsconfig.json`은 `strict`가 꺼져 있어, `!auth.ok`로는 타입이 좁혀지지 않아
   `tsc --noEmit`이 실패한다. 실행 결과는 같다.

`adapters/next.ts`는 이 사이트에서 쓰지 않지만 원본과 맞춰 두려고 함께 가져왔다.
의존성은 `jose` 하나다.
