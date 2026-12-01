# Harness của aidev: phân tích và đề xuất

Tài liệu đi kèm [HARNESS-UI-PLAN.md](HARNESS-UI-PLAN.md). Thiết kế: https://claude.ai/artifact/X8iWUdoGuvQSPQkTe235bV (màn hình 3 *New session · Flow*, 6 *Live board*, 7 *Harness*).

## 1. Harness là gì

Agent (Claude, Codex) **đề xuất** thay đổi. Harness là phần còn lại, quyết định thay đổi đó có được giữ hay không:

- **Môi trường**: agent chạy ở đâu và thấy được gì (worktree riêng, biến môi trường đã lọc).
- **Chốt chặn (gate)**: các kiểm tra **tất định** (cùng input cho cùng kết quả, không hỏi model) chạy ở những điểm cố định. Khi gate fail, findings được trả lại cho agent làm prompt.
- **Vòng lặp**: thứ tự các bước, khi nào quay lại, khi nào dừng.
- **Bằng chứng**: mọi quyết định đều được ghi lại và kiểm tra lại được.

Nguyên tắc: **model đưa ra đề xuất, script đưa ra phán quyết.** Phần nào kiểm được bằng script thì không giao cho model. Review của model chỉ dành cho phần script không kiểm được (đúng ý đồ chưa, thiết kế có hợp lý không).

## 2. Harness hiện có (đã khá chắc)

| Lớp | Chặn cái gì | Code |
|---|---|---|
| L0 Cô lập | Mỗi task một `git worktree`. Gate chạy với env đã lọc API key và token. Server chỉ lắng nghe `127.0.0.1`. | `workspace/`, `gates/scriptGate.ts` (`defaultGateEnv`) |
| L1 Trước hành động (G0) | Hook `PreToolUse` của Claude: không ghi ra ngoài worktree, không sửa `.aidev/**`, `.env*`, cấu hình CI. Có denylist lệnh. Lệnh shell được phân tích cú pháp, không so chuỗi thô. | `providers/g0.ts`, `shellLex.ts` |
| L2 Gate theo bước | `G_PLAN` (plan không rỗng, không sửa file khi lập plan). `G1` = gate `quick` + `integrity` + `extraGates` của skill. `G2` = gate `full`. | `gates/builtin.ts`, `integrity.ts`, `runner.ts` |
| L3 Review | Codex chạy read-only, trả JSON theo schema. `G3` đếm findings theo severity. Jev kiểm tra finding đã được xử lý chưa. | `providers/codex.ts`, `orchestrator/review.ts`, `decider/` |
| L4 Trước PR | `G4` diff-size, người dùng duyệt PR. | `builtin.ts` |
| L5 Bằng chứng | Audit chỉ ghi thêm, có chuỗi hash. Mỗi gate ghi `scriptHash`. | `audit/auditLog.ts` |

Contract của gate script (SPEC §5): exit `0` là pass, `1` là fail, `2` là lỗi môi trường. stdout là JSON `{gate,status,summary,findings[]}`. Nếu stdout không phải JSON thì 200 dòng cuối thành một finding. Có thể viết gate bằng **bất kỳ ngôn ngữ nào**; chọn Python hay Rust là chọn công cụ viết, contract không đổi.

## 3. Chỗ còn thiếu

| # | Thiếu | Hậu quả |
|---|---|---|
| H1 | Thứ tự bước **cố định** (Plan → Implement → G1 → G2 → Review → G3 → G4 → PR). | Không có flow "viết test tái hiện lỗi trước khi sửa", "chỉ review", "sửa nhanh không cần plan". |
| H2 | Gate chỉ nhận 3 biến `AIDEV_TASK_ID`, `AIDEV_ITERATION`, `AIDEV_STAGE`. | Gate không biết file nào vừa đổi, base ref nào, plan nói gì, nên phải tự `git diff` hoặc chạy toàn bộ. |
| H3 | `run:` là chuỗi lệnh shell. | Khó chạy giống nhau trên Windows, macOS và Linux; quoting dễ sai. |
| H4 | Không có gate "phạm vi" (chỉ được sửa `docs/**`), không có gate "phải fail" (test tái hiện lỗi phải fail trước khi sửa), không quét secret, không cảnh báo khi lockfile hoặc dependency đổi. | Mỗi người phải tự viết lại. |
| H5 | Không có phản hồi nhanh sau mỗi lần sửa file. | Lỗi format hoặc type chỉ lộ ra ở G1, tốn cả một vòng. |
| H6 | Gate chạy tuần tự, không cache, không có khóa theo project. | Chậm; khi chạy song song thì hai task có thể giẫm lên nhau (port, DB test). |
| H7 | Không có cách kiểm tra chính gate (gate có thể pass sai). | Một gate hỏng làm cả harness mất tác dụng. |

