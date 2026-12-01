# Kế hoạch: biến aidev thành một "harness" dễ dùng

Thiết kế UI: https://claude.ai/artifact/X8iWUdoGuvQSPQkTe235bV (7 màn hình: Sessions, Session detail, New session · Flow, Skills, Models & settings, Live board, Harness).

## 1. Vấn đề hiện tại (từ ảnh chụp task #2)

| # | Vấn đề | Gốc rễ trong code |
|---|---|---|
| V1 | Trang task là một timeline dài, mỗi tool call một dòng với đường dẫn tuyệt đối. Không thấy nhanh task đang ở bước nào, đã đổi file gì. | `apps/web/src/Timeline.tsx`, `lib/timeline.ts`: render từng event, không gom theo lượt. |
| V2 | Lỗi `gpt-5.4` không có quyền chỉ hiện ở dạng chữ đỏ. Không có nút sửa; plan, implement, gate đã xong nhưng phải tạo task mới. | Không có resume (D-07). Lỗi provider không được phân loại thành lỗi "model không dùng được". |
| V3 | Không chọn được model. | `ClaudeProvider`/`CodexProvider` có `model?` nhưng `apps/server/src/providers.ts` không truyền; `AppSettings` chỉ có `defaultMaxIterations` và `denylist`. |
| V4 | Chỉ chạy một task một lúc. | `Orchestrator` có một `current` và một `pending` (D-06, FIFO). |
| V5 | Skill chỉ sửa được bằng tay trong `~/.aidev/skills/*/skill.yaml`. UI không có trang skill; skill không chứa model, số vòng, quyền tool. | `skills/types.ts`, route `GET /api/skills` chỉ đọc. |
| V6 | Thanh nav trên cùng, không có danh sách session bên cạnh, không thấy việc nào "cần tôi". | `App.tsx`. |

## 2. Nguyên tắc thiết kế

- **Session là đơn vị chính.** Đổi chữ "Task" thành "Session" trên UI; API và DB giữ `task` để khỏi phá vỡ.
- **Trạng thái trước, chi tiết sau.** Mỗi session có stepper Plan › Approval › Implement › Gates › Review › PR. Tool call được gom lại và thu gọn mặc định.
- **Mọi lỗi đi kèm cách sửa.** Lỗi đã biết (model không có quyền, hết hạn đăng nhập, gate lỗi môi trường) có nút hành động. Công việc đã xong không bị mất.
- **Kiểm tra trước khi chạy.** Model và đăng nhập được kiểm tra lúc tạo session, không phải giữa chừng.
- **Cấu hình theo tầng:** Settings → Skill → Session (session thắng).

## 3. Lộ trình

Mỗi giai đoạn tự đứng được và merge riêng. Thứ tự theo mức đau của người dùng.

### Giai đoạn 1: Chọn model + kiểm tra trước (sửa V3, phần lớn V2)

**Core**
- `AgentRunInput` thêm `model?: string`, `effort?: string`. `ClaudeProvider.run` và `CodexProvider.run` ưu tiên giá trị trong input hơn options của constructor.
- Migration mới cho `tasks`: `implementer_provider`, `implementer_model`, `implementer_effort`, `reviewer_provider`, `reviewer_model`, `reviewer_effort` (NULL = lấy mặc định). Orchestrator truyền các giá trị này vào mỗi lượt.
- `providers/errors.ts`: thêm loại lỗi `model_unavailable`, nhận diện các mẫu "does not have access to model", "model_not_found" của cả hai SDK. `end_reason` mới: `model_unavailable`.
- Server tạo provider theo từng session (đã có `SettingsAwareClaudeProvider`; làm tương tự cho Codex). Bỏ `AIDEV_REVIEWER`, thay bằng lựa chọn reviewer theo từng session. Env cũ vẫn là giá trị mặc định.

**Server**
- `AppSettings` thêm `defaultImplementer` và `defaultReviewer` (`{provider, model, effort}`), cùng `enabledModels`.
- `GET /api/models`: danh sách model theo provider, kèm trạng thái `available | unavailable | unchecked` và thời điểm kiểm tra. `POST /api/models/check`: chạy một lượt rất nhỏ (prompt 1 token, sandbox read-only) với từng model đang bật, cache kết quả 10 phút.
- `POST /api/tasks` nhận `implementer` và `reviewer`; trả 422 nếu model đang ở trạng thái `unavailable`.

