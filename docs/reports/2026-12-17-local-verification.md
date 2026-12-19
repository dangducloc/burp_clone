# Báo cáo hiện trạng và kiểm thử lab local — 2026-12-17

## 1. Phạm vi và kết luận

- **Baseline:** commit `fd35d19` (`[~] document stage 4 workflows`) cùng các thay đổi chưa commit được nêu ở mục 6.
- **Môi trường:** Windows, Node.js `24.14.1`, pnpm `10.33.3`, Docker Engine `29.9.2`.
- **Phạm vi được phép:** chỉ lab local của repository và fixture loopback do chính demo tạo.
  - Juice Shop: `http://127.0.0.1:3000`.
  - DVWA: `http://127.0.0.1:4280`.
  - Không quét hay gửi request tấn công đến mục tiêu bên ngoài.
- **Kết luận:** burpclone đang ở trạng thái **feature-complete beta**. Toàn bộ test tự động, acceptance demo và các chuỗi kiểm thử lab đã chạy trong đợt này đều đạt sau khi sửa hai race condition ở SPA discovery.
- **Kết quả cuối:** **559/559 test trên 55 file PASS**, Biome lint PASS, TypeScript/JSDoc typecheck PASS.

Đợt này xác nhận các chức năng đã triển khai và kiểm tra một số luồng trọng yếu trên lab thật; không tuyên bố đã kiểm thử toàn diện mọi tính năng hoặc đủ tiêu chuẩn production-hardened.

---

## 2. Những gì đã đạt được

### 2.1 Core Burp-style workbench

- HTTP/1.1 và HTTPS MITM, lưu raw bytes trước khi parse; parser/serializer byte-exact cho HTTP/1.1.
- HTTP/2 bridge/translation với nhãn `fidelity = reconstructed`, WebSocket passthrough và frame history.
- Isolated Chromium, raw CDP, browser/flow correlation và MV3 browser bridge.
- 13 công cụ UI: Cases, History, Scope, Match & Replace, Intercept, Repeater, Intruder, Decoder, Browser, Macros, Sitemap, Comparer và OAST.
- Repeater/Intruder dùng chung sender với proxy; có scope, flow recording, audit, redirect policy và cancellation.
- HAR import, passive checks, curl/Python export, project snapshot/restore và portable bundle.

### 2.2 Phase 2 — safety, protocol và data integrity

- **Stage 0 / Gate A:** macro chạy đúng một lần mỗi Repeater Send; bỏ credential khi redirect sang origin khác; xác thực REST/WS local bằng per-run credential; kiểm soát Host/Origin; network budget, audit và cancellation dùng chung một execution context.
- **Stage 1 / Gate B:** thống nhất response semantics cho `1xx`, `HEAD`, `204`, `304` và chunk extension; giới hạn I/O/decompression; hook được nối ở production composition root; scope verdict của engine là nguồn chân lý cho UI.
- **Stage 2 / Gate C:** versioned project snapshot, merge bảo toàn evidence; MCP output có giới hạn và hỗ trợ body range/base64/JSON Pointer; History dùng summary query, pagination và event coalescing; packaged browser smoke đã được ghi nhận.
- **Hiệu năng đã ghi trong tài liệu trước đó:** 10k flows, trang 500 scalar khoảng 2.91 ms p95, RSS khoảng 250 MiB và proxy-added p95 loopback tuần tự khoảng 0.75 ms. Các số này **không được chạy lại** trong đợt này.

### 2.3 Case Files / Evidence Graph

- Investigation, evidence link và flow relation được lưu bền vững.
- Luồng baseline → proof → explicit retest → verdict → Markdown export.
- Evidence có thể đến từ flow, passive finding, OAST, DOM sink hoặc Repeater POC.
- Snapshot v2 remap ID và giữ nguyên case/evidence/relation khi merge.
- Markdown export chỉ chứa metadata và SHA-256; không xuất raw body, credential header, DOM value hay OAST header.

### 2.4 Advanced discovery và authorization

- SPA discovery dùng Chromium/CDP chuyên biệt, không click và không submit form.
- Chỉ tiếp tục request cùng origin và trong scope; request ngoài scope hoặc vượt budget bị chặn.
- Authorization matrix replay anonymous và các role được chỉ định qua shared sender; kết quả và report không chứa credential.
- MCP hiện có **34 tool**, gồm read/discovery, guarded send, Case Files, SPA discovery, authorization matrix và code mode.

---

## 3. Kết quả kiểm thử tự động và acceptance demo

| Nhóm kiểm thử | Kết quả | Bằng chứng chính |
|---|---:|---|
| Full Vitest suite | **559/559 PASS**, 55 file | `.tmp/test-20261217-final.log` |
| Biome lint | PASS, 307 file | `.tmp/lint-20261217-final.log` |
| `tsc --noEmit` | PASS | `.tmp/typecheck-20261217-final.log` |
| Stage 0 safety demo | **12/12 PASS** | macro exactly-once, redirect credential stripping, REST/WS auth, zero-send code mode, audit/cancellation |
| Stage 1 protocol/composition demo | **13/13 PASS** | `1xx`, `HEAD`, chunk extension, runtime credential, Repeater/Macro/Intruder hooks |
| Stage 3 Case Files demo | PASS | 1 investigation, 3 evidence links, 1 relation được giữ sau snapshot merge |
| Stage 4 real-Chromium SPA demo | PASS sau sửa | 2 page, 5 allowed request, 1 out-of-scope request bị chặn |