## 4. Đề xuất

### 4.1 Flow: chuỗi bước do người dùng định nghĩa (giải H1)

Tách **skill** (nói *cái gì*: prompt, tiêu chí review) khỏi **flow** (nói *theo thứ tự nào*: các bước, chốt chặn, nhánh quay lại). Mỗi skill gợi ý một flow mặc định; người dùng đổi được khi tạo session.

```yaml
# ~/.aidev/flows/bugfix.yaml  (hoặc <repo>/.aidev/flows/)
name: bugfix
description: Tái hiện lỗi bằng test trước, rồi mới sửa
steps:
  - id: repro
    kind: agent            # agent | gate | review | approval | pr
    role: implementer
    prompt: Viết một test tái hiện lỗi. Chưa sửa code.
    allow_write: ["tests/**", "**/*_test.*", "**/test_*.py"]
  - id: must-fail
    kind: gate
    gates: [{ name: repro-fails, use: builtin/expect-fail, with: { test: "{{changed_tests}}" } }]
    on_fail: repro           # test chưa fail thì quay lại viết test
  - id: fix
    kind: agent
    role: implementer
  - id: checks
    kind: gate
    gates: [quick, integrity, full]   # tham chiếu tới .aidev/gates.yaml
    on_fail: fix
  - id: review
    kind: review
    on_fail: fix
  - id: approve-pr
    kind: approval
  - id: pr
    kind: pr
loop: { max_iterations: 5 }
```

**Các flow có sẵn**

| Flow | Các bước | Dùng khi |
|---|---|---|
| `standard` | Plan → G_PLAN → (duyệt) → Implement → G1 → G2 → Review → G3 → G4 → (duyệt) → PR | Mặc định; **giống hệt SPEC §4 hiện tại** nên test cũ vẫn đúng |
| `bugfix` | Repro test → *phải fail* → Fix → *phải pass* + G1/G2 → Review → PR | Sửa lỗi |
| `quick` | Implement → G1 → PR | Sửa nhỏ, đổi chữ, bump version |
| `docs` | Implement (chỉ `docs/**`) → scope + link check → review nhẹ → PR | Viết tài liệu |
| `refactor` | Plan → Implement → G1 → G2 + *API không đổi* → G4 (diff tối đa) → Review → PR | Refactor không đổi hành vi |
| `review-only` | Review một branch hoặc PR có sẵn → báo cáo, không tạo PR | Xin ý kiến thứ hai |

**Thực hiện:** orchestrator đổi từ máy trạng thái cố định sang chạy theo danh sách bước. `TaskState` cũ vẫn được giữ: mỗi `kind` ánh xạ về một state hiện có (`agent` → IMPLEMENTING/PLANNING, `gate` → G1/G2…), nên UI cũ và audit vẫn đọc được. Mọi flow được kiểm tra khi nạp: id không trùng, `on_fail` trỏ ngược về một bước có thật, có `max_iterations`, bước `pr` chỉ đứng sau ít nhất một gate.

### 4.2 Contract gate v2: gate nhận ngữ cảnh (giải H2), tương thích ngược

- aidev ghi file JSON ngữ cảnh và đặt đường dẫn vào `AIDEV_CONTEXT`. Nội dung: `version`, `task {id, description}`, `flow`, `step`, `iteration`, `worktree`, `base_ref`, `changed_files[]` (kèm số dòng thêm và bớt), `plan`, `review` (ở bước review), `previous_results[]`.
- Output giữ nguyên v1, thêm tùy chọn `metrics {}` (ví dụ `{"tests": 412, "coverage": 81.2}`) để UI vẽ xu hướng, và `cache_key` để bỏ qua gate khi input không đổi.
- Gate v1 bỏ qua `AIDEV_CONTEXT` và vẫn chạy như cũ.

### 4.3 Viết gate bằng Python hay Rust

