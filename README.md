# 🎯 우리반 라이브 경매

## 🎮 게임하러 가기
**https://kg4909-design.github.io/class-auction/**

(선생님 화면: 위 주소 → 「경매 방 만들기」 / 학생 화면: 선생님이 알려 주는 4자리 방 코드 입력)

## 소개
교실 수업·놀이용 실시간 경매 웹앱입니다. 블라인드 상자, 카운트다운 입찰, 코인 보너스, 화이트 엘리펀트 순서 정하기를 지원합니다.
- 학생 명단을 붙여 넣거나 명렬표 파일(PDF·한글·텍스트)을 불러오면 번호와 이름이 자동으로 만들어집니다.
- 선생님 화면에 학생 접속 QR이 있어 태블릿·휴대폰 카메라로 바로 입장합니다.
- 선생님은 TV·큰 화면, 학생은 태블릿·휴대폰으로 참여합니다.
- 실시간 연결은 Firebase Realtime Database를 사용합니다. `index.html` 위쪽의 `FIREBASE_CONFIG`에 값을 넣어야 여러 기기가 연결됩니다. (비워 두면 연습용 데모 모드만 동작)

만든이: 배우자교실

## 실시간 서버 (Cloudflare)
동시 접속 제한 없이 쓰려고 방마다 Cloudflare Durable Object 가 경매를 들고 있는 구조입니다(`server/` 폴더).
- 배포: 저장소 Settings → Secrets 에 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 를 등록한 뒤 Actions 탭 → **Deploy server** → Run workflow.
- 서버 주소: `https://class-auction-rt.kimsky4409.workers.dev` (`index.html` 의 `CF_URL`). 서버가 없거나 닿지 않으면 앱이 자동으로 Firebase(옛 방식)로 동작합니다.
- 방 데이터는 7일 동안 변화가 없으면 서버가 스스로 지웁니다.