**Web**
- Màn hình *Models & settings*: bảng model theo provider, nút "Check access", chọn mặc định.
- Màn hình *New session*: khối "Agents" có 3 ô chọn (provider, model, effort) và chấm trạng thái; khi model không dùng được thì có gợi ý thay thế.

**Xong khi:** tạo session với `gpt-5.4` trên project không có quyền bị chặn ngay ở form; fake mode có `AIDEV_FAKE_UNAVAILABLE=gpt-5.4` để test.

### Giai đoạn 2: Trang session gọn + chạy tiếp từ bước lỗi (sửa V1, V2)

**Core**
- `Orchestrator.resume(taskId, {from: 'REVIEWING' | 'IMPLEMENTING', reviewer?, implementer?, note?})` cho task FAILED/STOPPED còn worktree. Chạy lại từ đầu bước đó trên commit cuối của branch, không tạo lại worktree. Ghi audit `task_resumed`. Ghi một quyết định mới (D-xx) cập nhật D-07: restart server vẫn không tự resume, nhưng người dùng có thể resume.
- "Fork session": tạo task mới từ branch của task cũ (base = `aidev/<taskId>`).
- Hướng dẫn thêm cho lượt sau (`note`) được chèn vào prompt của lượt kế tiếp, có audit.

**Server**
- `POST /api/tasks/:id/resume`, `POST /api/tasks/:id/fork`.
- `GET /api/tasks/:id/summary`: các bước của stepper, token và chi phí theo lượt, số file đổi. Tính từ audit để client không phải tự cộng.

**Web** (màn hình *Session detail*)
- Bố cục 3 phần: thanh trên (tiêu đề, trạng thái, Open worktree, Fork, Resume), stepper bấm được, transcript ở giữa, inspector bên phải với tab Diff / Plan / Gates / Review / Logs.
- `lib/timeline.ts`: gom event thành *turn* (agent + phase + model). Mỗi turn hiện chip theo loại tool ("Read ×14, Edit ×7"), tóm tắt cuối, các file đã đổi kèm +/−. "Show steps" mới hiện danh sách tool, với đường dẫn tương đối so với worktree.
- Gate hiện trên một dòng, mỗi gate một chip; bấm vào thì mở output trong inspector.
- Thẻ lỗi có hành động: "Retry review with …", "Review with Claude", "Fix model access".
- Ô nhập ở cuối trang: gửi hướng dẫn rồi resume.

**Xong khi:** task #2 trong ảnh chụp chạy tiếp từ Review bằng `gpt-5-codex` mà không chạy lại plan và implement. Trang task #2 cao không quá 2 màn hình khi các turn đang thu gọn.

### Giai đoạn 3: Chạy nhiều session song song (sửa V4)

Đây là thay đổi rủi ro nhất vì orchestrator đang giả định chỉ có một task chạy.

**Core**
- Tách `Orchestrator` thành `Scheduler` (hàng đợi, giới hạn) và `TaskRunner` (máy trạng thái của một task: `ctx`, `stop`, `pending`). `current` và `pending` chuyển thành `Map<taskId, TaskRunner>`.
- Giới hạn: `maxParallel` (mặc định 2), `maxPerProject` (mặc định 1, vì gate có thể dùng chung port hoặc DB), giới hạn số lượt gọi đồng thời theo provider (semaphore).
- Gate: khóa theo project cho gate `full`; gate `quick` chạy được song song.
- `pendingApproval()` thành danh sách. `shutdown()` và `recover()` lặp qua mọi runner.
- Workspace: kiểm tra việc tạo và xóa worktree đồng thời (`git worktree add` lấy lock trong `.git`), thử lại khi gặp `index.lock`.
- Audit: chuỗi hash vẫn ghi tuần tự trong một transaction SQLite (better-sqlite3 chạy đồng bộ, nên đã an toàn; cần test).
- Thay D-06 bằng một quyết định mới.

**Variants:** `POST /api/tasks` nhận `variants: n` (tối đa 4) cùng tùy chọn model riêng cho từng variant. Thêm cột `group_id`. Màn hình so sánh: các diff cạnh nhau, chọn một bản rồi các bản còn lại STOPPED.

**Web**
- Màn hình *Sessions*: thanh bên có nút New session, nav, ô "Parallel slots 3/4", danh sách gần đây có chấm trạng thái. Phần chính có mục "Needs you" (duyệt plan, duyệt PR, lỗi) với nút làm ngay, và bảng có pipeline mini, model, số vòng, chi phí, bộ lọc.
- SSE `/api/events` đã phát toàn cục; thêm event `slots_changed`.
- Thông báo trình duyệt (Notification API) khi một session cần người dùng.

