# DECISIONS

Các quyết định bổ sung cho `docs/SPEC.md`. Khi spec chưa rõ: chọn phương án đơn giản nhất, ghi vào đây.

## Diễn giải spec

- **D-01 — G1 / G2 / G_PLAN.** G1 = các gate `quick` + `integrity` (+ `extraGates` của skill). G2 = các gate `full`. G_PLAN = plan không rỗng và worktree chưa có thay đổi file nào sau PLANNING.
- **D-02 — Đếm test (integrity).** Đếm tĩnh bằng regex trên file test (`it(`, `test(`, `@Test`, `def test_`, `func Test`…), so với baseline lúc bắt đầu task. Là heuristic.
- **D-03 — Exit code 2 (lỗi môi trường).** Không tính là vòng sửa, nhưng chỉ chạy lại gate tối đa 2 lần; vẫn lỗi thì task FAILED.
- **D-04 — Reject.** Reject Plan (kèm nhận xét) → quay lại PLANNING với nhận xét làm prompt. Reject PR → STOPPED, giữ nguyên branch/worktree.
- **D-05 — Kiểm tra finding đã xử lý (mục 6.2).** `FallbackDecider` trả "đã xử lý" (đi tiếp tới GPT review). Khi Decider trả "chưa xử lý" và quay về Claude thì vẫn tính 1 vòng (tránh lặp vô hạn).
- **D-06 — Mỗi lúc 1 task.** Task tạo thêm được xếp hàng (FIFO) ở trạng thái CREATED.
- **D-07 — Server khởi động lại.** Task đang chạy dở bị đánh dấu FAILED với lý do `interrupted`; không tự resume.
- **D-08 — Commit.** Commit vào branch `aidev/<taskId>` sau mỗi vòng IMPLEMENTING để có diff theo vòng.
- **D-09 — Loop kẹt.** So tập findings (file + message chuẩn hóa: lowercase, bỏ số, gộp khoảng trắng) của 2 vòng fail liên tiếp, không phân biệt nguồn gate hay review.
- **D-10 — Thư mục dữ liệu.** `~/.aidev` có thể đổi bằng biến môi trường `AIDEV_HOME` (dùng cho test và e2e).

## Giảm so với spec

- **D-11 — API key.** Chỉ đọc từ biến môi trường; Settings chỉ hiển thị có/không. Không lưu key vào DB (plaintext trái với tinh thần "không lưu token").
- **D-12 — Jev.** Nếu không truy cập được tài liệu TypeSafe: `JevDecider` viết sau interface theo schema giả định, test bằng mock, `FallbackDecider` là mặc định.
- **D-13 — Skill.** `extraGates` chạy như gate `quick` bổ sung; `outputFormat` chỉ chèn vào prompt.
- **D-14 — E2E của M5.** Theo yêu cầu người dùng: không viết code test Playwright. Chạy app thật với FakeProvider, điều khiển trình duyệt bằng tool, chụp ảnh từng bước lưu ở `docs/evidence/`.

## Tăng so với spec

- **D-15 — Bảo vệ server local.** Bind `127.0.0.1`; từ chối request thay đổi trạng thái có `Origin` không phải localhost.
- **D-16 — Codex read-only.** Khi review, Codex chạy sandbox read-only.
- **D-17 — Verify audit.** Có hàm + endpoint kiểm tra chuỗi hash của `audit_events`; nút Verify ở màn Audit.
- **D-18 — Timeout lượt agent.** Mỗi lượt agent có timeout (mặc định 30 phút), hết giờ → abort → FAILED.
- **D-19 — Giới hạn của G0.** Chặn ghi ngoài worktree chắc chắn với tool Write/Edit; với Bash chỉ best-effort (denylist + dò đường dẫn). Gate integrity và checksum `.aidev/**` là lớp bắt lại phía sau.

## Quy trình làm

- Mỗi milestone do một sub-agent làm, agent khác model (Opus 5.5 ↔ Sonnet 5.5) review chéo, người viết sửa theo findings.

## Bổ sung khi làm M1

