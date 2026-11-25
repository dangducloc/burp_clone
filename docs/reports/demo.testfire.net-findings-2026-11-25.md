# Báo cáo kiểm thử bảo mật — demo.testfire.net

**Ngày kiểm thử:** 25/11/2026<br>
**Mục tiêu:** `https://demo.testfire.net/`<br>
**Ứng dụng:** AltoroJ demo<br>
**Phương pháp:** BurpClone MCP — crawl, Repeater, endpoint context, Comparer và passive scan<br>
**Trạng thái:** Các finding đều **Open**<br>
**Mức rủi ro tổng thể:** **Critical**

> Phạm vi chỉ gồm ứng dụng demo công khai của Testfire. Mọi kiểm chứng đều không phá hủy: không tạo tài khoản, không đổi mật khẩu, không chuyển tiền, không xóa dữ liệu. Proof thực thi lệnh chỉ dùng `echo` để in marker.

## 1. Executive summary

Mục tiêu có hai đường tấn công độc lập dẫn đến mất an toàn nghiêm trọng:

1. Kẻ tấn công không cần tài khoản có thể thực hiện **command injection** thông qua tham số `content` của `/index.jsp`, từ đó đọc file, chạy chương trình hoặc chiếm quyền máy chủ ứng dụng.
2. Kẻ tấn công không cần biết mật khẩu có thể dùng **SQL injection** tại `/api/login` để nhận token hợp lệ và truy cập API nhạy cảm.

Ngoài ra, người dùng thông thường có thể truy cập giao diện quản trị do cấu hình filter sai; API tài khoản không kiểm tra quyền sở hữu đối tượng; tham số nội dung cho phép đọc file cấu hình nội bộ; và ô tìm kiếm phản chiếu JavaScript không escape.

### Risk summary

| Mức | Số lượng | Finding chính |
|---|---:|---|
| Critical | 2 | Command injection; SQL injection/auth bypass |
| High | 3 | Broken admin authorization; path traversal; IDOR tài khoản |
| Medium | 2 | Reflected XSS; thiếu cấu hình bảo vệ web |
| Low | 0 | — |

### Kết luận quản trị

Rủi ro tổng thể là **Critical** vì ứng dụng cho phép thực thi lệnh và vượt xác thực mà không cần tài khoản. Các lỗi quản trị, IDOR và đọc file làm tăng khả năng lộ dữ liệu tài chính và chiếm quyền. Việc thêm WAF chỉ là biện pháp tạm thời; cần sửa root cause trong mã nguồn.

## 2. Phạm vi và phương pháp

### Phạm vi

- Host: `demo.testfire.net`
- Web application: AltoroJ demo
- Các chức năng kiểm thử: public pages, login web, REST API, admin area và static-content processing

### Phương pháp

- BurpClone `crawl_target` và `send_request` để lập bản đồ endpoint.
- `get_endpoint_context` để xác định insertion points.
- BurpClone Comparer để đối chiếu response baseline và response chứa payload.
- `run_passive_scan` và `list_passive_findings` để kiểm tra cấu hình bảo vệ.
- Đối chiếu root cause với mã nguồn công khai AltoroJ 3.1.1.

### Giới hạn

- Không thực hiện post-exploitation, persistence hoặc exfiltration.
- Không thay đổi bất kỳ dữ liệu nghiệp vụ nào.
- Database demo là môi trường dùng chung; ID và dữ liệu tài khoản thực tế đã được redacted.
- Token, mật khẩu và giá trị cấu hình nhạy cảm không được đưa vào báo cáo.

## 3. Attack narrative

### Chain A — Unauthenticated server compromise

`/index.jsp?content=...` → command injection → thực thi lệnh trên server → đọc cấu hình/secret → chiếm quyền ứng dụng.

### Chain B — Authentication bypass to administrative data

`/api/login` → SQL injection → token hợp lệ → đọc API tài khoản → tiếp cận chức năng quản trị. Đồng thời, tài khoản thông thường cũng đã truy cập được `/admin/admin.jsp` do mapping filter bị sai.

### Chain C — Sensitive file disclosure

