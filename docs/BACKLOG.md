# BACKLOG: triển khai redesign "harness"

Nguồn: [HARNESS-UI-PLAN.md](HARNESS-UI-PLAN.md) (V1–V6, giai đoạn 1–5), [HARNESS-ANALYSIS.md](HARNESS-ANALYSIS.md) (H1–H7, mục 4–5b), [SPEC.md](SPEC.md), [DECISIONS.md](DECISIONS.md). Mọi item đã được đối chiếu với code hiện tại; chỗ kế hoạch lệch code hoặc lệch SPEC/DECISIONS nằm ở [mục 6](#6-câu-hỏi-mở-rủi-ro-xung-đột-với-specdecisions).

## 1. Cách dùng

- **Một item = một phiên Claude Code.** Mỗi item được cắt để: đụng ≤ ~5 file nguồn (không tính test), diff ≤ ~300–400 dòng, kiểm chứng được bằng test ngay trong phiên, và app vẫn chạy được sau khi merge. Nếu giữa chừng thấy item vượt cỡ: dừng, tách thành `B-xxxa/b` ngay trong file này rồi làm phần đầu.
- **Thứ tự:** theo milestone M1 → M9, trong milestone theo số ID, trừ khi cột "Phụ thuộc" cho phép đi trước. M4 và M5 không phụ thuộc M2/M3 nên có thể làm xen kẽ.
- **Mở đầu phiên:** đọc item + các file ghi trong "File" + quyết định D-nn được nhắc. Không đọc cả repo.
- **Definition of done (mọi item):**
  1. `pnpm -r build && pnpm -r test` pass (build chạy `tsc`, tức là typecheck).
  2. Test nêu trong item đã được thêm hoặc mở rộng.
  3. Item có đường chạy end-to-end thì thử fake mode: `AIDEV_FAKE=pass pnpm dev` (hoặc `fix-then-pass`), ghi một dòng kết quả vào mô tả PR.
  4. Nếu item đổi hoặc thêm một quyết định: thêm `D-nn` mới vào `docs/DECISIONS.md` (không sửa D cũ, ghi "thay D-xx"). Số D tiếp theo hiện là **D-162**.
  5. Đổi cột Status trong bảng mục 3 thành `done`.
- **Quy ước test UI:** `apps/web` chỉ có vitest môi trường `node` (`vite.config.ts`), không có jsdom và không viết Playwright (D-14). Vì vậy mọi logic UI phải nằm trong `apps/web/src/lib/*.ts` (hàm thuần, có test); component chỉ render. Component được kiểm bằng fake mode. `data-testid` hiện có phải giữ nguyên.
- **Cỡ:** S ≈ ≤150 dòng diff, M ≈ 150–400 dòng. Không có item L.

## 2. Milestone

| M | Mục tiêu | Giai đoạn kế hoạch | Số item |
|---|---|---|---|
| **M1** | Chọn được model; lỗi "model không dùng được" được nhận diện, chặn trước khi chạy, và có nút hành động. Gỡ đúng lỗi đang gặp (V3, phần lớn V2). | 1 + phần "thẻ lỗi có hành động" của 2 | 12 |
| **M2** | Trang session gọn (turn, stepper, inspector) và chạy tiếp từ bước lỗi mà không mất plan/implement (V1, V2). | 2 | 11 |
| **M3** | Nhiều session chạy song song an toàn; trang Sessions có "Needs you" (V4, V6). | 3 (trừ variants) | 7 |
| **M4** | Skill tạo và sửa trên UI, mang theo model, số vòng, quyền ghi (V5). | 4 | 7 |
| **M5** | Harness cho gate: contract v2, gate Python, thư viện gate, lock/cache, tự kiểm tra gate, màn hình Harness (H2–H7). | 4b (phần gate) | 11 |
| **M6** | Flow engine: `standard` giống hệt SPEC §4, rồi `quick`, `docs`, `bugfix`; chọn và sửa flow trên UI (H1). | 4b (phần flow) | 8 |
| **M7** | Cross-session tất định (trùng file, phụ thuộc/stack, base dịch, handoff), Live board, coordinator ở mức cơ bản. | 4c + coordinator (phân tích mục 5) | 8 |
| **M8** | Danh sách agent, review nhiều agent, GitHub Copilot (chỉ đọc), swimlane. | 4d (trừ Parallel/Join) | 7 |
| **M9** | Hoàn thiện: token/ngân sách, phím tắt, đường dẫn, mobile. | 5 | 2 |

Tổng: **75 item**. Phần để sau nằm ở [mục 7](#7-để-sau).

## 3. Bảng tổng hợp

| ID | Tiêu đề | M | Cỡ | Phụ thuộc | Status |
|---|---|---|---|---|---|
| B-001 | `AgentRunInput.model`/`effort`, provider ưu tiên input | M1 | S | — | done |
| B-002 | Settings: agent mặc định (provider/model/effort) + nối vào provider | M1 | M | B-001 | done |
| B-003 | Phân loại lỗi `model_unavailable` + `end_reason` | M1 | S | — | done |
| B-004 | Web: thẻ lỗi có hành động (model/auth/quota) + "New session with same settings" | M1 | M | B-003 | done |
| B-005 | Migration 3: cột agent theo task, orchestrator truyền model mỗi lượt | M1 | M | B-001 | done |
| B-006 | Chọn provider theo task (registry), `AIDEV_REVIEWER` thành mặc định | M1 | M | B-005 | done |
| B-007 | `POST /api/tasks` nhận `implementer`/`reviewer`; `TaskView` trả agent hiệu lực | M1 | S | B-002, B-006 | done |
| B-008 | Danh mục model + `GET /api/models` + `enabledModels` | M1 | M | B-002 | done |
| B-009 | Fake mode: `AIDEV_FAKE_UNAVAILABLE` | M1 | S | B-001, B-003 | done |
| B-010 | `POST /api/models/check` + cache 10 phút + 422 khi tạo task | M1 | M | B-007, B-008, B-009 | done |
| B-011 | Web: màn hình Models & settings | M1 | M | B-008, B-010 | done |
| B-012 | Web: khối "Agents" ở New session | M1 | M | B-007, B-010 | done |
| B-013 | `lib/timeline.ts`: gom event thành turn | M2 | M | — | done |
| B-014 | Web: turn thu gọn + gate dạng chip | M2 | M | B-013 | done |
| B-015 | `GET /api/tasks/:id/summary` | M2 | M | — | done |
| B-016 | Web: stepper + thanh trên của Session detail | M2 | M | B-015 | done |
| B-017 | Web: inspector (Diff / Plan / Gates / Review / Logs) | M2 | M | B-014, B-016 | done |
| B-018 | Nền cho resume: lưu baseline gate + session id, mở state machine | M2 | M | — | done |
| B-019 | `Orchestrator.resume` từ REVIEWING | M2 | M | B-006, B-018 | done |
| B-020 | Resume từ IMPLEMENTING + `note` chèn vào prompt | M2 | S | B-019 | done |
| B-021 | Server: `POST /api/tasks/:id/resume`, SSE sau resume, `resumable` | M2 | S | B-019 | done |
| B-022 | Web: nút Resume trên thẻ lỗi + ô nhập hướng dẫn | M2 | M | B-004, B-020, B-021 | done |
| B-023 | Fork session (core + API + nút) | M2 | M | B-007 | done |
| B-024 | Tách `TaskRunner` khỏi `Orchestrator` (không đổi hành vi) | M3 | M | B-019 | done |
| B-025 | Scheduler: `maxParallel`, nhiều approval cùng lúc, recover/shutdown | M3 | M | B-024 | done |
| B-026 | Giới hạn `maxPerProject`, semaphore theo provider, `slots_changed` | M3 | M | B-025 | done |
| B-027 | Khóa gate `full` theo project + thử lại `index.lock` | M3 | M | B-025 | done |
| B-028 | Test tích hợp song song + audit đồng thời + quyết định thay D-06 | M3 | M | B-026, B-027 | done |
| B-029 | Web: thanh bên (session gần đây, slots) + đổi chữ Task → Session | M3 | M | B-026 | done |
| B-030 | Web: trang Sessions có "Needs you", bộ lọc, thông báo trình duyệt | M3 | M | B-015, B-029 | done |
| B-031 | Skill: schema mở rộng + thứ tự Settings → Skill → Session | M4 | M | B-007 | done |
| B-032 | Skill: hai nguồn (global, project) + `source`/`kind` | M4 | M | B-031 | done |
| B-033 | API CRUD skill (ghi nguyên tử, lỗi theo trường) | M4 | M | B-032 | done |
| B-034 | Skill dry-run + thống kê theo skill | M4 | S | B-033 | done |
| B-035 | G0 ép `tools.writeAllow` của skill | M4 | M | B-031 | done |
| B-036 | Web: màn hình Skills (danh sách + form) | M4 | M | B-033 | done |
| B-037 | Web: Skills chế độ YAML, Duplicate, Dry-run; thẻ skill ở New session | M4 | M | B-034, B-036 | done |
| B-038 | Contract gate v2: `AIDEV_CONTEXT` + `metrics`/`cache_key` ở output | M5 | M | — | done |
| B-039 | Gate `runtime: python \| node \| binary \| shell` | M5 | M | — | done |
| B-040 | Helper `aidev_gate.py` (chỉ thư viện chuẩn) | M5 | M | B-038, B-039 | done |
| B-041 | `use: builtin/<name>` + gate `scope` | M5 | M | B-040 | done |
| B-042 | Gate có sẵn: `expect-fail`/`expect-pass`, `deps-changed` | M5 | M | B-041 | done |
| B-043 | Gate có sẵn: `secrets`, `md-links`, `todo-left` | M5 | M | B-041 | done |
| B-044 | Gate: `lock:` có tên, `parallel: true`, cache theo `cache_key` | M5 | M | B-038, B-027 | done |
| B-045 | Tự kiểm tra gate trên fixture (runner + API) | M5 | M | B-039 | done |
| B-046 | Thống kê gate từ audit: lịch sử, flaky, chưa từng fail | M5 | M | — | done |
| B-047 | Web: màn hình Harness | M5 | M | B-045, B-046 | done |
| B-047b | `GET /api/projects/:id/gates` + Harness gộp gate chưa từng chạy | M5 | S | B-047 | done |
| B-048 | Phản hồi nhanh sau mỗi lần sửa (`on: edit`, PostToolUse) | M5 | M | B-039 | done |
| B-049 | Flow: schema, loader, kiểm tra hợp lệ, định nghĩa `standard` | M6 | M | — | done |
| B-050 | Tách `runTask` thành các hàm bước (không đổi hành vi) | M6 | M | B-024 | done |
| B-051 | Trình chạy flow + `standard` giống hệt hiện tại + cột `tasks.flow` | M6 | M | B-049, B-050 | done |
| B-052 | Flow `quick` và `docs` | M6 | M | B-051, B-041, B-043 | done |
| B-053 | Flow `bugfix` | M6 | M | B-052, B-042 | done |
| B-054 | API flow + chọn flow khi tạo task + Decider `chooseFlow` | M6 | M | B-051 | done |
| B-055 | Web: chọn flow và xem các bước ở New session | M6 | M | B-054 | done |
| B-056 | Web: sửa flow (thêm, xóa, đổi thứ tự, `on_fail`) | M6 | M | B-055 | done |
| B-057 | Phát hiện hai session cùng sửa một file | M7 | M | B-028 | done |
| B-058 | `task_deps` (after/stack) + scheduler tôn trọng phụ thuộc + API quyết định | M7 | M | B-057, B-023 | done |
| B-059 | Base bị dịch: phát hiện, rebase, chạy lại G1/G2 | M7 | M | B-058 | done (a; b → mục 7) |
| B-060 | Handoff finding giữa các session (người dùng duyệt) | M7 | M | B-057, B-020 | done |
| B-061 | `GET /api/board` | M7 | S | B-057 | done |
| B-062 | Web: Live board v1 | M7 | M | B-061 | done |
| B-063 | Coordinator: `parent_task_id`, bảng đề xuất, API duyệt | M7 | M | B-058 | done |
| B-064 | Coordinator: lượt chạy chỉ đọc sinh đề xuất `split`/`depends_on`/`brief` | M7 | M | B-063, B-006 | split → a, b |
| B-064a | Coordinator (core + API): phase `coordinate`, vòng coordinator, fake, `kind: coordinator` | M7 | M | B-063, B-006 | done |
| B-064b | Coordinator: dải coordinator trên Live board (session con, nhãn phụ thuộc, Approve/Reject) | M7 | S | B-064a | done |
| B-065 | `agents.yaml`: loader, kiểm tra, `GET /api/agents` | M8 | M | B-006 | done |
| B-066 | Bước flow tham chiếu agent; ép `access: read` và `allow_write` theo agent | M8 | M | B-065, B-051, B-035, B-041 | done |
| B-067 | Bước review nhiều agent + cách gộp | M8 | M | B-066 | done |
| B-068 | Gộp finding trùng + Decider `isSameFinding` + ghi nguồn | M8 | M | B-067 | done |
| B-069 | `CopilotProvider` (chỉ đọc) + trạng thái đăng nhập | M8 | M | B-006 | done |
| B-070 | Web: danh sách agent ở New session + provider Copilot ở Settings | M8 | M | B-067, B-069, B-055 | done |
| B-071 | Web: component swimlane (Live board + tab Flow) | M8 | M | B-062, B-055 | done |
| B-072 | Tổng token theo session + `budgetCap` dừng ở "Needs you" | M9 | M | B-015, B-021 | done |
| B-073 | Phím tắt, đường dẫn tương đối, thanh bên trên mobile | M9 | S | B-029 | done |
| B-074 | Web: form skill giữ trường lạ + `defaultFlow`/`budgetCap`; ô ngân sách ở New session | M9 | S | B-054, B-072 | done |
| B-075 | Web: sidebar "Recent sessions" đè dòng "Keys:" | fix | S | — | done |
| B-076 | Web mobile: nav ngang cuộn được, có dấu hiệu cuộn | fix | S | — | done |
| B-077 | Web Harness: cột tên gate không bẻ từng ký tự | fix | S | — | done |
| B-078 | Web: bỏ nhãn tiếng Việt lẫn trong UI ("Auto — để Decider chọn") | fix | S | — | done |
| B-079 | Web: session chờ phụ thuộc không hiện "all parallel slots are busy" | fix | S | — | done |
| B-080 | Web: không hiện "Resume from implement" khi chưa có plan | fix | S | — | done |
| B-081 | Web: số trên tab Review đếm đúng | fix | S | — | done |
| B-082 | Resume: đếm vòng / `max_iterations` sau resume ("Round 3 / 2") | fix | S | — | done |
| B-083 | Web: chi tiết session coordinator (badge, nút, JSON thô) | fix | S | B-064b | done |
| B-084 | Live board: header tóm tắt epic, banner, chú thích agent | M10 | S | B-062 | done |
| B-085 | Live board: swimlane mở sẵn theo agent, cột Running now, card session có agent/now/phụ thuộc | M10 | M | B-071 | done |
| B-086 | Live board: card coordinator đầy đủ + Epic sign-off | M10 | M | B-064b | done |
| B-087 | Live board: Decision inbox (pending, nguồn, auto-rules) | M10 | S | B-062 | done |
| B-088 | Live board: panel Orchestrator / Jev | M10 | S | B-071 | done |
| B-089 | Live board: Handoff outbox | M10 | S | B-060 | done |
| B-090 | Live board: epic log nhóm theo epic | M10 | S | B-061 | done |
| B-091 | Coordinator không giữ slot khi đang chờ session con | fix | M | B-064a | done |
| B-092 | Coordinator chạm trần lượt: chờ duyệt đề xuất của lượt cuối rồi mới kết thúc | fix | S | B-086 | done |
| B-093 | Gate `integrity` đếm test `t.test(` (node:test, tap) | fix | S | — | done |
| B-094 | Mobile: nav tự cuộn tới mục đang chọn | fix | S | B-076 | done |
| B-095 | Settings: ô Max parallel / Max per project | fix | S | — | done |
| B-096 | Coordinator: trường tùy chọn rỗng trong split không làm hỏng lượt | fix | S | B-064a | done |
| B-097 | Coordinator: timeline hiện output không hợp lệ; nhãn token "coordinator"; dòng now nhắc session xếp hàng | fix | S | B-086 | done |
| B-098 | Live board: header/banner giữ epic đã sign-off khi các session con còn trên board | fix | S | B-084 | done (gộp vào B-100) |
| B-099 | Ô slot: tách session chờ phụ thuộc khỏi "queued" (chờ slot) | fix | S | B-091 | todo |
| B-100 | Live board: bố cục theo thiết kế (cột coordinator, sơ đồ luồng, thẻ session gọn, swimlane rộng) | M10 | M | B-084…B-090 | done |
| B-101 | Live board: đường nối SVG đo theo vị trí thẻ, hiệu ứng chuyển động, agent trong thẻ | M10 | M | B-100 | done |
| B-102 | Hỏi–đáp với agent tại điểm dừng (chat với agent): chờ duyệt plan / PR, session FAILED / STOPPED, đề xuất của coordinator, Revise, yêu cầu sửa PR | M10 | L | B-021, B-064a | done (v5) |
| B-103 | Live board đợt 1: thẻ giữ chỗ theo #seq, một bộ từ trạng thái, bỏ trùng lặp, swimlane đủ rộng có chữ trong ô, session đang chọn nằm trên URL | M10 | M | B-100, B-101 | done |
| B-104 | Live board đợt 2: hàng chờ "Needs you" trên bảng, session đã xong ở lại bảng, tóm tắt epic và chọn epic để hiển thị | M10 | M | B-103 | done |
| B-105 | Live board đợt 3: cột Harness, sơ đồ luồng chuyển sang trang Harness, phím tắt trên bảng | M10 | M | B-104 | done |
| B-106 | Duyệt plan / PR theo từng session của epic: chọn khi duyệt split, đổi được sau khi tạo (một session hoặc cả epic) | M10 | M | B-063, B-104 | done |
| B-107 | Sửa sau lần test thật B-102 / B-106: coordinator chỉ chạy lượt khi session con kết thúc, tải lại trang session đã resume, tổng token, Approvals của epic sau khi coordinator kết thúc, lọc Audit theo loại, plan hiển thị Markdown, ghi chú chi phí khi hỏi agent | M10 | M | B-102, B-106 | done |
| B-108 | Model của từng bước trong flow tùy biến: hỏi đúng agent đã làm, `implementer` / `reviewer` trong flow theo lựa chọn của session, kiểm model của agent trước khi chạy, ghi model lấy từ Settings vào timeline, model riêng cho coordinator; flow mẫu `test-first` đủ mọi loại bước | M10 | M | B-066, B-102 | done |
| B-109 | Ngân sách token tính theo trọng số (token đọc từ cache ×0.1, ghi cache ×1.25, đầu ra ×5); ghi riêng phần cache trong `usage`; sửa token đầu ra của Claude bị đếm thiếu; lượt bị Stop không còn mất token | M10 | M | B-072, B-107 | done |
| B-110 | Flow chọn cho epic thành flow của các session con (trước đây form bỏ lựa chọn đó khi gửi, session con rơi về Auto rồi `standard`); đề xuất split và trang epic ghi rõ flow | M10 | S | B-064, B-108 | done |
| B-111 | Flow, agent, skill của project chưa commit: báo ngay lúc tạo session/epic (trước đây tạo được rồi session hỏng `config_error` ở bước đầu); form đánh dấu "not committed"; coordinator được biết lý do session con lỗi | M10 | S | B-054, B-066, B-110 | done |
| B-112 | Lượt agent hỏng vì lỗi tạm thời của provider (529 Overloaded, 5xx, rớt kết nối): aidev tự chờ rồi chạy lại lượt đó (30 s, 90 s, 3 phút) thay vì cho cả session FAILED; giao diện nói rõ đang chờ chạy lại | M10 | S | B-111 | done |
| B-113 | Thẻ lượt agent ghi tên bước của flow ("step test", "step build") thay cho chữ "implementing" khi bước không tên là implement; sự kiện của lượt có thêm `step` | M10 | S | B-066, B-112 | done |
| B-114 | Coordinator được biết flow của từng session và được giải thích rằng dãy 6 chặng tiến độ không phải danh sách bước của flow (trước đây nó báo nhầm "session không chạy flow đã chọn") | M10 | S | B-064, B-110 | done |
| B-115 | Nút "Run again from the start" cho session FAILED / STOPPED: tạo session mới cùng cấu hình trên commit hiện tại, thay chỗ session cũ trong epic (session đang chờ session cũ chuyển sang chờ session mới) | M10 | M | B-058, B-063, B-111 | done |
| B-116 | Resume from implement sau khi gate cuối trượt integrity (trước đây bị khóa); trong flow có nhiều bước ghi, Resume vào đúng bước mà lần chạy trước sẽ quay lại, không phải bước ghi cuối | M10 | M | B-020, B-052, B-072, B-115 | done |
| B-117 | Gate `integrity`: mục `scripts` của `package.json` xét theo từng script. Script có từ đầu vẫn được bảo vệ; thêm script mới (`start`, `dev`, `build`…) được phép, trừ hook của script cũ và script npm tự chạy khi install | M10 | S | B-116 | done |

## 4. Chi tiết từng item

Viết tắt file test: `core/test/…` = `packages/core/test/…`; `server/…` = `apps/server/src/…`; `web/…` = `apps/web/src/…`.

---

### M1 — Chọn model + lỗi có cách sửa

#### B-001 — `AgentRunInput.model`/`effort`, provider ưu tiên input (S)
- **Vì sao:** V3, giai đoạn 1. `ClaudeProviderOptions.model` (`claude.ts:51`) và `CodexProviderOptions.model`/`modelReasoningEffort` (`codex.ts:34–37`) đã có nhưng chỉ đặt được ở constructor.
- **Làm:** thêm `model?: string; effort?: string` vào `AgentRunInput`; `ClaudeProvider.run` và `CodexProvider.run` dùng `input.model ?? options.model` (Codex: `input.effort` → `modelReasoningEffort`, có kiểm tra giá trị hợp lệ theo type của SDK). `FakeProvider` ghi lại `model`/`effort` vào `FakeCall` để test đọc được.
- **Không làm:** `effort` cho Claude nếu type `Options` của SDK đã cài không có trường tương ứng (xem Q5; đọc `sdk.d.ts`, không viết theo trí nhớ — SPEC §2). Không đổi orchestrator.
- **File:** `packages/core/src/providers/{types,claude,codex,fake}.ts`.
- **Nghiệm thu:** gọi `run({model:'x'})` với SDK mock thì option `model` gửi sang SDK là `'x'` dù constructor đặt `'y'`; không truyền thì hành vi như cũ.
- **Test:** mở rộng `core/test/providers/claude.test.ts`, `codex.test.ts`, `fakeProvider.test.ts`.
- **Ghi chú:** lệch SPEC §3 ("interface cố định") → ghi D-96.

#### B-002 — Settings: agent mặc định + nối vào provider (M)
- **Vì sao:** V3. Lát cắt dọc đầu tiên: sau item này người dùng đổi được model toàn cục mà chưa cần migration.
- **Làm:** `AppSettings` thêm `defaultImplementer` và `defaultReviewer` kiểu `{provider, model?, effort?}` (validate trong `validateSettingsPatch`, đọc trong `SettingsStore.get`). `SettingsAwareClaudeProvider.run` chèn model/effort mặc định vào input khi input chưa có; thêm lớp tương tự cho Codex. Trang Settings thêm 2 nhóm ô nhập chữ (model, effort) cho implementer và reviewer.
- **Không làm:** dropdown model, kiểm tra quyền (B-008/B-010/B-011). `defaultReviewer.provider` chưa có hiệu lực cho tới B-006 (reviewer vẫn theo `AIDEV_REVIEWER`); ghi rõ trên UI.
- **File:** `apps/server/src/{settings,providers}.ts`, `apps/web/src/pages/Settings.tsx`, `apps/web/src/lib/{types,api}.ts`.
- **Nghiệm thu:** `PUT /api/settings {defaultReviewer:{provider:'codex',model:'gpt-5-codex'}}` lưu được và đọc lại đúng; lượt kế tiếp của reviewer nhận `model='gpt-5-codex'`; giá trị rỗng = không truyền model (SDK tự chọn).
- **Test:** `server/app.test.ts` (settings round-trip + validate), `server/compose.test.ts` (wrapper chèn model; kiểm bằng provider giả).
- **Ghi chú:** bảng `settings` do server sở hữu (D-75), không nằm trong migration của core.

#### B-003 — Phân loại lỗi `model_unavailable` + `end_reason` (S)
- **Vì sao:** V2. Hiện `errors.ts` chỉ có `quota`/`auth`; mọi lỗi agent thành `agent_error` (D-30).
- **Làm:** thêm kind `model` với tiền tố `model:` (cùng cơ chế D-55), regex cho các mẫu "does not have access to model", `model_not_found`, "model … does not exist", "not supported … model", "invalid model". Thêm `'model_unavailable'` vào `END_REASONS`; trong `runAgent` của orchestrator, lỗi có tiền tố `model:` → `TaskEnd('FAILED','model_unavailable', message)`; `end_detail` giữ tên model nếu trích được.
- **Không làm:** UI (B-004), fake mode (B-009).
- **File:** `packages/core/src/providers/errors.ts`, `packages/core/src/types.ts`, `packages/core/src/orchestrator/orchestrator.ts`.
- **Nghiệm thu:** chuỗi lỗi thật của ảnh chụp (`gpt-5.4`, "does not have access") được phân loại `model`; "rate limit" vẫn là `quota`; lỗi khác không đổi; task kết thúc `FAILED/model_unavailable`.
- **Test:** `core/test/providers/errors.test.ts`, `core/test/orchestrator.test.ts` (FakeProvider trả `error` có tiền tố).
- **Ghi chú:** cần chuỗi lỗi nguyên văn của cả hai SDK; nếu chưa có, lấy từ audit của task #2 (`end_detail`). Ghi D mới (mở rộng D-30/D-55).
- **Chuỗi lỗi thật (Codex, task bị lỗi model, `end_reason=agent_error`):** ``codex: Project `proj_…` does not have access to model `gpt-5.4` ``. Lưu ý: (a) message đã có tiền tố vendor `codex:` từ `codex.ts:129`, nên kết quả sau `formatAgentError` là `model: codex: …`; (b) tên model nằm trong dấu backtick → trích được cho `end_detail`; (c) trong test dùng project id giả (`proj_TEST`), không dùng id thật. Chưa có chuỗi thật của Claude SDK.

#### B-004 — Web: thẻ lỗi có hành động + "New session with same settings" (M)
- **Vì sao:** V2; "bước đầu nên làm ngay" ở kế hoạch mục 4. Chưa cần resume.
- **Làm:** mở rộng `errorHint()` (`lib/format.ts`) cho `model:` và `end_reason = model_unavailable`: trả `{kind, text, actions[]}` với action `settings` (tới `/settings`) và `clone` (tới `/new?from=<taskId>`). `TaskDetail` hiện thẻ lỗi thay cho dòng chữ đỏ ở khối `end-reason`. `NewTask` đọc `?from=` và điền sẵn project, skill, mô tả, approve, max iterations từ task cũ.
- **Không làm:** Resume (B-022). Chọn model trong form (B-012).
- **File:** `apps/web/src/lib/format.ts`, `apps/web/src/pages/{TaskDetail,NewTask}.tsx`, `apps/web/src/Timeline.tsx` (`HintLine`), `styles.css`.
- **Nghiệm thu:** task `FAILED/model_unavailable` hiện thẻ có 2 nút; bấm "New session with same settings" mở form đã điền; hint `quota`/`auth` cũ vẫn hiện (`data-testid="error-hint"` giữ nguyên).
- **Test:** thêm `web/lib/format.test.ts` (errorHint cho 3 loại + không khớp).

#### B-005 — Migration 3: cột agent theo task, orchestrator truyền model (M)
- **Vì sao:** giai đoạn 1 (Core). Cấu hình theo từng session.
- **Làm:** migration 3 thêm vào `tasks`: `implementer_provider`, `implementer_model`, `implementer_effort`, `reviewer_provider`, `reviewer_model`, `reviewer_effort` (đều NULL được). Cập nhật `Task`, `NewTaskInput`, `TaskStore` (create/map). `runAgent` truyền `model`/`effort` của vai tương ứng vào `provider.run`. Event `agent_prompt` thêm `model?` (payload audit; không đổi định dạng hash).
- **Không làm:** chọn provider theo task (B-006) — hai cột `*_provider` được lưu nhưng chưa dùng. API (B-007).
- **File:** `packages/core/src/db/{schema,stores}.ts`, `packages/core/src/orchestrator/{orchestrator,events}.ts` (+ nơi khai báo `Task`).
- **Nghiệm thu:** DB cũ (user_version 2) nâng lên 3 không mất dữ liệu; task có `reviewer_model='m'` thì `FakeCall.model === 'm'` ở lượt review; NULL → không truyền.
- **Test:** `core/test/db.test.ts` (migrate từ v2), `core/test/orchestrator.test.ts`.

#### B-006 — Chọn provider theo task, `AIDEV_REVIEWER` thành mặc định (M)
- **Vì sao:** giai đoạn 1: "bỏ `AIDEV_REVIEWER`, thay bằng lựa chọn reviewer theo session". Hiện `OrchestratorDeps` chỉ có một `implementer` và một `reviewer` cố định.
- **Làm:** `OrchestratorDeps` nhận thêm `resolveProvider?(role, providerId) → AgentProvider` (không có thì dùng `implementer`/`reviewer` như cũ để test cũ không đổi). Server dựng registry `{claude, codex}`; reviewer của task = `task.reviewerProvider ?? settings.defaultReviewer.provider ?? AIDEV_REVIEWER ?? 'codex'`. `/api/meta.reviewer` trả giá trị mặc định.
- **Không làm:** Codex làm implementer — từ chối với lỗi rõ ràng (Codex đang chạy sandbox read-only, D-16/D-59; xem Q15). Copilot (B-069).
- **File:** `packages/core/src/orchestrator/orchestrator.ts`, `apps/server/src/{providers,app}.ts`.
- **Nghiệm thu:** hai task liên tiếp với reviewer khác nhau dùng đúng provider; audit `actor` đúng vendor (D-95); fake mode không đổi; `AIDEV_REVIEWER=claude` vẫn là mặc định khi task và settings không chỉ định.
- **Test:** `server/compose.test.ts`, `core/test/orchestrator.test.ts`, `core/test/providers/claudeReviewer.test.ts` (không đổi, phải pass).
- **Ghi chú:** D mới cập nhật D-95.

#### B-007 — `POST /api/tasks` nhận `implementer`/`reviewer`; `TaskView` trả agent hiệu lực (S)
- **Làm:** `CreateTaskBody` thêm `implementer?` và `reviewer?` (`{provider?, model?, effort?}`), truyền xuống `createTask`. `TaskView` thêm `effectiveAgents` (task > settings > env). Event `task_created` thêm hai trường này.
- **Không làm:** 422 theo trạng thái model (B-010).
- **File:** `apps/server/src/{routes,taskView}.ts`, `apps/web/src/lib/types.ts`.
- **Nghiệm thu:** tạo task có `reviewer.model` → `GET /api/tasks/:id` trả đúng; provider lạ → 400; implementer `codex` → 400 với thông báo ở B-006.
- **Test:** `server/app.test.ts`.

#### B-008 — Danh mục model + `GET /api/models` + `enabledModels` (M)
- **Vì sao:** giai đoạn 1 (Server). Hiện code không có danh sách model nào.
- **Làm:** `apps/server/src/models.ts`: danh mục khởi đầu theo provider (hằng số, người dùng thêm/bớt được), `AppSettings.enabledModels` (`{provider, model}[]`), `GET /api/models` trả `{provider, model, enabled, status: 'unchecked', checkedAt: null}`. Model do người dùng tự gõ được chấp nhận (danh mục chỉ là gợi ý).
- **Không làm:** kiểm tra quyền (B-010).
- **File:** `apps/server/src/{models,settings,routes}.ts`.
- **Nghiệm thu:** danh sách gồm danh mục mặc định ∪ `enabledModels` ∪ model mặc định trong settings; thêm model tự do rồi đọc lại được.
- **Test:** `server/app.test.ts`.
- **Ghi chú:** nguồn danh mục chưa được kế hoạch nêu (Q5). Không viết cứng tên model vào core.

#### B-009 — Fake mode: `AIDEV_FAKE_UNAVAILABLE` (S)
- **Vì sao:** tiêu chí "xong khi" của giai đoạn 1; là cách duy nhất để test end-to-end lỗi model.
- **Làm:** `fakeScenario`/`FakeProviderOptions` nhận `unavailableModels: string[]`; khi `input.model` nằm trong danh sách, lượt đó phát `error` với message `model: … does not have access to model <m>`. Server đọc `AIDEV_FAKE_UNAVAILABLE` (danh sách phân cách bằng dấu phẩy).
- **File:** `packages/core/src/providers/fake.ts`, `apps/server/src/{providers,app}.ts`.
- **Nghiệm thu:** `AIDEV_FAKE=pass AIDEV_FAKE_UNAVAILABLE=gpt-5.4`: task có reviewer `gpt-5.4` kết thúc `FAILED/model_unavailable` sau khi plan, implement, G1, G2 đã pass; task dùng model khác thì PR_CREATED.
- **Test:** `core/test/fakeProvider.test.ts`, `server/compose.test.ts`.

#### B-010 — `POST /api/models/check` + cache 10 phút + 422 (M)
- **Vì sao:** nguyên tắc "kiểm tra trước khi chạy".
- **Làm:** `apps/server/src/modelCheck.ts`: với từng model đang bật, chạy một lượt tối thiểu qua provider (prompt ngắn, thư mục tạm rỗng, chỉ đọc), phân loại bằng `classifyAgentError` → `available | unavailable | unchecked` + `checkedAt` + `error`; cache trong bộ nhớ 10 phút; chạy tuần tự, có timeout ngắn. `GET /api/models` trả trạng thái từ cache. `POST /api/tasks` trả **422** kèm `{model, suggestions[]}` khi model được chọn (hoặc mặc định hiệu lực) đang `unavailable`.
- **Không làm:** tự kiểm tra định kỳ (chỉ khi người dùng bấm — rủi ro quota, kế hoạch mục 5).
- **File:** `apps/server/src/{modelCheck,routes,models}.ts`.
- **Nghiệm thu:** fake mode với `AIDEV_FAKE_UNAVAILABLE=gpt-5.4`: sau check, `gpt-5.4` là `unavailable`, tạo task với nó trả 422; model `unchecked` không bị chặn; cache hết hạn thì trạng thái về `unchecked`.
- **Test:** `server/app.test.ts` (clock giả cho cache).
- **Ghi chú:** "prompt 1 token" trong kế hoạch không ép được với agent SDK (Q6). Lỗi `quota`/`auth` khi check không được ghi thành `unavailable`.

#### B-011 — Web: màn hình Models & settings (M)
- **Làm:** thay các ô nhập chữ của B-002 bằng bảng model theo provider (bật/tắt, chấm trạng thái, thời điểm kiểm tra, lỗi), nút "Check access", chọn mặc định cho implementer/reviewer, ô thêm model. Logic chọn/gợi ý nằm ở `lib/models.ts`.
- **File:** `apps/web/src/pages/Settings.tsx`, `apps/web/src/lib/{models,api,types}.ts`, `hooks.ts`, `styles.css`.
- **Nghiệm thu:** fake mode: bấm Check access thấy `gpt-5.4` đỏ; đặt mặc định rồi reload vẫn giữ; các `data-testid` cũ của Settings còn nguyên.
- **Test:** thêm `web/lib/models.test.ts` (sắp xếp, gợi ý model thay thế cùng provider).

#### B-012 — Web: khối "Agents" ở New session (M)
- **Làm:** `NewTask.tsx` thêm khối Agents: với implementer và reviewer có 3 ô chọn (provider, model, effort) + chấm trạng thái; mặc định lấy từ settings; model `unavailable` thì hiện gợi ý thay thế và vô hiệu nút Create; xử lý 422 từ server. `?from=<taskId>` (B-004) điền luôn agents.
- **File:** `apps/web/src/pages/NewTask.tsx`, `apps/web/src/lib/{models,api,types}.ts`.
- **Nghiệm thu (tiêu chí của giai đoạn 1):** fake mode, tạo session với `gpt-5.4` bị chặn ngay ở form; đổi sang model khác thì tạo được và session chạy tới PR_CREATED.
- **Test:** `web/lib/models.test.ts` (trạng thái form → cho phép submit hay không).

---

### M2 — Trang session gọn + chạy tiếp từ bước lỗi

#### B-013 — `lib/timeline.ts`: gom event thành turn (M)
- **Vì sao:** V1. Hiện mỗi `agent_event` là một dòng.
- **Làm:** thêm hàm thuần `summarizeTurn(item: agent)` → `{toolCounts: {Read: 14, Edit: 7}, filesChanged[], blockedCount, usage, finalText, error}` và `relativePath(path, worktree)`; item `agent` trong model mang thêm `model` (từ `agent_prompt`). Không đổi hình dạng `TimelineItem` hiện có ngoài việc thêm trường.
- **Không làm:** render (B-014). Số dòng +/− theo file (không có trong event; lấy từ diff ở B-015).
- **File:** `apps/web/src/lib/timeline.ts` (+ có thể tách `lib/turns.ts`).
- **Nghiệm thu:** một turn 21 tool call cho đúng số đếm theo tên tool; đường dẫn tuyệt đối trong worktree thành tương đối, ngoài worktree giữ nguyên; tool bị G0 chặn được đếm riêng.
- **Test:** mở rộng `web/lib/timeline.test.ts`.

#### B-014 — Web: turn thu gọn + gate dạng chip (M)
- **Làm:** `Timeline.tsx`: thẻ agent mặc định thu gọn — tiêu đề (agent + phase + model), chip theo loại tool, tóm tắt cuối, danh sách file đã đổi; "Show steps" mới hiện từng tool call với đường dẫn tương đối. Gate của một stage hiện trên một dòng, mỗi gate một chip theo trạng thái; bấm chip mở findings ngay bên dưới (inspector đến ở B-017).
- **File:** `apps/web/src/Timeline.tsx`, `styles.css`.
- **Nghiệm thu:** fake mode `fix-then-pass`: trang task cao không quá ~2 màn hình khi mọi turn thu gọn; `data-testid` `agent-output`, `gate-result`, `tool-call`, `findings` vẫn tồn tại (có thể nằm trong phần mở rộng).
- **Test:** logic đã test ở B-013; kiểm bằng fake mode.
- **Kết quả (wave 1):** turn thu gọn + gate chip xong; fake `fix-then-pass` trang cao ~3.8 màn hình (1280×900), chưa đạt "≤ ~2 màn hình" — phần còn lại do B-017 (inspector) và thu gọn ghi chú state/info.

#### B-015 — `GET /api/tasks/:id/summary` (M)
- **Vì sao:** stepper và bảng Sessions cần dữ liệu tổng hợp, không để client tự cộng.
- **Làm:** `apps/server/src/summary.ts` tính từ audit: `steps[]` (Plan, Approval, Implement, Gates, Review, PR với trạng thái `pending|running|done|failed|skipped|waiting` và vòng hiện tại), token theo lượt và tổng theo vai, số file đổi và +/− từ event `diff` gần nhất, số vòng.
- **Không làm:** chi phí bằng tiền (không có dữ liệu, Q7).
- **File:** `apps/server/src/{summary,routes}.ts`, `apps/web/src/lib/types.ts`.
- **Nghiệm thu:** task PR_CREATED: mọi bước `done`; task fail ở review: Review `failed`, các bước trước `done`; task đang chờ duyệt plan: Approval `waiting`; tổng token khớp `task_finished.usage`.
- **Test:** `server/app.test.ts` (chạy task fake rồi gọi summary), test đơn vị cho hàm thuần `buildSummary(events)`.

#### B-016 — Web: stepper + thanh trên của Session detail (M)
- **Làm:** component `Stepper` (Plan › Approval › Implement › Gates › Review › PR) đọc `/summary`, bấm vào bước thì cuộn tới phần tương ứng của transcript. Thanh trên: tiêu đề, trạng thái, model, số vòng, token, đường dẫn worktree (nút copy), Stop.
- **Không làm:** nút "Open worktree" mở ứng dụng ngoài (Q16); Fork/Resume (B-022/B-023).
- **File:** `apps/web/src/pages/TaskDetail.tsx`, `apps/web/src/components.tsx`, `apps/web/src/lib/{api,stepper}.ts`, `hooks.ts`.
- **Nghiệm thu:** stepper cập nhật theo SSE (tải lại summary khi có `task_state`); `task-meta`, `stop-button`, `task-iteration` giữ nguyên testid.
- **Test:** thêm `web/lib/stepper.test.ts` (ánh xạ bước → vị trí cuộn/nhãn).

#### B-017 — Web: inspector (Diff / Plan / Gates / Review / Logs) (M)
- **Làm:** bố cục 2 cột: transcript ở giữa, inspector bên phải có 5 tab; bấm chip gate hoặc thẻ review trong transcript thì mở đúng tab và mục. Tab Logs là timeline đầy đủ như hiện tại (đường dẫn tuyệt đối chỉ ở đây). Màn hình hẹp: inspector xuống dưới.
- **File:** `apps/web/src/pages/TaskDetail.tsx`, `apps/web/src/Timeline.tsx`, thêm `apps/web/src/Inspector.tsx`, `styles.css`.
- **Nghiệm thu:** tab Diff hiện diff mới nhất (`diff-viewer`), Plan hiện `tasks.plan`, Gates liệt kê theo vòng, Review hiện findings; chọn tab giữ qua SSE update.
- **Test:** hàm chọn dữ liệu cho từng tab trong `lib/timeline.ts` (mở rộng `timeline.test.ts`).

#### B-018 — Nền cho resume: lưu baseline gate + session id, mở state machine (M)
- **Vì sao:** rủi ro "resume và tính toàn vẹn" (kế hoạch mục 5). Hiện baseline integrity và `.aidev/**` checksum chỉ nằm trong bộ nhớ của `GateSession`; `implementerSession` chỉ nằm trong `RunContext`; `canTransition` cấm mọi chuyển từ state cuối.
- **Làm:** (1) `GateInitInput` thêm `baseline?` và `GateSession` thêm `exportBaseline?()`; orchestrator lưu baseline (JSON) vào cột mới `tasks.gate_baseline` ngay sau `init`. (2) Lưu `implementer_session_id` và `base_ref` vào `tasks` (migration 4). (3) `stateMachine.ts`: hàm riêng `canResume(from, to)` cho `FAILED|STOPPED → IMPLEMENTING|REVIEWING`, không nới `canTransition`.
- **Không làm:** `resume()` (B-019).
- **File:** `packages/core/src/gates/{types,runner}.ts`, `packages/core/src/db/{schema,stores}.ts`, `packages/core/src/orchestrator/{orchestrator,stateMachine}.ts`.
- **Nghiệm thu:** `init` với baseline đã lưu cho kết quả integrity giống hệt session gốc (xóa test sau khi "khởi động lại" vẫn bị bắt); task chạy bình thường không đổi hành vi.
- **Test:** `core/test/gates/gates.test.ts`, `core/test/units.test.ts` (state machine), `core/test/db.test.ts`.

#### B-019 — `Orchestrator.resume` từ REVIEWING (M)
- **Vì sao:** V2 — đúng ca task #2: plan, implement, gate đã xong, review lỗi model.
- **Làm:** `resume(taskId, {from:'REVIEWING', reviewer?})` cho task `FAILED|STOPPED` còn worktree: dựng lại `RunContext` từ DB (plan, iteration, handle từ `worktree_path`/`branch`/`base_ref`, baseline đã lưu), kiểm tra HEAD đúng branch và cây sạch (`restore`), chạy tiếp từ review trên commit cuối rồi đi tiếp vòng lặp bình thường. Audit `task_resumed {from, reviewer, previousEnd}`. Từ chối: `end_reason = integrity`-liên quan (gate integrity fail ở vòng cuối), worktree mất, task đang chạy.
- **Không làm:** resume từ IMPLEMENTING và `note` (B-020); API (B-021). Server restart vẫn **không** tự resume (D-07 giữ nguyên phần đó).
- **File:** `packages/core/src/orchestrator/orchestrator.ts`, `packages/core/src/orchestrator/events.ts`, `packages/core/src/workspace/{types,gitWorkspace}.ts` (mở lại handle từ worktree có sẵn), `packages/core/src/fakes/workspace.ts`.
- **Nghiệm thu:** task fail `model_unavailable` ở review → `resume` với reviewer khác → PR_CREATED; audit không có `agent_prompt` phase `plan`/`implement` mới; số vòng không tăng; chuỗi hash audit vẫn verify.
- **Test:** `core/test/orchestrator.test.ts`, `core/test/integration.test.ts` (git thật).
- **Ghi chú:** D mới cập nhật D-07. `PerTaskFakeProvider` khóa theo `cwd` nên kịch bản fake tiếp tục bộ đếm cũ — cần kịch bản fake cho resume (Q22).

- **Ghi chú thêm (review B-018, D-103):** `resumeBlocker` hiện chỉ chặn integrity `fail` và không nhận baseline. B-019 phải thêm: baseline NULL → không resume (blocker mới, ví dụ `no_baseline`); resume vào REVIEWING chỉ khi lần G1 cuối có integrity `pass` (`env_error` → `integrity_unverified`, chỉ cho vào IMPLEMENTING). Test `resumeBlocker(task,[g1('env_error')])` hiện trả null — cập nhật theo D-103 (đây là đổi hành vi có chủ đích, ghi trong commit). Init gate khi resume: `baseline: tasks.getGateBaseline(id)`; `handle.baseRef` từ `tasks.baseRef`; implementer bắt đầu phiên mới.

- **Ghi chú thêm (từ B-006):** provider được cache theo run context; resume tạo context mới sẽ resolve lại, nên reviewer có thể đổi vendor nếu Settings/env đổi giữa chừng. B-019 ghi provider thực dùng (ví dụ ghi `tasks.reviewer_provider` ở lần resolve đầu khi đang NULL, hoặc đọc `providerId` từ audit) và dùng lại khi resume.

#### B-020 — Resume từ IMPLEMENTING + `note` (S)
- **Làm:** `resume` nhận `from:'IMPLEMENTING'` (bắt đầu một vòng mới với findings của vòng fail cuối, đọc lại từ audit) và `note?` (chèn vào prompt lượt kế tiếp dưới tiêu đề "User guidance", ghi audit `user_note`). Cho phép `maxIterations` tăng thêm khi resume task `max_iterations`.
- **File:** `packages/core/src/orchestrator/{orchestrator,prompts}.ts`.
- **Nghiệm thu:** task `stuck` → resume với note → prompt implement chứa note và findings cũ; resume không reset phát hiện loop kẹt sai cách (vòng đầu sau resume không so với vòng trước resume).
- **Test:** `core/test/orchestrator.test.ts`, `core/test/units.test.ts` (prompt).

#### B-021 — Server: `POST /api/tasks/:id/resume`, SSE sau resume, `resumable` (S)
- **Làm:** route resume (409 khi không resume được, kèm lý do). `TaskView.resumable: {from: [...]} | null`. SSE `/api/tasks/:id/events` hiện tự đóng sau `task_finished` (D-76): khi phát lại lịch sử chỉ đóng nếu `task_finished` là event cuối **và** task đang ở state cuối; thêm `task_resumed` vào `LIST_EVENTS`.
- **File:** `apps/server/src/{routes,taskView}.ts`, `apps/web/src/hooks.ts` (kết nối lại stream khi task rời state cuối).
- **Nghiệm thu:** fake mode: task fail → gọi resume → client đang mở trang nhận tiếp event mà không cần reload.
- **Test:** `server/app.test.ts`.

#### B-022 — Web: nút Resume trên thẻ lỗi + ô nhập hướng dẫn (M)
- **Làm:** thẻ lỗi (B-004) thêm action theo `resumable`: "Retry review with …" (chọn model), "Review with Claude", "Resume implementing". Ô nhập cuối trang: gửi `note` rồi resume. `timeline.ts` xử lý `task_resumed` (mở section mới, không coi `finished` trước đó là kết thúc).
- **File:** `apps/web/src/pages/TaskDetail.tsx`, `apps/web/src/lib/{format,timeline,api}.ts`, `Timeline.tsx`.
- **Nghiệm thu (tiêu chí của giai đoạn 2):** fake mode với `AIDEV_FAKE_UNAVAILABLE`: session fail ở Review → bấm "Retry review with <model khác>" → PR_CREATED, không chạy lại plan và implement.
- **Test:** `web/lib/timeline.test.ts` (chuỗi event có resume), `web/lib/format.test.ts` (actions theo `resumable`).

#### B-023 — Fork session (M)
- **Làm:** `Orchestrator.forkTask(taskId, overrides)` tạo task mới với `baseRef = aidev/<taskId>` (interface `Workspace.create` đã nhận `baseRef`); cột `tasks.forked_from`; `POST /api/tasks/:id/fork`; nút Fork ở thanh trên mở form New session đã điền.
- **File:** `packages/core/src/orchestrator/orchestrator.ts`, `packages/core/src/db/{schema,stores}.ts`, `apps/server/src/routes.ts`, `apps/web/src/pages/TaskDetail.tsx`.
- **Nghiệm thu:** task fork có worktree riêng bắt đầu từ commit cuối của task gốc; diff của task fork chỉ tính phần mới; task gốc không đổi.
- **Test:** `core/test/integration.test.ts`, `server/app.test.ts`.
- **Ghi chú:** PR của task fork có base là nhánh nào (Q13b).

---

### M3 — Chạy nhiều session song song

#### B-024 — Tách `TaskRunner` khỏi `Orchestrator` (M)
- **Vì sao:** V4. `Orchestrator` có một `current` và một `pending` (`orchestrator.ts:124–125`).
- **Làm:** chuyển `RunContext`, `stop`, `PendingApproval`, `runTask` và các hàm bước sang lớp `TaskRunner` (file mới `orchestrator/taskRunner.ts`); `Orchestrator` giữ hàng đợi, listener, `record`. **Vẫn chạy một task một lúc.** Thuần di chuyển code.
- **File:** `packages/core/src/orchestrator/{orchestrator,taskRunner}.ts`, `index.ts`.
- **Nghiệm thu:** toàn bộ test hiện có pass **không sửa một dòng test nào**; API public của `Orchestrator` không đổi.
- **Test:** không thêm; `core/test/orchestrator.test.ts` và `integration.test.ts` là lưới an toàn.
- **Ghi chú:** diff lớn nhưng chủ yếu là dòng di chuyển; nếu vượt 400 dòng thay đổi thật thì tách: (a) dời context + runAgent, (b) dời runTask.

#### B-025 — Scheduler: `maxParallel`, nhiều approval, recover/shutdown (M)
- **Làm:** `current` → `Map<taskId, TaskRunner>`; `kick()` khởi động tới khi đủ `maxParallel` (config, **mặc định 1** ở item này); `pendingApproval()` giữ chữ ký cũ nhưng thêm `pendingApprovals(): {taskId, kind}[]`; `runningTaskIds()`; `stop`, `shutdown` (kể cả chờ PR, D-92), `recover`, `whenIdle` lặp qua mọi runner. `taskView.ts` dùng danh sách mới.
- **File:** `packages/core/src/orchestrator/orchestrator.ts`, `apps/server/src/{taskView,app}.ts`.
- **Nghiệm thu:** với `maxParallel: 2` trong test, hai task chạy chồng thời gian; stop một task không ảnh hưởng task kia; hai task cùng chờ duyệt đều duyệt được; mặc định 1 → hành vi như D-06.
- **Test:** `core/test/orchestrator.test.ts` (thêm nhóm "parallel").

#### B-026 — `maxPerProject`, semaphore theo provider, `slots_changed` (M)
- **Làm:** scheduler bỏ qua task của project đã đủ `maxPerProject` (mặc định 1) và lấy task kế tiếp hợp lệ (không còn FIFO thuần — ghi vào D mới); semaphore số lượt agent đồng thời theo `provider.id` trong `runAgent`; settings `maxParallel` (mặc định 2), `maxPerProject`, `providerConcurrency`; event `slots_changed {running, max, queued}` + `GET /api/slots`; thêm vào `LIST_EVENTS`.
- **File:** `packages/core/src/orchestrator/{orchestrator,taskRunner,events}.ts`, `apps/server/src/{settings,routes}.ts`.
- **Nghiệm thu:** 3 task (2 cùng project A, 1 project B), `maxParallel 2`: A1 và B1 chạy, A2 chờ; semaphore = 1 thì hai lượt Claude không chồng nhau; thời gian chờ semaphore không tính vào timeout lượt agent (D-18).
- **Test:** `core/test/orchestrator.test.ts`, `server/app.test.ts`.

#### B-027 — Khóa gate `full` theo project + thử lại `index.lock` (M)
- **Vì sao:** H6; rủi ro "song song và gate".
- **Làm:** mutex trong tiến trình theo `projectId` bao quanh stage `g2` (gate `quick` không khóa); thời gian chờ khóa ghi vào `gate_results` (`waitedMs`), hủy được bằng signal. `GitWorkspace`: thử lại có backoff khi git báo `index.lock`/"could not lock" lúc `worktree add`, `commit`.
- **File:** `packages/core/src/gates/runner.ts` (hoặc file mới `gates/locks.ts`), `packages/core/src/orchestrator/taskRunner.ts`, `packages/core/src/workspace/{git,gitWorkspace}.ts`.
- **Nghiệm thu:** hai task cùng project với `maxPerProject 2`: hai lần chạy gate `full` không chồng thời gian; tạo 4 worktree đồng thời trên cùng repo đều thành công.
- **Test:** `core/test/gates/gates.test.ts`, `core/test/workspace/gitWorkspace.test.ts`.

#### B-028 — Test tích hợp song song + audit đồng thời + quyết định thay D-06 (M)
- **Làm:** test theo đúng tiêu chí giai đoạn 3: 4 session ở 2 project chạy cùng lúc với git thật; chuỗi hash audit verify sau khi chạy xen kẽ; stop một session giữa chừng. Viết D mới thay D-06 và cập nhật SPEC §11 (ghi chú, không sửa phần "đã chốt"), README.
- **File:** `packages/core/test/integration.test.ts`, `packages/core/test/audit.test.ts`, `docs/DECISIONS.md`, `README.md`.
- **Nghiệm thu:** test mới pass ổn định 20 lần liên tiếp (không flaky).
- **Ghi chú:** lỗi phát hiện ở đây sửa trong item riêng nếu lớn.

#### B-029 — Web: thanh bên + đổi chữ Task → Session (M)
- **Vì sao:** V6.
- **Làm:** `App.tsx` chuyển từ topbar sang thanh bên: nút New session, nav, ô "Parallel slots n/m" (từ `/api/slots` + `slots_changed`), danh sách session gần đây có chấm trạng thái. Đổi nhãn "Task" → "Session" trên UI; **route, API, `data-testid` giữ nguyên**.
- **File:** `apps/web/src/App.tsx`, `styles.css`, `hooks.ts`, `apps/web/src/pages/{Tasks,NewTask}.tsx` (nhãn).
- **Nghiệm thu:** mọi `data-testid` nav (`nav-tasks`, `nav-new-task`, …) còn; màn hình < 720px thanh bên xếp lên trên.
- **Test:** `web/lib` — hàm sắp xếp/nhóm session gần đây (`lib/sessions.ts` + test).

#### B-030 — Web: trang Sessions có "Needs you", bộ lọc, thông báo (M)
- **Làm:** `Tasks.tsx`: mục "Needs you" (chờ duyệt plan, chờ duyệt PR, lỗi resume được) với nút làm ngay; bảng có pipeline mini (từ summary rút gọn — thêm trường `steps` rút gọn vào `TaskView` để khỏi gọi N request), model, số vòng, token, bộ lọc theo trạng thái/project. Notification API khi một session chuyển sang "cần bạn" (xin quyền khi người dùng bật công tắc).
- **File:** `apps/web/src/pages/Tasks.tsx`, `apps/web/src/lib/{sessions,notify}.ts`, `apps/server/src/taskView.ts`, `hooks.ts`.
- **Nghiệm thu:** fake mode với 2 session chờ duyệt: cả hai hiện ở "Needs you" và duyệt được tại chỗ; `task-list`, `task-row` giữ testid.
- **Test:** `web/lib/sessions.test.ts` (phân loại "needs you", lọc).

---

### M4 — Skill tự tạo

#### B-031 — Skill: schema mở rộng + thứ tự Settings → Skill → Session (M)
- **Vì sao:** V5.
- **Làm:** `SkillFileSchema` thêm các trường tùy chọn: `agents.{implementer,reviewer}`, `maxIterations`, `approvals.{plan,pr}`, `tools.{bash, writeAllow[]}`, `whenToUse`; cập nhật `Skill`. Orchestrator tính cấu hình hiệu lực: task (giá trị khác NULL) > skill > settings/env. `whenToUse` được đưa vào `SkillOption.description` cho Decider.
- **Không làm:** ép `tools` (B-035).
- **File:** `packages/core/src/skills/{types,registry}.ts`, `packages/core/src/orchestrator/taskRunner.ts`, `apps/server/src/taskView.ts`.
- **Nghiệm thu:** YAML cũ nạp không cảnh báo; skill có `agents.reviewer.model` → lượt review dùng model đó trừ khi task chỉ định; `approvals.plan: true` bật duyệt plan khi task không chỉ định.
- **Test:** `core/test/skills/skills.test.ts`, `core/test/orchestrator.test.ts`.
- **Ghi chú:** `approve_plan`/`approve_pr` hiện là `NOT NULL DEFAULT 0` nên không phân biệt được "không chỉ định" — cần cột nullable hoặc cờ riêng (Q9c). `maxIterations` đã có D-23; thêm bậc skill → D mới.

- **Ghi chú thêm (từ B-039):** schema `extraGates` của skill (`skills/registry.ts`, zod không strict) đang lặng lẽ bỏ `runtime`/`args` — thêm hai trường này.

#### B-032 — Skill: hai nguồn + `source`/`kind` (M)
- **Làm:** registry đọc `~/.aidev/skills` và `<repo>/.aidev/skills` (project thắng khi trùng tên); mỗi skill có `source: 'global'|'project'` và `kind: 'built-in'|'custom'|'draft'` (`built-in` = tên có trong `.seeded.json` và nội dung chưa sửa so với bản gốc). `SkillRegistry.list/get` nhận `projectPath?`.
- **File:** `packages/core/src/skills/{registry,types}.ts`, `apps/server/src/routes.ts`, `packages/core/src/orchestrator/taskRunner.ts`.
- **Nghiệm thu:** skill project ghi đè skill global cùng tên; sửa YAML bằng tay thì lần `list` kế tiếp thấy ngay (không cache).
- **Test:** `core/test/skills/skills.test.ts`.
- **Ghi chú:** đọc skill project từ worktree (bản đã commit, như gates.yaml theo D-46) hay từ thư mục làm việc của repo — phải chốt (Q9b).

#### B-033 — API CRUD skill (M)
- **Làm:** `GET /api/skills/:name`, `POST /api/skills`, `PUT /api/skills/:name`, `DELETE /api/skills/:name`. Ghi nguyên tử (file tạm + rename), validate bằng `SkillFileSchema`, lỗi trả theo từng trường (`{field, message}[]`). Tên skill chỉ `[a-z0-9-]`, chặn path traversal. Chỉ ghi vào thư mục global (xem Q9b).
- **File:** `apps/server/src/{skills,routes}.ts` (file mới `skills.ts`), `packages/core/src/skills/registry.ts` (export schema + hàm serialize).
- **Nghiệm thu:** POST rồi GET cho cùng nội dung; PUT sai schema trả 400 với đường dẫn trường; tên `../x` trả 400; ghi dở không để lại file hỏng.
- **Test:** `server/app.test.ts`.
- **Ghi chú:** "không cho xóa built-in" mâu thuẫn D-34 (Q9a).

#### B-034 — Skill dry-run + thống kê (S)
- **Làm:** `POST /api/skills/:name/dry-run {taskDescription}` trả prompt plan/implement/review cuối cùng (dùng `planPrompt`/`implementPrompt`/`reviewPrompt`, không gọi agent). `GET /api/skills` thêm thống kê từ bảng `tasks` theo `resolved_skill`: số session, tỉ lệ PR_CREATED, số vòng trung bình, token trung bình (đọc từ `task_finished`).
- **File:** `apps/server/src/{skills,routes}.ts`.
- **Nghiệm thu:** dry-run chứa `implementPrompt` và `reviewCriteria` của skill; thống kê đúng sau 2 task fake.
- **Test:** `server/app.test.ts`.

#### B-035 — G0 ép `tools.writeAllow` của skill (M)
- **Làm:** `G0Options` thêm `writeAllow?: string[]` (glob so với worktree): tool ghi file ngoài danh sách bị từ chối với `rule: 'write_scope'`; Bash dùng lại bộ dò đích ghi hiện có (best-effort, D-19). `tools.bash: false` → bỏ Bash/PowerShell khỏi tập tool. Orchestrator truyền phạm vi qua `AgentRunInput` (trường mới `writeAllow?`), `ClaudeProvider` đưa vào G0.
- **File:** `packages/core/src/providers/{g0,claude,types}.ts`, `packages/core/src/orchestrator/taskRunner.ts`.
- **Nghiệm thu:** skill `writeAllow: ['docs/**']`: Write `src/a.ts` bị chặn và có event `tool_blocked`; Write `docs/a.md` qua; đường dẫn được bảo vệ (`.aidev/**`) vẫn bị chặn dù nằm trong allow.
- **Test:** `core/test/providers/g0.test.ts`, `claude.test.ts`.
- **Ghi chú:** lớp chặn chắc chắn là gate `scope` ở G1 (B-041); G0 chỉ là lớp sớm.

#### B-036 — Web: màn hình Skills (danh sách + form) (M)
- **Làm:** trang `/skills`: danh sách bên trái (kind, source, thống kê), form bên phải (mô tả, prompt, review criteria, Default agents, Extra gates, Tools & limits), báo "unsaved", Save, lỗi theo trường.
- **File:** thêm `apps/web/src/pages/Skills.tsx`, `apps/web/src/lib/{skillForm,api,types}.ts`, `App.tsx`.
- **Nghiệm thu (một nửa tiêu chí giai đoạn 4):** tạo skill `write-docs` trên UI; file `skill.yaml` xuất hiện đúng nội dung.
- **Test:** thêm `web/lib/skillForm.test.ts` (form ↔ object, dirty check, map lỗi theo trường).

#### B-037 — Web: Skills chế độ YAML, Duplicate, Dry-run; thẻ skill ở New session (M)
- **Làm:** chuyển Form ↔ YAML trên cùng một state (server trả và nhận cả `yaml` thô); nút Duplicate, Dry-run (xem prompt). `NewTask`: chọn skill bằng thẻ, Auto-pick hiện gợi ý nhưng đổi được; chọn skill thì khối Agents lấy mặc định của skill.
- **File:** `apps/web/src/pages/{Skills,NewTask}.tsx`, `apps/web/src/lib/skillForm.ts`, `apps/server/src/skills.ts`.
- **Nghiệm thu (phần còn lại):** chạy một session với `write-docs`, session dùng đúng model và gate của skill; `task-skill-select` vẫn tồn tại (có thể ẩn).
- **Test:** `web/lib/skillForm.test.ts`, `server/app.test.ts` (yaml round-trip).
- **Ghi chú:** thư viện YAML hiện chỉ có ở core/server; client không parse YAML — để server làm.

---

### M5 — Harness cho gate

- **Ghi chú thêm (từ B-032, cho B-037):** skill `draft` hiện vẫn nằm trong danh sách Decider nên `auto` có thể chọn — B-037 loại draft khỏi `auto` (filter ở `resolveSkill`). `SkillInfo` ở web chưa có các trường mới.

#### B-038 — Contract gate v2: `AIDEV_CONTEXT` + `metrics`/`cache_key` (M)
- **Vì sao:** H2. Hiện gate chỉ nhận `AIDEV_TASK_ID`, `AIDEV_ITERATION`, `AIDEV_STAGE` (`runner.ts:103–107`) và `AIDEV_GATE`, `AIDEV_GATE_ATTEMPT`.
- **Làm:** trước mỗi stage, ghi file JSON ngữ cảnh ra thư mục tạm **ngoài worktree** và đặt `AIDEV_CONTEXT`: `version: 2`, `task {id, description}`, `step`/`stage`, `iteration`, `worktree`, `base_ref`, `changed_files[] {path, added, removed}`, `plan`, `review`, `previous_results[]`. `GateStageInput` thêm các trường cần thiết. `parseGateStdout` nhận thêm `metrics` (object số) và `cache_key` (chuỗi) → `GateResult.metrics`/`cacheKey`.
- **Không làm:** trường `flow` (đến ở B-051); dùng cache (B-044).
- **File:** `packages/core/src/gates/{runner,scriptGate,types}.ts`, `packages/core/src/orchestrator/taskRunner.ts`, `packages/core/src/workspace/types.ts` (nếu `DiffResult` thiếu số dòng theo file).
- **Nghiệm thu:** gate Node trong fixture đọc được `changed_files` đúng; gate v1 không đọc biến mới vẫn pass; file ngữ cảnh bị xóa khi `dispose`; description/plan không chứa secret (đã qua `redactSecrets`).
- **Test:** `core/test/gates/gates.test.ts`.

#### B-039 — Gate `runtime: python | node | binary | shell` (M)
- **Vì sao:** H3.
- **Làm:** `gateDefinitionSchema` thêm `runtime` (mặc định `shell` = hành vi hiện tại) và `args?: string[]`. `python`: dùng `uv run <file>` nếu có `uv`, nếu không thì `python3` rồi `py`; không tìm thấy → `env_error` có hướng dẫn. `node`: `process.execPath <file>`. `binary`: chạy thẳng không qua shell. `hashGateCommand`/`referencedScripts` băm file script cho mọi runtime.
- **File:** `packages/core/src/gates/{config,scriptGate,process,types}.ts`.
- **Nghiệm thu:** gate `runtime: node` chạy không qua shell (đối số có dấu cách không cần quote); gate python trên máy không có python → `env_error`, không phải `fail`; `scriptHash` đổi khi file đổi.
- **Test:** `core/test/gates/gates.test.ts` (test python dùng `it.skipIf` khi máy không có python).
- **Ghi chú:** SPEC §2 nói "script viết bằng Node" và `uv` là phụ thuộc mới (Q10).

#### B-040 — Helper `aidev_gate.py` (M)
- **Làm:** một file Python chỉ dùng thư viện chuẩn, đặt trong package core (`packages/core/gates-py/aidev_gate.py`): đọc `AIDEV_CONTEXT`, `ctx.changed_files(suffix=)`, `ctx.added_lines(file)` (qua `git diff base_ref`), `Finding`, `fail()`, `env_error()`, `run(name, check)` in JSON đúng contract và exit 0/1/2. Runner thêm thư mục này vào `PYTHONPATH` cho gate `runtime: python`.
- **File:** `packages/core/gates-py/aidev_gate.py`, `packages/core/src/gates/scriptGate.ts`, `packages/core/package.json` (`files`), README (mục viết gate).
- **Nghiệm thu:** ví dụ `no_debug_print.py` ở phân tích mục 4.3 chạy được với `from aidev_gate import run, Finding`; exception trong `check` → exit 2.
- **Test:** `core/test/gates/gates.test.ts` (skip khi không có python) + một file `test_aidev_gate.py` chạy bằng `python -m unittest` từ vitest.
- **Ghi chú:** phân tích nói copy vào `.aidev/gates/lib/`; đề xuất dùng `PYTHONPATH` thay vì copy (Q10).

#### B-041 — `use: builtin/<name>` + gate `scope` (M)
- **Vì sao:** H4.
- **Làm:** gate definition nhận `use: builtin/<name>` + `with: {}` thay cho `run`; resolve tới script trong package (`gates-py/builtin/<name>.py`), `with` truyền qua ngữ cảnh; `scriptHash` = hash file builtin. Gate `scope`: mọi file trong `changed_files` phải khớp `with.allow_write[]` (glob), ngược lại finding `major` cho từng file.
- **File:** `packages/core/src/gates/{config,scriptGate}.ts`, `packages/core/gates-py/builtin/scope.py`, fixture `core/test/gates/fixtures/scope/`.
- **Nghiệm thu:** `allow_write: ['docs/**']` + đổi `src/a.ts` → fail với finding trỏ đúng file; chỉ đổi `docs/` → pass; `use` không tồn tại → `config_error`.
- **Test:** `core/test/gates/gates.test.ts`.
- **Ghi chú:** nếu Q10 chốt "không phụ thuộc Python cho gate có sẵn" thì viết `scope` in-process bằng TypeScript (như `builtin.ts`), giữ nguyên cú pháp `use:`.

#### B-042 — Gate có sẵn: `expect-fail`/`expect-pass`, `deps-changed` (M)
- **Làm:** `expect-fail`/`expect-pass`: chạy lệnh test trong `with.run` (thay `{{changed_tests}}` bằng file test đã đổi) và đòi exit ≠ 0 / = 0; timeout riêng. `deps-changed`: lockfile hoặc manifest dependency đổi → finding `major` (danh sách tên file cấu hình được).
- **File:** `packages/core/gates-py/builtin/{expect.py,deps_changed.py}`, fixture, `packages/core/src/gates/scriptGate.ts` (thay biến mẫu).
- **Nghiệm thu:** test đang pass → `expect-fail` fail với thông báo "test phải fail trước khi sửa"; lockfile đổi → `deps-changed` fail.
- **Test:** `core/test/gates/gates.test.ts` + fixture pass/fail cho từng gate.
- **Ghi chú:** `deps-changed` báo `major` sẽ làm vòng fail và agent không tự gỡ được → cần cơ chế "cần người duyệt" (Q12e).

#### B-043 — Gate có sẵn: `secrets`, `md-links`, `todo-left` (M)
- **Làm:** `secrets`: quét dòng mới thêm bằng regex (dùng lại bộ mẫu của `redactSecrets`) + ngưỡng entropy, bỏ qua file trong `with.ignore`. `md-links`: link tương đối trong Markdown đã đổi phải trỏ tới file có thật. `todo-left`: không thêm `TODO`/`FIXME` mới thiếu mã issue.
- **File:** `packages/core/gates-py/builtin/{secrets.py,md_links.py,todo_left.py}`, fixture.
- **Nghiệm thu:** mỗi gate có fixture `pass/` và `fail/`; finding của `secrets` **không** in lại giá trị secret.
- **Test:** `core/test/gates/gates.test.ts`.
- **Ghi chú:** `api-surface` để sau (mục 7).

#### B-044 — Gate: `lock:` có tên, `parallel: true`, cache theo `cache_key` (M)
- **Vì sao:** H6.
- **Làm:** trường `lock: <name>` (dùng mutex của B-027, khóa theo `project + name`; gate `full` mặc định `lock: project`); `parallel: true` cho các gate cùng stage chạy đồng thời (giữ thứ tự kết quả); cache trong phạm vi task: gate trả `cache_key` và lần sau khóa trùng (khóa tính từ hash file đầu vào + `scriptHash`, do harness tính khi gate khai báo `cache_inputs: [glob]`) → trả kết quả cũ với `cached: true`.
- **File:** `packages/core/src/gates/{config,runner,locks,types}.ts`.
- **Nghiệm thu:** hai gate `parallel` chạy chồng thời gian; hai session cùng `lock: db` xếp hàng; gate có `cache_inputs` không chạy lại khi input không đổi, và chạy lại khi script đổi.
- **Test:** `core/test/gates/gates.test.ts`.
- **Ghi chú:** ngữ nghĩa `cache_key` trong phân tích mơ hồ (gate phải chạy mới in ra key) — đã diễn giải như trên (Q12f).

#### B-045 — Tự kiểm tra gate trên fixture (M)
- **Vì sao:** H7.
- **Làm:** `gates/selfTest.ts`: với gate `<name>`, chạy trên `.aidev/gates/fixtures/<name>/{pass,fail}/` (mỗi thư mục là một cây file + `context.json` tùy chọn) và đòi đúng kết quả. `POST /api/projects/:id/gates/:name/test`. Script `pnpm gate:test -- <repo> <name>` (`scripts/gate-test.mjs`).
- **File:** `packages/core/src/gates/selfTest.ts`, `apps/server/src/routes.ts`, `scripts/gate-test.mjs`, `package.json`.
- **Nghiệm thu:** gate luôn exit 0 bị báo "fail fixture không fail"; thiếu fixture → kết quả `no_fixtures` (không phải lỗi).
- **Test:** `core/test/gates/gates.test.ts`, `server/app.test.ts`.
- **Ghi chú:** phân tích ghi lệnh `aidev gate test`, nhưng repo không có CLI `aidev` (Q11).

#### B-046 — Thống kê gate từ audit (M)
- **Làm:** `apps/server/src/gateStats.ts` đọc event `gate_results` (+ `commit` để biết sha): theo project và tên gate → số lần chạy, pass/fail/env_error, thời lượng trung bình, **flaky** (cùng sha, cùng `scriptHash`, kết quả khác nhau), **chưa từng fail** sau N lần (N cấu hình, mặc định 20). `GET /api/harness/gates?projectId=`.
- **File:** `apps/server/src/{gateStats,routes}.ts`.
- **Nghiệm thu:** dữ liệu dựng tay: gate pass/fail trên cùng sha được đánh dấu flaky; gate 20 lần pass có cờ `neverFailed`.
- **Test:** `server/app.test.ts` + test đơn vị hàm thuần.
- **Ghi chú:** `gate_results` hiện không mang sha; ghép qua event `commit` cùng vòng.

#### B-047 — Web: màn hình Harness (M)
- **Làm:** trang `/harness`: sơ đồ các lớp L0–L5 (tĩnh, kèm trạng thái thật: denylist có bao nhiêu mục, gates.yaml có hay không), bảng thư viện gate theo project với lịch sử pass/fail, nhãn flaky / never-failed, nút "Test gate" gọi B-045.
- **File:** thêm `apps/web/src/pages/Harness.tsx`, `apps/web/src/lib/{harness,api,types}.ts`, `App.tsx`.
- **Nghiệm thu:** fake mode: sau 2 session, bảng hiện đúng số lần chạy; bấm Test gate hiện kết quả.
- **Test:** thêm `web/lib/harness.test.ts` (định dạng thống kê, sắp xếp).

#### B-047b — `GET /api/projects/:id/gates` + Harness gộp gate chưa từng chạy (S)
- **Vì sao:** phát hiện ở B-047: trang Harness chỉ biết gate từ audit (D-99), nên gate chưa từng chạy không hiện, không biết builtin/script/runtime, và gate nội bộ (`plan`, `integrity`, `diff-size`, `verdict`) có nút Test vô nghĩa (404).
- **Làm:** endpoint trả `{name, stage, kind: builtin|script, use|run, runtime, hasFixtures, scriptHash}` đọc gates.yaml từ thư mục làm việc (như D-102); trang Harness gộp với stats, hiện nguồn/runtime/fixture, ẩn nút Test cho gate nội bộ.
- **File:** `apps/server/src/routes.ts`, `apps/web/src/{pages/Harness.tsx,lib/harness.ts,lib/api.ts,lib/types.ts}`.
- **Test:** `server/app.test.ts`, `web/lib/harness.test.ts`.

#### B-048 — Phản hồi nhanh sau mỗi lần sửa (`on: edit`) (M)
- **Vì sao:** H5.
- **Làm:** gate có `on: edit` (+ `timeout` ≤ 5 s, `match: [glob]`); `ClaudeProvider` gắn hook `PostToolUse` cho Write/Edit: chạy các gate khớp file vừa sửa, đưa tóm tắt findings vào context của agent (theo cơ chế mà type hook của SDK cho phép). Không chặn, không tính vòng, có audit `fast_feedback`.
- **File:** `packages/core/src/providers/{claude,types}.ts`, `packages/core/src/gates/{config,runner}.ts`, `packages/core/src/orchestrator/taskRunner.ts`.
- **Nghiệm thu:** với SDK mock: sau Edit `a.ts`, hook trả nội dung chứa finding; gate quá 5 s bị bỏ qua không làm lượt fail; G1/G2 không đổi.
- **Test:** `core/test/providers/claude.test.ts`, `core/test/gates/gates.test.ts`.
- **Ghi chú:** phải đọc `sdk.d.ts` để biết `PostToolUse` trả ngữ cảnh cho model bằng trường nào (Q23). Chỉ có ở Claude.

---

### M6 — Flow engine

#### B-049 — Flow: schema, loader, kiểm tra, định nghĩa `standard` (M)
- **Vì sao:** H1.
- **Làm:** `packages/core/src/flows/{types,schema,loader}.ts`: schema zod cho flow (`steps[]` với `kind: agent|gate|review|approval|pr`, `id`, `role`, `prompt`, `allow_write`, `gates`, `on_fail`, `loop.max_iterations`); nạp từ thư mục built-in của package, `~/.aidev/flows`, `<repo>/.aidev/flows`; kiểm tra: id không trùng, `on_fail` trỏ ngược về bước có thật, có `max_iterations`, `pr` đứng sau ít nhất một gate. Viết `flows/standard.yaml` mô tả đúng SPEC §4.
- **Không làm:** chạy flow (B-051).
- **File:** `packages/core/src/flows/*`, `packages/core/flows/standard.yaml`, `packages/core/src/index.ts`.
- **Nghiệm thu:** `standard.yaml` hợp lệ; 4 flow sai (id trùng, `on_fail` trỏ tới trước, thiếu loop, `pr` không có gate) bị từ chối với thông báo riêng.
- **Test:** thêm `core/test/flows/flows.test.ts`.

#### B-050 — Tách `runTask` thành các hàm bước (M)
- **Làm:** trong `TaskRunner`, tách thân `runTask` thành `stepPlan`, `stepImplement`, `stepGates(stages)`, `stepVerifyFindings`, `stepReview`, `stepApproval(kind)`, `stepPr`, mỗi hàm trả `{ok} | {fail, findings}`; `runTask` gọi chúng theo đúng thứ tự cũ. Thuần refactor.
- **File:** `packages/core/src/orchestrator/taskRunner.ts`.
- **Nghiệm thu:** mọi test hiện có pass không sửa; thứ tự và nội dung event audit của một task fake giống hệt trước (so snapshot chuỗi `type`).
- **Test:** thêm một test snapshot chuỗi event cho `pass` và `fix-then-pass` trong `core/test/orchestrator.test.ts` **trước** khi refactor.

#### B-051 — Trình chạy flow + `standard` giống hệt + cột `tasks.flow` (M)
- **Làm:** `flows/interpreter.ts` chạy danh sách bước, xử lý `on_fail` (quay lại bước chỉ định với findings), đếm vòng, phát hiện kẹt, `max_iterations`; mỗi `kind` ánh xạ về `TaskState` hiện có. `TaskRunner` chạy flow của task (mặc định `standard`). Migration thêm `tasks.flow`. Ngữ cảnh gate thêm `flow`, `step`.
- **File:** `packages/core/src/flows/interpreter.ts`, `packages/core/src/orchestrator/taskRunner.ts`, `packages/core/src/db/{schema,stores}.ts`.
- **Nghiệm thu:** **toàn bộ** `orchestrator.test.ts`, `integration.test.ts`, `gates/review.test.ts` pass nguyên trạng; snapshot chuỗi event của B-050 không đổi; các quy tắc D-22, D-24, D-25, D-84, D-91 vẫn đúng với `standard`.
- **Test:** `core/test/flows/flows.test.ts` (flow 3 bước tự viết), các test cũ.
- **Ghi chú:** item rủi ro nhất của M6. Nếu không giữ được tương đương 100% thì dừng và ghi vào Q12 thay vì sửa test.

#### B-052 — Flow `quick` và `docs` (M)
- **Làm:** `quick.yaml` (Implement → G1 → PR), `docs.yaml` (Implement chỉ `docs/**` → `scope` + `md-links` → review → PR). Bước `agent` có `allow_write` được truyền vào G0 (B-035) và gate `scope`. Bước không có plan: prompt implement không chèn plan.
- **File:** `packages/core/flows/{quick,docs}.yaml`, `packages/core/src/flows/interpreter.ts`, `packages/core/src/orchestrator/prompts.ts`.
- **Nghiệm thu:** fake mode: flow `quick` ra PR_CREATED không có state PLANNING/REVIEWING trong audit; flow `docs` fail khi agent sửa `src/`.
- **Test:** `core/test/flows/flows.test.ts`, `core/test/integration.test.ts`.
- **Ghi chú:** `quick` bỏ review của model — lệch mục tiêu SPEC §1, cần D mới (Q12c).

- **Ghi chú thêm (từ B-051 + review, bắt buộc trước khi cho chọn flow khác `standard`):** (1) `stateMachine.ts` `TRANSITIONS` chỉ mở đường của `standard` — flow hợp lệ theo validator (không plan, không g2, hai gate cùng stage, on_fail về plan, không review) sẽ chết `invalid task transition`; mở bảng chuyển cho các shape validator cho phép (hoặc để validator từ chối shape chưa hỗ trợ) và dời lệnh chuyển PLANNING đầu `runTask` vào bước plan. (2) Resume nên đọc flow từ `baseRef` (bản trước khi agent chạy), không từ HEAD của nhánh task. (3) `feedback` của plan xóa sau khi plan chạy. (4) `implement` của host đang bỏ qua `step.prompt`/`allow_write`; flow không plan thì `plan = ''`, prompt implement bỏ mục plan. (5) `previous_results` khóa theo stage — hai bước cùng stage ghi đè nhau. (6) `resumeBlocker` giả định có g1 + g2.

#### B-053 — Flow `bugfix` (M)
- **Làm:** `bugfix.yaml` như phân tích mục 4.1: `repro` (chỉ ghi file test) → `must-fail` (`expect-fail`, `on_fail: repro`) → `fix` → `checks` (`expect-pass` + quick/integrity/full) → review → PR. Biến `{{changed_tests}}` lấy từ diff của bước `repro`. Kịch bản fake mới `bugfix`.
- **File:** `packages/core/flows/bugfix.yaml`, `packages/core/src/flows/interpreter.ts`, `packages/core/src/providers/fake.ts`.
- **Nghiệm thu:** test tái hiện chưa fail → quay lại `repro`; sau `fix`, test đó pass; gate integrity không báo sai vì số test tăng.
- **Test:** `core/test/flows/flows.test.ts`, `core/test/integration.test.ts`.
- **Ghi chú:** đếm vòng khi có 2 bước agent (D-24) phải chốt trước (Q12a). Bảo vệ test của `repro` khỏi bước `fix` thuộc B-066.

#### B-054 — API flow + chọn flow khi tạo task + Decider `chooseFlow` (M)
- **Làm:** `GET /api/flows?projectId=` (kèm lỗi validate), `POST /api/tasks` nhận `flow` (tên) hoặc `flowOverride` (định nghĩa đầy đủ, validate rồi lưu vào `tasks.flow_def`). Skill thêm `defaultFlow`. `Decider.chooseFlow` (choice; `FallbackDecider` trả flow mặc định của skill, hoặc `standard`); `JevDecider` dùng chung đường `choice`; audit như `skill_selected`.
- **File:** `apps/server/src/routes.ts`, `packages/core/src/decider/{types,fallbackDecider,jevDecider}.ts`, `packages/core/src/fakes/decider.ts`, `packages/core/src/skills/registry.ts`.
- **Nghiệm thu:** tạo task với flow không tồn tại → 400; flow override sai → 400 kèm lỗi validate; không chỉ định → `standard`; Jev dưới 0.8 → mặc định.
- **Test:** `server/app.test.ts`, `core/test/decider/decider.test.ts`.

#### B-055 — Web: chọn flow và xem các bước ở New session (M)
- **Làm:** `NewTask`: chọn flow (thẻ), hiển thị các bước dạng chuỗi chip chỉ đọc (kind, gate, `on_fail` dạng mũi tên quay lại). Stepper (B-016) lấy danh sách bước từ flow của task thay vì cố định.
- **File:** `apps/web/src/pages/NewTask.tsx`, `apps/web/src/lib/{flow,api,types}.ts`, `apps/server/src/summary.ts`.
- **Nghiệm thu:** chọn `quick` thì stepper của session chỉ có Implement › Gates › PR.
- **Test:** thêm `web/lib/flow.test.ts` (flow → danh sách chip/stepper), `server/app.test.ts` (summary theo flow).

#### B-056 — Web: sửa flow (M)
- **Làm:** trình sửa flow trong New session: thêm, xóa, đổi thứ tự bước (nút lên/xuống, không kéo thả), chọn `on_fail` cho từng bước; validate phía client bằng cùng quy tắc (hàm thuần trong `lib/flow.ts`), gửi `flowOverride`; "Save as flow" ghi vào `~/.aidev/flows` (`POST /api/flows`).
- **File:** `apps/web/src/pages/NewTask.tsx` (tách `FlowEditor.tsx`), `apps/web/src/lib/flow.ts`, `apps/server/src/routes.ts`.
- **Nghiệm thu:** xóa bước review khỏi `standard` rồi tạo session → session không có REVIEWING; flow sai không gửi được và hiện lỗi cạnh bước.
- **Test:** `web/lib/flow.test.ts` (thao tác sửa + validate), `server/app.test.ts`.

- **Ghi chú thêm (từ B-055, cho B-056):** `lib/flow.ts` đã có `FlowWire`, `flowChips`, `mapIssues`, `flowPayload`; `api.createTask` chưa gửi `flowOverride`; `/api/flows` chỉ trả bước rút gọn — trình sửa cần định nghĩa đầy đủ (mở rộng `summarizeSteps` hoặc thêm endpoint trả flow gốc).

---

### M7 — Cross-session + Live board + coordinator cơ bản

#### B-057 — Phát hiện hai session cùng sửa một file (M)
- **Làm:** sau mỗi `commit`, scheduler so `diff.files` của các session đang chạy trên cùng project; trùng → event `overlap_detected {taskIds, files}` (một lần cho mỗi cặp + tập file), lưu bảng `cross_events(id, kind, task_ids, payload, status, decision)`.
- **Không làm:** xử lý (B-058).
- **File:** `packages/core/src/orchestrator/{orchestrator,events}.ts`, `packages/core/src/db/{schema,stores}.ts`, file mới `orchestrator/crossSession.ts`.
- **Nghiệm thu:** 2 session fake cùng sửa `api.ts` → đúng một event; khác file → không có.
- **Test:** `core/test/orchestrator.test.ts`.
- **Ghi chú:** chỉ xảy ra khi `maxPerProject ≥ 2` (Q8).

#### B-058 — `task_deps` + scheduler tôn trọng phụ thuộc + API quyết định (M)
- **Làm:** bảng `task_deps(task_id, depends_on, kind: after|stack)`; scheduler không khởi động task có phụ thuộc chưa ở state cuối thành công; `stack` → task tạo worktree với `baseRef` = branch của task kia. `POST /api/cross-events/:id/decide {action: sequence|stack|ignore}`: `sequence` tạm dừng B ở ranh giới bước kế tiếp cho tới khi A xong; `stack` chỉ áp dụng cho task chưa bắt đầu (task đang chạy → đề nghị fork, B-023).
- **File:** `packages/core/src/orchestrator/{orchestrator,crossSession}.ts`, `packages/core/src/db/{schema,stores}.ts`, `apps/server/src/routes.ts`.
- **Nghiệm thu:** B `after` A: B ở CREATED tới khi A PR_CREATED; A FAILED → B giữ ở hàng đợi với lý do hiển thị được; phát hiện vòng phụ thuộc → 400.
- **Test:** `core/test/orchestrator.test.ts`, `server/app.test.ts`.

#### B-059 — Base bị dịch: phát hiện, rebase, chạy lại G1/G2 (M)
- **Làm:** khi một session PR_CREATED hoặc theo yêu cầu (`POST /api/tasks/:id/sync-base`), kiểm tra nhánh base của các session khác cùng project đã tiến chưa; có → ở ranh giới bước kế tiếp, harness (không phải agent) rebase branch task lên base mới, cập nhật `base_ref` + baseline gate, chạy lại G1/G2; xung đột → hủy rebase, quay về agent với findings là danh sách file xung đột.
- **File:** `packages/core/src/workspace/{types,gitWorkspace}.ts`, `packages/core/src/orchestrator/{taskRunner,crossSession}.ts`, `packages/core/src/fakes/workspace.ts`.
- **Nghiệm thu:** rebase sạch → G1/G2 chạy lại, audit `base_rebased {from, to}`; rebase xung đột → worktree nguyên trạng, vòng mới với findings xung đột; kiểm tra D-88 (baseRef là tổ tiên) vẫn đúng sau rebase.
- **Test:** `core/test/workspace/gitWorkspace.test.ts`, `core/test/integration.test.ts`.
- **Ghi chú:** aidev không merge PR nên "session A merge" phải được định nghĩa lại (Q13).
- **Tách (vượt cỡ):** **B-059a** (đã làm) = `Workspace.{baseAdvanced, fetchBase, rebase, withCheckout}` + fake, áp dụng ở ranh giới bước trong TaskRunner, `POST /api/tasks/:id/sync-base`; task stack đi theo `aidev/<A>` khi người dùng bấm sync. **B-059b** (chưa làm) = phát hiện tự động "stack-base có commit mới" (event `base_advanced {taskId, on}` + `cross_events` kind `base_advanced`). Lưu ý cho B-059b: theo D-137 task stack chỉ bắt đầu khi A đã `PR_CREATED` (không resume được), nên A không còn commit nào qua aidev sau khi B tách ra — chỉ commit ngoài aidev lên `aidev/<A>` mới đẩy base; cần định nghĩa lại nguồn phát hiện trước khi làm.

#### B-060 — Handoff finding giữa các session (M)
- **Làm:** khi review của A có finding ở file mà B (đang chạy, cùng project) cũng sửa → `cross_events` kind `handoff` ở trạng thái `proposed`; người dùng duyệt → finding được chèn vào prompt lượt implement kế tiếp của B (dùng cơ chế `note` của B-020), audit `handoff_applied`.
- **File:** `packages/core/src/orchestrator/{crossSession,taskRunner,prompts}.ts`, `apps/server/src/routes.ts`.
- **Nghiệm thu:** chưa duyệt → prompt của B không đổi; duyệt → prompt chứa finding kèm nguồn "from session #A"; từ chối → không chèn, có audit.
- **Test:** `core/test/orchestrator.test.ts`.

#### B-061 — `GET /api/board` (S)
- **Làm:** một endpoint gộp: session đang hoạt động (bước flow hiện tại, agent, model), `cross_events` đang mở, hàng đợi lock gate, slots, log harness gần đây (lọc audit theo actor `system`/`gate`). Thêm các event cross-session vào SSE toàn cục.
- **File:** `apps/server/src/{board,routes}.ts`.
- **Nghiệm thu:** 2 session fake chạy → board trả 2 dòng với bước đúng; overlap hiện trong `events`.
- **Test:** `server/app.test.ts`.

#### B-062 — Web: Live board v1 (M)
- **Làm:** trang `/board`: mỗi session một dòng chạy qua các bước của flow; cột phải là sự kiện cross-session có nút quyết định (sequence/stack/ignore, duyệt handoff) và nhãn nguồn (HARNESS DETECTED / HARNESS RULE / COORDINATOR); bên dưới là log harness.
- **File:** thêm `apps/web/src/pages/Board.tsx`, `apps/web/src/lib/{board,api,types}.ts`, `App.tsx`.
- **Nghiệm thu (tiêu chí giai đoạn 4c, phần 1):** fake mode, 2 session cùng sửa `api.ts` → cảnh báo hiện và chọn được cách xử lý.
- **Test:** thêm `web/lib/board.test.ts`.

#### B-063 — Coordinator: `parent_task_id`, bảng đề xuất, API duyệt (M)
- **Làm:** cột `tasks.parent_task_id`, `tasks.kind` (`session | coordinator`); bảng `proposals(id, coordinator_task_id, kind: split|depends_on|stack|handoff|brief, payload, status, decided_at)`; `GET /api/tasks/:id/proposals`, `POST /api/proposals/:id/{approve,reject}`. Duyệt `split` → tạo các task con (kèm `task_deps`); duyệt `stack`/`handoff` → gọi đúng cơ chế B-058/B-060. Mọi thực thi do harness làm.
- **File:** `packages/core/src/db/{schema,stores}.ts`, `packages/core/src/orchestrator/crossSession.ts`, `apps/server/src/routes.ts`.
- **Nghiệm thu:** đề xuất `split` 3 phần + `depends_on` → sau khi duyệt có 3 task con đúng thứ tự phụ thuộc; từ chối → không có gì được tạo; mọi quyết định có audit (actor `user`).
- **Test:** `server/app.test.ts`, `core/test/db.test.ts`.

#### B-064 — Coordinator: lượt chạy chỉ đọc sinh đề xuất (M)
- **Làm:** task `kind: coordinator` chạy một lượt agent **chỉ đọc** (phase mới `coordinate`, tool như phase plan — D-89) với đầu vào là mô tả epic + tóm tắt trạng thái session con (từ `/summary`, **không** phải transcript); output JSON theo schema `{proposals[]}` → validate → ghi `proposals`. Chạy lại theo sự kiện (session con đổi trạng thái), có debounce và trần số lượt. Dải coordinator trên Live board (liệt kê session con + nhãn phụ thuộc).
- **File:** `packages/core/src/orchestrator/{coordinator,prompts}.ts`, `packages/core/src/providers/{phase,claude}.ts`, `packages/core/src/providers/fake.ts`, `apps/web/src/pages/Board.tsx`.
- **Nghiệm thu:** fake mode: epic → 2 đề xuất `split`; output không hợp lệ → thử lại 1 lần rồi dừng (như review, SPEC §4); coordinator không có tool ghi (G_PLAN-kiểu snapshot kiểm tra lại).
- **Test:** `core/test/orchestrator.test.ts`, `core/test/providers/claude.test.ts`.
- **Ghi chú:** coordinator là một session đặc biệt chiếm slot và quota (Q24).
- **Tách (vượt cỡ):**
  - **B-064a** — core + API: phase `coordinate` (ClaudeProvider: bộ tool phase plan), `orchestrator/coordinator.ts` (vòng lượt, debounce, trần `coordinatorMaxTurns`, snapshot trước/sau, end reason `coordinator_done`), fake `fakeCoordinator`, Settings `coordinatorEnabled`/`coordinatorMaxTurns`, `POST /api/tasks {kind: 'coordinator'}` (409 `coordinator_disabled` khi tắt), event `proposals_created`. Test: `core/test/coordinator.test.ts`, `core/test/providers/claude.test.ts`, `server/src/coordinator.test.ts`.
  - **B-064b** — Board: dải coordinator (`/api/board` trả coordinator + session con + đề xuất mở; `web/lib/board.ts` hàm thuần + test; nút Approve/Reject gọi API B-063). File: `apps/server/src/board.ts`, `apps/web/src/lib/{board,api,types}.ts`, `apps/web/src/pages/Board.tsx`.

---

### M8 — Nhiều agent + GitHub Copilot

#### B-065 — `agents.yaml`: loader, kiểm tra, `GET /api/agents` (M)
- **Làm:** `packages/core/src/agents/{types,loader}.ts`: đọc `~/.aidev/agents.yaml` và `<repo>/.aidev/agents.yaml` (project thắng); schema `{provider, model?, effort?, access: read|write, allow_write?, prompt?}`; roster mặc định sinh từ settings (`implementer`, `reviewer`). `GET /api/agents?projectId=`.
- **File:** `packages/core/src/agents/*`, `packages/core/src/index.ts`, `apps/server/src/routes.ts`.
- **Nghiệm thu:** file sai schema → lỗi theo trường; không có file → 2 agent mặc định; provider lạ bị từ chối.
- **Test:** thêm `core/test/agents/agents.test.ts`, `server/app.test.ts`.

#### B-066 — Bước flow tham chiếu agent; ép `access` và `allow_write` (M)
- **Làm:** bước flow nhận `agents: [name]` (thay `role`); interpreter resolve agent → provider/model/effort/prompt. `access: read`: provider chạy chế độ chỉ đọc (Claude: tool đọc như phase plan; Codex: sandbox read-only) **và** snapshot trước/sau bước — có file đổi thì bước fail (dùng lại `planGate`). `allow_write` theo agent: G0 cho Claude + gate `scope` sau bước. Flow `bugfix`: băm các file test của `@tester`; `@builder` đổi chúng → fail.
- **File:** `packages/core/src/flows/{schema,interpreter}.ts`, `packages/core/src/orchestrator/taskRunner.ts`, `packages/core/src/gates/builtin.ts`, `packages/core/flows/bugfix.yaml`.
- **Nghiệm thu (tiêu chí 4d, phần 1):** `bugfix` với `@tester`/`@builder`: builder sửa test của tester thì bị chặn; agent `access: read` làm đổi file → bước fail.
- **Test:** `core/test/flows/flows.test.ts`, `core/test/integration.test.ts`.

- **Ghi chú thêm (từ B-053):** dùng `reproFiles` của interpreter (ngữ cảnh `repro_files`) — băm các file đó sau `repro`, bước `fix` đổi chúng → fail; `@tester`/`@builder` ánh xạ vào `agent` của bước `repro`/`fix`; băm phải sống qua resume (hiện `reproFiles` mất khi resume — lưu vào audit hoặc suy lại).

#### B-067 — Bước review nhiều agent + cách gộp (M)
- **Làm:** bước `review` nhận nhiều agent, chạy song song (chỉ đọc, mỗi agent session riêng, tôn trọng semaphore provider); `merge: all-pass | any-critical-blocks | majority`; event `review` mỗi reviewer một bản + một event `review_merged`. G3 đếm trên kết quả gộp. Một reviewer lỗi (model/quota) → theo `merge` quyết định fail hay bỏ qua, ghi rõ trong audit.
- **File:** `packages/core/src/orchestrator/{review,taskRunner,events}.ts`, `packages/core/src/flows/schema.ts`.
- **Nghiệm thu:** 2 reviewer fake (pass + fail có critical): `any-critical-blocks` → fail; `majority` với 3 reviewer 2 pass → pass; finding mang `source` = tên agent.
- **Test:** `core/test/gates/review.test.ts`, `core/test/orchestrator.test.ts`.

#### B-068 — Gộp finding trùng + Decider `isSameFinding` + nguồn (M)
- **Làm:** gộp finding cùng file, dòng cách nhau ≤ N, message chuẩn hóa trùng (dùng lại chuẩn hóa D-09) → một finding với `sources[]`, severity cao nhất. Cặp "gần giống" hỏi `Decider.isSameFinding` (yes/no; fallback: giữ cả hai), có audit. UI review hiện nguồn của từng finding.
- **File:** `packages/core/src/orchestrator/{findings,review}.ts`, `packages/core/src/decider/{types,fallbackDecider,jevDecider}.ts`, `packages/core/src/fakes/decider.ts`, `apps/web/src/Timeline.tsx`.
- **Nghiệm thu (tiêu chí 4d, phần 2):** review Codex + reviewer thứ hai: finding trùng chỉ đếm một lần ở G3 và hiện đủ hai nguồn; Jev dưới 0.8 → giữ cả hai.
- **Test:** `core/test/units.test.ts`, `core/test/decider/decider.test.ts`.

#### B-069 — `CopilotProvider` (chỉ đọc) + trạng thái đăng nhập (M)
- **Làm:** `providers/copilot.ts`: chạy CLI `copilot -p …` trong worktree với danh sách tool chỉ đọc, chuyển output thành `AgentEvent`, phân loại lỗi qua `formatAgentError`, lọc env như D-65. Snapshot worktree trước/sau lượt: có thay đổi → revert (`restore`) và lượt fail. `authStatus` thêm Copilot. Đăng ký vào registry provider; chỉ cho vai `access: read`.
- **Không làm:** Copilot ghi file (mục 7).
- **File:** `packages/core/src/providers/{copilot,types,authStatus,index}.ts`, `packages/core/src/types.ts` (`Actor`), `apps/server/src/providers.ts`.
- **Nghiệm thu:** test contract với CLI giả (script Node đóng vai `copilot`): prompt review → JSON review parse được; CLI thoát lỗi → `error`; CLI giả sửa file → lượt fail + file được khôi phục.
- **Test:** thêm `core/test/providers/copilot.test.ts`, mở rộng `authStatus.test.ts`.
- **Ghi chú:** **làm spike trước**: xác nhận flag thật của CLI đã cài (`copilot --help`), không viết theo trí nhớ (SPEC §2; Q19). Mở rộng `AgentProvider.id` và `Actor` → D mới.

#### B-070 — Web: danh sách agent ở New session + Copilot ở Settings (M)
- **Làm:** cột Agents của New session thành danh sách agent (+ Add agent); mỗi bước flow có chip agent; bước review có "+ reviewer" và ô chọn cách gộp; cảnh báo khi reviewer trùng model (hoặc trùng provider) với agent ghi. Settings thêm provider GitHub Copilot (trạng thái đăng nhập, model trong Check access).
- **File:** `apps/web/src/pages/{NewTask,Settings}.tsx`, `apps/web/src/lib/{agents,flow,api}.ts`, `apps/server/src/models.ts`.
- **Nghiệm thu:** thêm reviewer thứ hai trên UI → session chạy 2 reviewer; cảnh báo trùng model hiện đúng.
- **Test:** thêm `web/lib/agents.test.ts` (cảnh báo review chéo, validate roster).

- **Ghi chú thêm (từ B-067, cho B-070):** `GET /api/flows` trả `agents?`/`merge?`; `board.ts` và `lib/swimlane.ts` vẫn giả định một reviewer mỗi bước review (chưa hiểu `review_merged`); FlowEditor chưa có ô `agents`/`merge`; `GET /api/agents` chưa liệt kê `tester`/`builder` built-in; timeline chưa hiển thị `step_guard_failed`/`repro_files_locked`.

#### B-071 — Web: component swimlane (M)
- **Làm:** component `Swimlane`: mỗi agent (và hàng `orchestrator`, `jev`) một hàng, mỗi bước flow một cột; ô có trạng thái next/running/done/fail ↺/needs you; cột "Running now"; dòng handoff mới nhất. Dùng ở Live board và tab Flow của Session detail. Khung JEV: số lần gọi, số lần fallback, độ tin cậy gần nhất so với ngưỡng 0.8 (từ audit `skill_selected`, `finding_check`, …).
- **File:** thêm `apps/web/src/Swimlane.tsx`, `apps/web/src/lib/swimlane.ts`, `apps/web/src/pages/{Board,TaskDetail}.tsx`, `apps/server/src/board.ts`.
- **Nghiệm thu:** cùng một component render ở cả hai trang từ cùng dữ liệu; vòng fail hiện ↺ đúng ô.
- **Test:** thêm `web/lib/swimlane.test.ts` (event → lưới ô).

---

### M9 — Hoàn thiện

#### B-072 — Tổng token theo session + `budgetCap` (M)
- **Làm:** hiển thị tổng token theo session và theo vai (đã có từ B-015). `budgetCap` (token, đặt ở settings/skill/session): vượt trần ở ranh giới lượt → session dừng ở trạng thái resume được với `end_reason: budget` (hiện ở "Needs you"), resume kèm trần mới.
- **File:** `packages/core/src/orchestrator/taskRunner.ts`, `packages/core/src/types.ts`, `apps/server/src/{settings,routes}.ts`, `apps/web/src/pages/TaskDetail.tsx`.
- **Nghiệm thu:** trần 1 token trong fake mode → dừng sau lượt đầu, không FAILED "mất việc"; resume chạy tiếp.
- **Test:** `core/test/orchestrator.test.ts`, `server/app.test.ts`.
- **Ghi chú:** kế hoạch nói "chi phí"; hiện chỉ có token (Q7).

#### B-073 — Phím tắt, đường dẫn tương đối, mobile (S)
- **Làm:** `N` tạo session, `j`/`k` chuyển session, `a` duyệt (không bắt phím khi đang gõ trong ô nhập); rà lại để đường dẫn tuyệt đối chỉ còn ở tab Logs; kiểm tra thanh bên trên màn hình hẹp.
- **File:** thêm `apps/web/src/lib/shortcuts.ts`, `apps/web/src/App.tsx`, `styles.css`.
- **Nghiệm thu:** phím tắt không kích hoạt trong `textarea`/`input`; trang session không còn đường dẫn `~/.aidev/worktrees/...` ngoài Logs.
- **Test:** thêm `web/lib/shortcuts.test.ts`.

#### B-074 — Form skill giữ trường lạ + `defaultFlow`/`budgetCap`; ô ngân sách ở New session (S)
- **Vì sao:** phát hiện sau B-072: form skill (B-036) chỉ serialize các trường nó biết, nên lưu bằng form làm mất `defaultFlow` (B-054) và `budgetCap` (B-072). New session chưa có ô `budgetCap`.
- **Làm:** `lib/skillForm.ts` giữ nguyên các trường chưa biết khi chuyển form ↔ object; thêm ô `defaultFlow` (chọn từ `/api/flows`) và `budgetCap`; New session thêm ô ngân sách token (gợi ý từ skill/settings).
- **File:** `apps/web/src/lib/skillForm.ts`, `apps/web/src/pages/{Skills,NewTask}.tsx`.
- **Test:** `web/lib/skillForm.test.ts` (round-trip giữ trường lạ).


### B-075 … B-083 — Lỗi UI phát hiện khi chụp `docs/evidence/` (2026-12-02)

Nguồn: mục "Vấn đề quan sát được" trong [evidence/README.md](evidence/README.md), có ảnh. Mỗi item: sửa + test ở `web/lib` (nếu là logic) hoặc kiểm tra bằng ảnh chụp lại (nếu là CSS).

- **B-075** sidebar đè "Keys:" (ảnh E2, F2, I1). **B-076** nav mobile 390px bị cắt (H1, U1–U4). **B-077** Harness bẻ tên gate (N1–N3). **B-078** nhãn tiếng Việt (A2, O1).
- **B-079** Q3: session chờ `depends_on` hiện thêm "Queued: all parallel slots are busy" khi slots 2/3 — lý do chờ phải lấy từ phụ thuộc.
- **B-080** K4: fail ở Planning với 0 vòng vẫn có nút "Resume from implement".
- **B-081** A6, R4: tab "Review 0" dù có review — xác định đếm gì, đếm cho đúng.
- **B-082** L4: sau Resume hiện "Round 3 / 2", "max_iterations=3 reached" dù session đặt 2 — xác định cách đếm đúng theo D-103/D-114/D-115 (resume) và hiển thị nhất quán.
- **B-083** S2: session coordinator hiện badge "Awaiting plan approval" + Stop nhưng không có Approve; nội dung JSON thô.

### B-084 … B-090 — Live board theo thiết kế (2026-12-03)

Thiết kế: `docs/design/CrossSession.dc.html` (bản lưu của artifact thiết kế), B-062, B-071, HARNESS-UI-PLAN §4c. Board hiện tại là danh sách session phẳng; thiết kế xoay quanh epic do coordinator điều phối.

- **B-084** Header "project · epic · n child sessions · slots"; banner "COORDINATOR PROPOSES · HARNESS ENFORCES · YOU APPROVE"; chú thích màu agent.
- **B-085** Swimlane của mỗi session mở sẵn (không gập trong `<details>`): một hàng mỗi agent + `orchestrator` + `jev`, cột Running now, dòng handoff mới nhất. Card session ghi flow · agents · đang làm gì (now) · phụ thuộc.
- **B-086** Card coordinator: Split & order, dòng now, con xong/đang chạy/tổng, token đã dùng, khối Needs you (đề xuất mở, Approve/Reject ngay trên card), nút **Epic sign-off** (D-162).
- **B-087** Decision inbox tách khỏi danh sách sự kiện: "pending n", nhãn nguồn HARNESS DETECTED / HARNESS RULE / COORDINATOR, dòng "auto-rules: rebase · lock" (harness tự xử lý, không hỏi).
- **B-088** Panel ORCHESTRATOR (gate chạy, approval, PR) và JEV (số lần gọi, fallback, p50 độ tin cậy, ngưỡng 0.8) từ audit.
- **B-089** Handoff outbox: handoff đang chờ duyệt và đã gửi gần đây (from → to, finding).
- **B-090** Harness log gom theo epic (coordinator) và "khác", kiểu tail -f.

### B-091 … B-094 — Gói sửa sau lần chạy thật (2026-12-03)

- **B-091** D-154 để coordinator chiếm một slot `maxParallel` suốt đời; với `maxParallel=2` chỉ một session con chạy được. Sửa: coordinator chỉ giữ slot khi đang chạy một lượt (PLANNING); lúc chờ (AWAITING_PLAN_APPROVAL, không lượt nào chạy) nhả slot, xếp hàng lại khi cần chạy lượt kế. Bỏ/sửa giới hạn `maxParallel − 1` nếu không còn cần.
- **B-092** D-163 từ chối mọi đề xuất mở khi coordinator kết thúc, nên đề xuất của lượt cuối (trần lượt) mất. Sửa: chạm trần lượt mà còn đề xuất mở → không kết thúc, chờ người dùng duyệt/từ chối; hết đề xuất mở (và không chạy thêm lượt) mới kết thúc `coordinator_done`. Sign-off/Stop vẫn từ chối ngay.
- **B-093** `integrity` không đếm `t.test(` → xóa subtest node:test/tap không bị bắt (repo `calc`). Đếm `t.test(` khi file import `node:test` hoặc `tap`; không nhầm `re.test(`.
- **B-094** Mục nav đang chọn nằm ngoài vùng nhìn ở 390 px (evidence mục 11, U3, U4): `scrollIntoView({ inline: 'center', block: 'nearest' })` cho mục active.

### B-095 … B-099 — Lần chạy thật thứ hai trên Windows (2026-12-03, repo `shop`)

Kết quả: epic 3 phần chạy song song (B-091 đúng: `2/2 (+1 queued, 1 waiting)`), coordinator tự kết thúc sau 2 lượt; epic có phần cùng file được xếp `stackOn` (D-161 đúng); Epic sign-off giữ session con chạy tiếp (D-162 đúng).

- **B-095** Settings không có ô `maxParallel`/`maxPerProject`, phải gọi API bằng PowerShell. Đã thêm thẻ "Parallel sessions".
- **B-096** Lượt 1 bị hỏi lại vì Claude gửi `"skill": ""` (chép giá trị giữ chỗ `"(optional)"` của ví dụ trong prompt). D-166.
- **B-097** Timeline hiện thẻ split hai lần (lượt bị loại trông như hợp lệ); header ghi token "implementer" cho coordinator; dòng now không nhắc session xếp hàng.
- **B-098** Sau sign-off, header ghi "3 sessions", banner mất "EPIC #n", chú thích mất `@coordinator`, trong khi session vẫn nhóm dưới "Epic #n". Giữ "epic #n (signed off) · n child sessions" khi còn session con của epic trên board.
- **B-099** `slots 1/2 (+2 queued)` đếm cả session chờ phụ thuộc (stack/after) dù còn slot trống. Tách: "+n queued" chỉ cho session chờ slot, "n waiting on others" cho session chờ phụ thuộc (sidebar, board header).

### B-100 — Live board: bố cục theo thiết kế (2026-12-03)

B-084…B-090 đã có đủ **nội dung** của `docs/design/CrossSession.dc.html` nhưng chưa có **bố cục**: board vẫn là danh sách card dọc + cột phải. D-167.

- Trang board rộng tối đa 1392 px. Desktop: **cột trái** coordinator (~300 px, dính khi cuộn; mỗi coordinator một khối, xếp chồng) gồm tiêu đề/epic, Split & order, now, số liệu, Needs you (Approve/Reject), Epic sign-off. **Bên phải là sơ đồ luồng**: hàng trên `@coordinator · proposal` (đề xuất mở mới nhất, hoặc "no open proposal") cạnh Decision inbox; Orchestrator ⇄ Jev nối bằng "asks / answers"; dải "dispatch to child sessions · n running · n queued · each in its own worktree"; các card session gọn xếp ngang (wrap), vẫn nhóm theo epic rồi "Other sessions"; hàng dưới "back to @coordinator · epic sign-off" cạnh Handoff outbox. Đường nối chỉ là CSS.
- Card session gọn: #seq + tiêu đề, flow · agents, thanh bước (mỗi bước một ô màu), now, badge phụ thuộc, badge trạng thái, link "open". Bấm card (chuột/bàn phím, `aria-pressed`) để chọn; swimlane của session được chọn hiện **một lần**, rộng hết trang, dưới sơ đồ: "#n … · inside the session", chú thích next / running / done / fail / needs you, các chip bước. Mặc định chọn session đầu tiên cần bạn, rồi session đầu tiên đang chạy, rồi session đầu tiên.
- Không có coordinator: không có cột trái, ô proposal, ô sign-off; sơ đồ vẫn hiện. Board trống: ô gọn, không có vùng trống lớn. Gate locks và Epic log rộng hết trang ở dưới. Banner to hơn, canh giữa, mỗi cụm một màu vai trò. Màn hẹp (≤ 960 px, điện thoại 390 px) xếp dọc, không cuộn ngang.
- **B-098** gộp vào đây: server gửi `epic.ended` (`signed_off` khi có audit `epic_signed_off`, khác thì `ended`) cho session con khi coordinator đã kết thúc; header ghi "epic #n (signed off) · n child sessions", banner "EPIC #N (SIGNED OFF) · …", chú thích giữ `@coordinator`, nhóm "Epic #n (signed off): …", ô sign-off "#n signed off · n child sessions still on the board". Coordinator bị Stop/lỗi thì ghi "(ended)".
- Logic: `web/lib/boardFlow.ts` (chọn session, dải dispatch, badge trạng thái, ô proposal/sign-off), `web/lib/boardLayout.ts` (`boardEpics`, `bannerParts`); test `web/lib/boardFlow.test.ts`, `web/lib/boardLayout.test.ts`, `server/boardCoordinators.test.ts`. Ảnh: `docs/evidence/` V1–V4, U1, U5.

### B-101 — Live board: đường nối SVG đo theo vị trí thẻ, chuyển động, agent trong thẻ (2026-12-03)

Người dùng không nhận đường nối của B-100 (các vạch CSS chia đều cả bề ngang treo vào chỗ trống, nhóm thứ hai không có đường nào) và thấy board đứng yên dù thiết kế có chuyển động. D-168.

- **Đường nối đo thật:** một lớp SVG (`aria-hidden`, `pointer-events: none`, nằm dưới các ô) phủ sơ đồ; `FlowDiagram` đo hộp thật của từng phần (`getBoundingClientRect` so với sơ đồ), đo lại khi sơ đồ / một ô / một thẻ đổi cỡ (`ResizeObserver`), khi tập thẻ đổi và khi font tải xong. Hình học là hàm thuần `flowWires` (`web/lib/boardWires.ts`): proposal → Decision inbox (cạnh nhau: ngang; xếp chồng: dọc) → Orchestrator, Orchestrator ⇄ Jev (asks / answers), → dải dispatch → **từng thẻ** của mọi nhóm: một hàng không tiêu đề nhóm thì thanh ngang ngay dưới dải rồi thả xuống giữa mép trên mỗi thẻ (như thiết kế); nhiều hàng hoặc có tiêu đề nhóm thì đi theo làn bên trái (padding của vùng thẻ), mỗi hàng một thanh ngay trên thẻ, nên không đường nào cắt thẻ hay tiêu đề; từ đáy mỗi thẻ ra thanh dưới hàng, theo làn bên phải ngay sát thẻ / tiêu đề phải nhất, tới ô sign-off (có epic) hoặc Handoff outbox. Điện thoại (thẻ xếp một cột rộng): một đường ray bên trái với nhánh vào từng thẻ, chạy tiếp tới ô cuối. Không có thẻ: không vẽ đường thẻ. Màu theo token `--wire` (sáng + tối), đường asks màu Jev, đường proposal màu coordinator.
- **Chuyển động chỉ khi có việc thật**, tắt hết khi `prefers-reduced-motion: reduce`: chấm chạy theo đường đo (CSS `offset-path`) trên proposal → inbox khi có đề xuất mở, dispatch → thẻ cho mỗi thẻ có agent đang làm (màu agent đang chạy), chấm qua lại trên asks / answers khi Jev được gọi trong cửa sổ thống kê (24h); chấm trạng thái của thẻ nhấp nháy khi đang chạy hoặc cần bạn; sọc chạy trên ô bước đang chạy của thẻ và ô swimlane đang chạy; khối swimlane mờ dần vào (~150 ms) khi đổi session được chọn, viền chọn thẻ chuyển 150 ms.
- **Agent trong thẻ:** mỗi agent của session một dòng với trạng thái running (chấm nhấp nháy) / needs you / done / waiting / failed / idle, suy từ cùng `buildSwimlane` của khối swimlane (`cardAgents` trong `web/lib/boardFlow.ts`): implementer / reviewer kèm provider, `@tester`, `@builder`…, review nhiều reviewer tách từng người (done khi đã vote); orchestrator chỉ hiện khi bước của nó đang chạy / chờ bạn; Jev chỉ khi session còn sống và chính Jev đã trả lời (không tính fallback).
- Test: `web/lib/boardWires.test.ts` (một hàng, nhiều hàng, hai nhóm, không thẻ, không coordinator, xếp chồng, điện thoại), `web/lib/boardFlow.test.ts` (`cardAgents`, `isWorking`, `isLive`). Ảnh: `docs/evidence/` V1, V4 chụp lại.

### B-102 — Hỏi–đáp với agent tại điểm dừng (2026-12-04)

Nguồn: rà soát Live board với người dùng. Ở khối "Needs you" người dùng muốn **trao đổi** với agent trước khi quyết định, không chỉ duyệt / từ chối. Chưa xếp milestone; cần một D mới trước khi làm.

- **Hiện có (chỉ một chiều, không có câu trả lời):** từ chối plan kèm nhận xét (`POST /api/tasks/:id/plan/reject`, bắt buộc `comment` → agent lập plan lại); từ chối PR kèm nhận xét (`/pr/reject` → session dừng); resume kèm `note` (`/resume`, chỉ cho task FAILED / STOPPED); từ chối đề xuất của coordinator kèm lý do. Không có đường nào để hỏi agent một câu và nhận câu trả lời mà không đổi trạng thái session.
- **Cần thêm:** tại một điểm dừng (chờ duyệt plan, chờ duyệt PR, session lỗi, đề xuất mở của coordinator) người dùng gửi câu hỏi; agent của bước đó trả lời bằng một lượt **chỉ đọc** (bộ tool như phase plan / `coordinate`, không ghi file, không chạy gate), câu trả lời hiện ngay dưới mục đang chờ; trạng thái session, plan, diff và approval giữ nguyên. Sau đó người dùng vẫn duyệt / từ chối như cũ.
- **Phạm vi gợi ý:** core (lượt hỏi–đáp theo task, nối tiếp phiên của agent vừa chạy bước đó nếu provider cho phép, nếu không thì dựng lại ngữ cảnh từ plan / diff / finding), server (API gửi câu hỏi + event audit cho câu hỏi và câu trả lời), web (ô hỏi–đáp trong "Needs you" và trên trang session). Không gồm: chat khi agent đang chạy, agent nhắn cho nhau (xem "Architect + peers" ở mục 7).
- **Câu hỏi mở:** (1) lượt hỏi–đáp có giữ slot `maxParallel` không, và xếp hàng thế nào khi hết slot; (2) token của hỏi–đáp tính vào ngân sách của task hay tách riêng; (3) giới hạn số lượt hỏi cho mỗi điểm dừng; (4) câu trả lời có được đưa vào prompt của bước kế tiếp không (ví dụ khi duyệt plan sau khi hỏi); (5) từ chối PR hiện là dừng hẳn — có cần thêm "yêu cầu sửa rồi chạy tiếp" (quay lại implement với nhận xét) như một item riêng không.
- **Đã làm (v1, D-172):** hỏi khi session **chờ duyệt plan hoặc chờ duyệt PR**.
  - Core: `TaskRunner.ask(question)` / `Orchestrator.ask(taskId, question)` chạy một lượt agent phase `ask` (implementer, nối tiếp phiên của nó; chỉ tool đọc, không bash, không scope ghi). Snapshot worktree trước / sau; nếu có file đổi thì khôi phục, ghi `step_guard_failed` và không trả câu trả lời (`read_only`). Event audit mới: `agent_question`, `agent_answer`, `agent_answer_failed`. Lỗi là `AskError` với mã `not_waiting`, `ask_in_progress`, `limit`, `budget`, `agent_error`, `read_only`, `stopped`. Lượt hỏi lỗi không làm task lỗi.
  - Server: `POST /api/tasks/:id/ask` (`question` 1–4000 ký tự) trả `{ askId, answer, asks }`; `GET /api/tasks/:id/asks` trả chuỗi hỏi–đáp của lần chờ duyệt hiện tại. Mã 409 cho lỗi trạng thái, 422 cho `agent_error` / `read_only`.
  - Web: "Ask the agent" trong mỗi mục duyệt của "Needs you" và ở khối Approvals trên trang session (`board/AskAgent.tsx`); Ctrl+Enter gửi; trong lúc agent trả lời nút Approve / Reject bị khóa. Lượt `ask` không hiện thành một bước trên swimlane.
- **Trả lời năm câu hỏi mở:** (1) không lấy thêm slot: lượt hỏi chạy trong slot mà task đang giữ; (2) token tính vào ngân sách của task, hết ngân sách thì từ chối (`budget`); (3) tối đa 10 câu cho mỗi lần chờ duyệt, mỗi lúc một câu; (4) câu trả lời không được chèn vào prompt của bước sau (agent vẫn nhớ vì cùng phiên); (5) "yêu cầu sửa PR rồi chạy tiếp" chưa làm, tách thành việc riêng nếu cần.
- **Đã làm (v2, D-173): hỏi khi session đã FAILED / STOPPED.**
  - Core: `Orchestrator.ask` nhận cả task đã kết thúc (không phải coordinator, còn worktree). Lượt hỏi không phải là một run: không đổi state, không chạy gate, không ghi `task_finished`, không lấy slot `maxParallel` (chỉ lấy slot lượt của provider). Prompt có thêm mục "How the session ended" (state, lý do, chi tiết). Nối tiếp phiên implementer đã lưu; nếu provider không còn phiên đó thì hỏi lại một lần trong phiên mới. `kind` của event là `ended`. Mã lỗi mới: `no_worktree`. Tối đa 10 câu kể từ lần kết thúc gần nhất (`endedAskCount`); resume bị từ chối (`ask_in_progress`) trong lúc agent trả lời.
  - Server: chuỗi hỏi–đáp bắt đầu lại khi session kết thúc (`task_finished`) và khi resume.
  - Web: "Ask the agent" dưới thẻ lỗi trên trang session, và trên dòng session failed / stopped ở Live board.
  - Kiểm chứng: `pnpm test` (web 373, core 858, server 265), build; fake mode: dừng một session, hỏi trên bảng rồi hỏi tiếp trên trang session (chuỗi giữ nguyên, nút Resume vẫn còn). Ảnh `docs/evidence/` Z3, Z4. Chưa thử với provider thật, kể cả trường hợp phiên cũ đã mất.
- **Đã làm (v3, D-174): hỏi coordinator về một đề xuất đang mở.**
  - Core: `Orchestrator.askProposal(id, question)`. Coordinator trả lời bằng một lượt chỉ đọc (phase `ask`, cùng phiên với các lượt `coordinate`); prompt có epic, đề xuất đầy đủ kèm lý do, các session con và các đề xuất khác. Đề xuất giữ nguyên và vẫn mở; câu trả lời không bao giờ tạo đề xuất mới. Chỉ hỏi được giữa các lượt của coordinator: đang trong lượt thì từ chối `coordinator_busy`; lượt kế tiếp của coordinator đợi câu trả lời xong. Trong lúc trả lời, duyệt / từ chối mọi đề xuất của coordinator đó bị từ chối `ask_in_progress` (sign-off và Stop vẫn chạy, lượt hỏi kết thúc `stopped`). Tối đa 10 câu cho mỗi đề xuất; token tính vào ngân sách của coordinator; không lấy slot `maxParallel`. Event mang `kind: 'proposal'` và `proposalId`.
  - Server: `POST /api/proposals/:id/ask`, `GET /api/proposals/:id/asks` (chuỗi riêng cho từng đề xuất, không lẫn vào chuỗi của task).
  - Web: nút "Ask the coordinator" trên thẻ đề xuất (ở "Needs you" và trên trang session của coordinator); Approve / Reject bị khóa trong lúc trả lời.
  - Kiểm chứng: `pnpm test` (web 374, core 861, server 267), build; fake mode: hỏi một đề xuất trong "Needs you", nút Approve khóa khi đang trả lời, sau đó duyệt được. Ảnh `docs/evidence/` Z5. Chưa thử với provider thật. Chưa thử bằng tay trường hợp hỏi đúng lúc coordinator đang trong lượt (có unit test).
- **Sửa sau khi thử với provider thật (ảnh của người dùng):** thẻ đang mở ô hỏi chiếm cả hàng của "Needs you" (trước đó câu trả lời dài bị bó trong cột 340px); vùng hỏi–đáp cao hơn (tối đa 60% chiều cao màn hình, trước là 260px); câu trả lời hiển thị `**đậm**` và `` `code` `` thay vì ký hiệu Markdown thô (`answerParts`; phần Markdown khác giữ nguyên văn). Kiểm chứng: vitest web 375, build, đo trong app fake mode (thẻ 350px → 1112px khi mở ô hỏi).
- **Đã làm (v4, D-175): "Revise…" cho đề xuất của coordinator.** Nguồn: người dùng hỏi coordinator "chia nhỏ thêm 1 phần nữa", coordinator mô tả cách chia 4 phần và bảo "từ chối kèm lý do, tôi sẽ đề xuất lại", nhưng bấm Approve vẫn tạo 3 session. Hai lỗ hổng: câu trả lời không đổi đề xuất (đúng D-174) mà giao diện không nói rõ; và từ chối kèm lý do không đánh thức coordinator, lý do cũng không vào prompt của nó.
  - Core: `Orchestrator.reviseProposal(id, instruction)` từ chối đề xuất với lý do là thay đổi người dùng muốn (`decision.revise = true`) và cho coordinator chạy một lượt ngay; prompt của lượt đó có mục "Changes the user asked for". Coordinator không kết thúc vì "không còn gì để làm" khi còn yêu cầu sửa chưa xử lý. Từ chối: `turn_cap` (hết lượt), `coordinator_ended`, `ask_in_progress`, `invalid_instruction`. Dòng đề xuất trong prompt nay kèm lý do từ chối của người dùng. Prompt hỏi–đáp bảo coordinator hướng người dùng bấm "Revise".
  - Server: `POST /api/proposals/:id/revise {instruction}`.
  - Web: nút "Revise…" trên thẻ đề xuất, ô nhập điền sẵn câu hỏi gần nhất, nút "Ask for a new proposal"; dòng gợi ý dưới ô hỏi ghi rõ câu trả lời không đổi đề xuất.
  - Fake mode: coordinator giả đề xuất lại một split 3 phần khi được yêu cầu sửa.
  - Kiểm chứng: `pnpm test` (web 376, core 863, server 268), build; fake mode: hỏi, bấm Revise (ô nhập có sẵn câu hỏi), đề xuất cũ rời hàng chờ, đề xuất mới xuất hiện. Ảnh `docs/evidence/` Z6, Z7. Chưa thử với provider thật.
- **Đã làm (v5, D-176): "Request changes" ở bước duyệt PR.** Trước đó ở bước duyệt PR chỉ có Approve (tạo PR) hoặc Reject (session dừng hẳn, muốn sửa phải Resume).
  - Core: `Orchestrator.requestPRChanges(taskId, comment)`. Bước duyệt trả kết quả mới `next: 'changes'`; flow interpreter quay lại bước ghi (implement / fix) gần nhất trước bước duyệt, đưa yêu cầu của người dùng vào prompt (mục "Changes the user asked for"), rồi chạy lại các bước sau nó (gates, review) và dừng lại ở duyệt PR. Không tính là vòng hỏng: không kiểm tra `stuck`; nếu đã hết `max_iterations` thì được thêm đúng một vòng cho yêu cầu này. Event `approval` có thêm `changes: true`. Nội dung yêu cầu được che secret như ghi chú resume, tối đa 4000 ký tự.
  - Server: `POST /api/tasks/:id/pr/request-changes {comment}` (bắt buộc có nội dung).
  - Web: nút "Request changes…" trong mục PR của "Needs you" và ở khối Approvals trên trang session; timeline ghi "Pull request sent back for changes"; ô swimlane ghi "changes requested" thay cho "PR rejected". Thẻ đang mở ô nhập (reject / request changes) chiếm cả hàng.
  - Kiểm chứng: `pnpm test` (web 376, core 866, server 269), build; fake mode: yêu cầu sửa trong "Needs you", session rời hàng chờ, chạy vòng 2, quay lại chờ duyệt PR, duyệt thì tạo PR. Ảnh `docs/evidence/` Z8, Z9. Chưa thử với provider thật.
- **Sửa sau khi người dùng thử duyệt plan (2026-12-05):** (1) phần đọc plan trong "Needs you" quá nhỏ (cột 340px, cao 220px): plan đang mở nay chiếm cả hàng, cao tối đa 70% màn hình (tối đa 760px), chữ lớn hơn và tự xuống dòng; tiêu đề mục hiện tối đa hai dòng thay vì bị cắt một dòng. (2) Người dùng hỏi "hỏi agent xong thì plan có được làm lại không": không (D-172a). Để hết nhầm: nút "Reject…" của plan đổi tên thành "Revise plan…" (nút xác nhận "Plan again with this"), ô nhập điền sẵn câu hỏi gần nhất, tương tự cho "Request changes…" của PR; dòng gợi ý dưới ô hỏi ghi rõ câu trả lời không đổi plan / code và chỉ ra nút cần bấm; prompt hỏi–đáp dặn agent không nói "tôi sẽ cập nhật plan" mà hướng người dùng bấm nút đó. API không đổi (`/plan/reject`). Kiểm chứng: `pnpm test` (web 376, core 866, server 269), build; fake mode: thẻ 373px → 1134px khi mở plan, chiều cao tối đa 630px ở màn hình 900px, ô "Revise plan…" có sẵn câu hỏi.
- **Bỏ qua (quyết định của người dùng, 2026-12-04):** hỏi về session đã tạo PR. Lý do: sau khi PR được tạo không còn quyết định nào chờ trong app (review diễn ra trên GitHub), session PR_CREATED không resume được nên câu trả lời không dẫn tới hành động nào, và mỗi câu hỏi vẫn tốn một lượt agent. Nếu sau này cần thì làm lại được nhanh vì dùng chung đường với "hỏi session FAILED / STOPPED" (D-173).
- **Chưa kiểm với provider thật:** hỏi session FAILED / STOPPED, Revise, Request changes (đã có checklist gửi người dùng).
- **Kiểm chứng:** `pnpm test` (web 372, core 852, server 264), build; chạy fake mode: hỏi hai câu trong "Needs you" rồi duyệt plan, hỏi trên trang session bằng Ctrl+Enter. Ảnh `docs/evidence/` Z1, Z2. Chưa thử với provider thật (claude / codex / copilot): phase `ask` chỉ được gắn chế độ chỉ đọc tường minh ở provider claude; các provider khác dựa vào kiểm tra snapshot.
- **Nghiệm thu (ban đầu):** hỏi một câu khi đang chờ duyệt plan → có câu trả lời, state vẫn AWAITING_PLAN_APPROVAL, không file nào đổi (snapshot trước / sau như D-154), câu hỏi và câu trả lời có trong audit; duyệt plan sau đó chạy như bình thường.

### B-103 — Live board đợt 1: dễ nhìn, dễ thao tác (2026-12-04)

Chỉ đổi web (`apps/web`), không đổi server / core. Đợt 2 (giữ session đã xong trên bảng, hàng chờ "Needs you" có nút duyệt, thẻ tóm tắt epic) và đợt 3 (cột Harness, phím tắt) chưa làm.

- **Thẻ giữ chỗ:** thẻ session xếp theo `#seq`, không nhảy khi đổi trạng thái (`sortSessions` chỉ còn so `seq`). Trạng thái đọc từ chấm màu và dòng trạng thái.
- **Một bộ từ trạng thái:** thẻ session, thẻ coordinator và swimlane dùng chung: `running · <bước>`, `needs you · approve the plan|PR`, `waiting for #3, #5`, `queued · no free slot`, `PR created`, `failed`, `stopped`. Ô swimlane ghi chữ `TO DO / NEXT / RUNNING / DONE / FAIL / NEEDS YOU / SKIPPED` (kèm `↺n` khi lặp) thay cho ký hiệu.
- **Bỏ trùng lặp:** thẻ session chỉ còn tiêu đề, flow, thanh bước, một dòng trạng thái, phụ thuộc (bỏ danh sách agent, hàng "now", huy hiệu). Thẻ coordinator gộp danh sách split và danh sách session con thành một (`epicSessionRows`). Khối swimlane bỏ hàng chip bước và cột "Running now" (đầu cột đang chạy được tô, đầu hàng có chấm).
- **Swimlane:** bảng chiếm hết chiều rộng, cột chia đều; mỗi ô có dòng thứ hai (`cellNote`): tên gate, provider của agent, việc cần duyệt / kết quả duyệt. Thêm hàng `you` cho các bước duyệt (trước nằm ở hàng orchestrator). Ô Jev phân biệt `ANSWERED / FALLBACK / ERROR`.
- **URL:** session đang chọn nằm ở `/board?s=<seq>` (tải lại / gửi link giữ nguyên lựa chọn; session rời bảng thì bỏ tham số).
- **Soát bằng mắt (fake mode, epic 3 session con + 1 session lẻ):** sửa thêm sau khi xem ảnh: cột swimlane hẹp lại để 11 bước vừa bề ngang (cột cuối trước đó bị cắt), tên bước dài xuống dòng thay vì bị cắt; bỏ dòng thứ hai khi nó lặp lại tên cột (ô agent chưa chạy, gate trùng tên bước); `running · implement` thay cho `running · implement · implementer`; bỏ dòng `after #3` khi trạng thái đã ghi `waiting for #3` (`depNote`); trên điện thoại cột agent hẹp lại, bảng cuộn ngang.
- **Kiểm chứng:** `tsc --noEmit`, vitest web 349 test, `vite build`; ảnh `docs/evidence/` W1 (chờ duyệt), W2 (đang chạy, review fail vòng 1), W3 (swimlane trên điện thoại). Ảnh V1–V4 là giao diện trước B-103.

### B-104 — Live board đợt 2: quyết định tại chỗ, thấy đủ tiến độ (2026-12-04)

Đổi server (`/api/board`) và web. D-170. Đợt 3 (cột Harness, chuyển sơ đồ luồng sang trang Harness, phím tắt) chưa làm; hỏi–đáp với agent là B-102.

- **Session đã xong ở lại bảng (server):** `/api/board` thêm `finished` (PR_CREATED / FAILED / STOPPED, không có step / audit). Quy tắc `keepsFinished` (sửa sau khi người dùng thử: session của các epic cũ đã kết thúc chiếm hết đầu bảng): con của epic đang chạy thì ở lại; epic đã kết thúc (sign-off hoặc tự kết thúc) thì rời bảng ngay; session không epic ở lại 24 giờ kể từ lúc kết thúc. Tối đa 40 session (mới nhất). Session được resume thì quay lại `sessions`.
- **Hàng chờ "Needs you" (web, `board/NeedsQueue.tsx`):** một khối ở đầu trang gom mọi thứ chờ quyết định: duyệt plan, duyệt PR, đề xuất của coordinator, harness event (overlap, handoff). Duyệt plan / PR ngay tại chỗ: nút chính ghi rõ việc ("Approve plan", "Approve PR"), "View plan" mở plan ra xem (không quyết định gì), "Reject…" mở ô nhận xét (plan: bắt buộc, agent lập plan lại; PR: tùy chọn, session dừng). Bấm tiêu đề thì chọn session đó trên bảng. Hiện 4 mục, còn lại sau "Show n more". `/api/board` gửi kèm `plan` cho session đang chờ duyệt plan.
- **Mỗi quyết định chỉ có một chỗ:** thẻ coordinator và Decision inbox không còn nút duyệt, chỉ còn một dòng đếm trỏ về "Needs you" (trang session của coordinator vẫn có nút như cũ).
- **Tóm tắt epic:** tiêu đề mỗi nhóm có dòng tiến độ, ví dụ `1 / 3 PRs created · 1 running · 1 needs you · 1 failed` (`groupSummary`). Session đã xong hiện thành dòng gọn dưới các thẻ (link sang session, link PR); quá 3 dòng thì gập lại ("n finished"). Nhóm còn session đang chạy xếp trước, nhóm chỉ còn session đã xong xếp sau.
- **Chọn epic:** khi có từ hai nhóm, hàng chip `Show: Epic #3 · Other` cho chọn nhóm muốn xem; không chọn = hiện tất cả; lựa chọn nằm trên URL (`?e=3,other`), link cũ không khớp nhóm nào thì hiện tất cả. Thẻ coordinator lọc theo; "Needs you" không bao giờ bị lọc. Chọn một session từ "Needs you" thuộc nhóm đang ẩn thì bỏ lọc.
- **Giới hạn đã biết:** epic chưa có session nào trên bảng thì chưa có chip (chỉ có thẻ coordinator); xem diff của PR vẫn phải mở trang session.
- **Kiểm chứng:** `pnpm test` (web 361, core 846, server 261), build; chạy fake mode với 2 epic + 2 session lẻ, bấm thật View plan / Reject… / chip / Approve PR. Ảnh `docs/evidence/` X1, X2.

### B-105 — Live board đợt 3: bảng chỉ còn việc đang chạy, harness gọn một cột (2026-12-04)

Chỉ đổi web. D-171.

- **Bố cục:** dưới "Needs you" là ba cột: coordinator (trái), thẻ session (giữa), **Harness** (phải). Màn hình hẹp hơn 1180px thì cột Harness xuống dưới; hẹp hơn 960px thì xếp một cột.
- **Cột Harness (`board/HarnessColumn.tsx`, `lib/boardHarness.ts`):** slots (`3 / 4 busy`, vạch từng slot, số đang xếp hàng, coordinator giữa hai lượt), gate locks (chỉ lock đang giữ / có người chờ), Jev, gate runs 24h, PRs created 24h, handoffs, auto-rules. Một dòng chỉ chuyển thành cảnh báo khi người dùng có việc phải làm: Jev không trả lời lần nào (`Jev never answers · n / n fallback`, kèm link Settings), có lỗi decider, gate không chạy được (`env_error`). Mục "Gate locks" riêng ở cuối trang được gộp vào đây.
- **Sơ đồ luồng chuyển sang trang Harness:** mục "How it works" (`/harness#how-it-works`), vẫn là sơ đồ sống của B-100 / B-101 (đường nối đo thật, chấm chạy). Bấm một thẻ ở đó thì về `/board?s=<seq>`. Cột Harness có link "How it works ›".
- **Phím tắt trên bảng:** `j` / `k` chọn thẻ kế / trước theo thứ tự đang hiện (vòng lại ở hai đầu), `a` duyệt plan / PR của session đang chọn (có hộp xác nhận), `o` mở session đó; `n` vẫn là tạo session. Không nhận phím khi đang gõ trong ô nhập. Ở các trang khác `j` / `k` / `a` giữ nghĩa cũ (B-073).
- **Sửa kèm:** cột swimlane rộng lại 88px (80px làm gãy chữ "implement" khi bảng phải cuộn); harness event nhắc tới session đã xong hiện `#seq` thay cho id.
- **Kiểm chứng:** `pnpm test` (web 367, core 846, server 261), build; chạy fake mode, bấm thật `j` / `k` / `a` / `o`, gõ trong ô nhận xét không kích hoạt phím, link "How it works" và bấm thẻ quay về bảng; xem ảnh 1440 / 1100 / 390px. Ảnh `docs/evidence/` Y1, Y2.

### B-106 — Duyệt plan / PR theo từng session của epic (2026-12-05)

Vấn đề người dùng báo: bật "duyệt plan" và "duyệt PR" khi tạo epic thì **mọi** session được chia ra đều bật theo, không chỉnh được. Nguyên nhân: khi duyệt split, session con chép nguyên hai cờ của coordinator (D-140) và sau đó không có chỗ nào đổi. Với chuỗi stack 8 session là 16 lần bấm duyệt, mỗi lần chưa bấm là cả chuỗi đứng chờ. Người dùng chọn làm cả hai hướng, giữ mặc định "theo epic". D-177.

- **Chọn khi duyệt split:** thẻ đề xuất `split` có mục "Ask me to approve": hai ô `each plan` / `each PR` cho cả nhóm (mặc định theo epic, hiện trạng thái "một phần" khi các session khác nhau) và nút "Per session…" mở bảng chỉnh từng phần. Dòng dưới nói rõ bạn sẽ được hỏi gì ("You approve the plan of 1 and the PR of all 2 sessions.").
  - Core: `approveProposal(id, {approvals})`, `approvals = {[key]: {plan?, pr?}}`; phần hoặc cờ bỏ trống thì theo epic. Sai key hoặc không phải split → `invalid_approvals`, đề xuất vẫn mở, không tạo gì. `decision.approvals` chỉ ghi các phần khác mặc định.
  - Server: `POST /api/proposals/:id/approve {approvals?}` (400 `invalid_approvals`).
- **Đổi sau khi tạo:**
  - Core: `setApprovals(taskId, {approvePlan?, approvePR?}, {children?})`. Bước duyệt đọc cờ **đang lưu** lúc chạy tới (trước đây đọc bản chụp lúc session bắt đầu), nên đổi được cả khi session đang chạy. Từ chối: `finished` (đã tạo PR), `waiting` (đang chờ đúng mức duyệt đó mà lại tắt: hãy Approve / Reject). Audit `approvals_changed` (actor `user`, có giá trị trước và sau, `epicTaskId` khi đổi cho cả epic); không đổi gì thì không ghi.
  - Trên coordinator: hai cờ là mặc định cho các split sau; `children: true` áp dụng cho mọi session chưa tạo PR. Session đang chờ một mức duyệt giữ nguyên mức đó (vẫn nhận cờ còn lại) và được liệt kê trong `skipped`.
  - Server: `POST /api/tasks/:id/approvals {approvePlan?, approvePR?, children?}` → `{task, changed, skipped}`; 404 / 409 `finished`, `waiting`. Board trả thêm `approvePlan`, `approvePR` của coordinator và của từng session con.
  - Web: thẻ epic có mục "◇ Approvals" (hai ô, hiện "1 of 2 sessions" khi khác nhau, sau khi đổi báo đã đổi bao nhiêu session và session nào đang chờ); trang session có hai ô `plan` / `PR` cạnh chữ Approvals (ô bị khóa khi session đang chờ đúng mức đó; sau khi có PR chỉ còn chữ). Timeline có dòng "Approvals changed: plan + PR → PR"; stepper và swimlane đổi theo (bước duyệt chưa chạy thành `skipped` hoặc trở lại `to do`).
- **Form tạo epic:** khi tick "Coordinator (epic)", nhóm Approvals đổi tên thành "Approvals of the sessions of this epic", có một đoạn giải thích (coordinator luôn chờ bạn duyệt đề xuất; hai ô này là mức khởi đầu của các session, chỉnh được khi duyệt split và sau đó), nhãn hai ô thêm "of each session".
- **Không làm (đã cân nhắc):** coordinator tự đề xuất mức duyệt cho từng phần (để agent quyết định bỏ bước kiểm tra của người là rủi ro); chính sách cố định ở epic ("chỉ session đầu", "chỉ PR cuối"); nút "duyệt mọi plan một lượt" (các session chạy tuần tự nên mỗi lúc chỉ có một plan chờ). Mặc định của skill (`skill.approvals`) cho từng phần vẫn không áp dụng: session con theo epic như trước.
- **Kiểm chứng:** `pnpm test` (web 391, core 874, server 272), build. Chạy fake mode và bấm thật: form epic; thẻ split bỏ duyệt plan của một phần rồi Approve (request gửi đúng `{"approvals":{"ui":{"plan":false,"pr":true}}}`); thẻ epic tắt duyệt PR cho cả epic (đổi 2 session, session đang chờ plan giữ nguyên mức plan); trang session bật lại duyệt PR; chạy hết chuỗi: session tắt cả hai mức chạy thẳng tới PR không hỏi, session còn bật hỏi đủ plan rồi PR. Ảnh `docs/evidence/` AA1–AA4.
- **Đã kiểm với provider thật (2026-12-06 và 12-07, epic #57 của project `notes`, session #58 / #59 / #60):** mục 1 đến 6 của checklist bên dưới đạt; kết quả và 8 điểm phát hiện ghi ở cuối checklist, đã sửa ở B-107. **Chưa kiểm:** epic tạo trước khi nâng cấp (mục 7): lúc thử, epic #40 không còn trên bảng nên không có gì để thử.

#### Checklist test B-106 với provider thật

Đi theo một epic nhỏ (coordinator chia 2–3 session nối tiếp). Các thao tác đổi mức duyệt không gọi AI; token chỉ tốn cho việc các session chạy. Đánh dấu `[x]` khi đã thử và kết quả đúng "Mong đợi"; ghi số session bên cạnh nếu sai.

**Chuẩn bị**

- [x] Kéo `main`, `pnpm build`, khởi động lại server vào lúc không có session nào đang chạy giữa chừng (session đang chạy sẽ bị gián đoạn và phải Resume).

**1. Form tạo epic**

- [x] Tick "Coordinator (epic)" trên New session. Mong đợi: nhóm Approvals đổi tên thành "Approvals of the sessions of this epic", có đoạn giải thích, hai ô ghi "…of each session". Vì sao: trước đây form không nói hai ô này áp dụng cho mọi session con.
- [x] Tick cả hai ô rồi tạo epic.

**2. Chọn theo từng session khi duyệt split**

- [x] Xem mục "Ask me to approve" trên thẻ split. Mong đợi: `each plan` và `each PR` đều tick (theo epic).
- [x] Bấm "Per session…", bỏ tick `plan` của session thứ hai. Mong đợi: `each plan` chuyển sang dạng một phần; dòng tóm tắt đổi số lượng.
- [x] Approve, mở trang từng session. Mong đợi: session thứ hai chỉ còn tick `PR`, các session khác tick cả hai. Vì sao: lựa chọn trên thẻ phải áp dụng đúng session, session không đụng tới vẫn theo epic.

**3. Đổi cho cả epic khi đang chạy**

- [x] Approve plan của session đầu.
- [x] Trong lúc session đầu đang code, ở thẻ epic mục "◇ Approvals" bỏ tick `the PR`. Mong đợi: "Changed N sessions. New sessions of this epic start with this setting."
- [x] Đợi session đầu xong. Mong đợi: tạo PR mà không dừng hỏi; ô `approve-pr` trên swimlane ghi "skipped". (Đã thấy session tạo PR không hỏi; chữ "skipped" trên swimlane chưa ghi nhận riêng.) Vì sao: session đọc cài đặt mới nhất khi tới bước duyệt; fake mode chạy quá nhanh nên chỗ này cần provider thật.
- [x] Session thứ hai chạy. Mong đợi: không hỏi plan (bỏ ở mục 2), không hỏi PR (vừa tắt cho cả epic).

**4. Đổi riêng một session**

- [x] Trước khi session thứ ba bắt đầu, mở trang của nó và tick lại `PR`. Mong đợi: nó hỏi plan (theo epic) rồi hỏi PR (bật riêng). Vì sao: một session có thể khác phần còn lại của epic, theo cả hai chiều.
- [ ] Xem lại thẻ epic. Mong đợi: ô `the PR` hiện dạng một phần kèm ghi chú "n of m sessions". (Chưa ghi nhận riêng trong lần thử thật; đã thấy ở fake mode.)

**5. Các trường hợp bị chặn**

- [x] Session đang chờ duyệt plan, mở trang của nó. Mong đợi: ô `plan` bị khóa (lời nhắc hãy Approve hoặc Reject), ô `PR` vẫn đổi được. Vì sao: plan đã nằm chờ quyết định; cho tắt thì plan được thông qua mà không có dấu vết duyệt (D-177d).
- [x] Cũng lúc đó, trên thẻ epic bỏ tick `the plan`. Mong đợi: thông báo có "#N waits for an approval right now: decide it in Needs you"; session đó vẫn chờ.
- [x] Mở một session đã tạo PR. Mong đợi: Approvals chỉ còn là chữ, không có ô tick.

**6. Dấu vết**

- [x] Timeline của session vừa bị đổi. Mong đợi: dòng "Approvals changed: plan + PR → PR", hoặc "Approvals changed for the epic: …" khi đổi từ thẻ epic.
- [x] Trang Audit, chọn Type = `approvals_changed`. Mong đợi: mỗi lần đổi một dòng, actor `user`, có giá trị trước và sau. (Bản checklist đầu ghi "lọc" khi trang Audit chưa có ô lọc theo loại: lỗi của checklist, người dùng báo. Lần thử thật dùng `/api/audit?type=approvals_changed`: 5 dòng, đều actor `user`. Ô lọc Type có từ B-107.)

**7. Epic tạo trước khi nâng cấp (ví dụ #40)**

- [ ] Thẻ epic cũ có mục "◇ Approvals" và phản ánh đúng các session đang có.
- [ ] Bỏ tick một mức, theo dõi session kế tiếp trong chuỗi stack. Mong đợi: nó không dừng ở mức vừa tắt. Vì sao: đây là tình huống thật gây ra B-106 và chưa thử được trên dữ liệu cũ.

**Lưu ý**

- Nếu coordinator chia các session chạy song song, thứ tự ở mục 3 và 4 khác đi: phải đổi cài đặt trước khi session tới bước tương ứng.
- Sau "Revise…", thẻ đề xuất mới bắt đầu lại từ cài đặt của epic; các ô đã chỉnh trên thẻ cũ không được mang sang.

**Kết quả lần thử thật (2026-12-06 và 12-07, epic #57: #58 api, #59 ui, #60 filter)**

- Đạt: form epic; "Revise…" trên thẻ split; chọn theo từng session khi duyệt split; xem plan, hỏi agent rồi "Revise plan…"; "Request changes" ở bước duyệt PR (vòng 2/5); tắt duyệt PR cho cả epic lúc #58 đang chạy (#59 đi thẳng tới PR); bật riêng duyệt PR cho #60 (#60 dừng hỏi PR); ô `plan` bị khóa khi #60 đang chờ plan; thẻ epic báo "#60 waits for an approval right now"; session đã có PR chỉ còn chữ; hỏi session #60 đã Stop rồi Resume; hai dòng "Approvals changed" trên timeline; 5 dòng `approvals_changed` trong audit.
- Không thử được: mục 7 (epic cũ #40 không còn trên bảng).
- Phát hiện (sửa ở B-107): (1) tải lại trang của session đã resume thì timeline bị cụt; (2) mục "◇ Approvals" của epic biến mất khi coordinator kết thúc; (3) token của câu hỏi lúc session đang dừng rơi khỏi tổng sau khi session xong (#60: 264.8k → 164.8k); (4) coordinator dùng hết 5/5 lượt trước khi session thứ hai bắt đầu; (5) hỏi một session đã dừng tốn khoảng 100k token đầu vào mà không báo trước; (6) trang Audit không có ô lọc theo loại; (7) câu "No session needed a change" khó hiểu; (8) plan hiện nguyên ký hiệu Markdown.



### B-107 — Sửa sau lần test thật B-102 / B-106 (2026-12-07)

Tám điểm phát hiện khi người dùng chạy epic #57 với provider thật (danh sách ở cuối checklist B-106). Quyết định ở D-178.

- **(4) Coordinator chỉ chạy lượt khi một session con kết thúc** (tạo PR, FAILED, STOPPED), hoặc khi người dùng bấm "Revise…". Trước đây mỗi lần session con đổi trạng thái (planning, implementing, chờ duyệt…) là một lượt sau 30 giây, nên 5 lượt hết trước khi có kết quả nào để coordinator phản ứng. `orchestrator.ts` `record`: `childChanged` chỉ gọi khi `task_state.to` là state cuối. Debounce, trần lượt, "settled", slot giữ nguyên.
  - Không làm "gọi một lượt nhỏ để giữ prompt cache" (ý của người dùng): mỗi lượt coordinator là một phiên agent mới với prompt tóm tắt, không nối phiên trước, nên không có ngữ cảnh lớn nào để giữ ấm; lý do đầy đủ và điều kiện để làm lại ở D-178b.
- **(1) Tải lại trang session đã resume:** `useTaskStream` đóng luồng ngay khi gặp `task_finished` đầu tiên trong phần phát lại, nên mọi thứ sau lần Stop (câu hỏi, Resume, lượt chạy mới, diff) không hiện cho tới khi có sự kiện mới. Giờ chỉ coi là hết khi **server đóng luồng ngay sau `task_finished`** (`lib/streamReconnect.ts` `streamEnd`). Lỗi có từ B-021, lộ ra khi B-102 cho hỏi session đã dừng.
- **(3) Tổng token:** `buildSummary` cộng `usage` của từng `task_finished` rồi xóa phần "từ lần kết thúc gần nhất"; lượt hỏi lúc session đang dừng không thuộc lượt chạy nào nên bị xóa theo. Giờ các lượt chạy trong lúc task đã kết thúc được giữ riêng và luôn cộng vào tổng. Ngân sách token (đọc thẳng từ audit) vốn đúng, chỉ con số hiển thị sai.
- **(2) Approvals của epic sau khi coordinator kết thúc:** trang session của coordinator vẫn có mục "◇ Approvals" khi còn session chưa tạo PR (dựng từ `TaskView.children`, nay kèm `approvePlan` / `approvePR`); câu chữ bỏ phần "and for new ones" vì coordinator đã kết thúc thì không tạo session mới. Trên Live board thì chưa: bảng chỉ liệt kê coordinator đang chạy (D-155), vào trang coordinator để đổi.
- **(5) Ghi chú chi phí khi hỏi agent:** dưới ô hỏi (plan, PR, session đã dừng) có dòng "Each question makes the agent read the whole session again: about 100k input tokens (the size of its last turn)…"; trang session dùng số token đầu vào của lượt gần nhất, trên bảng (không có số đó) ghi "often tens of thousands". Không có với câu hỏi cho coordinator.
- **(6) Lọc Audit theo loại:** ô "Type" trên trang Audit, liệt kê các loại có trong phạm vi các ô lọc khác kèm số lượng (`GET /api/audit/types`); Export JSONL theo cùng bộ lọc. Sửa bước tương ứng của checklist B-106.
- **(7) Câu chữ:** "No session needed a change." → "No session was changed."
- **(8) Plan hiển thị Markdown:** tiêu đề, danh sách (số và gạch đầu dòng lồng nhau, ô việc `[ ]` / `[x]`), bảng, khối code, trích dẫn; ở cả bốn chỗ hiện plan (Needs you trên bảng, Needs you trên đầu trang, trang session, tab Plan của Inspector). Tự viết (`lib/markdown.ts`, `Markdown.tsx`), không thêm thư viện; chỗ nào không nhận ra thì giữ nguyên chữ, không bỏ nội dung. Chưa hỗ trợ: chữ nghiêng, link, danh sách lồng trong bảng.
- **Kiểm chứng:** `pnpm test` (web 406, core 875, server 275), build. Chạy fake mode: coordinator vẫn ở lượt 1 khi ba session con đổi trạng thái, lên lượt 2 khi một session bị Stop, lượt 3 khi nó tạo PR; Stop → hỏi → Resume → tải lại trang: timeline đủ cả phần sau Resume; tổng token sau khi xong = tổng trong audit (1240, gồm 110 của câu hỏi); dừng coordinator rồi tắt duyệt PR từ trang của nó ("Changed 2 sessions."); ô Type ở Audit; plan Markdown (đặt một plan mẫu vào DB vì plan của fake agent chỉ có hai dòng). Ảnh `docs/evidence/` AB1 (plan), AB2 (Approvals sau khi coordinator kết thúc), AB3 (Audit).
- **Thử với provider thật (2026-12-07, epic #61: #62, #63), đang làm:** (4) đạt: coordinator giữ `turn 1/5` suốt lúc #62 plan, chờ duyệt và code; lên `turn 2/5` sau khi #62 tạo PR. (8) plan thật của #63 hiện đúng danh sách số lồng gạch đầu dòng và code; lộ một lỗi: code nằm trong chữ đậm (`**Dữ liệu (\`app.js\`)**`, cách agent viết tiêu đề bước) hiện nguyên dấu backtick. Đã sửa (`answerParts` tách code bên trong chữ đậm; ô trả lời của agent dùng chung cách hiển thị). (5) báo chi phí hiện trên bảng (câu chung) và trên trang session đã dừng ("about 24k input tokens"). (2) và (7) đạt: sau khi Stop coordinator #61, trang của nó vẫn có "◇ Approvals", không còn "and for new ones"; "Changed 1 session." và "No session was changed. #63 waits for an approval right now…" đúng. Lộ lỗi thứ hai (cùng chỗ với (1), luồng sự kiện của task): hỏi session #63 đã dừng thì có câu trả lời, nhưng Tokens trên đầu trang, câu báo chi phí và timeline đứng yên cho tới khi tải lại trang. Nguyên nhân: luồng của task đã đóng sau `task_finished`, trang chỉ nối lại khi `/api/events` báo có việc của task đó mà câu hỏi không nằm trong danh sách được báo; phần tóm tắt token chỉ tải lại khi state hoặc vòng đổi. Đã sửa: `agent_question` được báo trên `/api/events` (trang nối lại và nhận trọn lượt trả lời); server gửi `event: end` khi đóng một luồng đã hết (sau `task_finished`, hoặc sau câu trả lời của câu hỏi lúc task đã kết thúc) và trang dựa vào đó thay vì đoán từ sự kiện cuối; tóm tắt token tải lại khi có câu trả lời; câu trả lời của agent hiển thị Markdown như plan (trước đó danh sách hiện nguyên dấu gạch). Kiểm chứng: `pnpm test` (web 406, core 875, server 277), fake mode trên trình duyệt: hỏi session đã dừng → Tokens 160 → 270 → 380 và dòng "ask" trên timeline hiện ngay, không tải lại; Resume → Stream "live" rồi "complete" khi xong. (1) đạt: sau Resume + tải lại, timeline của #63 có đủ câu hỏi, "Resumed from implement by user", vòng 2, diff 5 file, gate và lần kết thúc thứ hai; tab Diff có nội dung; Stream "live" lúc chạy, "complete" khi xong. (3) đạt: Tokens 24.3k → 61.8k → 381.7k, không tụt; tổng hiển thị bằng số của ngân sách trong audit (381 691). #63 dừng vì hết ngân sách token (300k): riêng lượt implement vòng 2 (62 bước) đã đọc 319.8k. Ba điểm lộ thêm, đã sửa: (i) lượt "ask" trên timeline không hiện số token vì số này chỉ hiện khi lượt có dùng công cụ (câu hỏi thật tốn 37.5k, tính ra từ tổng); giờ hiện với mọi lượt có báo token. (ii) Câu báo chi phí lấy tổng token đầu vào của cả lượt gần nhất, tức cả phiên nhân với số lần gọi model; sau lượt implement dài nó sẽ báo ~320k cho một câu hỏi thật ra chỉ tốn cỡ kích thước phiên. Provider Claude giờ báo thêm `contextTokens` (token đầu vào của lần gọi model cuối trong lượt = kích thước phiên lúc đó); câu báo dùng số này ("about N input tokens (the size of the session after its last turn)"), còn khi không có (provider khác, session cũ) thì nói rõ là cận trên ("up to N input tokens (what its last turn read in all)"). Lượt bị Stop giữa chừng không báo token nên ước lượng ngay sau đó vẫn có thể thấp (lần này 24k so với 37.5k thật). (iii) Dòng xem trước của một lượt trên timeline hiện nguyên `**` và backtick; giờ hiện chữ đậm và code. Tin nhắn của agent trong "Show steps" (ví dụ cả bản plan) cũng hiện Markdown thô; giờ dùng chung cách hiển thị với các ô plan. Kiểm chứng: `pnpm test` (web 406, core 875, server 278); fake mode: thẻ "ask" có "80 in · 30 out", câu báo "up to 120 input tokens…". Chưa kiểm với provider thật: ba điểm (i)–(iii) và trang tự cập nhật sau khi hỏi. Còn chờ kết quả thật: ô Type của Audit (6). Ghi nhận, chưa làm: số token đầu ra của provider Claude có vẻ thấp hơn thực tế nhiều (88 cho một lượt sửa 5 file, 37 cho cả một plan); ngân sách token cộng token đọc cache ngang token thường nên một lượt nhiều bước tiêu rất nhanh (xem lại cách tính hoặc mức mặc định); epic đã kết thúc ghi "0 / 1 PR created" vì chỉ đếm session còn trên bảng; model lấy từ mặc định trong Settings (máy người dùng: implementer `claude-sonnet-5-5`, reviewer `claude-opus-5-5`) được áp ở lớp provider của server nên không ghi vào `agent_prompt`, timeline không hiện nhãn model cho các lượt đó. Số đo thật để cân ngân sách: #62 (tạo mới 5 file, 809 dòng, 1 vòng, đủ flow) hết 171.3k (implementer 130.3k, reviewer 41.0k); #63 (sửa 5 file, 234 dòng) hết 381.7k trước review.

### B-108 — Model của từng bước trong flow tùy biến (2026-12-07)

Người dùng hỏi "flow tùy biến được, thêm flow mới được, vậy mỗi bước gọi model nào". Rà code ra năm điểm lệch và một điểm thiếu (coordinator không có model riêng). Quyết định ở D-179.

- **(1) "Ask the agent" hỏi đúng agent đã làm.** Trước: câu hỏi luôn tới implementer mặc định, trong một cuộc hội thoại mới, bằng model của session; nếu bước plan / viết code do một agent có tên chạy (flow `bugfix` có sẵn: `tester`, `builder`) thì người trả lời chưa hề thấy việc đã làm. Giờ câu hỏi tới agent của lượt plan / viết code gần nhất, nối cuộc hội thoại của nó, bằng model của nó (`askAgent`); `agent_answer` ghi `agent`, khung hỏi đáp hiện `@tên`. Agent không còn trong roster (file `agents.yaml` đã đổi) → implementer của session trả lời. Coordinator luôn tự trả lời.
- **(2) Lưu cuộc hội thoại của agent có tên** (`tasks.agent_sessions`, migration 13: `{last, sessions}`) để hỏi được sau khi session kết thúc (FAILED / STOPPED). **Đính chính điều đã báo trước khi làm:** lúc rà tôi nói "agent có tên mất trí nhớ sau Resume còn implementer mặc định thì không". Sai một nửa: theo thiết kế, Resume mở cuộc hội thoại mới cho **mọi** agent, kể cả implementer mặc định (prompt dựng lại từ plan, diff, kết quả gate / review). Chỗ lệch thật chỉ là câu hỏi cho session đã kết thúc; hành vi Resume không đổi.
- **(3) `agent: implementer` / `agent: reviewer` trong flow nghĩa là agent của chính session.** Trước: ghi tên đó vào một bước thì model và provider trong Settings thắng lựa chọn lúc tạo session (ngược với bước không ghi agent). Giờ hai tên này lấy provider / model / effort theo session > skill > Settings (`withSessionAgents`). Nếu `agents.yaml` định nghĩa lại `reviewer` thì dùng đúng định nghĩa trong file.
- **(4) Kiểm model của agent trước khi chạy.** `POST /api/tasks` trả 422 khi model của một agent mà flow gọi tên đã được "Check access" báo không dùng được (`{agent, provider, model, suggestions}`, nêu file định nghĩa); trước đây chỉ kiểm hai model của session, model của agent hỏng giữa chừng.
- **(5) Timeline ghi model lấy từ Settings.** Model mặc định trong Settings trước đây được gắn bên trong provider của server nên `agent_prompt.model` trống: timeline và audit không cho biết lượt đó chạy model nào. Giờ core tính model của lượt (`turnModel`) rồi truyền và ghi lại; model chạy thực tế không đổi. Mỗi lượt có thêm nhãn `@agent`; mọi `agent_event` cũng mang `agent`.
- **Model riêng cho coordinator.** Settings → Models: nút "Use as coordinator" trên model Claude (`defaultCoordinator`, chỉ provider Claude), nhãn "coordinator" có nút × để bỏ, dòng ghi chú coordinator đang chạy model nào. Thứ tự: model của chính epic > `defaultCoordinator` > mặc định implementer > mặc định provider. Áp dụng cho lượt coordinator và câu hỏi về đề xuất. Model coordinator bị báo không dùng được thì chặn tạo epic (422), không chặn session thường. Effort của coordinator đặt được qua API (`PUT /api/settings`), chưa có ô trên giao diện.
- **Sửa thêm khi chạy flow mẫu:** hai reviewer chạy song song thì sự kiện của chúng đến xen kẽ, timeline gộp nhầm (một lượt 0 bước còn "đang chạy", thừa một lượt không tên). Sự kiện giờ gắn vào lượt của đúng agent. Lỗi có từ B-067, lộ ra vì flow mẫu có hai reviewer.
- **Flow mẫu `test-first`** (`docs/examples/test-first-flow/`: `flows/test-first.yaml`, `agents.yaml`, README): đủ tám loại bước, bốn agent có tên (`planner` đọc, `tester` chỉ ghi test, `builder` không ghi model, `security` reviewer thứ hai), một bước implement không ghi agent, review hai agent `all-pass`.
- **Kiểm chứng:** `pnpm test` (web 412, core 891, server 282). Test mới chạy chính flow mẫu từ đầu tới PR và so model từng lượt (`test/flows/testFirstFlow.test.ts`, 16 test), server (`modelCheck.test.ts`: 422 theo agent, model coordinator), web (vai trò mặc định, nhãn agent, hai reviewer song song). Chạy fake mode với flow mẫu trong một repo thử, Settings: implementer `claude-sonnet-5-5`, reviewer và coordinator `claude-opus-5-5`: các lượt lần lượt `@planner` opus, `@tester` haiku, `@builder` sonnet, bước docs sonnet, `@reviewer` opus, `@security` opus; hỏi ở bước duyệt plan → `@planner` opus, ở bước duyệt PR → implementer sonnet, hỏi session Stop ở bước plan → `@planner`; lượt coordinator ghi opus; nút "Use as coordinator" / × đổi đúng giá trị lưu. Ảnh `docs/evidence/` AC1 (timeline flow mẫu), AC2 (Settings), AC3 (hỏi session đã dừng).
- **Chưa kiểm:** chưa chạy với provider thật. Fake mode chạy mọi lượt trên một provider giả (model vẫn được truyền và ghi), nên chưa chứng minh được agent Claude thật nối đúng cuộc hội thoại của `planner` khi được hỏi, và model thật có được SDK nhận hay không.

### B-109 — Ngân sách token tính theo trọng số (2026-12-07)

Từ lần test thật B-107: session #63 (5 file, 234 dòng) dừng vì "381691 of 300000 tokens" trước cả bước review, trong khi lượt implement 62 bước ghi "319.8k in · 88 out". Người dùng chạy bằng gói thuê bao (subscription), không trả theo token. Quyết định ở D-180.

- **Nguyên nhân 1: ngân sách cộng thẳng mọi token đầu vào.** Mỗi lần agent gọi model (mỗi bước dùng tool là một lần) nó đọc lại cả cuộc hội thoại từ prompt cache; 62 bước trên một hội thoại vài nghìn token thành 320k "token đầu vào", gần hết là đọc cache. Con số đó đo số bước, không đo lượng việc. Giờ ngân sách tính bằng **token quy đổi** (`budgetTokens`, `BUDGET_WEIGHTS`): đầu vào thường ×1, đọc từ cache ×0.1, ghi vào cache ×1.25, đầu ra ×5.
- **Sự kiện `usage` có thêm `cacheReadTokens` và `cacheWriteTokens`** (hai phần của `inputTokens`, vốn vẫn là tổng mọi đầu vào). Claude: từ `cache_read_input_tokens` / `cache_creation_input_tokens`; Codex: `cached_input_tokens` (chỉ phần đọc). Sự kiện không có hai trường này (Copilot, log cũ) tính toàn bộ đầu vào là thường, nên session cũ không đổi phần đầu vào.
- **Nguyên nhân 2: token đầu ra của Claude bị đếm thiếu.** SDK gửi `usage` kèm từng tin nhắn đang stream, nhưng `output_tokens` ở đó là số lúc tin nhắn bắt đầu (vài token), không phải số cuối; cộng chúng lại ra "88 out" cho một lượt viết 5 file. Số đúng nằm ở `usage` của tin nhắn `result`. Giờ cuối lượt provider gửi thêm một sự kiện `usage` bù phần đầu ra còn thiếu (`settleUsage`); không bao giờ trừ bớt.
- **Lượt bị Stop / hết giờ không còn mất token.** Trước: provider Claude chỉ báo `usage` một lần ở cuối lượt, nên lượt bị cắt giữa chừng không ghi gì (không vào tổng, không vào ngân sách). Giờ nó báo một sự kiện `usage` cho mỗi lần gọi model, ngay khi tin nhắn đầu của lần gọi đó tới. Lượt bị cắt giữ đủ token đầu vào của các lần gọi đã xong; token đầu ra của lượt đó vẫn thiếu (không có `result` để bù).
- **Giao diện:** thanh Budget dùng con số quy đổi do server tính (`summary.tokens.budget`), ghi "X / Y budget tokens", rê chuột có giải thích trọng số; dòng Tokens thêm "N read from cache"; thẻ lượt agent ghi "319.8k in (301.2k cached) · 4200 out"; một lượt chỉ có một dòng usage dù provider báo nhiều lần. Câu chữ ở Settings, Skills, New session, Resume, lý do dừng ("… of … budget tokens") đổi theo. Số "Tokens" (tổng thô) và token của epic trên Live board giữ nguyên là tổng thô.
- **Trần đang đặt giữ nguyên con số nhưng đổi nghĩa:** 300k giờ là 300k token quy đổi, rộng hơn nhiều với lượt đọc cache nhiều và chặt hơn với lượt viết nhiều. Không tự đổi cài đặt của ai; mặc định vẫn là không giới hạn.
- **Kiểm chứng:** `pnpm test` (web 417, core 900, server 284). Test mới: trọng số và cắt phần cache vượt quá đầu vào; lượt đọc cache nhiều không chạm trần mà tổng thô sẽ chạm; provider Claude (mỗi lần gọi một `usage`, bù đầu ra từ `result`, không trừ bớt, lượt bị Stop giữ `usage`); lượt bị Stop tính vào ngân sách và chặn trần mới quá thấp; summary (cache theo lượt, `budget`); timeline (gộp một dòng usage). Fake mode: session có trần 5000 hiện "Budget 1936 / 5000 budget tokens", "304 read from cache", lượt implement "300 in (240 cached) · 150 out"; session có trần 900 dừng "1162 of 900 budget tokens" trước bước review; resume với trần 1162 bị từ chối. Ảnh `docs/evidence/` AD1, AD2.
- **Chưa kiểm:** chưa chạy với provider thật. Hai điều dựa trên tài liệu kiểu của Agent SDK (0.3.333) chứ chưa đo: `result.usage` là của riêng lần `query()` này (không cộng dồn qua phiên được resume), và `output_tokens` ở đó là số cuối. Dấu hiệu cần xem khi chạy thật: lượt implement viết vài file phải ghi "out" cỡ nghìn token, không còn cỡ chục; nếu "out" của các lượt sau cứ tăng dồn bất thường thì giả định đầu sai.
- **Chưa làm:** kiểm ngân sách giữa lượt (vẫn chỉ kiểm ở ranh giới lượt, D-143, nên một lượt dài vẫn chạy hết rồi mới dừng); trọng số theo từng model (Opus đắt hơn Sonnet, Haiku rẻ hơn) và theo từng provider; phân biệt ghi cache 5 phút với 1 giờ.

### B-110 — Flow của epic là flow của các session con (2026-12-07)

Từ lần test thật: người dùng tạo epic #67 ("tạo một trang ghi notes") và chọn flow `test-first` trong form, nhưng hai session con #68 và #69 chạy flow `standard`. Quyết định ở D-181.

- **Nguyên nhân:** form New session vẫn hiện phần chọn Flow khi tick "epic", nhưng lúc gửi thì bỏ lựa chọn đó (`kind: coordinator` thay cho `flow`), vì server từ chối flow cho coordinator (D-154). Session con được tạo với flow để trống (Auto). Auto hỏi Decider (Jev); Jev đang không trả lời ("7 / 7 fallback" trên bảng Harness) nên mỗi session rơi về flow mặc định của skill, rồi `standard`. Chỗ duy nhất nói điều đó là một dòng chữ nhỏ dưới ô tick epic ("It ignores the skill and flow above"), trong khi phần Flow vẫn hiện và chọn được như bình thường. (Sửa 2026-12-07, B-111: bản ghi đầu viết "không có chỗ nào báo", sai; dòng chữ nhỏ đó có từ B-064b và B-110 đã quên cập nhật nó, B-111 sửa lại.)
- **Server:** `POST /api/tasks` với `kind: coordinator` giờ nhận `flow` hoặc `flowOverride` và kiểm như flow của một session (tên không tồn tại, gate hay agent không được định nghĩa → 400; model của agent mà flow gọi đã kiểm là không dùng được → 422). Model của agent được kiểm theo cài đặt mà session con sẽ có (Settings), không theo model riêng của coordinator. `skill` và `dependsOn` vẫn bị từ chối (400).
- **Core:** khi duyệt một `split`, phần nào không tự nêu flow thì nhận flow của epic (tên, hoặc bản flow đã sửa trong `flow_def`); phần nào coordinator nêu flow riêng thì giữ flow đó. Epic không chọn flow thì như cũ (session con để Auto). Coordinator vẫn không chạy flow nào; prompt của nó có thêm mục "Flow of the sessions" để nó không tự gán flow khác khi không cần.
- **Giao diện:** form ghi "Flow of the sessions of this epic" kèm giải thích, và nói rõ những ô không dùng cho epic (Skill, Max iterations, reviewer); trang epic có "Flow of its sessions"; mỗi phần trong đề xuất split ghi flow mà session của nó sẽ chạy ("flow test-first"), để thấy trước khi duyệt. API: task của coordinator trả `flow` là flow của các session con (null = chọn theo từng session), board trả `sessionFlow`.
- **Kiểm chứng:** `pnpm test` (web 418, core 907, server 287). Test mới: session con nhận flow của epic (tên và bản đã sửa), phần có flow riêng giữ flow riêng, epic không có flow thì như cũ, session con chạy đúng flow đó mà không hỏi Decider chọn flow; prompt của coordinator; server (201 và lưu flow, flow sai → 400, skill → 400, kiểm model của agent trong flow); form gửi flow cho epic; dòng tóm tắt split. Fake mode với flow mẫu `test-first`: form gửi `{kind: coordinator, flow: test-first}`, trang epic ghi "Flow of its sessions test-first", ba phần của split ghi "flow test-first", ba session con trên Live board đều "flow test-first" và chạy bước `plan` của `@planner`. Ảnh: `docs/evidence/AE1-epic-form-session-flow.png`, `AE2-epic-split-shows-flow.png`, `AE3-board-sessions-run-epic-flow.png`.
- **Chưa kiểm:** chưa chạy với provider thật. Trong fake mode, session chạy `test-first` mà không bật duyệt plan thì dừng ở bước `test` (agent giả ghi `src/hello.txt`, ngoài phạm vi ghi của `@tester`); đó là giới hạn của kịch bản giả, không phải của thay đổi này.
- **Chưa làm:** epic đã tạo trước bản này không có flow, và không đổi được flow của một session đã tạo. Skill, Max iterations, reviewer và ngân sách chọn trong form epic vẫn không truyền xuống session con (form giờ nói rõ điều đó). Chưa có chỗ đổi flow của epic sau khi tạo. Decider vẫn được hỏi để chọn skill cho session con (skill để Auto).

### B-111 — Cấu hình `.aidev/` chưa commit: báo lúc tạo, không để session hỏng (2026-12-07)

Từ lần test thật ngay sau B-110: session #71 (flow `test-first`) và epic #72 (session con #73) đều hỏng ở bước đầu với "unknown flow "test-first" (known: bugfix, docs, quick, standard)", kèm cảnh báo "`.aidev/` has uncommitted changes". #74 và #75 chờ #73 nên cả epic đứng. Quyết định ở D-182.

- **Nguyên nhân:** người dùng chép `flows/test-first.yaml` và `agents.yaml` vào `.aidev/` của repo nhưng chưa commit. Session chạy trong worktree tạo từ commit cuối (D-46), nên không có hai file đó. Nhưng lúc tạo session, server kiểm flow và agent theo **thư mục làm việc** (D-102/D-128), form cũng liệt kê flow theo thư mục làm việc, nên cho tạo; session hỏng `config_error` trước khi agent nào chạy. Một test cũ (B-066) còn ghi lại đúng hành vi này như điều đã biết. Skill riêng của project chưa commit cũng bị y như vậy ("unknown skill").
- **Server:** `POST /api/tasks` (session và epic) kiểm thêm theo commit cuối. Flow có trong thư mục làm việc nhưng không có trong commit → 400 `code: not_committed`, nói rõ "commit the .aidev folder (git add .aidev, then git commit)". Agent mà flow gọi chỉ có trong `agents.yaml` chưa commit → 400 cùng mã. Skill của project chưa commit (và không có skill global cùng tên) → 400 cùng mã. Bản đã commit bị lỗi còn bản trong thư mục làm việc đúng → cũng báo "commit". Từ đây flow và roster dùng để kiểm (gate, agent, model) là bản đã commit, vì đó là bản sẽ chạy. `flowOverride` (flow sửa ngay trong form) đi kèm session nên không cần commit, nhưng agent nó gọi thì cần.
- **File sửa nhưng chưa commit** (đã có trong commit): vẫn tạo được, session chạy bản đã commit, như cảnh báo sẵn có.
- **Form:** `GET /api/flows` đánh dấu flow của project là `uncommitted: new | changed`; `GET /api/agents` trả `uncommitted` cho `agents.yaml`. Thẻ flow có nhãn "not committed"; chọn flow đó thì hiện cảnh báo ngay dưới sơ đồ bước, trước khi bấm tạo. Dòng chữ dưới ô tick epic sửa lại cho đúng với B-110.
- **Coordinator biết lý do session con lỗi:** dòng mô tả session con trong prompt có thêm `why="…"` (lý do một dòng của harness, tối đa 400 ký tự) khi session FAILED. Trước đó coordinator của #72 chỉ thấy `end=config_error` và phải đoán ("thông tin tôi có không cho biết cấu hình nào bị sai").
- **Kiểm chứng:** `pnpm test` (web 419, core 908, server 288). Test mới: flow chưa commit → 400 `not_committed` cho session và epic, không tạo task nào; commit xong → 201 và chạy tới PR; flow sửa chưa commit → `changed`, vẫn 201; agents.yaml chưa commit → 400, commit xong → chạy; skill project chưa commit → 400, skill trùng tên global → 201; cờ `uncommitted` ở hai API; dòng `why=`; cảnh báo của form. Test B-066 và B-055 sửa lại theo hành vi mới (commit trước khi tạo). Fake mode, đúng tình huống của người dùng (chép flow mẫu vào `.aidev/`, chưa commit): form hiện nhãn và cảnh báo, bấm tạo session hay epic đều bị từ chối với câu hướng dẫn; `git add .aidev && git commit` xong thì tạo được và session chờ duyệt plan với flow `test-first`. Ảnh: `docs/evidence/AF1-form-flow-not-committed.png`.
- **Chưa kiểm:** chưa chạy trên Windows (đường dẫn dùng `git status --porcelain` và `git show HEAD:<path>`, đều dùng dấu `/`) và chưa chạy với provider thật.
- **Chưa làm:** (1) Session hỏng trước khi làm gì (như #73) không chạy lại được: Resume không áp dụng vì chưa có plan, và worktree của nó tạo từ commit cũ. Trong epic, các session chờ nó đứng mãi; hiện phải dừng epic và tạo lại. Cần một thao tác "chạy lại từ đầu" (tạo worktree mới từ commit hiện tại). (2) `gates.yaml` chưa commit vẫn chỉ có cảnh báo chung, flow gọi một gate chỉ có trong bản chưa commit vẫn tạo được. (3) Session đang xếp hàng chạy trên commit lúc nó bắt đầu, không phải lúc tạo; kiểm lúc tạo là gần đúng. (4) Flow do coordinator tự nêu cho một phần của split không được kiểm lúc duyệt.

### B-112 — Lỗi tạm thời của provider: tự chạy lại lượt agent (2026-12-07)

Từ lần test thật sau B-111: session #76 (flow `test-first`) FAILED ngay ở lượt plan của `@planner` với "claude: API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment". Resume bị chặn ("failed before any plan was written"), nên người dùng chỉ còn cách tạo session mới. Quyết định ở D-183.

- **Nguyên nhân:** aidev coi mọi lỗi agent báo về là hết session (`FAILED / agent_error`). Lỗi 529 là máy chủ của provider quá tải, không liên quan tới cấu hình hay yêu cầu. Bản thân CLI của provider đã tự thử lại một lúc trước khi báo lỗi, nhưng aidev không có lớp thử lại nào của riêng nó.
- **Core:** `runAgent` chạy lại lượt khi lỗi thuộc loại tạm thời (`isTransientAgentError`): 529 / overloaded, 500 / 502 / 503 / 504, `ECONNRESET`, `ETIMEDOUT`, `EAI_AGAIN`, "socket hang up", "fetch failed", "connection error". Không bao giờ chạy lại với: hết hạn mức sử dụng, quota, credit, billing, rate limit, mọi mã 4xx (đây là lỗi của yêu cầu hoặc tài khoản, chạy lại không giúp gì). Mặc định 3 lần, chờ 30 s, 90 s, 3 phút (`agentRetryDelaysMs`, `DEFAULT_AGENT_RETRY_DELAYS_MS`); hết 3 lần mà vẫn lỗi thì FAILED như cũ.
- **Trong lúc chờ:** nhả slot chạy song song (session khác dùng được); bấm Stop thì dừng ngay (STOPPED), không đợi hết thời gian chờ. Chạy lại không tính là một vòng (iteration) mới. Token của lần hỏng vẫn được cộng vào tổng.
- **Lượt ghi code** (`phase: implement`): prompt lần chạy lại có thêm một câu báo lần trước bị ngắt giữa chừng, worktree có thể đã có một phần việc, xem trước rồi làm tiếp, không làm lại từ đầu hay hoàn tác. Lượt chỉ đọc (plan, review, hỏi đáp) chạy lại với prompt y nguyên.
- **Ghi vết:** sự kiện `agent_retry` (role, provider, phase, agent, lần thứ mấy / tổng, thời gian chờ, lỗi) vào audit và nhật ký Harness ("#76 agent retry: plan, retry 2 of 3 in 90 s").
- **Giao diện:** thẻ của lượt bị lỗi có dòng vàng "Temporary provider error, not the end of the session: aidev runs this turn again after a wait of 30 s (retry 1 of 3)" (dòng sự kiện riêng bị gộp vào nhóm "N events" nên một mình nó không đủ thấy). Khi hết lần thử mà vẫn lỗi, thẻ lỗi cuối giải thích đây là lỗi tạm thời của provider và có nút "New session with same settings".
- **Kiểm chứng:** `pnpm test` (web 423, core 916, server 288). Test mới `core/test/agentRetry.test.ts` (8): phân loại lỗi; lượt plan lỗi 529 hai lần rồi chạy tới PR; hết lần thử → FAILED `agent_error` sau 4 lần chạy; lỗi không tạm thời và `[]` thì không chạy lại; câu thêm cho lượt implement, prompt review y nguyên; Stop trong lúc chờ → STOPPED. Web: gợi ý lỗi, `waitText`, dòng nhật ký, mục timeline và dấu `retry` trên thẻ. Fake mode trên trình duyệt, provider giả báo đúng câu lỗi của #76: hai lần lỗi rồi session tới "Awaiting plan approval" (`docs/evidence/AG1-turn-retry-while-waiting.png`); luôn lỗi → FAILED với gợi ý và nút tạo lại (`AG2-retries-exhausted-failed.png`).
- **Chưa kiểm:** chưa chạy với provider thật (không tạo được lỗi 529 theo ý muốn); việc nhận ra lỗi dựa trên câu chữ của thông báo lỗi, provider đổi câu chữ thì có thể không nhận ra (khi đó hành vi như trước B-112: FAILED). Chưa chạy trên Windows.
- **Chưa làm:** (1) Vẫn chưa có "chạy lại từ đầu" cho session hỏng trước khi có plan (mục "Chưa làm" (1) của B-111); #76 phải tạo lại bằng session mới. (2) Số lần và thời gian chờ chưa chỉnh được trong Settings. (3) Regex nhận lỗi tạm thời ở web (`isTemporaryProviderError`) là bản chép của core, sửa một bên phải sửa bên kia. (4) Lỗi tạm thời của Decider (Jev) không thuộc phạm vi này, nó vẫn rơi về mặc định như cũ.

### B-113 — Thẻ lượt agent ghi tên bước của flow (2026-12-07)

Từ lần test thật sau B-112: session #77 (flow `test-first`), lượt `@tester` viết test ở bước `test` hiện là "Claude implementing". Người dùng hỏi vì sao bước viết test lại ghi là implement. Quyết định ở D-184.

- **Nguyên nhân:** harness chỉ có bốn loại lượt (`plan`, `implement`, `review`, `coordinate`, cộng `ask`). Mọi bước ghi file của flow (`test`, `build`, `docs`, `repro`, `fix`) đều chạy bằng loại `implement`, và thẻ lượt chỉ hiện tên loại lượt. Sự kiện của lượt không ghi bước nào của flow đã chạy nó, nên giao diện không có gì khác để hiện. Không ảnh hưởng tới việc chạy: agent, phạm vi ghi và gate của bước `test` vẫn đúng (bảng bước trên Live board vốn hiện đúng).
- **Core:** sự kiện `agent_prompt`, `agent_event`, `agent_retry` có thêm `step` = id của bước flow chạy lượt đó (bước plan, bước ghi, bước review). Lượt hỏi đáp (`ask`) và lượt của coordinator không thuộc bước nào nên không có `step`.
- **Giao diện:** thẻ lượt hiện "step test" khi id của bước khác tên loại lượt; rê chuột thấy "Flow step "test": a writing turn". Bước tên trùng loại lượt (`plan`, `implement`, `review` của flow `standard`) giữ chữ cũ "planning / implementing / reviewing". Dòng nhật ký chạy lại (B-112) cũng ghi tên bước.
- **Kiểm chứng:** `pnpm test` (web 425, core 916, server 288). Test: flow `bugfix` ghi `step` = `repro`, `fix`, `review` trên các lượt; lượt `ask` không có `step`; `agent_retry` có `step`; `turnLabel`; mục timeline giữ `step`. 12 snapshot chuỗi sự kiện (`eventSequence.test.ts`) cập nhật: đã so lại, chỉ đổi mã băm payload của `agent_prompt` / `agent_event` (thêm `step`), thứ tự và loại sự kiện không đổi. Fake mode trên trình duyệt: flow `bugfix` hiện "step repro", "step fix", "reviewing"; flow `standard` vẫn "planning", "implementing", "reviewing" (`docs/evidence/AH1-turn-card-names-flow-step.png`).
- **Chưa kiểm:** chưa chạy với provider thật và flow `test-first` của người dùng (fake mode không chạy qua được bước `test` của flow đó); chưa chạy trên Windows.
- **Giới hạn:** session chạy trước bản này (như #77) không có `step` trong sự kiện đã ghi, nên vẫn hiện "implementing". Ô tiến độ ở đầu trang session ("Implement round N") và tên trạng thái `IMPLEMENTING` không đổi.

### B-114 — Coordinator biết flow của session, không nhầm dãy tiến độ với bước của flow (2026-12-07)

Từ lần test thật: coordinator của một epic flow `test-first` gửi Brief "#79 và #80 chỉ hiển thị các bước plan, approval, implement, gates, review, pr … có thể hai session đang chạy flow khác". Hai session đó thực ra chạy đúng `test-first` (lượt `@tester` bị chặn ghi `src/render.js` vì bước `test` chỉ cho ghi file test). Quyết định ở D-186.

- **Nguyên nhân:** dòng mô tả mỗi session trong prompt của coordinator có `steps=plan:done,approval:skipped,implement:running,…`: đây là dãy 6 chặng cố định dùng cho thanh tiến độ, giống nhau với mọi flow, nhưng mang tên `steps` và không kèm tên flow của session. Coordinator đọc `.aidev/flows/test-first.yaml`, so với dãy đó và kết luận sai.
- **Sửa:** dòng session có thêm `flow=<tên>` (flow đã lưu, tên trong flow đã sửa, `standard` khi session đã chạy mà không lưu flow; session chưa chạy và để Auto thì không ghi). `steps=` đổi tên thành `progress=`. Phần "Sessions of this epic" của prompt có thêm một đoạn cách đọc: `progress` là 6 chặng cố định, không phải danh sách bước của flow, không được báo sai flow dựa vào nó.
- **Kiểm chứng:** test core (dòng session với các trường hợp flow; đoạn giải thích trong prompt, không có khi chưa có session) và test server (prompt lượt 2 của coordinator có `flow=… progress=plan:…`, không còn `steps=`).
- **Chưa kiểm:** chưa chạy với provider thật, nên chưa biết coordinator thật còn báo nhầm hay không.
- **Chưa làm:** coordinator vẫn chưa được cho biết session đang ở bước nào của flow (chỉ có 6 chặng); phần tiến độ theo bước flow hiện chỉ tính ở web (`swimlane.ts`).

### B-115 — "Run again from the start" cho session hỏng hoặc bị dừng (2026-12-07)

Mục "Chưa làm" (1) của B-111 và B-112: session hỏng trước khi có plan không Resume được; trong epic, các session chờ nó đứng mãi. Người dùng yêu cầu làm. Quyết định ở D-185.

- **Cách làm:** không chạy lại tại chỗ. Bấm nút thì tạo **một session mới** với cùng cấu hình (mô tả, skill đã chọn, flow / flow đã sửa, approvals, số vòng tối đa, ngân sách token, agent, điểm fork), chạy trên commit hiện tại của repo. Session cũ, nhánh, worktree và lịch sử của nó giữ nguyên. Session mới thay chỗ session cũ: cùng epic (`parentTaskId`), cùng các phụ thuộc; mọi session đang chờ session cũ (chưa PR_CREATED) được chuyển sang chờ session mới, giữ kiểu `after` / `stack`. Vì là session mới nên có **số mới** (ví dụ #76 → #81).
- **Điều kiện:** chỉ session FAILED hoặc STOPPED; không áp dụng cho epic (coordinator), session đang chạy / đang xếp hàng, session đã có PR; mỗi session chỉ chạy lại một lần (muốn chạy lại nữa thì bấm trên session mới). Trước khi tạo, server kiểm lại như lúc tạo session: skill, flow và agent theo commit cuối (B-111), model khả dụng.
- **Core:** `Orchestrator.rerun` / `rerunCheck`, `RerunError`; cột `tasks.rerun_of` (migration 14); sự kiện `task_rerun` (trên session cũ) và `task_rerun_of` (trên session mới, kèm danh sách session được chuyển sang chờ nó). Tất cả trong một transaction.
- **Server:** `POST /api/tasks/:id/rerun` → 201 `{task, warnings}`; lỗi 404 `not_found`, 409 `coordinator | not_ended | finished | already_rerun | no_project`, 400 như lúc tạo (ví dụ `not_committed`), 422 model. TaskView có `rerunOfSeq`, `replacedBy`, `rerunBlocker`; session con trong epic và session đã kết thúc trên board có `replacedBy`.
- **Giao diện:** trong khung lỗi của session có nút "Run again from the start" kèm câu nói rõ điều sẽ xảy ra; bấm xong chuyển sang session mới. Session cũ hiện "This session was run again from the start as session #N" (không còn nút). Session mới hiện "This session runs session #M again from the start". Trên board: session cũ ghi "failed · run again as #N", không còn được đếm trong "x / y PRs created"; session mới mang tên phần split của session cũ. Timeline của hai session có dòng tương ứng.
- **Coordinator:** dòng của session cũ có `replaced_by=#N`, prompt giải thích session cũ là lịch sử, đánh giá theo session #N.
- **Kiểm chứng:** `pnpm test` (web 429, core 921, server 289). Test core `rerun.test.ts`: session hỏng → session mới chạy tới PR, session cũ không đổi; các trường hợp bị từ chối; trong epic: giữ parent và phụ thuộc, session chờ được chuyển (`after` và `stack`) rồi chạy sau khi session mới có PR. Test server: route với một session con bị dừng của epic (201, 409 `not_ended` / `already_rerun` / `coordinator`, 404, view và board). Fake mode trên trình duyệt với epic 3 session: dừng #2 (session #3 đang chờ nó), bấm nút → #5 được tạo, #3 chuyển sang chờ #5, board ghi "0 / 3 PRs created" và "stopped · run again as #5" (`docs/evidence/AI1-run-again-button.png`, `AI2-new-session-runs-again.png`, `AI3-board-epic-after-run-again.png`).
- **Chưa kiểm:** chưa chạy với provider thật, chưa chạy trên Windows. Trường hợp chạy lại bị từ chối vì flow chưa commit dùng chung hàm kiểm của lúc tạo session (đã có test ở B-111) nhưng chưa có test riêng cho route này.
- **Giới hạn:** (1) Session mới bắt đầu từ đầu, không lấy lại phần việc trên nhánh của session cũ (muốn giữ thì dùng Resume hoặc Fork). (2) Session cũ vẫn Resume được nếu đủ điều kiện; khi đó cả hai cùng chạy, và các session khác chỉ còn chờ session mới. (3) Flow do Decider chọn ở lần chạy trước (Auto) được giữ nguyên cho session mới, không hỏi lại. (4) Dòng đầu trang board ("4 child sessions") vẫn đếm cả session cũ.

### B-116 — Resume from implement sau khi integrity trượt, vào đúng bước của flow (2026-12-07)

Session #80 (flow `test-first`, provider thật) dừng vì hết ngân sách token ngay sau khi gate vòng 4 trượt. Khung lỗi ghi "the work so far is kept. Raise the budget to continue" nhưng cả hai nút Resume bị khóa với lý do "The integrity check failed in the last round". Người dùng chỉ còn "Run again from the start" và phải làm lại plan, test, build từ đầu ("làm lại nhiều bước quá"). Quyết định ở D-187.

- **Nguyên nhân 1:** `resumeBlocker` trả `integrity_failed` cho mọi kiểu resume (D-114, D-116). Trong vòng lặp đang chạy thì integrity trượt chỉ là một vòng hỏng: bước ghi nhận findings và gate chạy lại. Chỉ riêng Resume là bị chặn, nên một session chỉ hết ngân sách hoặc hết số vòng ngay sau lần trượt đó không đi tiếp được.
- **Nguyên nhân 2 (thấy khi sửa):** Resume vào IMPLEMENTING luôn bắt đầu ở **bước ghi cuối** của flow (D-130). Với `test-first` đó là `docs` (chỉ được ghi README và docs), không phải `build`, nên findings của gate tới sai agent. Session dừng giữa bước `test` cũng resume vào `docs`.
- **Sửa (core):**
  - `integrity_failed` không còn chặn IMPLEMENTING. Flow `standard`: luôn cho phép (G1 kiểm integrity lại sau mỗi vòng). Flow khác: cho phép khi sau bước ghi cuối có gate step chạy `integrity`; không có thì vẫn chặn. REVIEWING vẫn bị chặn như cũ.
  - `resumeWriteStep(steps, audit)`: bước ghi mà lần chạy trước sẽ vào tiếp. Đọc audit từ cuối: gate trượt → bước `on_fail` của gate step đó; gate qua → bước ghi đầu tiên sau nó; gate `env_error` → bước ghi ngay trước nó; lượt ghi chưa tới gate hoặc `step_guard_failed` → chính bước đó. Không xác định được thì vẫn là bước ghi cuối.
  - Sự kiện `gate_results` có thêm `step` (id của gate step). Session ghi trước đó không có `step`: khớp gate step theo stage và tên gate (các gate riêng của step đều đã chạy, `integrity` có mặt đúng khi step khai báo nó); nhiều step cùng khớp thì chỉ dùng khi chúng cho cùng một kết quả.
  - Resume vào một bước `repro`: file của lượt được tính so với diff tại thời điểm resume, để file sản phẩm đã có trên nhánh không bị khóa như file test.
- **Server / giao diện:** `resumable.implementingStep` trong TaskView (flow khác `standard`, khi Resume from implement được phép). Dưới nút "Resume from implement" có dòng `Continues at step "build" of the flow, with the findings of the last round. Steps before it are not run again.` Lý do khóa của "Resume from review" đổi thành câu chỉ sang Resume from implement.
- **Kiểm chứng:** `pnpm test` (web 431, core 926, server 290). Test core: `resumeBlocker` (standard và theo flow shape), `resumeWriteStep` trên flow mẫu `test-first` (có và không có `step`), session `test-first` hỏng ở `checks` vì integrity rồi resume: các lượt sau resume là `build` (builder, prompt có finding của integrity), `docs`, hai reviewer, không có planner và tester; flow `standard`: integrity trượt → resume → PR. Test web: chữ trên hai nút. Test server: `implementingStep` trong view. Trình duyệt, server thử với gate thật và repo git thật: session `test-first` mà lượt `build` sửa `scripts` trong `package.json`, `checks` trượt integrity, session dừng vì ngân sách ở vòng 3; "Resume from review" khóa, "Resume from implement" mở và ghi bước `build`; bấm resume với ngân sách cao hơn → `build`, `docs`, review, tới "Branch ready" ở vòng 5 (`docs/evidence/AJ1-resume-from-implement-after-integrity.png`, `AJ2-resumed-at-step-build.png`).
- **Chưa kiểm:** chưa chạy với provider thật, chưa chạy trên Windows. Chưa thử trên chính session #80 của người dùng: nó được ghi trước khi có `step`, nên bước resume được suy từ tên gate; flow trong repo `notes` có thể khác flow mẫu.
- **Giới hạn:** (1) Lượt ghi của session cũ (trước B-113) không có `step`: session dừng giữa một lượt ghi vẫn resume vào bước ghi cuối. (2) Session hỏng trong lúc review mà resume from implement vẫn vào bước ghi cuối, không có findings. (3) Gate trượt mà `on_fail` trỏ về bước `plan` hoặc `fail`: vẫn vào bước ghi cuối. (4) Nếu agent không sửa được phần integrity báo (ví dụ nhiệm vụ thật sự cần đổi `scripts` trong `package.json`), session sẽ lại trượt và kết thúc `stuck`; chưa có cách để người dùng chấp nhận một thay đổi như vậy.

### B-117 — Integrity cho phép thêm script mới vào `package.json` (2026-12-08)

Session #80 sau khi Resume (B-116) chạy hết vòng 5 và hỏng ở review. Reviewer báo MAJOR: nhiệm vụ và plan bước 5 yêu cầu thêm `"start": "node src/main.js"` vào `package.json`, nhưng diff để nguyên `package.json` và thêm một file `server.js` ở gốc để dựa vào hành vi mặc định của `npm start`. Đây là giới hạn (4) của B-116. Quyết định ở D-188.

- **Nguyên nhân:** gate `integrity` so cả mục `scripts` của `package.json` với lúc bắt đầu; thêm một script cũng bị coi là "Protected section(s) scripts … changed". Plan (đã qua G_PLAN) yêu cầu thêm script, integrity cấm, reviewer đòi phải có: ba thành phần của harness mâu thuẫn nhau nên session không thể xong. Agent đi vòng bằng file `server.js`, reviewer bác, mỗi vòng tốn thêm token.
- **Sửa:** `scriptsViolations` xét từng script.
  - Script có trong baseline bị sửa hoặc xóa: vẫn trượt (đây là cách làm yếu `npm test` / `npm run lint`).
  - Script mới: được phép. Ngoại lệ: `pre<x>` / `post<x>` của một script `x` có từ đầu (npm chạy kèm `x`), và các script npm tự chạy khi install / pack (`preinstall`, `install`, `postinstall`, `prepare`, `prepublish`, `prepublishOnly`, `prepack`, `postpack`, `dependencies`).
  - Mục `scripts` không phải object chuỗi: so cả mục như cũ. Các mục khác (`jest`, `vitest`, `eslintConfig`…) và `pyproject.toml` không đổi.
  - Finding nói rõ script nào và rằng thêm script mới được phép, để agent không phải đi vòng. `INTEGRITY_VERSION` lên `builtin:integrity@4`.
  - Baseline đã lưu của session cũ dùng được nguyên (nó giữ nguyên văn mục `scripts`), nên #80 Resume lại là áp dụng quy tắc mới.
- **Kiểm chứng:** `pnpm test` (web 431, core 927, server 290). Test gate thật (`review.test.ts`): thêm `start` / `dev` / `build` / `preview` → pass; sửa hoặc xóa `test`, bỏ cả mục → fail với tên script; `pretest`, `posttest`, `postinstall` → fail, `prestart` khi `start` là script mới → pass; mục không phải object và mục `jest` → như cũ. Server thử với gate thật và repo git thật, flow `test-first`: lượt `build` thêm `"start": "node server.js"`; trước B-117 `checks` trượt integrity (ảnh AJ1), sau B-117 session tới "Branch ready" ở vòng 3 (`docs/evidence/AK1-new-script-passes-integrity.png`).
- **Chưa kiểm:** chưa chạy với provider thật, chưa chạy trên Windows, chưa thử trên chính #80.
- **Giới hạn:** (1) Nhiệm vụ cần **sửa** một script có sẵn (ví dụ đổi lệnh `test`) vẫn không làm được trong một session; chưa có cách để người dùng cho phép. (2) Planner và implementer vẫn không được báo trước những gì integrity bảo vệ; chỉ biết khi gate trượt. (3) Một script mới tên `test` trong repo chưa có script `test` được phép; nội dung của nó do reviewer và phép đếm test xét, không phải integrity. (4) Chỉ `package.json`; `pyproject.toml` vẫn so cả bảng.

## 5. Làm tiếp theo

Năm item đầu, theo thứ tự. Sau B-004 người dùng đã đổi được model và có nút hành động khi gặp lỗi model.

1. **B-001** — `AgentRunInput.model`/`effort` (nền cho mọi thứ về model).
2. **B-002** — Settings: agent mặc định + nối vào provider (đổi được model toàn cục ngay).
3. **B-003** — Phân loại `model_unavailable`.
4. **B-004** — Thẻ lỗi có hành động + "New session with same settings".
5. **B-005** — Migration 3 + orchestrator truyền model theo task.

Trước B-003 cần lấy **chuỗi lỗi nguyên văn** của task #2 (`end_detail` trong DB hoặc audit) để viết regex đúng.

## 6. Câu hỏi mở, rủi ro, xung đột với SPEC/DECISIONS

Mỗi mục cần một quyết định (D mới) trước hoặc trong item được nêu. Chưa mục nào được tự chọn thay người dùng ngoài phần ghi "đề xuất".

**Xung đột trực tiếp với quyết định đã ghi**

- **Q1 — D-07 (không resume) ↔ resume (B-018–B-022).** Kế hoạch đã nêu cần D mới. Ngoài ra code có 4 chỗ kế hoạch chưa tính: (a) `canTransition` cấm rời state cuối; (b) baseline integrity và checksum `.aidev/**` chỉ nằm trong bộ nhớ — nếu `init` lại trên worktree đã sửa thì baseline sai và **gate integrity mất tác dụng**; (c) `implementerSession` không được lưu, nên resume sau khi restart server mất ngữ cảnh hội thoại của implementer; (d) SSE đóng sau `task_finished` (D-76) và client không kết nối lại. B-018/B-021 xử lý, nhưng (c) cần chốt: resume phiên SDK cũ hay mở phiên mới kèm plan + diff. Kế hoạch ghi "không resume task có `end_reason = integrity`" nhưng `END_REASONS` **không có** giá trị `integrity` — cần định nghĩa lại điều kiện (đề xuất: vòng cuối có gate `integrity` fail).
- **Q2 — D-06 + SPEC §11 (một task một lúc) ↔ M3.** Cần D thay D-06. Hàng đợi sẽ không còn FIFO thuần khi có `maxPerProject` (B-026).
- **Q3 — SPEC §3 "interface cố định" ↔ `AgentRunInput.model/effort/writeAllow`, `AgentProvider.id` thêm `copilot`, `Actor` thêm `copilot`.** `providers/types.ts` ghi "exactly SPEC §3". SPEC §2 cũng liệt kê agent ở mục "không thay đổi" (Claude, Codex, Jev) — Copilot là thay đổi so với phần đã chốt.
- **Q4 — D-30/D-55 ↔ `end_reason` mới.** D-30: mọi lỗi agent là `agent_error`; D-55: loại lỗi đi bằng tiền tố message. B-003 thêm tiền tố `model:` **và** `end_reason` riêng. Có nên làm tương tự cho `quota`/`auth` (để "Needs you" phân loại được) không?
- **Q9a — D-34 ↔ "không cho xóa skill built-in".** Skill mẫu được **copy** vào `~/.aidev/skills` và D-34 nói skill người dùng đã xóa thì không tạo lại. Tức là hiện built-in xóa được và sửa được. Chọn một: giữ D-34 (built-in chỉ là nhãn) hay đổi sang built-in đọc thẳng từ package, không sửa được.
- **Q10 — SPEC §2 "script viết bằng Node" ↔ gate Python (`uv`).** Thư viện gate có sẵn bằng Python làm Python thành phụ thuộc bắt buộc của tính năng lõi (flow `docs`, `bugfix` cần `scope`, `expect-fail`). Đề xuất: gate có sẵn viết bằng TypeScript chạy in-process, Python chỉ dành cho gate người dùng viết; hoặc chấp nhận Python ≥ 3.10 là yêu cầu. Liên quan: `aidev_gate.py` "copy vào `.aidev/gates/lib/`" — ai copy? Agent không ghi được `.aidev/**` (G0), file chưa commit không vào worktree (D-46), và copy làm đổi checksum `.aidev/**`. Đề xuất dùng `PYTHONPATH` trỏ vào package (B-040).
- **Q12c — [đã chốt: D-121]** SPEC §1 (luôn có GPT review) ↔ flow `quick` và flow tự sửa bỏ bước review.** Quy tắc validate của phân tích chỉ đòi "`pr` sau ít nhất một gate". Có cho phép PR không qua review của model không?

**Kế hoạch mơ hồ hoặc lệch code**

- **Q5 — Nguồn danh sách model.** Kế hoạch có `GET /api/models` "danh sách model theo provider" nhưng code không có danh mục nào và không nêu nguồn. Hai SDK có API liệt kê model không thì phải đọc type definitions. Tương tự: `effort` cho Claude — `ClaudeProviderOptions` hiện **không có** trường effort (chỉ Codex có `modelReasoningEffort`); cần xác nhận trong `sdk.d.ts` của bản đã cài.
- **Q6 — "Kiểm tra quyền model bằng prompt 1 token".** Không ép được với agent SDK: mỗi lượt Claude Code/Codex mang system prompt riêng, tốn quota thật, và Codex cần thư mục làm việc. Người dùng đang bị giới hạn usage → chỉ check khi bấm, check tuần tự, và nên cho phép check **một** model.
- **Q7 — "Chi phí".** Event `usage` chỉ có token; D-66 nói rõ không dùng `total_cost_usd` (cộng dồn theo session). Với gói subscription, quy ra tiền không có ý nghĩa. Đề xuất: mọi chỗ kế hoạch ghi "chi phí" → token; `budgetCap` tính bằng token.
- **Q8 — `maxPerProject = 1` ↔ các kịch bản cross-session.** Mặc định 1 thì hai session cùng project không bao giờ chạy cùng lúc, nên "cùng sửa một file" (4c) và "hai session cùng project không chạy gate `full` chồng nhau" (tiêu chí giai đoạn 3) chỉ có nghĩa khi người dùng tăng lên ≥ 2. Ngoài ra `maxParallel` mặc định 2 nhưng thiết kế vẽ "Parallel slots 3/4" và variants tối đa 4. Cần chốt mặc định.
- **Q9b — Skill/flow/agents theo project (`<repo>/.aidev/...`).** Đọc từ bản đã commit trong worktree (nhất quán với gates.yaml, D-46/D-82) hay từ thư mục làm việc? UI có được **ghi** vào repo của người dùng không (làm bẩn working tree, phải commit mới có hiệu lực)? Đề xuất: UI chỉ ghi global; bản project chỉ đọc.
- **Q9c — Thứ tự Settings → Skill → Session cho approvals.** `approve_plan`/`approve_pr` là `NOT NULL DEFAULT 0`, không biểu diễn được "session không chỉ định". Cần migration hoặc để form New session gửi giá trị đã gộp.
- **Q11 — `aidev gate test <name>`.** Repo không có CLI `aidev` (chỉ `pnpm dev|start|smoke:real`). B-045 dùng API + `pnpm gate:test`. Có muốn thêm `bin` thật không?
- **Q12a — [đã chốt: D-121]** Đếm vòng và phát hiện kẹt trong flow.** D-24: "một vòng = một lần IMPLEMENTING"; D-09 so findings của 2 vòng fail liên tiếp. Với flow có nhiều bước agent (`repro`, `fix`) và nhiều `on_fail` khác đích, một vòng là gì, `max_iterations` đếm theo flow hay theo bước?
- **Q12b — [đã chốt: D-121]** Ánh xạ `kind` → `TaskState`.** Phân tích nói mỗi `kind` ánh xạ về state có sẵn, nhưng: bước gate gồm `[quick, integrity, full]` là G1 hay G2 (thời điểm restore D-91 phụ thuộc điều này); flow `review-only` không tạo PR nên **không có state cuối phù hợp** (`PR_CREATED` sai nghĩa) — cần state mới (ví dụ `DONE`) và UI/audit cũ phải hiểu.
- **Q12d — [đã chốt: D-121]** "`standard` giống hệt SPEC §4".** Hành vi hiện tại gồm nhiều quy tắc ngoài sơ đồ: `VERIFYING_FINDINGS` (D-25), vòng không đổi gì (D-84), G_PLAN fail → FAILED (D-22), env_error chạy lại stage (D-21), verdict fail không finding (D-36). Flow YAML không biểu diễn được hết; B-051 phải giữ chúng trong interpreter. Rủi ro cao nhất của cả backlog cùng với B-024.
- **Q12e — [đã chốt: D-121]** Finding "cần người duyệt".** `deps-changed` báo `major` thì agent không thể tự sửa → loop kẹt. Cần mức "chờ người dùng chấp nhận" (liên quan `approval` step) — kế hoạch chưa có.
- **Q12f — [đã chốt: D-121]** `cache_key`.** Phân tích: gate in `cache_key` ở output để "bỏ qua gate khi input không đổi" — nhưng muốn có key thì gate đã phải chạy. B-044 diễn giải thành `cache_inputs` do harness băm.
- **Q13 — "Khi một session merge, session còn lại tự rebase".** aidev chỉ tạo PR, không merge và không theo dõi PR. Phát hiện base dịch cần `git fetch` định kỳ (mạng; fake mode không có remote mạng — D-77) hoặc nút bấm tay. Rebase đổi `baseRef` (đang lưu dạng sha, D-46) và phải khớp kiểm tra tổ tiên D-88. **Q13b:** PR của session fork/stack có base là nhánh `aidev/<A>` (chưa chắc có trên remote, D-93) hay nhánh gốc?
- **Q15 — `implementer_provider`.** Kế hoạch thêm cột này, hàm ý Codex/Copilot làm implementer. Hiện Codex chỉ chạy sandbox read-only (D-16, D-59, D-68) và không có G0. Trong M1–M7 implementer chỉ là Claude; mở cho provider khác cần D riêng về sandbox ghi.
- **Q16 — Nút "Open worktree".** Server phải spawn lệnh của hệ điều hành theo yêu cầu HTTP — cần cân nhắc với D-15/D-73. B-016 chỉ hiện đường dẫn + nút copy.
- **Q19 — Flag của Copilot CLI.** Các flag trong phân tích (`-p`, `--allow-tool`, `--deny-tool`, `--no-ask-user`, `-s`) chưa được kiểm chứng với bản CLI thật; SPEC §2 cấm viết theo trí nhớ. B-069 bắt đầu bằng spike.
- **Q23 — `PostToolUse`.** Cần xác nhận trong type của SDK đã cài (0.3.333) rằng hook này tồn tại và trả được ngữ cảnh cho model.
- **Q24 — Coordinator.** "Opus, chỉ đọc, chạy theo sự kiện": cần trần số lượt và chiếm slot hay không; với gói usage giới hạn nên mặc định tắt.

**Rủi ro kỹ thuật chung**

- **R1 — Refactor orchestrator hai lần** (B-024 tách runner, B-050/B-051 flow) trên file 869 dòng có 639 dòng test. Luôn thêm test snapshot chuỗi event trước khi refactor; không sửa test cũ để "cho pass".
- **R2 — Fake mode nghèo kịch bản** (Q22): chỉ có `pass` và `fix-then-pass`, và `PerTaskFakeProvider` khóa theo `cwd` (resume tiếp tục bộ đếm cũ). Resume, bugfix, nhiều reviewer, coordinator đều cần kịch bản fake mới — đã tính trong từng item, nhưng là nguồn vượt cỡ thường gặp.
- **R3 — Không có test component UI** (D-14, vitest môi trường node). Item web phải đẩy logic xuống `lib/`; phần render chỉ kiểm bằng fake mode. Ảnh trong `docs/evidence/` sẽ lỗi thời sau M2/M3 — cần chụp lại (không có item riêng).
- **R4 — Migration.** Hiện ở version 2. Backlog thêm khoảng 8 migration (B-005, B-018, B-023, B-051, B-057, B-058, B-063, có thể B-031). Mỗi migration một item, không gộp, không sửa migration đã áp dụng.
- **R5 — Jev.** Schema vẫn là giả định (D-31). Các câu hỏi mới (`chooseFlow`, `isSameFinding`) chỉ có giá trị thật khi có tài liệu TypeSafe; fallback phải luôn đủ dùng.
- **R6 — "Session" trùng nghĩa.** UI gọi task là Session, trong khi code đã có `sessionId` của agent SDK. Trong code và API giữ `task`; chỉ đổi nhãn.

## 7. Để sau

| Việc | Vì sao để sau | Xem lại khi |
|---|---|---|
| **Rust `aidev-guard`** | G0 chạy in-process trong Node, viết lại không có lợi (phân tích 4.3). | (a) aidev điều khiển agent qua CLI ngoài có hook dạng lệnh ngoài chạy mỗi lần gọi tool (ví dụ Copilot CLI hỗ trợ — kiểm tra ở B-069), hoặc (b) cần sandbox mức OS (seccomp/landlock, job object). Ghi thành D khi làm B-069. |
| **Architect + peers** (agent nhắn tin cho nhau, coordinator tự thực thi, quy tắc tự động duyệt đề xuất) | Tốn token, khó audit; coordinator cơ bản (B-063, B-064) đã đủ để đánh giá. | Sau khi dùng coordinator thật ≥ 2 tuần và thấy việc duyệt tay là nút thắt. |
| **Bước `parallel`/`join`, flow `fullstack`** (worktree con, merge, `on_conflict: owner`) | Lớn (ước 4–5 item), cần M3 + M6 + M8 ổn định; tiêu chí "xong khi" của 4d không đòi. | Sau B-066 và khi có nhu cầu thật về frontend/backend song song trong một task. |
| **Variants** (`variants: n`, `group_id`, màn hình so sánh) | Nhân quota lên n lần; người dùng đang bị giới hạn usage. | Khi hết giới hạn usage, sau M3. Ước 2 item (core/server, UI so sánh). |
| **Copilot ghi file** | Harness yếu (không có G0); mặc định của phân tích là chỉ đọc. | Sau B-069 + B-066 (snapshot + `scope`) chạy ổn, hoặc khi có `aidev-guard`. |
| **Codex làm implementer** | Cần sandbox ghi + lớp chặn thay G0 (Q15). | Khi có yêu cầu cụ thể; cần D mới thay D-16. |
| **Flow `refactor`, `review-only`; gate `api-surface`** | `review-only` cần state cuối mới (Q12b); `api-surface` chưa có định nghĩa "export công khai" theo ngôn ngữ. | Sau B-053, khi Q12b được chốt. |
| **Template session ("Save as template")** | "New session with same settings" (B-004) và Fork (B-023) đã che phần lớn nhu cầu. | Khi người dùng lặp lại cùng cấu hình ≥ 3 lần. |
| **`retry_on_flaky` tự gợi ý, xu hướng `metrics`** | Cần dữ liệu từ B-046 trước. | Sau B-047 có dữ liệu thật. |
| **B-059b — tự phát hiện base của task stack đã tiến** (event `base_advanced`, cross_events) | Theo D-137 task được stack lên chỉ bắt đầu sau khi A PR_CREATED, và A không chạy tiếp; chỉ commit ngoài aidev trên `aidev/<A>` mới làm base tiến, mà D-150 cố ý không tin ref đó. Nút sync tay đã đủ. | Khi aidev theo dõi PR (merge/close) hoặc cho phép resume task PR_CREATED. |
| **Chụp lại `docs/evidence/`** | UI đổi liên tục trong M2–M3. | Cuối M3 (một phiên riêng, theo D-14). |