- **D-20 — Phiên bản phụ thuộc cho Node 20.** Bản mới nhất của `better-sqlite3` (13.x) và `vitest` (5.x) yêu cầu Node 22, TypeScript 7 là bản native mới. Để giữ "Node 20+": `better-sqlite3` ^12, `vitest` ^4, `typescript` ~5.9.
- **D-21 — Ai chạy lại gate khi lỗi môi trường (D-03).** Orchestrator chạy lại *cả stage* (tối đa 2 lần) khi có kết quả `env_error`; `retry_on_flaky` là việc của GateRunner.
- **D-22 — G_PLAN fail.** Task → FAILED (`plan_gate_failed`), không tự lập plan lại.
- **D-23 — Thứ tự ưu tiên `max_iterations`.** Giá trị của task > `loop.max_iterations` trong `gates.yaml` > mặc định của app (5).
- **D-24 — Đếm vòng.** Một vòng = một lần IMPLEMENTING. Reject Plan không tính vòng. Khi vòng fail: kiểm tra loop kẹt trước, rồi mới kiểm tra `max_iterations`.
- **D-25 — State `VERIFYING_FINDINGS`.** Bước kiểm tra finding (mục 6.2) là một state riêng giữa G2 và REVIEWING, chỉ chạy khi review trước để lại finding chưa đóng. G4 fail thì xoá danh sách finding review đang mở.
- **D-26 — Phase marker trong prompt.** Dòng đầu mỗi prompt là `<!-- aidev:phase=<plan|implement|review> iteration=<n> -->`. FakeProvider dùng nó để chọn kịch bản theo phase; giữ nguyên interface `AgentProvider` của SPEC §3.
- **D-27 — Audit.** Chuỗi hash là một chuỗi toàn cục (không theo task); hash gồm `hash_prev`, `id` và mọi cột của dòng; thêm cột `hash` của chính dòng đó; trigger SQLite chặn UPDATE/DELETE. Không phát hiện được việc xoá các dòng cuối cùng. `actor` của agent theo vai trò: implementer → `claude`, reviewer → `codex` (kể cả khi dùng FakeProvider); `providerId` ghi trong payload.
- **D-28 — Thời điểm tạo worktree.** Worktree, skill và GateRunner được khởi tạo ngay sau khi vào PLANNING. Dừng một task đang xếp hàng → STOPPED.
- **D-29 — Chọn skill Auto.** Không có skill nào → chạy không có skill. Decider trả tên không hợp lệ → dùng skill đầu tiên.
- **D-30 — Lỗi agent.** Mọi event `error` của agent (kể cả hết quota) → FAILED `agent_error`, chi tiết là message; M1 không phân loại riêng lỗi quota.

## Sửa sau review chéo M1

- **D-36 — Verdict `fail` không có finding.** Nếu GPT trả `verdict: "fail"` mà `findings` rỗng, orchestrator tự thêm một finding `major` ("reviewer verdict fail without findings") trước G3, nên không thể lọt qua G3. Ngoài trường hợp này G3 vẫn chỉ so ngưỡng: `fail` mà chỉ có finding `minor` vẫn pass nếu ngưỡng cho phép.
- **D-37 — Finding tổng hợp từ summary của gate.** Gate fail mà không có finding có cấu trúc → một finding từ `summary`, đánh dấu `keepDigits`: khi so loop kẹt (D-09) không bỏ chữ số, để "5 tests failed" → "4 tests failed" được coi là có tiến triển.
- **D-38 — Decider lỗi.** Nếu `chooseSkill` / `isFindingResolved` ném lỗi: ghi audit `decider_error`, dùng fallback (skill đầu tiên; finding coi là đã xử lý), không làm task FAILED.
- **D-39 — Giữ "Auto".** Cột `tasks.skill` giữ nguyên yêu cầu của người dùng (NULL = Auto); skill thực sự dùng lưu ở cột mới `resolved_skill`. Cột `pr_kind` (`pr` | `compare`) lưu loại PR. Thêm migration 2.
- **D-40 — Truyền tín hiệu dừng.** `GateInitInput`, `GateStageInput`, input của Decider và tham số `opts` của các method `Workspace` có `signal?: AbortSignal` (tùy chọn); orchestrator luôn truyền signal dừng của task. `GateSession.dispose?()` được gọi khi task kết thúc ở bất kỳ trạng thái cuối nào. Worktree không bị xoá.
- **D-41 — Dừng ở bước tạo PR.** Stop vẫn có hiệu lực tới ngay trước khi gọi `createPullRequest`; từ lúc bắt đầu tạo PR, `stop()` trả `false` và task đi tiếp tới PR_CREATED.
- **D-42 — Giới hạn kích thước diff.** Patch lưu trong audit event `diff` và chèn vào prompt / gửi Decider bị cắt ở `maxPatchChars` (mặc định 200 000 ký tự), có cờ `truncated`. Diff trong prompt review dùng fence dài hơn mọi chuỗi backtick có trong diff.
- **D-43 — Parse review dễ dãi hơn.** `file`/`line` null, thiếu, không phải số nguyên hoặc âm → `''`/`0`. Thử lần lượt mọi khối fence, rồi đoạn `{…}` ngoài cùng, rồi toàn bộ text; khối đầu tiên parse + validate được thì dùng.
- **D-44 — Định dạng hash audit.** `hash = sha256(JSON.stringify([hash_prev, id, task_id, ts, actor, type, payload]))`, nên `task_id` null khác với chuỗi rỗng.
- **D-45 — Lỗi ngoài dự kiến của orchestrator.** Nếu chính vòng chạy task ném lỗi (ví dụ ghi DB thất bại), task bị ép sang FAILED `internal_error` và ghi audit (`task_state` + `task_finished`). Mọi đường kết thúc task (kể cả dừng task đang xếp hàng và `recover()`) đều phát `task_finished`.