`/index.jsp?content=../WEB-INF/...` → đọc `web.xml` và `app.properties` → lộ route, lớp Java và cấu hình triển khai → hỗ trợ các chain tấn công khác.

---

# 4. Technical findings

## F-01 — Unauthenticated OS command injection via static content parameter

**Severity:** Critical — CVSS 3.1: **9.8** (`AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`)<br>
**CWE:** CWE-78 — Improper Neutralization of Special Elements used in an OS Command<br>
**OWASP:** A03:2021 — Injection<br>
**Affected endpoint:** `GET /index.jsp?content=...`

### Summary

Tham số `content` được nối trực tiếp vào một lệnh shell và truyền cho `Runtime.exec()`. Kẻ tấn công không cần đăng nhập có thể chèn lệnh bằng ký tự phân tách shell. Đây là đường tấn công trực tiếp dẫn đến chiếm quyền máy chủ ứng dụng.

### Root cause

Mã nguồn công khai `WebContent/index.jsp` xây dựng lệnh từ dữ liệu người dùng:

```java
command = "cat " + path + "/" + content;
Process proc = Runtime.getRuntime().exec(new String[] { shell, shellarg, command });
```

Property `advancedStaticPageProcessing` trên bản triển khai đang bật. Giá trị của `content` không được allowlist, chuẩn hóa hoặc tách khỏi ngữ cảnh lệnh shell.

### Reproduction

Proof không phá hủy, chỉ in marker:

```http
GET /index.jsp?content=default.htm%26echo%20__BC_RCE_D__ HTTP/1.1
Host: demo.testfire.net
```

**Expected trên bản lỗ hổng:** HTTP `200`, response chứa `__BC_RCE_D__`.

**Evidence:** BurpClone flow **#73** — marker xuất hiện đúng một lần.

### Impact

- Đọc file cấu hình, mã nguồn, secret và dữ liệu trên server.
- Chạy chương trình với quyền của application server.
- Sửa ứng dụng, cài persistence, pivot sang hệ thống nội bộ.
- Vô hiệu hóa toàn bộ biện pháp xác thực và phân quyền phía sau.

### Remediation

1. Xóa hoàn toàn `Runtime.exec()` khỏi luồng xử lý nội dung tĩnh.
2. Thay bằng allowlist ánh xạ khóa tới file, ví dụ `personal.htm -> /static/personal.htm`; không lấy đường dẫn từ request.
3. Từ chối separator `/`, `\`, `..`, null byte và ký tự shell nếu còn nhu cầu xử lý động.
4. Chạy application server bằng tài khoản không đặc quyền, cô lập filesystem và network egress.
5. Ghi log và cảnh báo khi xuất hiện shell metacharacter trong tham số.

### Retest criteria

- Marker không xuất hiện trong response.
- Không có tiến trình con được tạo từ request chứa separator.
- Các payload traversal và shell injection trả lỗi validation hoặc `404` nhất quán.

---

## F-02 — SQL injection authentication bypass in REST login

**Severity:** Critical — CVSS 3.1: **9.8** (`AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H`)<br>
**CWE:** CWE-89 — SQL Injection<br>
**OWASP:** A03:2021 — Injection<br>
**Affected endpoint:** `POST /api/login`

### Summary

`username` và `password` được nối trực tiếp vào câu SQL kiểm tra người dùng. Payload boolean SQL injection làm truy vấn trả về người dùng hợp lệ mà không cần biết mật khẩu. Ứng dụng cấp token hợp lệ và cho phép truy cập các API tài khoản.

### Root cause

`DBUtil.isValidUser()` sử dụng `Statement.executeQuery()` với giá trị nối trực tiếp:

```sql
SELECT COUNT(*)
FROM PEOPLE
WHERE USER_ID = '<username>' AND PASSWORD = '<password>'
```

Các hàm `DBUtil.getUserInfo()` và `DBUtil.getAccounts()` cũng nối input vào SQL theo cùng kiểu.

### Reproduction

```http
POST /api/login HTTP/1.1
Host: demo.testfire.net
Content-Type: application/json