**Xong khi:** trong fake mode, 4 session ở 2 project chạy cùng lúc. Hai session cùng project không chạy gate `full` chồng nhau. Stop một session không ảnh hưởng session khác. Thêm test tích hợp `integration.test.ts` cho các trường hợp này.

### Giai đoạn 4: Skill tự tạo (sửa V5)

**Core**
- Mở rộng `Skill`, các trường mới đều không bắt buộc nên YAML cũ vẫn hợp lệ: `agents.implementer`, `agents.reviewer`, `maxIterations`, `approvals {plan, pr}`, `tools {bash, writeAllow[]}`, `whenToUse`.
- `writeAllow` được G0 guard kiểm tra (đã có hook G0 cho Claude). Gate có sẵn `paths-allowed` chặn ở G1.
- Hai nguồn skill: `~/.aidev/skills` (global) và `<repo>/.aidev/skills` (project, ưu tiên hơn). Registry trả thêm `source` và `kind: built-in | custom | draft`.
- Thứ tự áp dụng: Settings → Skill → Session.

**Server**
- `GET/POST/PUT/DELETE /api/skills/:name`. PUT ghi file nguyên tử (ghi file tạm rồi rename), kiểm tra bằng schema zod sẵn có, trả lỗi theo từng trường. Không cho xóa skill built-in, chỉ cho duplicate.
- `POST /api/skills/:name/dry-run {taskDescription}`: dựng prompt implement và review cuối cùng để xem trước, không gọi agent.
- Thống kê theo skill (số session, tỉ lệ ra PR, số vòng trung bình, chi phí trung bình), tính từ bảng tasks.

**Web** (màn hình *Skills*)
- Danh sách bên trái, editor bên phải ở dạng Form hoặc YAML (cùng một nguồn dữ liệu), khối Default agents, Extra gates, Tools & limits. Có báo "unsaved" và các nút Save, Duplicate, Dry-run.
- *New session*: chọn skill bằng thẻ. Auto-pick gợi ý skill nhưng người dùng vẫn đổi được.

**Xong khi:** tạo skill `write-docs` trên UI, chạy một session với skill đó, session dùng đúng model và gate của skill. Sửa file YAML bằng tay thì UI thấy ngay.

### Giai đoạn 4b: Harness, flow và gate Python (chi tiết: [HARNESS-ANALYSIS.md](HARNESS-ANALYSIS.md))

- Contract gate v2 (`AIDEV_CONTEXT`), `runtime: python` dùng `uv run`, file helper `aidev_gate.py` chỉ dùng thư viện chuẩn.
- Thư viện gate có sẵn: `scope`, `expect-fail`/`expect-pass`, `secrets`, `deps-changed`, `api-surface`, `md-links`.
- Flow engine: định nghĩa flow bằng YAML trong `~/.aidev/flows` hoặc `<repo>/.aidev/flows`. Flow có sẵn: `standard` (giống hệt SPEC §4), `bugfix`, `quick`, `docs`, `refactor`, `review-only`. Màn hình *New session* có trình sửa flow (thêm, xóa, đổi thứ tự bước, và `on_fail` cho mỗi bước).
- Màn hình *Harness*: các lớp L0–L5, thư viện gate với lịch sử pass/fail, gate flaky, gate "chưa từng fail", nút tự kiểm tra gate trên fixture.
- Python dùng cho gate. G0 giữ TypeScript. Rust để sau, chỉ khi có hook dạng lệnh ngoài chạy mỗi lần gọi tool (xem phân tích, mục 4.3).

### Giai đoạn 4c: Live board, cross-session theo kiểu aidev

Thay vì để agent nhắn tin tự do cho nhau, harness phát hiện và xử lý 4 chỗ các session đụng nhau: **cùng sửa một file**, **lock của gate**, **base bị dịch**, **handoff finding cần người dùng duyệt** (phân tích, mục 5). Màn hình *Live board*: mỗi session một dòng, chạy qua các bước của flow; bên phải là các sự kiện cross-session có nút quyết định; bên dưới là log của harness. Chế độ architect + peers để sau cùng.

**Xong khi:** trong fake mode, 2 session cùng sửa `api.ts` thì hiện cảnh báo và có thể stack session này lên session kia; khi một session merge, session còn lại tự rebase rồi chạy lại G1/G2.