| | Python | Rust |
|---|---|---|
| Người dùng tự viết | Dễ, đa số đã biết | Khó, phải biết Rust và có toolchain |
| Thời gian khởi động | ~40–80 ms | ~1–3 ms |
| Phân phối | Một file `.py`. Dùng `uv run` với khai báo PEP 723 để tự cài dependency, không cần venv | Một binary tĩnh, phải build cho từng OS/arch |
| Chạy giống nhau trên Win/macOS/Linux | Tốt (hết vấn đề quoting shell) | Rất tốt |
| Thư viện sẵn có | `ast`, `tomllib`, ruff, pytest, quét secret | Tốt nhưng phải tự ghép |
| Hợp với | Gate theo bước (chạy vài lần mỗi vòng) | Hook chạy **mỗi lần gọi tool** (hàng trăm lần), sandbox |

**Khuyến nghị**

1. **Gate do người dùng viết, và thư viện gate có sẵn: Python.** Gate chạy vài lần mỗi vòng, nên 50 ms không đáng kể; tốc độ viết mới đáng kể. aidev cung cấp `aidev_gate.py`: một file, chỉ dùng thư viện chuẩn, được copy vào `.aidev/gates/lib/`. Không cần đưa lên PyPI. Nó đọc `AIDEV_CONTEXT`, cung cấp `ctx.changed_files()`, `Finding`, `fail()`/`env_error()`, và in JSON đúng contract.
2. **G0 giữ nguyên trong TypeScript, chạy in-process.** G0 đã chạy ngay trong Node qua SDK, không tốn chi phí tạo process, nên viết lại bằng Rust **không có lợi**.
3. **Rust: chưa cần.** Chỉ cân nhắc khi (a) aidev điều khiển agent qua CLI ngoài (Claude Code CLI, Codex CLI, Gemini CLI) có hook dạng *lệnh ngoài* chạy mỗi lần gọi tool: lúc đó một binary `aidev-guard` khởi động 2 ms tốt hơn Node hoặc Python khởi động 50–80 ms; hoặc (b) cần sandbox ở mức OS (seccomp/landlock trên Linux, job object trên Windows). Ghi lại thành một quyết định, xem lại khi gặp một trong hai trường hợp.
4. Field `runtime` trong gate: `python` (chạy `uv run`, tự tìm `python3`/`py`), `node`, `binary`, `shell` (hành vi hiện tại). Hết phụ thuộc vào cú pháp shell của từng OS (giải H3).

Ví dụ gate Python:

```python
# .aidev/gates/no_debug_print.py
# /// script
# requires-python = ">=3.10"
# ///
from lib.aidev_gate import run, Finding

def check(ctx):
    for f in ctx.changed_files(suffix=".py"):
        for n, line in ctx.added_lines(f):          # chỉ dòng mới thêm
            if "print(" in line and "# noqa" not in line:
                yield Finding(f, n, "minor", "print() còn sót lại trong code")

run("no-debug-print", check)   # exit 0/1/2 + JSON theo contract
```

```yaml
# .aidev/gates.yaml
gates:
  quick:
    - { name: no-debug-print, runtime: python, run: .aidev/gates/no_debug_print.py, timeout: 30 }
```

### 4.4 Thư viện gate có sẵn (giải H4)

Viết bằng Python, dùng qua `use: builtin/<name>`. Bản thân gate cũng được bảo vệ bởi checksum `.aidev/**` và `scriptHash`.

| Gate | Kiểm tra |
|---|---|
| `scope` | Chỉ các file khớp `allow_write` được đổi |
| `expect-fail` / `expect-pass` | Chạy một test cụ thể và đòi kết quả fail hoặc pass (cho flow bugfix và TDD) |
| `secrets` | Quét các dòng mới thêm tìm key/token (mẫu regex + entropy) |
| `deps-changed` | Lockfile hoặc manifest đổi thì báo `major` (cần người duyệt) |
| `api-surface` | Export công khai không đổi (cho flow refactor) |
| `todo-left` | Không thêm `TODO`/`FIXME` mới khi không có mã issue |
| `md-links` | Link tương đối trong Markdown trỏ tới file có thật |

### 4.5 Phản hồi nhanh sau mỗi lần sửa (giải H5)

Thêm hook `PostToolUse` tùy chọn: sau `Write`/`Edit`, chạy gate có `on: edit` (ví dụ `ruff check <file>`, `tsc --noEmit -p` nếu nhanh) với timeout ngắn (≤ 5 s). Kết quả chỉ được **đưa vào context** của agent ngay trong lượt đó; nó không chặn và không tính là một vòng. Gate thật vẫn là G1/G2.

### 4.6 Chạy gate song song và an toàn (giải H6)