{"username":"' OR '1'='1' -- ","password":"unused"}
```

**Expected trên bản lỗ hổng:** HTTP `200`, response chứa token `Authorization`.

Dùng token đã redacted:

```http
GET /api/account HTTP/1.1
Host: demo.testfire.net
Authorization: Bearer <TOKEN>
```

**Expected:** HTTP `200`, response chứa danh sách tài khoản.

### Differential evidence

- Admin API không có token: flow **#54**, HTTP `401`.
- Admin API với token từ SQLi bypass: flow **#56**, request đã vượt authentication filter và bị validation nội dung chặn trước database write.
- API tài khoản sau bypass: flow **#57/#62**, HTTP `200`.
- SQLi login độc lập: flow **#55/#61**.

### Impact

- Xác thực với tài khoản người dùng hoặc quản trị tùy dữ liệu mà truy vấn trả về.
- Đọc danh sách tài khoản và dữ liệu tài chính.
- Tiếp cận các API quản trị không kiểm tra role độc lập.
- Nếu database cho phép stacked/modified statements, khả năng thay đổi dữ liệu hoặc leo thang đặc quyền tăng mạnh.

### Remediation

1. Dùng `PreparedStatement` cho mọi truy vấn có dữ liệu người dùng:

```java
PreparedStatement ps = connection.prepareStatement(
    "SELECT COUNT(*) FROM PEOPLE WHERE USER_ID = ? AND PASSWORD = ?"
);
ps.setString(1, username);
ps.setString(2, password);
```

2. Không trả lỗi khác nhau giữa user không tồn tại và sai mật khẩu.
3. Bỏ qua việc hạ lowercase mật khẩu trong logic xác thực.
4. Áp dụng least privilege cho tài khoản database.
5. Thêm SAST rule chặn nối chuỗi vào SQL.

### Retest criteria

- Payload boolean trả response lỗi giống hệt request credential sai.
- Không cấp token hoặc cookie phiên.
- Unit/integration test xác nhận prepared statement được dùng cho login và các truy vấn theo user.

---

## F-03 — Missing admin authorization allows normal users to reach admin functions

**Severity:** High — CVSS 3.1: **8.3** (`AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:L`)<br>
**CWE:** CWE-862 — Missing Authorization<br>
**OWASP:** A01:2021 — Broken Access Control<br>
**Affected endpoint:** `/admin/admin.jsp`, `/admin/*`, `/api/admin/*`

### Summary

Một người dùng đã đăng nhập bình thường truy cập được trang quản trị chứa biểu mẫu quản lý người dùng và đổi mật khẩu. Root cause là `AdminFilter` được map nhầm `/adimn/*` thay vì `/admin/*`; các servlet/API quản trị cũng không kiểm tra role độc lập.

### Reproduction

1. Đọc tài khoản demo công khai trong Swagger; giá trị credential không được ghi vào báo cáo.
2. Đăng nhập qua `POST /doLogin` và giữ cookie phiên.
3. Truy cập:

```http
GET /admin/admin.jsp HTTP/1.1
Host: demo.testfire.net
Cookie: <SESSION_COOKIES>
```

**Expected trên bản lỗ hổng:** HTTP `200`, response chứa form thêm user và đổi mật khẩu.

Baseline chưa đăng nhập trả `302` đến `/login.jsp` — flow **#33**.

### Evidence

- Đăng nhập bằng user thông thường: flow **#74**, HTTP `302`.
- Truy cập admin bằng cookie phiên đó: flow **#75**, HTTP `200`, có user-management forms.

### Impact

- Người dùng thông thường có thể xem danh sách user và tiếp cận chức năng quản trị.
- Nếu servlet không kiểm tra role như mã nguồn cho thấy, người dùng có thể thêm user hoặc đổi mật khẩu.
- Đây là đường leo thang đặc quyền độc lập với SQL injection.

### Remediation

1. Sửa mapping thành `/admin/*`.
2. Trong `AdminServlet` và REST admin API, kiểm tra user đã đăng nhập **và** có role `Admin` trước mọi xử lý.
3. Áp dụng deny-by-default cho endpoint quản trị.
4. Ghi audit log cho mọi thao tác quản trị.
5. Tách session admin khỏi session người dùng thông thường nếu phù hợp thiết kế.

### Retest criteria

- User thường nhận `403` cho `/admin/admin.jsp` và mọi `/api/admin/*`.
- User admin vẫn truy cập được sau khi sửa mapping.
- Test tự động bao phủ role matrix cho từng admin endpoint.

---

## F-04 — Path traversal allows disclosure of internal application files

**Severity:** High — CVSS 3.1: **7.5** (`AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:N/A:N`)<br>
**CWE:** CWE-22 — Improper Limitation of a Pathname to a Restricted Directory<br>
**OWASP:** A01:2021 — Broken Access Control<br>
**Affected endpoint:** `GET /index.jsp?content=...`

### Summary

Tham số `content` điều khiển đường dẫn tới file được ứng dụng đọc. Kẻ tấn công có thể dùng traversal để đọc file ngoài thư mục static, bao gồm cấu hình web và property ứng dụng.

### Reproduction — read `WEB-INF/web.xml`

```http
GET /index.jsp?content=../WEB-INF/web.xml HTTP/1.1
Host: demo.testfire.net
```

**Expected:** HTTP `200`, response chứa servlet mappings, filter mappings và tên lớp Java.

### Reproduction — read `WEB-INF/app.properties`

```http
GET /index.jsp?content=../WEB-INF/app.properties HTTP/1.1
Host: demo.testfire.net
```

**Expected:** HTTP `200`, response chứa các property cấu hình ứng dụng. Giá trị nhạy cảm đã được redacted.

### Evidence

- `web.xml`: flow **#52**, HTTP `200**.
- `app.properties`: flow **#53**, HTTP `200**.

### Impact

- Lộ route, filter, servlet và cấu trúc triển khai.
- Lộ cấu hình database, tính năng quản trị và đường dẫn triển khai.
- Nếu property chứa secret, có thể dẫn tới truy cập database hoặc giảm mạnh chi phí tấn công F-01/F-02.

### Remediation

1. Không nhận đường dẫn file từ request.
2. Dùng allowlist từ khóa tới resource cố định.
3. Nếu buộc phải xử lý tên file, canonicalize path và xác nhận file vẫn nằm trong thư mục được phép.
4. Từ chối `..`, absolute path, URL encoding kép và separator hệ điều hành khác.
5. Không đặt secret trong file có thể được ứng dụng đọc như một static include.

### Retest criteria

- Mọi traversal payload bị từ chối trước khi truy cập filesystem.
- `/WEB-INF/web.xml` và `/WEB-INF/app.properties` không thể được đọc qua bất kỳ tham số nào.
- Unit test bao phủ `../`, encoded traversal, mixed separator và double encoding.

---

## F-05 — Insecure direct object reference exposes another user's bank account

**Severity:** High business risk — CVSS 3.1: **6.5** (`AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N`)<br>
**CWE:** CWE-639 — Authorization Bypass Through User-Controlled Key<br>
**OWASP:** API1:2023 — Broken Object Level Authorization<br>
**Affected endpoint:** `GET /api/account/{accountNo}`

### Summary

API chi tiết tài khoản kiểm tra token nhưng không kiểm tra account number có thuộc user đang đăng nhập hay không. Một user thông thường có thể đọc balance và transaction của tài khoản thuộc user khác.

### Reproduction

1. Lấy danh sách tài khoản của user hiện tại:

```http
GET /api/account HTTP/1.1
Host: demo.testfire.net
Authorization: Bearer <NORMAL_USER_TOKEN>
```

2. Chọn một account ID không xuất hiện trong danh sách trên:

```http
GET /api/account/<ID_NOT_OWNED> HTTP/1.1
Host: demo.testfire.net
Authorization: Bearer <NORMAL_USER_TOKEN>
```

**Expected trên bản lỗ hổng:** HTTP `200`, trả dữ liệu tài khoản không thuộc user.

### Evidence

- Danh sách tài khoản của user thông thường: flow **#64**.
- Request không có token: flow **#65**, HTTP `401`.
- Request có token của user thông thường nhưng ID không thuộc user: flow **#66**, HTTP `200`.

Account ID thực tế đã được redacted.

### Root cause

`AccountAPI.getAccountBalance()` lấy account theo ID mà không áp dụng user ID của session. Mã nguồn còn ghi nhận rõ rằng account number không được kiểm tra.

### Impact

- Đọc số dư và lịch sử giao dịch của người dùng khác.
- Vi phạm quyền riêng tư và dữ liệu tài chính.
- Nếu API ghi dữ liệu dùng chung kiểu authorization, khả năng thao tác trên đối tượng của user khác cũng cần được kiểm tra.

### Remediation

1. Xác định user ID từ session/token, không nhận owner ID từ client.
2. Truy vấn theo cả account ID và owner ID:

```sql
SELECT ... FROM ACCOUNTS
WHERE ACCOUNT_ID = ? AND USERID = ?
```

3. Trả `404` hoặc `403` nhất quán khi tài khoản không thuộc user.
4. Áp dụng cùng rule cho transaction, transfer, credit-card và feedback endpoints.
5. Test tự động với hai user có tài khoản riêng.

### Retest criteria

- User A không thể đọc account của user B bằng bất kỳ ID nào.
- Token không chứa authority cho phép thay đổi user/owner scope.
- Integration test trả `404`/`403` nhất quán và không rò dữ liệu qua error message.

---

## F-06 — Reflected cross-site scripting in site search

**Severity:** Medium<br>
**CWE:** CWE-79 — Improper Neutralization of Input During Web Page Generation<br>
**OWASP:** A03:2021 — Injection<br>
**Affected endpoint:** `GET /search.jsp?query=...`

### Summary

Giá trị `query` được phản chiếu nguyên văn vào HTML. Kẻ tấn công có thể tạo URL chứa JavaScript; nếu nạn nhân mở URL, mã có thể chạy trong origin của ứng dụng.

### Reproduction

```http
GET /search.jsp?query=%3Cscript%3Ealert(1)%3C%2Fscript%3E HTTP/1.1
Host: demo.testfire.net
```

**Expected trên bản lỗ hổng:** HTTP `200`, response chứa nguyên văn `<script>alert(1)</script>`.

### Evidence

- Baseline không có payload: flow **#7**.
- Response chứa payload: flow **#22**.
- BurpClone Comparer xác nhận marker xuất hiện trong diff.

### Root cause

`search.jsp` output trực tiếp:

```jsp
<%= query %>
```

Không có HTML encoding và ứng dụng không thiết lập CSP.

### Impact

- Đánh cắp phiên hoặc dữ liệu trong DOM theo ngữ cảnh trình duyệt.
- Thực hiện hành động với quyền nạn nhân nếu điều kiện khai thác phù hợp.
- Tăng rủi ro khi kết hợp với missing CSP và thiếu cookie flags.

### Remediation

1. HTML-encode mọi output từ request, ví dụ `StringEscapeUtils.escapeHtml4(query)` hoặc JSTL `<c:out>`.
2. Không đặt input không kiểm soát vào HTML attribute/script context.
3. Thêm CSP hạn chế `script-src`; không dùng CSP là biện pháp thay thế cho encoding.
4. Thiết lập `HttpOnly` và `SameSite` cho cookie phiên.

### Retest criteria

- Payload bị render dưới dạng text, không tạo node script.
- Kiểm thử qua query, fragment và form encoding cho thấy output luôn được encode theo context.

---

## F-07 — Missing browser security controls and disclosure of outdated stack information

**Severity:** Medium<br>
**CWE:** CWE-693 — Protection Mechanism Failure; CWE-200 — Exposure of Sensitive Information<br>
**OWASP:** A05:2021 — Security Misconfiguration<br>
**Affected:** HTML responses, session/application cookies và error pages

### Summary

Passive scan trên 11 flow phát hiện các control bảo vệ trình duyệt không đầy đủ và thông tin phiên bản bị lộ. Các finding trùng lặp theo từng response được nhóm thành một issue cấu hình.

### Evidence

Các flow đã scan: **#1, #3, #7, #8, #11, #15, #20, #21, #22, #23, #25**.<br>
BurpClone lưu **65** kết quả passive, gồm:

| Check | Số lần phát hiện | Mức |
|---|---:|---|
| Missing `Content-Security-Policy` | 11 | Medium |
| Missing `X-Content-Type-Options` | 11 | Low |
| Missing `X-Frame-Options` | 10 | Low |
| Missing `Referrer-Policy` | 10 | Low |
| Missing `Permissions-Policy` | 10 | Low |
| Cookie thiếu `HttpOnly` | 1 | Medium |
| Version disclosure trong header | 11 | Low |
| Version disclosure trong body | 1 | Low |

Ngoài ra, kiểm tra response head của flow **#23** cho thấy một cookie ứng dụng thiếu `HttpOnly` và `Secure`; cả hai cookie quan sát được không có `SameSite`. Trang lỗi flow **#21** lộ chuỗi `Tomcat/7.0.92`.

### Impact

- Tăng khả năng khai thác XSS và chiếm cookie.
- Tăng rủi ro framing và MIME sniffing.
- Giúp kẻ tấn công xác định công nghệ và tìm lỗi tương ứng với phiên bản cũ.

### Remediation

1. Thêm header:

```text
Content-Security-Policy: default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

2. Đặt cookie phiên: `Secure; HttpOnly; SameSite=Lax` hoặc `Strict` theo flow cần thiết.
3. Ẩn `Server`/version banner ở reverse proxy và custom error page.
4. Kiểm tra phiên bản Tomcat thực tế; nếu đang dùng nhánh EOL, cập nhật lên bản được hỗ trợ.

### Retest criteria

- Passive scan không còn finding missing-header.
- Mọi cookie phiên có `Secure`, `HttpOnly` và `SameSite`.
- Error page và response header không lộ stack/version chi tiết.

## 5. Additional passive observations

- `Apache-Coyote/1.1` xuất hiện trong response header.
- Trang lỗi lộ `Tomcat/7.0.92`.
- `Content-Security-Policy` thiếu trên các HTML response đã scan, làm tăng tác động của F-06.

## 6. Prioritized remediation plan

1. **Ngay lập tức:** loại bỏ `Runtime.exec()` và chuyển `/api/login` sang prepared statement.
2. **Trước khi triển khai lại:** sửa admin authorization và bổ sung ownership check cho mọi object API.
3. **Sau khi sửa root cause:** thay toàn bộ path input bằng resource allowlist.
4. **Defense in depth:** thêm CSP, security headers, cookie flags và thu gọn error/header disclosure.
5. **Regression:** thêm test cho SQL injection, command injection, path traversal, role matrix và IDOR.

## 7. Evidence index

| Flow | Evidence |
|---:|---|
| #7 | Search baseline |
| #21 | Error page/version disclosure |
| #22 | Reflected XSS response |
| #23 | Login response/cookie attributes |
| #31 | Swagger API contract |
| #33 | Unauthenticated admin redirect baseline |
| #52 | `WEB-INF/web.xml` disclosure |
| #53 | `WEB-INF/app.properties` disclosure |
| #54 | Admin API without token — `401` |
| #55/#61 | SQL injection login |
| #56 | Admin API after auth bypass — validation response |
| #57/#62 | Account API after SQLi bypass |
| #64 | Normal user's account list |
| #65 | Cross-user account request without token — `401` |
| #66 | Cross-user account request with normal-user token — `200` |
| #73 | Command injection marker proof |
| #74 | Normal-user web login |
| #75 | Normal user accesses admin UI — `200` |

## 8. Evidence hygiene and safety statement

- Không hiển thị token, mật khẩu, account ID hoặc giá trị cấu hình nhạy cảm trong báo cáo.
- Proof command injection chỉ dùng `echo` marker, không thực hiện đọc dữ liệu hệ thống.
- Không tạo user, đổi mật khẩu, chuyển tiền, upload file hoặc xóa dữ liệu.
- Admin API differential dùng hai giá trị không khớp và bị validation chặn trước database write.
- Mọi request đều được lưu trong BurpClone History với flow ID làm evidence pointer.