**Tham khảo:** Conductor, Claude Squad/NTM, Crystal/Nimbalyst, Vibe Kanban, AWS CLI Agent Orchestrator, tmai.

### Giai đoạn 4d: Nhiều agent + GitHub Copilot (chi tiết: HARNESS-ANALYSIS.md, mục 5b)

- `agents.yaml`: các agent có tên (provider, model, effort, quyền đọc/ghi, `allow_write`, prompt riêng). Mỗi bước trong flow tham chiếu agent theo tên.
- Bước review nhận nhiều agent, với cách gộp `all-pass`, `any-critical-blocks` hoặc `majority`. Findings trùng được gộp.
- `CopilotProvider` chạy `copilot -p`. Harness dùng danh sách tool cho phép cộng snapshot và gate `scope` sau mỗi lượt. Mặc định Copilot chỉ làm vai chỉ đọc.
- UI *New session*: cột Agents thành danh sách agent (+ Add agent, cảnh báo khi review cùng model). Mỗi bước có chip agent; bước review có nút "+ reviewer" và ô chọn cách gộp. *Settings* có thêm provider GitHub Copilot.

- Bước `parallel`/`join`: mỗi branch có worktree con và phạm vi ghi riêng, gate chạy theo từng branch, join rồi chạy G2 trên cây đã gộp. Flow có sẵn `fullstack`.
- *Live board* dạng swimlane: mỗi agent một hàng, mỗi bước của flow một cột; ô hiển thị trạng thái next/running/done/fail ↺/needs you. Có cột "Running now", dòng handoff mới nhất và log sự kiện theo từng bước. *Session detail* dùng lại đúng component này ở tab Flow.

**Xong khi:** flow `bugfix` chạy với `@tester` và `@builder` tách nhau (builder sửa test của tester thì bị chặn); review gồm Codex và Copilot, findings đã gộp hiện đúng nguồn.

### Giai đoạn 5: Hoàn thiện

- Chi phí và ngân sách: cộng token và chi phí theo session (đã có usage theo lượt trong `claude.ts`). `budgetCap` dừng session ở trạng thái "Needs you" thay vì fail.
- Phím tắt: `N` tạo session mới, `j`/`k` chuyển session, `a` duyệt.
- Template session ("Save as template").
- Đường dẫn tuyệt đối của worktree chỉ hiện trong tab Logs.
- Mobile: thanh bên xếp lên trên (thiết kế đã dùng flex-wrap).

## 4. Thứ tự làm và ước lượng

| Giai đoạn | Cỡ | Phụ thuộc | Ghi chú |
|---|---|---|---|
| 1. Model + kiểm tra | M | — | Gỡ ngay lỗi đang gặp |
| 2. Trang session + resume | L | 1 (retry với model khác) | Thay đổi UI lớn nhất |
| 3. Song song | L | 2 (UI cần stepper và "Needs you") | Rủi ro cao nhất, cần nhiều test |
| 4. Skill | M | 1 (agents trong skill) | Có thể làm song song với 3 |
| 4b. Harness + flow + gate Python | L | 1 | Bắt đầu bằng contract v2 (nhỏ) |
| 4c. Live board cross-session | M | 3, 4b | Cần chạy song song và lock |
| 4d. Nhiều agent + Copilot | M–L | 1, 4b | Copilot làm reviewer trước |
| 5. Hoàn thiện | S–M | 2, 3 | |

Bước đầu nên làm ngay: Giai đoạn 1 cùng phần "thẻ lỗi có hành động" của Giai đoạn 2 (chưa cần resume, chỉ cần "Create new session with same settings + model khác").

## 5. Rủi ro

- **Song song và gate:** gate của người dùng có thể dùng port hoặc file cố định. Mặc định `maxPerProject = 1`; cho phép tăng kèm cảnh báo.
- **Resume và tính toàn vẹn:** resume phải dựa trên commit cuối của branch, và snapshot gate (`gates/snapshot.ts`) phải được kiểm tra lại. Không resume task có `end_reason = integrity`.
- **Kiểm tra model tốn quota:** chỉ kiểm tra khi người dùng bấm, hoặc khi kết quả cache đã quá 10 phút và model đó sắp được dùng.
- **Đổi tên Task thành Session:** chỉ đổi trên UI. `data-testid` giữ nguyên để ảnh trong `docs/evidence` vẫn tái tạo được.