Các demo dùng database/thư mục tạm và tự dọn browser, server, process con sau khi chạy.

---

## 4. Kiểm thử trên Juice Shop và DVWA thật

### 4.1 Khả dụng của lab

Cả hai container khởi động thành công; Juice Shop `/` và DVWA `/login.php` đều trả **HTTP 200** trước khi kiểm thử.

### 4.2 MCP code mode trên Juice Shop — 8/8 PASS

Script: `docs/demos/code-mode-lab-verify.mjs`.

1. `check_scope` nhận đúng Juice Shop trong scope.
2. Crawl qua facade ghi được 1 page.
3. Một script thực hiện list flows → passive scan → aggregate finding.
4. FTS search chạy trong script không cần nhiều vòng gọi MCP.
5. `max_sends: 1` chỉ cho 1 request đi; 2 request sau bị từ chối và không tiêu budget.
6. Request tới `evil.test` bị engine từ chối, không tạo flow.
7. Sandbox không lộ `process`, `require`, `fetch`; dynamic code generation bị chặn.
8. Console log và audit trail tồn tại; 7 `mcp-run-code` entry đều có SHA-256 của script.

Log: `.tmp/code-mode-juice-20261217-current.log`.

### 4.3 Chuỗi nghiệp vụ có kiểm soát trên hai lab — 3/3 PASS

Script: `docs/demos/code-mode-exploit-labs.mjs`.

- **Juice Shop:** SQL injection login bypass trong lab → nhận JWT → decode bằng engine → gọi `/api/Users` bằng token → HTTP 200 và đọc được danh sách user. Token không được ghi vào báo cáo.
- **DVWA:** lấy CSRF token → đăng nhập bằng tài khoản mặc định của lab → giữ session trong script → chạy SQLi đọc danh sách 5 user ở security level `low`.
- **History:** 6 request của hai chuỗi đều được ghi thành flow và truy vấn lại được.

Đây là validation trên ứng dụng cố ý dễ bị tấn công trong lab, không phải khai thác mục tiêu thật và không thay thế toàn bộ báo cáo lỗ hổng ngày 2026-12-09.

Log: `.tmp/code-mode-exploit-20261217-current.log`.

### 4.4 Intruder trên DVWA — 5/5 PASS

Script: `docs/demos/m9-intruder-verify.mjs http://127.0.0.1:4280`.

- Pitchfork tìm đúng credential pair: 1/5 match.
- Sniper tìm đúng credential: 1/10 match.
- Cluster Bomb tìm đúng credential pair: 1/10 match.
- Cancel chuyển job sang `cancelled` trong khoảng **60–62 ms** qua hai lần chạy độc lập.
- Bulk run hoàn tất **200/200 request**, mọi result được lưu; tổng fixture ghi nhận 234 flow sau toàn bộ các chế độ.

Log: `.tmp/m9-dvwa-20261217-current.log`.

---

## 5. Vấn đề phát hiện và đã sửa trong đợt này

### 5.1 SPA discovery timeout do hai race condition

**Triệu chứng:** Stage 4 FAIL hai lần liên tiếp, `pages=[]`, `requests=[]`, document timeout sau 10 giây.

**Nguyên nhân:**

1. `Page.navigate` có thể chạy trước khi quá trình attach hoàn tất `Fetch.enable`, khiến document/resource đầu tiên không đi qua discovery gate.
2. `waitForLoad()` được đăng ký sau khi `navigate()` hoàn tất. Trang loopback có thể bắn `Page.loadEventFired` trong khoảng này, làm waiter chờ tới timeout dù trang đã tải.

**Sửa:**

- `engine/browser/cdp.js`: theo dõi pending attachment và chờ setup hoàn tất trước tool-driven navigation; dọn trạng thái khi attach xong hoặc target detach.
- `engine/discovery/spa.js`: đăng ký load waiter trước khi bắt đầu navigation bằng `Promise.all`.

**Regression coverage:**

- `tests/cdp.test.js`: chứng minh `Fetch.enable` xảy ra trước `Page.navigate`.
- `tests/discovery.test.js`: chứng minh load waiter được đăng ký trước navigation.

**Kết quả sau sửa:** Stage 4 PASS với 2 page, 5 allowed request và 1 out-of-scope request bị chặn.

### 5.2 Case Files REST test phụ thuộc ranh giới giây

**Triệu chứng:** một full-suite run có 558/559 test pass; Case Files REST mong `comparison.equal=true` nhưng nhận `false`.

**Nguyên nhân:** Node tự thêm header `Date` vào response fixture. Hai response có cùng nội dung nhưng khác giây sẽ khác raw bytes, nên phép so sánh byte-exact đúng là không bằng nhau.

**Sửa:** tắt `Date` tự sinh trong fixture tại `tests/cases-api.test.js` để test deterministic. Không thay đổi semantics comparer/retest của sản phẩm.