- Các gate trong cùng một bước chạy song song nếu được đánh dấu `parallel: true`.
- Field `lock: <name>` (ví dụ `lock: db`, `lock: port-3000`): khi nhiều session cùng chạy, gate giữ cùng một lock sẽ xếp hàng. Mặc định gate `full` giữ lock theo project.
- Cache theo `cache_key` (hash của file đầu vào cộng với `scriptHash`).

### 4.7 Kiểm tra chính harness (giải H7)

- Lệnh `aidev gate test <name>` chạy gate trên các fixture trong `.aidev/gates/fixtures/<name>/{pass,fail}/` và đòi đúng kết quả. Trang Harness có nút *Test gate*.
- Theo dõi **gate flaky**: cùng commit mà lúc pass lúc fail thì đánh dấu và gợi ý `retry_on_flaky`.
- Báo **gate không bao giờ fail** sau N lần chạy (có thể gate đang pass sai).

## 5. Cross-session hợp với aidev

Không làm "agent tự nhắn tin tự do" như demo: cách đó tốn token, khó audit và khó kiểm soát. Ở aidev, các session song song đụng nhau ở **4 chỗ cụ thể**; harness xử lý từng chỗ một cách tất định:

| Chỗ đụng | Cách xử lý |
|---|---|
| **Cùng sửa một file** | Sau mỗi commit, so `changed_files` của các session đang chạy trên cùng project và base. Nếu trùng thì cảnh báo trên Live board, và người dùng chọn: *xếp tuần tự* (B chờ A), *stack* (B lấy base là branch của A), hoặc *bỏ qua*. |
| **Tài nguyên của gate** (port, DB test) | Dùng `lock:` ở 4.6. Live board hiện hàng đợi lock. |
| **Base bị dịch** (PR của A đã merge) | Thêm bước tự động `rebase` cho các session khác, chạy lại G1/G2. Nếu xung đột thì quay về agent với findings là danh sách file xung đột. |
| **Thông tin chéo** (review của A thấy lỗi ở code chung mà B cũng dùng) | Đề xuất *handoff* khi review A có finding ở file mà B cũng sửa. **Người dùng bấm duyệt** thì finding đó được chèn vào prompt lượt sau của B. Có ghi audit. |

### Session điều phối (coordinator)

Có hai tầng điều phối khác nhau. UI phải hiện rõ cả hai:

| Tầng | Là gì | Ra quyết định kiểu gì |
|---|---|---|
| **Orchestrator** (trong một session) | Code của aidev (máy trạng thái, flow engine) | Tất định: chạy bước, chạy gate, fork/join, quay vòng khi fail |
| **Coordinator session** (trên nhiều session) | Một session đặc biệt, agent `@coordinator` (Opus, **chỉ đọc**) | **Đề xuất**: chia epic thành các session con, đặt thứ tự phụ thuộc, khớp finding với session liên quan, viết brief cho session kế tiếp |

Quy tắc: **coordinator đề xuất, harness thực thi, bạn duyệt.**

- Coordinator không ghi code và không trực tiếp gửi lệnh cho agent khác. Nó chỉ tạo *đề xuất* có cấu trúc: `split`, `depends_on`, `stack`, `handoff`, `brief`.
- Đề xuất ảnh hưởng tới code hoặc tới thứ tự chạy (stack, handoff) phải được bạn duyệt, hoặc khớp một quy tắc tự động bạn đã bật. Harness thực thi bằng đúng các cơ chế ở bảng trên.
- Các sự kiện tất định (cùng sửa một file, lock, base bị dịch) do harness **phát hiện**. Coordinator chỉ thêm gợi ý nên xử lý thế nào.
- Dữ liệu: `tasks.parent_task_id` (session con thuộc coordinator nào) và `task_deps(task_id, depends_on, kind: after|stack)`. Scheduler không khởi động session có phụ thuộc chưa xong.
- Coordinator chạy theo sự kiện (một session con đổi trạng thái, có finding mới), không chạy liên tục, để chi phí thấp. Mỗi lần chạy là một lượt ngắn, đầu vào là tóm tắt trạng thái các session con, **không phải transcript**.
- UI *Live board*: dải trên cùng là coordinator nối tới các session con (kèm nhãn phụ thuộc như "stacked on #12" hay "waits for #17"). Swimlane có hàng `@coordinator` (giao brief, kiểm tra contract ở Join, nghiệm thu kết quả) và hàng `orchestrator` (code của aidev). Cột phải là luồng quyết định, mỗi mục có nhãn nguồn: COORDINATOR, HARNESS DETECTED hoặc HARNESS RULE.

