# Flow mẫu `test-first`: đủ mọi loại bước, mỗi bước một agent

Flow tùy biến dùng để thử việc chọn agent và model ở từng bước (B-108, D-179). Nó có cả tám loại bước
(`plan`, `approval`, `repro`, `fix`, `implement`, `gate`, `review`, `pr`) và bốn agent có tên.
Test `packages/core/test/flows/testFirstFlow.test.ts` chạy chính hai file này từ bước đầu tới PR.

## Cài vào một repo

```bash
mkdir -p .aidev/flows
```

```bash
cp <aidev>/docs/examples/test-first-flow/flows/test-first.yaml .aidev/flows/
```

```bash
cp <aidev>/docs/examples/test-first-flow/agents.yaml .aidev/agents.yaml
```

Commit hai file rồi mới tạo session: lúc tạo, aidev kiểm flow theo thư mục làm việc của repo, nhưng lúc chạy nó đọc lại
từ worktree của session (tạo từ commit), nên file chưa commit sẽ làm session hỏng với lỗi cấu hình. Khi tạo session,
chọn flow `test-first`.

Hai chỗ cần sửa cho hợp repo:

- **Lệnh chạy test** ở hai gate `must-fail` và `test-passes`: mẫu dùng `node --test {{changed_tests}}`. Repo Python thì
  đổi thành `python -m pytest {{changed_tests}}`; `{{changed_tests}}` là các file test mà bước `test` vừa viết.
- **Model** trong `agents.yaml`: đổi sang model tài khoản của bạn dùng được. Từ B-108, model của agent mà lần "Check
  access" gần nhất báo không dùng được sẽ chặn ngay lúc tạo session (422, nêu tên agent).

## Bước nào chạy agent nào, model nào

| Bước | Loại | Agent | Model |
|---|---|---|---|
| `plan` | plan | `planner` (chỉ đọc) | của agent: `claude-opus-5-5` |
| `approve-plan` | approval | người dùng | |
| `test` | repro | `tester` (chỉ được ghi file test) | của agent: `claude-haiku-5-5` |
| `must-fail` | gate | (không có agent) | |
| `build` | fix | `builder` | agent không ghi model → model implementer của session |
| `test-passes` | gate | | |
| `docs` | implement | không ghi agent → implementer của session | model implementer của session |
| `checks`, `checks-full` | gate | | |
| `review` | review | `reviewer` và `security`, chạy song song, cả hai phải pass | `reviewer` = reviewer của session; `security`: `claude-opus-5-5` |
| `verdict`, `diff-size` | gate | | |
| `approve-pr` | approval | người dùng | |
| `pr` | pr | | |

"Model implementer / reviewer của session" theo thứ tự: chọn lúc tạo session > skill > Settings (Models → "Use as
implementer" / "Use as reviewer") > mặc định của provider. Tên model không bao giờ được dùng cho provider khác.

Mỗi agent có tên giữ một cuộc hội thoại riêng trong một lần chạy: `planner` không thấy những gì `builder` làm, và ngược
lại. Chúng chỉ chia nhau plan, diff và kết quả gate / review qua prompt.

## Kiểm tra sau khi chạy

- Timeline: mỗi lượt agent có nhãn `@tên-agent` (nếu bước ghi agent) và model đã chạy, kể cả khi model lấy từ Settings.
- "Ask the agent": câu hỏi tới agent đã chạy lượt plan / viết code gần nhất, tiếp cuộc hội thoại của nó, bằng model của
  nó. Ở bước duyệt plan đó là `planner`; ở bước duyệt PR là implementer của session (bước `docs` chạy sau cùng).
- `GET /api/audit?taskId=<id>&type=agent_prompt`: mỗi dòng có `agent`, `model`, `providerId`.
