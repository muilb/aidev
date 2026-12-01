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