## 5b. Nhiều agent và GitHub Copilot

### Danh sách agent
Mỗi agent trong danh sách là một cấu hình có tên, dùng chung giữa các flow:

```yaml
# ~/.aidev/agents.yaml  (hoặc <repo>/.aidev/agents.yaml)
agents:
  planner:         { provider: claude,  model: claude-opus-5-5,   effort: high,   access: read }
  builder:         { provider: claude,  model: claude-sonnet-5-5, effort: medium, access: write }
  tester:          { provider: claude,  model: claude-sonnet-5-5, access: write, allow_write: ["tests/**"] }
  reviewer-codex:  { provider: codex,   model: gpt-5-codex,       access: read }
  reviewer-claude: { provider: claude,  model: claude-opus-5-5,   access: read }
  security:        { provider: copilot, model: gpt-5.2,           access: read, prompt: "Focus on injection, authz, secrets." }
```

Mỗi bước trong flow tham chiếu agent theo tên: `agents: [builder]`. Riêng bước `review` nhận được nhiều agent, kèm cách gộp kết quả:

```yaml
- id: review
  kind: review
  agents: [reviewer-codex, security]
  merge: any-critical-blocks     # all-pass | any-critical-blocks | majority
  on_fail: fix
```

### Quy tắc harness cho nhiều agent
- **Mỗi worktree chỉ một agent được ghi tại một thời điểm.** Các bước `agent` chạy tuần tự. Song song chỉ áp dụng cho reviewer (chỉ đọc) và cho variant ở worktree riêng.
- **`access: read` được ép ở tầng provider**: Claude dùng tool read-only và G0, Codex dùng sandbox read-only, Copilot chỉ được cấp tool đọc (mục dưới). G_PLAN kiểm tra lại bằng snapshot: một bước read-only mà làm đổi file thì fail.
- **`allow_write` theo từng agent** được G0 ép trực tiếp (Claude). Với các provider khác, gate `scope` kiểm tra sau khi bước chạy xong. Ví dụ flow `bugfix`: `@builder` không được sửa test mà `@tester` đã viết. Gate kiểm tra bằng hash của các file test đó.
- **Review chéo model.** Nếu reviewer trùng model với agent ghi thì cảnh báo; nếu trùng provider thì gợi ý đổi.
- **Gộp findings.** Finding giống nhau (cùng file, dòng gần nhau, nội dung chuẩn hóa trùng) chỉ tính một lần. `G3` đếm trên kết quả đã gộp. Mỗi finding ghi rõ reviewer nào phát hiện.
- **Mỗi agent có session riêng.** Context không bị chia sẻ, nên reviewer không thấy suy nghĩ của agent viết code, chỉ thấy diff và output của gate.

### Jev (Decider) trong thiết kế mới

Hiện tại (SPEC §6, `decider/`), Jev trả lời 2 loại câu hỏi có kiểu: `chooseSkill` (chọn một phương án) và `isFindingResolved` (có/không). Ngưỡng là 0.8; dưới ngưỡng thì dùng `FallbackDecider`. Jev **không** phải lớp bảo mật.

Jev là tầng thứ ba, đứng giữa orchestrator (code tất định) và coordinator (LLM đề xuất): **câu hỏi nhỏ, có kiểu, rẻ, nhanh**. Orchestrator và coordinator hỏi; Jev trả lời kèm độ tin cậy. Các câu hỏi đề xuất thêm:

| Câu hỏi | Kiểu | Ai hỏi | Dưới 0.8 thì |
|---|---|---|---|
| Chọn skill / **flow** cho task | choice | orchestrator | dùng skill/flow mặc định |
| Finding đã được diff xử lý chưa (trước khi review lại) | yes/no | orchestrator | coi như chưa xử lý, gửi review lại |
| Hai finding từ hai reviewer có là **một** không (khi gộp) | yes/no | orchestrator | giữ cả hai |
| Finding này thuộc **session nào** (để handoff) | choice | coordinator | hỏi bạn |

- Mỗi câu trả lời được ghi audit (câu hỏi, phương án đã xáo trộn, câu trả lời, độ tin cậy, nguồn `jev` hoặc `fallback`).
- UI *Live board*: khung **JEV · decider** đặt cạnh orchestrator (có mũi tên hỏi/đáp giữa hai khung). Khung có thanh độ tin cậy, vạch ngưỡng 0.8, số lần gọi và số lần rơi về fallback. Swimlane có hàng `jev`. Log ghi rõ khi nào độ tin cậy dưới ngưỡng và phải chuyển sang hỏi bạn.