**Kết quả sau sửa:** targeted Case Files test PASS và full suite **559/559 PASS**.

---

## 6. File đã thay đổi, chưa commit

- `.gitignore` (cho phép track riêng báo cáo đã redact này)
- `engine/browser/cdp.js`
- `engine/discovery/spa.js`
- `tests/cdp.test.js`
- `tests/discovery.test.js`
- `tests/cases-api.test.js`
- `PLAN.md`
- `PLAN.phase2.md`
- `docs/reports/2026-12-17-local-verification.md`

Không có dependency mới, không có commit và không có secret/token được ghi vào báo cáo.

---

## 7. Giới hạn và việc nên làm tiếp

1. **Chưa phải production-hardened:** kết quả hiện tại phù hợp kết luận feature-complete beta.
2. **Chưa chạy lại toàn bộ 16 finding cũ:** đợt này chỉ dùng các chuỗi read-only/có kiểm soát trong demo; không lặp lại upload, CSRF đổi mật khẩu hoặc stored XSS.
3. **Authorization matrix:** đã có automated local multi-role fixture test, nhưng chưa có demo riêng trên Juice Shop/DVWA trong đợt này.
4. **UI/package/performance:** không chạy lại packaged browser smoke và benchmark hiệu năng; kết quả trước đó vẫn là bằng chứng lịch sử, không phải measurement mới.
5. **Code mode:** `node:vm` không phải security boundary tuyệt đối; operator visibility, budget và shared sender vẫn là các lớp kiểm soát cần thiết.
6. **Backlog sản phẩm:** themes và extension manager vẫn chưa triển khai; cold-start burst 200 connection là hạng mục hiệu năng cần theo dõi thêm.

Ưu tiên tiếp theo đề xuất: bổ sung live authorization-matrix demo trên lab, chạy lại packaged critical workflow trước release và giữ regression suite cho các race CDP trong mọi thay đổi browser/discovery tiếp theo.

---

## 8. Lệnh tái hiện

```powershell
pnpm test
pnpm lint
pnpm typecheck
node docs/demos/stage0-verify.mjs
node docs/demos/stage1-verify.mjs
node docs/demos/stage3-case-verify.mjs
node docs/demos/stage4-advanced-verify.mjs
pnpm lab:up
node docs/demos/code-mode-lab-verify.mjs http://127.0.0.1:3000/
node docs/demos/code-mode-exploit-labs.mjs
node docs/demos/m9-intruder-verify.mjs http://127.0.0.1:4280
```

Log thô được giữ trong `.tmp/` (đã git-ignore) để đối chiếu; các database, token và runtime profile tạm không nằm trong commit.

---

## 9. Đợt verify độc lập sau khi lập báo cáo

Toàn bộ phần có thể tái lập được chạy lại từ đầu để kiểm tra tính đúng đắn của báo cáo:

| Hạng mục | Kết quả verify |
|---|---|
| Full Vitest suite (lần 2) | **559/559 PASS**, 55 file, 13.53 s |
| Biome lint (lần 2) | PASS, 307 file |
| `tsc --noEmit` (lần 2) | PASS |
| Stage 0 / Stage 1 / Stage 3 / Stage 4 | PASS lần 2 (12/12, 13/13, snapshot parity, 2 page + 5 allowed + 1 blocked) |
| Juice Shop + DVWA availability | HTTP 200 / HTTP 200; cả hai container `Up` |
| MCP code mode lab | **8/8 PASS** lần 2 |
| Code-mode exploit chains | **3/3 PASS** lần 2 |
| Intruder DVWA | **5/5 PASS** lần 2; cancel 60 ms; 200/200 result; 234 flow |
| Số MCP tool được guard | **34**, khớp `EXPECTED_TOOLS` và `docs/mcp.md` |
| Số routeable UI tool | **13**, khớp `TABS` trong `ui/src/lib/router.ts` |
| Secret/credential scan trên file báo cáo và file đã sửa | Không có hit theo JWT/Bearer/private-key/password-literal pattern |
| `git diff --check` | Clean |
| Baseline commit | `fd35d19`, không có commit mới |
| Report trackability | Không còn bị `.gitignore` bỏ qua |

Log verify: `.tmp/verify-test-20261217.log`, `.tmp/verify-lint-20261217.log`,
`.tmp/verify-typecheck-20261217.log`, `.tmp/verify-stage0-20261217.log`,
`.tmp/verify-stage1-20261217.log`, `.tmp/verify-stage3-20261217.log`,
`.tmp/verify-stage4-20261217.log`, `.tmp/verify-code-mode-juice-20261217.log`,
`.tmp/verify-code-mode-exploit-20261217.log`, `.tmp/verify-m9-dvwa-20261217.log`,
`.tmp/verify-claims-counts-20261217.log`, `.tmp/verify-secret-scan-20261217.log`.

**Kết luận verify:** các tuyên bố định lượng và định tính trong báo cáo đều được tái lập;
không phát hiện tuyên bố sai, không phát hiện secret trong tài liệu, và không có
thay đổi ngoài phạm vi verification.
