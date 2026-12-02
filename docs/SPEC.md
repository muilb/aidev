# SPEC: aidev — App AI駆動開発 (Claude làm, GPT review)

> Khi gặp điểm chưa rõ: chọn phương án đơn giản nhất mà vẫn thỏa spec, ghi lại vào `docs/DECISIONS.md`, rồi làm tiếp.

## 1. Mục tiêu
Ứng dụng web chạy local (localhost) có UI, giúp chạy tự động vòng phát triển phần mềm trên một git repo:
**Claude implement → gate bằng script → ChatGPT review → Claude sửa → lặp đến khi đạt → tạo PR.**
Mỗi người tự cài trên máy mình và đăng nhập bằng tài khoản subscription của chính mình. Không có server trung tâm.

## 2. Quyết định đã chốt (không thay đổi)
- Monorepo TypeScript, `pnpm`: `apps/server` (Node 20+, Fastify), `apps/web` (React + Vite), `packages/core` (orchestrator, provider, gate).
- DB: SQLite (`better-sqlite3`) tại `~/.aidev/aidev.db`.
- Realtime: Server-Sent Events từ server lên UI.
- Chạy được trên Windows, macOS, Linux. Không dùng lệnh shell chỉ có trên một hệ điều hành; script viết bằng Node.
- Agent:
  - Claude: `@anthropic-ai/claude-agent-sdk`
  - ChatGPT: `@openai/codex-sdk` (không dùng OpenAI Agents SDK)
  - Jev (TypeSafe AI): gọi qua HTTP, là tùy chọn
- Xác thực:
  - Mặc định dùng phiên đăng nhập sẵn có của Claude Code và Codex CLI (gói subscription).
  - Có thể dùng API key: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY`.
  - App **không** tự làm luồng OAuth, không lưu và không chuyển tiếp token của người khác.
- API của SDK phải lấy từ type definitions và README của package đã cài, không viết theo trí nhớ.

## 3. Kiến trúc
```
web (React) ──SSE/REST──> server (Fastify)
                             └─ core
                                 ├─ Orchestrator   (state machine của task)
                                 ├─ AgentProvider  (interface)
                                 │    ├─ ClaudeProvider
                                 │    ├─ CodexProvider
                                 │    └─ FakeProvider  (cho test, kết quả cố định)
                                 ├─ GateRunner     (chạy script, đọc contract JSON)
                                 ├─ Decider        (Jev hoặc fallback)
                                 ├─ Workspace      (git worktree / branch / PR)
                                 └─ AuditLog       (SQLite, chỉ ghi thêm)
```

`AgentProvider` chuẩn hóa event của các vendor:
```ts
interface AgentProvider {
  id: 'claude' | 'codex' | 'fake';
  run(input: { cwd: string; prompt: string; sessionId?: string; signal: AbortSignal }):
    AsyncIterable<AgentEvent>;
}
type AgentEvent =
  | { type: 'message'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'file_change'; path: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number }
  | { type: 'done'; sessionId: string; finalText: string }
  | { type: 'error'; message: string };
```

## 4. Vòng lặp (state machine)
```
CREATED → PLANNING(Claude) → G_PLAN → [chờ duyệt Plan nếu bật]
        → IMPLEMENTING(Claude) → G1 → G2 ──fail──> IMPLEMENTING (findings làm prompt)
        → REVIEWING(GPT) → G3 ──fail──> IMPLEMENTING (findings của review)
        → G4 ──fail──> IMPLEMENTING
        → [chờ duyệt PR nếu bật] → PR_CREATED