### Bước Parallel / Join (nhiều agent cùng ghi code trong một task)

```yaml
- id: build
  kind: parallel
  branches:
    - { agent: frontend, allow_write: ["apps/web/**"],                     gates: [g1-web] }
    - { agent: backend,  allow_write: ["apps/server/**", "packages/core/**"], gates: [g1-api] }
- id: join
  kind: join
  on_conflict: owner      # xung đột → trả về agent sở hữu file đó
  on_fail: build
```

- **Fork:** mỗi branch có một worktree con, tạo từ commit hiện tại của task (`aidev/<task>/fe`, `aidev/<task>/be`). Các agent chạy song song, mỗi agent chỉ ghi trong worktree con của mình.
- **Phạm vi không được chồng nhau.** `allow_write` của các branch được kiểm tra lúc lưu flow. Lúc chạy, G0 (Claude) hoặc gate `scope` (các provider khác) chặn ghi ra ngoài phạm vi.
- **Gate theo từng branch.** Fail ở branch nào thì chỉ branch đó quay lại agent của nó; branch đã xong thì chờ ở Join.
- **Join:** merge tuần tự các branch vào worktree chính. Xung đột (hiếm khi xảy ra vì phạm vi không chồng nhau, nhưng vẫn có thể do lockfile hoặc file sinh tự động) được trả về đúng agent sở hữu file đó, kèm danh sách xung đột làm findings. Sau Join luôn chạy G2 full trên cây code đã gộp.
- **Bước Review với nhiều reviewer** cũng là một dạng song song, nhưng không cần worktree con vì reviewer chỉ đọc.
- Số slot cần dùng lúc cao nhất bằng số branch nhân số variant. Scheduler chỉ khởi động task khi còn đủ slot, hoặc cho các branch chờ lần lượt.

### GitHub Copilot làm provider
- Chạy được không cần giao diện: `copilot -p "<prompt>" --model <m> --allow-tool ... --deny-tool ... --no-ask-user`, với `-s` để có output sạch. Xác thực bằng tài khoản GitHub có Copilot; mỗi lần gọi tốn *premium request*.
- `CopilotProvider` chạy CLI trong worktree, đọc output, và chuyển thành `AgentEvent` như các provider khác.
- **Harness yếu hơn Claude**, vì không có hook in-process kiểu G0:
  - Agent chỉ đọc: chỉ cấp tool đọc. Agent ghi: `--allow-tool` chỉ gồm `write` và các lệnh shell trong danh sách cho phép.
  - Snapshot worktree trước và sau mỗi lượt. File thay đổi ngoài `allow_write`, hoặc chạm vào `.aidev/**`, thì lượt đó fail và bị revert.
  - Nếu Copilot CLI hỗ trợ hook dạng *lệnh ngoài* trước mỗi tool (cần kiểm tra theo phiên bản), đây là lúc đáng làm `aidev-guard` bằng Rust (mục 4.3).
  - Mặc định chỉ dùng Copilot cho **reviewer và các vai chỉ đọc**. Cho Copilot ghi file là tùy chọn, có cảnh báo trên UI.
- Tên model và flag thay đổi theo phiên bản CLI. aidev đọc danh sách model mỗi lần "Check access", không viết cứng.

## 6. Thứ tự làm

1. Contract v2 + `aidev_gate.py` + `runtime: python` (nhỏ, mở khóa mọi thứ phía sau).
2. Thư viện gate: `scope`, `expect-fail`/`expect-pass`, `secrets`, `deps-changed`.
3. Flow engine với `standard` giống hệt SPEC §4 (test cũ phải pass nguyên trạng), sau đó `bugfix`, `quick`, `docs`.
4. `lock:`, chạy song song, cache (cần cho giai đoạn chạy song song của HARNESS-UI-PLAN).
5. Phát hiện trùng file, base dịch, handoff (Live board).
6. `PostToolUse` phản hồi nhanh, `aidev gate test`, theo dõi flaky.
7. Danh sách agent + review nhiều agent (gộp findings), sau đó `CopilotProvider` (ưu tiên vai chỉ đọc).
8. (Khi cần) `aidev-guard` bằng Rust cho agent chạy qua CLI ngoài.