Bất kỳ state nào → STOPPED (người dùng bấm dừng) | FAILED (vượt max_iterations, loop bị kẹt, hết quota)
```
- Mặc định tự duyệt toàn bộ. `approvePlan` và `approvePR` là tùy chọn, đặt theo từng task.
- GPT review phải trả JSON theo schema dưới đây. Nếu parse lỗi, gọi lại 1 lần; vẫn lỗi thì FAILED.
  ```json
  {"verdict":"pass|fail","findings":[{"id":"F1","file":"","line":0,"severity":"critical|major|minor","message":""}]}
  ```
- Loop bị kẹt: 2 vòng liên tiếp có cùng tập findings (so theo file + message đã chuẩn hóa).

## 5. Gate
- Cấu hình ở `.aidev/gates.yaml` trong repo đích. Nếu repo chưa có, dùng cấu hình mặc định và chỉ chạy `integrity`.
- Contract của gate:
  - Exit code: `0` pass, `1` fail, `2` lỗi môi trường (không tính là một vòng sửa).
  - stdout: `{"gate","status","summary","findings":[{file,line,severity,message}]}`.
  - Nếu stdout không phải JSON: lấy 200 dòng cuối của output làm một finding.
- Gate có sẵn trong app:
  - **G0** — hook `PreToolUse` của Claude: chặn lệnh trong denylist, chặn ghi ngoài worktree, chặn sửa file được bảo vệ (`.aidev/**`, cấu hình CI, `.env*`).
  - **integrity** — số test không giảm; không thêm `skip`, `@Disabled`, `.only`; file cấu hình lint/test không đổi; checksum của `.aidev/**` khớp với lúc bắt đầu task.
  - **G3 verdict** — đếm findings theo severity, so với `verdict.max_critical` và `verdict.max_major`.
  - **G4 diff-size** — số dòng thay đổi không vượt `pre_pr.max_diff_lines`.
- Mỗi gate có timeout, có `retry_on_flaky`.

Mẫu `.aidev/gates.yaml`:
```yaml
gates:
  quick: [{ name: lint, run: "npm run lint", timeout: 60 }]
  full:  [{ name: test, run: "npm test", timeout: 900, retry_on_flaky: 1 }]
  verdict: { max_critical: 0, max_major: 0 }
  pre_pr: { max_diff_lines: 800 }
loop: { max_iterations: 5 }
```

## 6. Jev (tùy chọn)
- `Decider` có hai cài đặt: `JevDecider` (khi có `TYPESAFE_API_KEY`) và `FallbackDecider` (quy tắc đơn giản hoặc mặc định an toàn).
- MVP chỉ dùng Jev ở 2 điểm:
  1. Chọn skill cho task (choice).
  2. Kiểm tra từng finding đã được xử lý chưa (yes/no) trước khi gọi lại GPT; nếu còn finding chưa xử lý thì trả về Claude.
- Câu hỏi gửi Jev viết bằng tiếng Anh. Xáo trộn thứ tự phương án. Ngưỡng tin cậy mặc định 0.8; dưới ngưỡng thì dùng fallback.
- Không dùng Jev cho so sánh số liệu và không coi Jev là lớp bảo mật.
- Lấy schema request từ tài liệu TypeSafe. Nếu không truy cập được, cài đặt sau interface và để `FallbackDecider` làm mặc định.

## 7. Skill
- Thư mục `~/.aidev/skills/<name>/skill.yaml` gồm: `description`, `implementPrompt`, `reviewCriteria`, `extraGates`, `outputFormat`.
- Có sẵn 2 skill mẫu: `implement-feature` và `fix-bug`.

## 8. UI (tối thiểu)
1. **Projects:** đăng ký repo theo đường dẫn local.
2. **New Task:** chọn repo, skill (hoặc Auto), bật/tắt duyệt Plan và PR, nhập mô tả.
3. **Task Detail:**
   - Timeline theo vòng: output agent (stream), gate ✅/❌ kèm findings, review, diff.
   - Nút Approve/Reject ở điểm duyệt. Nút Stop.
4. **Audit:** lọc log theo task, repo, thời gian; xuất JSONL.
5. **Settings:** trạng thái đăng nhập Claude/Codex (kiểm tra được hay không), API key tùy chọn, `max_iterations` mặc định, denylist.

## 9. An toàn và log
- Mỗi task chạy trong `git worktree` riêng, trên branch `aidev/<taskId>`. Không push lên `main` hoặc `develop`.
- Tạo PR bằng `gh` nếu có. Nếu không có `gh`: commit, push branch, rồi ghi link compare của remote.
- Bảng `audit_events` chỉ ghi thêm, gồm: `task_id`, `ts`, `actor` (claude/codex/jev/gate/user/system), `type`, `payload` (JSON), `hash_prev` (chuỗi hash để phát hiện sửa log).
- Ghi lại: prompt, event của agent, tool call bị chặn, kết quả gate (kèm hash script), kết quả gọi Jev, quyết định duyệt, usage.

## 10. Milestone và tiêu chí hoàn thành
Làm theo thứ tự. Mỗi milestone phải pass `pnpm -r build && pnpm -r test` trước khi sang milestone tiếp theo. Commit sau mỗi milestone.

| # | Nội dung | Tiêu chí hoàn thành |
|---|---|---|
| M1 | Khung monorepo, DB, AuditLog, FakeProvider, Orchestrator + state machine | Unit test: loop chạy với FakeProvider qua các nhánh pass, fail→sửa→pass, vượt max_iterations, loop bị kẹt |
| M2 | GateRunner, contract, gate integrity, G3, G4, đọc gates.yaml | Test trên repo fixture: một gate fail rồi pass; integrity bắt được test bị xóa và `skip` mới thêm |
| M3 | Workspace: worktree, branch, commit, PR fallback | Test e2e trên repo git tạm, dùng FakeProvider, ra được branch có commit |
| M4 | ClaudeProvider (+ hook G0), CodexProvider, review JSON | Có test contract với SDK được mock. Có script `pnpm smoke:real` để người dùng tự chạy với tài khoản thật (CI không chạy) |
| M5 | UI đủ 5 màn hình, SSE | E2E với FakeProvider: tạo task → xem timeline → approve → PR_CREATED (xem DECISIONS D-14) |
| M6 | Decider (Jev + fallback), skill | Test với Jev được mock; không có key thì dùng fallback |
| M7 | README (cài đặt, đăng nhập Claude Code/Codex, viết gate và skill), `docs/DECISIONS.md` | Người mới làm theo README chạy được `pnpm dev` |

Phiên AI không có tài khoản Claude/ChatGPT thật. Mọi test tự động dùng FakeProvider hoặc mock. Phần chạy với tài khoản thật chỉ cung cấp qua `pnpm smoke:real`.

## 11. Ngoài phạm vi MVP
Phân phối dạng desktop (Tauri/Electron), nhiều người dùng, chạy song song nhiều task cùng lúc (mỗi lúc chỉ 1 task), Jev ở các điểm ngoài 2 điểm nêu trong mục 6, gate chạy trong Docker.

> **Ghi chú sau MVP (D-124, thay D-06):** "chạy song song nhiều task" đã được làm sau MVP. Scheduler cho tối đa `maxParallel` (mặc định 2) task cùng lúc, tối đa `maxPerProject` (mặc định 1) mỗi project; slot trống đi tới task đầu tiên trong hàng đợi có project còn chỗ (không còn FIFO thuần); task đang chờ duyệt vẫn giữ slot. Gate `full` của cùng project được khóa (D-122, D-125). Audit vẫn là một chuỗi hash tuyến tính duy nhất (mỗi lần ghi đồng bộ).
