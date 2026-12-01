# aidev

Ứng dụng web chạy local giúp tự động hóa vòng phát triển phần mềm trên một git repo:

**Claude implement → gate bằng script → ChatGPT (Codex) review → Claude sửa → lặp đến khi đạt → tạo PR.**

Mỗi người tự cài trên máy mình và dùng phiên đăng nhập (gói subscription) của chính mình. Không có server trung tâm; server của aidev chỉ lắng nghe trên `127.0.0.1`.

> Tài liệu đặc tả: [docs/SPEC.md](docs/SPEC.md). Các quyết định bổ sung/diễn giải: [docs/DECISIONS.md](docs/DECISIONS.md) (được trích dẫn trong README này dưới dạng `D-nn`). Bằng chứng nghiệm thu (ảnh chụp, chỉ FakeProvider): [docs/evidence/](docs/evidence/).

## Mục lục

1. [Tổng quan](#1-tổng-quan)
2. [Yêu cầu](#2-yêu-cầu)
3. [Cài đặt và chạy](#3-cài-đặt-và-chạy)
4. [Đăng nhập Claude Code và Codex](#4-đăng-nhập-claude-code-và-codex)
5. [Dùng thử không cần tài khoản (fake mode)](#5-dùng-thử-không-cần-tài-khoản-fake-mode)
6. [`pnpm smoke:real`](#6-pnpm-smokereal)
7. [Dùng giao diện](#7-dùng-giao-diện)
8. [Viết gate](#8-viết-gate)
9. [Viết skill](#9-viết-skill)
10. [Jev (tùy chọn)](#10-jev-tùy-chọn)
11. [Mô hình an toàn và giới hạn](#11-mô-hình-an-toàn-và-giới-hạn)
12. [Xử lý sự cố](#12-xử-lý-sự-cố)
13. [Phát triển](#13-phát-triển)
14. [Giới hạn đã biết / chưa kiểm chứng](#14-giới-hạn-đã-biết--chưa-kiểm-chứng)

---

## 1. Tổng quan

### Vòng lặp

1. Bạn đăng ký một git repo local (Projects) và tạo task (New task) kèm mô tả.
2. aidev tạo một `git worktree` riêng cho task, trên branch `aidev/<taskId>`.
3. **Claude** lập plan, rồi implement trong worktree.
4. **Gate** (script do bạn viết + gate có sẵn) chạy sau mỗi lần implement. Gate fail thì findings được đưa lại cho Claude.
5. **Codex (GPT)** review diff ở chế độ read-only và trả JSON gồm `verdict` và `findings`. Findings vượt ngưỡng thì quay lại Claude.
6. Khi mọi gate và review đạt, aidev push branch `aidev/<taskId>` và tạo PR bằng `gh` nếu có; không thì trả link compare (hoặc chỉ giữ branch local nếu repo không có remote). Task kết thúc ở state `PR_CREATED` trong cả ba trường hợp; UI phân biệt kết quả (mục 7).

### Kiến trúc

```
web (React + Vite) ──REST + SSE──> server (Fastify, 127.0.0.1)
                                     └─ packages/core
                                         ├─ Orchestrator   state machine của task
                                         ├─ AgentProvider  ClaudeProvider · CodexProvider · FakeProvider
                                         ├─ GateRunner     chạy script gate + gate có sẵn
                                         ├─ Decider        JevDecider hoặc FallbackDecider
                                         ├─ Workspace      git worktree / commit / PR
                                         └─ AuditLog       SQLite, chỉ ghi thêm, có chuỗi hash
```

Dữ liệu lưu bằng SQLite (`better-sqlite3`) tại `~/.aidev/aidev.db`. Realtime dùng Server-Sent Events.

### State machine (rút gọn)

```
CREATED → PLANNING → G_PLAN → [chờ duyệt Plan] → IMPLEMENTING → G1 → G2
        → [VERIFYING_FINDINGS] → REVIEWING → G3 → G4 → [chờ duyệt PR] → PR_CREATED

G1, G2, G3, G4 fail ──> quay lại IMPLEMENTING (findings làm prompt cho lần sau)
Bất kỳ state nào ─────> STOPPED (bấm Stop, hoặc Reject PR)
                   └──> FAILED  (vượt max_iterations, loop kẹt, lỗi agent, ...)
```

| Gate | Chạy ở | Nội dung |
|---|---|---|
| G_PLAN | sau PLANNING | plan không rỗng và PLANNING không sửa file nào |
| G1 | sau mỗi IMPLEMENTING | `integrity` + các gate `quick` trong `gates.yaml` (+ `extraGates` của skill) |
| G2 | sau G1 | các gate `full` |
| G3 | sau review | đếm findings theo severity so với `verdict.max_critical` / `verdict.max_major` |
| G4 | trước PR | số dòng thay đổi so với `pre_pr.max_diff_lines` |

- Một vòng = một lần IMPLEMENTING. Số vòng tối đa: giá trị của task, nếu không có thì `loop.max_iterations` trong `gates.yaml`, nếu không có thì mặc định trong Settings (ban đầu 5) (D-23, D-24).
- Loop bị coi là kẹt (`stuck`) khi hai vòng fail liên tiếp có cùng tập findings (D-09).
- Mỗi lúc chỉ chạy một task; task tạo thêm được xếp hàng FIFO (D-06).
- Mặc định tự duyệt hoàn toàn. Duyệt Plan và duyệt PR là tùy chọn, đặt theo từng task.

---

## 2. Yêu cầu

| Thành phần | Yêu cầu |
|---|---|
| Node.js | `^20.19.0 \|\| >=22.12.0` (khai báo trong `engines` ở root; do Vite 8 yêu cầu). `better-sqlite3` 12 không hỗ trợ Node 21. Khuyến nghị Node 22 LTS; bản đã dùng để kiểm tra: 22.23.5 |
| pnpm | 10.x (`packageManager` ghi `pnpm@10.28.0`). Cách dễ nhất: `corepack enable` rồi chạy `pnpm` trong repo |
| git | Bắt buộc (worktree, commit, push) |
| `gh` (GitHub CLI) | Tùy chọn. Có `gh` đã đăng nhập thì aidev tạo PR thật; không có thì trả link compare |
| Claude Code / Codex CLI | Chỉ cần để đăng nhập bằng subscription (mục 4). Không cần nếu dùng API key hoặc fake mode |

**Hệ điều hành.** Mục tiêu là Windows, macOS, Linux; script của repo viết bằng Node, không dùng lệnh shell riêng của một OS. Bản build này **chỉ được kiểm tra trên Linux** (mục 14).

**`better-sqlite3`** là native addon. Thông thường `pnpm install` tải binary dựng sẵn. Nếu không có binary cho nền tảng/phiên bản Node của bạn, nó sẽ biên dịch từ mã nguồn và cần công cụ build:

- Linux: `build-essential` và `python3` (ví dụ `sudo apt install build-essential python3`).
- macOS: `xcode-select --install`.
- Windows: Visual Studio Build Tools (workload "Desktop development with C++") và Python.

`pnpm-workspace.yaml` đã cho phép script cài đặt của `better-sqlite3` và `esbuild` (`onlyBuiltDependencies`), nên không cần `pnpm approve-builds`.

---

## 3. Cài đặt và chạy

```bash
git clone <url-của-repo-này> aidev
cd aidev
pnpm install
```

### Chế độ phát triển: `pnpm dev`

```bash
pnpm dev
```

`scripts/dev.mjs` build `@aidev/core` trước, rồi chạy song song API server (`tsx watch`) và Vite dev server (có proxy `/api` sang API server). Khi sẵn sàng bạn sẽ thấy:

```
[dev] API on http://127.0.0.1:4317, web UI on http://localhost:5173 (open this one)
```

Mở **http://localhost:5173**. API ở `http://127.0.0.1:4317` (ví dụ `http://127.0.0.1:4317/api/meta` trả `{"name":"aidev","fake":false,"fakeMode":null}`). Nhấn `Ctrl+C` để dừng cả hai tiến trình.

### Chế độ chạy thường: `pnpm build` + `pnpm start`

```bash
pnpm build     # = pnpm -r build (core, server, web)
pnpm start     # chạy apps/server/dist/index.js
```

Ở chế độ này server phục vụ luôn giao diện đã build (`apps/web/dist`): mở **http://localhost:4317** (hoặc cổng bạn đặt bằng `PORT`). Cần `pnpm build` trước, nếu không `pnpm start` sẽ báo thiếu `dist`.

### Biến môi trường

| Biến | Dùng ở | Mặc định | Ý nghĩa |
|---|---|---|---|
| `PORT` | server, `pnpm dev` | `4317` | Cổng API (luôn bind `127.0.0.1`). Vite dev proxy cũng đọc biến này |
| `AIDEV_DEV_PORT` | `pnpm dev` | `5173` | Cổng Vite dev server (`strictPort`: bị chiếm thì báo lỗi, không tự đổi cổng). Server cũng chấp nhận `Origin` từ cổng này |
| `AIDEV_HOME` | core, server, smoke | `~/.aidev` | Thư mục dữ liệu (DB, worktree, skill) |
| `AIDEV_FAKE` | server | tắt | `pass` hoặc `fix-then-pass`: bật fake mode (mục 5). Giá trị khác làm server không khởi động |
| `AIDEV_FAKE_DELAY_MS` | server | `300` | Độ trễ giữa các event của agent giả (ms) |
| `ANTHROPIC_API_KEY` | Claude | không | Dùng API key thay vì đăng nhập subscription (mục 4) |
| `OPENAI_API_KEY` | Codex | không | Như trên cho Codex; được truyền vào option `apiKey` của SDK |
| `TYPESAFE_API_KEY` | Jev | không | Chỉ bật Jev khi có **cả** key này và `TYPESAFE_API_URL` (mục 10) |
| `TYPESAFE_API_URL` | Jev | không | URL endpoint Jev; phải là `https`, hoặc `http` tới `localhost`/`127.0.0.1` |
| `AIDEV_SMOKE_CONFIRM` | smoke:real | không | `1` thay cho cờ `--yes` (mục 6) |

App cũng nhận biết (chỉ để kiểm tra trạng thái đăng nhập hoặc để chuyển cho CLI tương ứng): `CLAUDE_CONFIG_DIR` (thay `~/.claude`), `CODEX_HOME` (thay `~/.codex`), `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CODEX_API_KEY`, `CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY`.

Ví dụ (bash): `PORT=4500 AIDEV_DEV_PORT=5600 pnpm dev`. PowerShell: `$env:PORT=4500; $env:AIDEV_DEV_PORT=5600; pnpm dev`.

### Dữ liệu nằm ở đâu

```
~/.aidev/                  (hoặc $AIDEV_HOME)
├── aidev.db               SQLite: project, task, audit_events, settings (+ aidev.db-wal, aidev.db-shm)
├── worktrees/<taskId>/    worktree của từng task (không tự xóa sau khi task kết thúc)
└── skills/<name>/skill.yaml
    └── .seeded.json       đánh dấu skill mẫu đã được seed (mục 9)
```

API key **không** bao giờ được lưu vào DB; Settings chỉ hiển thị "có/không" cho biến môi trường (D-11).

---

## 4. Đăng nhập Claude Code và Codex

aidev **không tự làm OAuth, không đọc, không lưu và không chuyển tiếp token**. Nó chỉ chạy Claude Code (qua Claude Agent SDK) và Codex CLI (qua Codex SDK); hai công cụ này tự dùng phiên đăng nhập của chính chúng. Bạn đăng nhập **một lần ngoài aidev**, aidev dùng lại phiên đó.

> **Lưu ý điều khoản.** Dùng subscription cho việc chạy tự động (agent chạy không người trông, nhiều lượt liên tiếp) có thể bị giới hạn hoặc bị cấm bởi điều khoản của gói bạn đang dùng. Hãy tự kiểm tra điều khoản của gói Claude và ChatGPT/Codex của bạn trước khi dùng; aidev không kiểm tra giúp. Nếu điều khoản không cho phép, hãy dùng API key.

### Claude Code

1. Cài Claude Code theo tài liệu chính thức (https://code.claude.com/docs). Gói `@anthropic-ai/claude-agent-sdk` mà aidev dùng đã kèm binary Claude Code theo nền tảng, nhưng bạn vẫn cần một CLI `claude` để đăng nhập.
2. Đăng nhập, một trong hai cách (cả hai đã kiểm tra trong `claude --help` / `claude auth --help` của binary đi kèm SDK 0.3.333):
   - chạy `claude`, rồi gõ `/login` trong phiên tương tác; hoặc
   - chạy `claude auth login`.
3. Kiểm tra: `claude auth status`.

Phiên đăng nhập nằm ở `~/.claude` (hoặc `$CLAUDE_CONFIG_DIR`). `claude setup-token` (tạo token dài hạn) cũng có trong CLI; nếu bạn dùng cách đó, đặt token vào biến `CLAUDE_CODE_OAUTH_TOKEN` trước khi chạy aidev.

### Codex CLI

1. Cài Codex CLI (theo README của `@openai/codex`): `npm install -g @openai/codex` hoặc `brew install --cask codex`, hoặc script cài đặt chính thức. `@openai/codex` cũng được cài kèm `@openai/codex-sdk` trong `node_modules`, nhưng không nằm trên `PATH`.
2. Đăng nhập: chạy `codex` rồi chọn **Sign in with ChatGPT** (README của Codex khuyến nghị cách này để dùng gói Plus/Pro/Business/Edu/Enterprise), hoặc chạy `codex login`.
3. Kiểm tra: `codex login status`.

Phiên đăng nhập nằm ở `~/.codex/auth.json` (hoặc `$CODEX_HOME`), hoặc trong keyring của hệ điều hành.

### Thay thế bằng API key

Đặt biến môi trường **trước khi chạy** aidev:

```bash
export ANTHROPIC_API_KEY=sk-ant-...    # cho Claude
export OPENAI_API_KEY=sk-...           # cho Codex
pnpm dev
```

Key trong môi trường được ưu tiên hơn phiên đăng nhập (giống hành vi của Claude Code và Codex CLI). Với Codex, có thể đưa key vào CLI bằng `printenv OPENAI_API_KEY | codex login --with-api-key` nếu bạn muốn CLI tự lưu. Mỗi vendor chỉ nhận key của mình: tiến trình Claude không nhận `OPENAI_API_KEY`/`TYPESAFE_*`/`GH_TOKEN`/`GITHUB_TOKEN`, tiến trình Codex không nhận `ANTHROPIC_*`/`CLAUDE_CODE_OAUTH_TOKEN`/`TYPESAFE_*`/`GH_TOKEN`/`GITHUB_TOKEN` (D-65).

### Settings hiển thị gì

Màn **Settings → Sign-in status** gọi `GET /api/auth-status`, kiểm tra **không tốn token**:

| Trạng thái | Nghĩa |
|---|---|
| `ok` | Có vẻ đã đăng nhập: có biến API key (chỉ hiện tên biến), hoặc thấy file đăng nhập (`~/.claude/.credentials.json`, `~/.codex/auth.json`), hoặc `codex login status` báo đã đăng nhập |
| `missing` | Không thấy đăng nhập nào. Kèm hướng dẫn `claude` / `codex login` |
| `unknown` | Không kiểm tra được: Bedrock/Vertex/Foundry, `apiKeyHelper` hoặc key trong settings của Claude Code, hoặc trên Linux/Windows chỉ thấy thông tin tài khoản mà không thấy file credentials |

`ok` chỉ có nghĩa "có vẻ đã đăng nhập", không đảm bảo token còn hạn. Lỗi xác thực thật chỉ lộ ra khi agent chạy: task `FAILED` với `agent_error`, `endDetail` bắt đầu bằng `auth:` (chưa đăng nhập/key sai) hoặc `quota:` (hết hạn mức/rate limit) (D-55).

---

## 5. Dùng thử không cần tài khoản (fake mode)

```bash
AIDEV_FAKE=pass pnpm dev
# hoặc:
AIDEV_FAKE=fix-then-pass AIDEV_FAKE_DELAY_MS=500 pnpm dev
```

(PowerShell: `$env:AIDEV_FAKE="pass"; pnpm dev`.) Giao diện hiện nhãn **FAKE MODE** ở thanh trên cùng.

| Kịch bản | Hành vi |
|---|---|
| `pass` | plan → implement (ghi file `src/hello.txt`) → review `pass` |
| `fix-then-pass` | review lần 1 trả finding `major` ("Typo: helo"), vòng sửa ghi lại file đúng, review lần 2 `pass` |

**Thật:** gate (kể cả `gates.yaml` của repo bạn, `integrity`, G3, G4), git worktree, commit theo vòng, diff, SQLite, audit log, SSE, UI, luồng duyệt Plan/PR.

**Giả / bị tắt:** Claude và Codex được thay bằng agent giả có kịch bản cố định (không gọi mạng, không tốn token; nội dung ghi vào repo luôn là `src/hello.txt`); Jev bị tắt (luôn dùng `FallbackDecider`); `gh` bị tắt; branch chỉ được push khi remote là đường dẫn local, còn remote mạng thì **không** push và kết quả là "Branch ready" với giá trị `file://<repo>#aidev/<taskId>` (D-77).

Lưu ý: gate của repo vẫn chạy thật. Nếu gate của bạn kiểm tra thứ mà agent giả không tạo ra, task sẽ fail đúng như thật.

---

## 6. `pnpm smoke:real`

Chạy **một task nhỏ end-to-end với Claude và Codex thật**, trong một repo git tạm (tạo ở thư mục tạm của hệ điều hành, có `.aidev/gates.yaml` với một gate Node nhỏ), với worktree, gate và orchestrator thật. Agent được yêu cầu tạo file `greeting.txt` chứa đúng một dòng `hello`.

**Lệnh này tiêu tốn hạn mức/token thật** của tài khoản bạn (hoặc tín dụng API nếu đã đặt `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`). Nó không nằm trong `pnpm test` và không chạy trong CI. Vì vậy cần cờ xác nhận:

```bash
pnpm build
pnpm smoke:real --yes                      # hoặc: AIDEV_SMOKE_CONFIRM=1 pnpm smoke:real
pnpm smoke:real --yes --keep --timeout-min=15
```

| Tham số | Ý nghĩa |
|---|---|
| `--yes` | Xác nhận dùng tài khoản thật (hoặc đặt `AIDEV_SMOKE_CONFIRM=1`). Thiếu thì thoát với exit code 2 |
| `--keep` | Giữ lại thư mục tạm (repo + `AIDEV_HOME` tạm) sau khi chạy |
| `--timeout-min=N` | Timeout mỗi lượt agent, 0 < N ≤ 120, mặc định 10 |

Script: (1) in cảnh báo; (2) kiểm tra đăng nhập trước, chưa đăng nhập thì thoát với exit code 2 kèm hướng dẫn (không tốn token); (3) tạo repo tạm và chạy Orchestrator thật tối đa 2 vòng; (4) in từng event (`[state]`, `[claude]`, `[codex]`, `[gate]`, `[review]`, `[git]`, `[pr]`), trạng thái cuối và kết quả `Verify` của audit chain. Exit code 0 khi task đạt `PR_CREATED` (repo tạm không có remote nên kết quả là "Branch ready" dạng `file://`, không push), khác 0 trong các trường hợp còn lại. Thư mục tạm tự xóa khi thành công, trừ khi có `--keep`. `Ctrl+C` dừng task.

---

## 7. Dùng giao diện

Thanh điều hướng có 5 màn hình chính (cộng trang chi tiết task):

| Màn hình | Chức năng |
|---|---|
| **Tasks** (`/`) | Danh sách task và trạng thái; cập nhật realtime |
| **New task** (`/new`) | Chọn repo, skill (hoặc Auto), số vòng tối đa, mô tả, bật/tắt duyệt Plan và duyệt PR |
| **Projects** (`/projects`) | Đăng ký repo theo đường dẫn tuyệt đối |
| **Audit** (`/audit`) | Lọc log theo task, repo, khoảng thời gian; **Export JSONL**; nút **Verify chain** |
| **Settings** (`/settings`) | Trạng thái đăng nhập Claude/Codex, API key (chỉ hiện có/không), `max_iterations` mặc định (1 đến 50, áp dụng từ task kế tiếp), denylist bổ sung cho G0 |

### Task đầu tiên

1. **Chuẩn bị repo đích.** Phải là thư mục gốc của repo git và có ít nhất một commit. Nếu muốn dùng gate, tạo `.aidev/gates.yaml` (mục 8) và **commit nó**.
2. **Projects** → nhập đường dẫn tuyệt đối của repo (ví dụ `/home/me/code/my-repo`) → thêm. Đường dẫn con của repo, đường dẫn tương đối, repo chưa có commit, hoặc repo đã đăng ký đều bị từ chối kèm lý do.
3. **Settings** → kiểm tra Claude và Codex ở trạng thái `ok` (hoặc dùng fake mode).
4. **New task** → chọn repo, mô tả việc cần làm bằng tiếng Anh hoặc ngôn ngữ repo của bạn, chọn skill hoặc để **Auto**, → **Create task**.
5. Trang **Task Detail** mở ra với **Timeline** theo từng vòng: output stream của agent, kết quả từng gate (pass/fail kèm findings), review của Codex, diff. Trạng thái và số vòng (`n / max`) hiện ở đầu trang. Nếu `.aidev/` có thay đổi chưa commit, banner cảnh báo hiện ở đây.

   ![Timeline: vòng 2 sau khi review fail (fake mode)](docs/evidence/A5-review-fail-iteration2.png)
6. Khi task đạt state `PR_CREATED`, UI ghi kết quả thực tế:

   | UI hiện | Khi nào |
   |---|---|
   | **PR created** (kèm link) | `gh` tạo được PR thật, URL `http(s)` |
   | **Branch pushed** (kèm link compare) | Đã push nhưng không có PR (không có `gh`, hoặc `gh` lỗi): link compare `https://<host>/<repo>/compare/aidev/<taskId>` |
   | **Branch ready** | Không push: repo không có remote (kết quả dạng `file://<repo>#aidev/<taskId>`), remote không phân tích được (`<remote>#<branch>`), hoặc fake mode với remote mạng. Chỉ hiển thị dạng chữ, không có link bấm được |

   Link chỉ bấm được khi bắt đầu bằng `http(s)` (D-79). Branch `aidev/<taskId>` nằm trong repo của bạn; worktree nằm ở `~/.aidev/worktrees/<taskId>`.

   ![Task đạt PR_CREATED trong fake mode](docs/evidence/A7-pr-created.png)

### Duyệt (approvals)

- **Duyệt Plan** (bật ở New task): task dừng ở `AWAITING_PLAN_APPROVAL` sau PLANNING. **Approve** để implement; **Reject…** kèm nhận xét bắt buộc để Claude lập plan lại theo nhận xét (không tính vào số vòng) (D-04).
- **Duyệt PR** (bật ở New task): task dừng ở `AWAITING_PR_APPROVAL` khi mọi gate và review đã đạt, trước khi push. **Approve** để tạo PR; **Reject…** đưa task sang `STOPPED` (`pr_rejected`), giữ nguyên branch và worktree.

### Stop

Nút **Stop** ở Task Detail dừng task (state `STOPPED`, `user_stop`) và kill cây tiến trình gate đang chạy. Dừng task đang xếp hàng cũng cho `STOPPED`. Từ lúc bắt đầu tạo PR, Stop không còn tác dụng (server trả 409) và task đi tiếp tới `PR_CREATED` (D-41). Worktree không bị xóa.

Nếu bạn tắt server khi task đang chạy, lần khởi động sau task đó được đánh dấu `FAILED` với lý do `interrupted`; aidev không tự resume (D-07).

---

## 8. Viết gate

Gate là các lệnh bạn khai báo trong **`.aidev/gates.yaml`** ở gốc repo đích. Không có file này thì aidev chỉ chạy gate có sẵn: `integrity`, G3 với ngưỡng 0/0, và G4 không giới hạn dòng (D-52).

### Quy tắc quan trọng

1. **`.aidev/` phải được commit.** Worktree được tạo từ commit `HEAD` của repo; file chưa commit (kể cả `.aidev/gates.yaml`) **không** có trong worktree. Nếu quên commit, task vẫn chạy bằng bản đã commit (không có `gates.yaml` thì chỉ chạy `integrity`). Khi tạo task, nếu `.aidev/` có thay đổi chưa commit hoặc `gates.yaml` chưa nằm trong `HEAD`, API trả `warnings`, ghi audit event `task_warning` và Task Detail hiện banner màu hổ phách (D-82). Cảnh báo không chặn task.
2. **Agent không được sửa `.aidev/**` và script của gate.** Guard G0 chặn mọi ghi vào `.aidev/**`; ngoài ra gate `integrity` so checksum của `.aidev/**` và hash của các file script mà lệnh gate tham chiếu với lúc bắt đầu task, đổi một byte là fail.
3. **`gates.yaml` được đọc một lần lúc bắt đầu task.** Sửa file trong lúc task đang chạy không có tác dụng với task đó.
4. Schema **strict**: key lạ hoặc sai kiểu làm task `FAILED` ngay khi khởi tạo (mục 12).
5. Lệnh `run` chạy qua shell của hệ điều hành (`cmd.exe` trên Windows), với thư mục làm việc là **worktree**. Để chạy mọi nơi, hãy gọi script Node: `node scripts/check.mjs`.
6. Worktree là checkout mới: **không có `node_modules`** hay thư mục build, và aidev không tự cài dependency (D-83). Lệnh gate phải tự cài nếu cần, ví dụ `npm ci && npm test`, hoặc gọi một script của repo làm việc đó.
7. Gate **không** nhận các biến bí mật: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN` (D-81; danh sách `SCRUBBED_ENV_VARS` trong `packages/core/src/gates/scriptGate.ts`). Các biến còn lại của tiến trình aidev vẫn được truyền. Nếu một gate cần token (ví dụ registry riêng), hãy cấp bằng cách khác (file cấu hình của công cụ đó nằm ngoài `.aidev`, hoặc biến có tên khác), và đừng chạy gate không đáng tin.

### Định dạng `.aidev/gates.yaml`

```yaml
gates:
  quick:                                  # G1: chạy sau mỗi lần implement (sau integrity)
    - name: lint
      run: "npm run lint"
      timeout: 60                         # giây; mặc định 600
    - name: typecheck
      run: "node scripts/gate-typecheck.mjs"
      timeout: 120
  full:                                   # G2: chạy sau khi G1 đạt
    - name: test
      run: "npm test"
      timeout: 900
      retry_on_flaky: 1                   # chạy lại tối đa 1 lần nếu fail
  verdict:                                # G3: ngưỡng cho findings của review
    max_critical: 0                       # mặc định 0
    max_major: 0                          # mặc định 0 (minor không bị giới hạn)
  pre_pr:                                 # G4
    max_diff_lines: 800                   # dòng thêm + xóa; bỏ trống = không giới hạn
loop:
  max_iterations: 5                       # số vòng IMPLEMENTING tối đa
```

| Key | Kiểu | Ghi chú |
|---|---|---|
| `gates.quick[]`, `gates.full[]` | danh sách gate | Mỗi gate: `name` (bắt buộc), `run` (bắt buộc), `timeout` (giây, > 0), `retry_on_flaky` (số nguyên >= 0) |
| `gates.verdict.max_critical`, `max_major` | số nguyên >= 0 | Mặc định 0 |
| `gates.pre_pr.max_diff_lines` | số nguyên >= 0 | Không đặt = không giới hạn |
| `loop.max_iterations` | số nguyên > 0 | Bị giá trị của task ghi đè (D-23) |

### Hợp đồng của gate (contract)

**Exit code** (chỉ exit code quyết định kết quả; trường `status` trong JSON bị bỏ qua, D-50):

| Exit code | Ý nghĩa | Xử lý |
|---|---|---|
| `0` | pass | |
| `1` (và mọi giá trị khác `0`/`2`, kể cả `127`, bị kill bởi signal) | fail | Findings đưa lại cho Claude, tính một vòng |
| `2` | lỗi môi trường (`env_error`) | Không tính là vòng sửa. aidev chạy lại **cả stage** tối đa 2 lần; vẫn lỗi thì task `FAILED` (`gate_env_error`) (D-03, D-21) |
| không spawn được lệnh | `env_error` | như exit `2` |
| quá `timeout` | fail | Output cuối được đưa vào finding |

**stdout**: in một object JSON (toàn bộ stdout, hoặc dòng không rỗng cuối cùng nếu có banner phía trước):

```json
{
  "gate": "typecheck",
  "status": "fail",
  "summary": "2 type errors",
  "findings": [
    { "file": "src/a.ts", "line": 12, "severity": "major", "message": "Type 'string' is not assignable to type 'number'" }
  ]
}
```

- `severity`: `critical` | `major` | `minor`; thiếu hoặc sai thì coi là `major`. `file` thiếu = `""`, `line` thiếu = `0`.
- Tối đa 200 finding; mỗi message tối đa 20 KB.
- Nếu gate không pass mà stdout không phải JSON hợp lệ hoặc không có finding: **200 dòng cuối** của output (stdout rồi stderr, D-72) trở thành một finding `major`. Output được ghi ra file tạm nên script gọi `process.exit()` ngay sau khi in không bị mất output.
- Gate fail mà không có finding có cấu trúc: `summary` được dùng làm finding để Claude biết cần sửa gì.

**Biến môi trường cho gate:**

| Biến | Giá trị |
|---|---|
| `AIDEV_TASK_ID` | id của task |
| `AIDEV_ITERATION` | số vòng hiện tại |
| `AIDEV_STAGE` | `g1` hoặc `g2` |
| `AIDEV_GATE` | `name` của gate |
| `AIDEV_GATE_ATTEMPT` | lần chạy (1, 2, ... khi có `retry_on_flaky`) |

### Ví dụ script gate bằng Node

`scripts/gate-forbid-todo.mjs` (không phụ thuộc gói nào, chạy trên mọi OS): báo lỗi nếu mã nguồn trong `src/` còn chữ `TODO`.

```js
// scripts/gate-forbid-todo.mjs
// Gate contract: exit 0 = pass, 1 = fail, 2 = environment error; stdout = one JSON object.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function emit(result, code) {
  // Write the JSON line, then set the exit code and let the event loop drain stdout.
  process.stdout.write(JSON.stringify({ gate: 'forbid-todo', ...result }) + '\n');
  process.exitCode = code;
}

try {
  if (!existsSync('src')) {
    emit({ status: 'error', summary: 'src/ not found (wrong cwd?)', findings: [] }, 2); // env error
  } else {
    const findings = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) { walk(path); continue; }
        readFileSync(path, 'utf8').split('\n').forEach((text, i) => {
          if (text.includes('TODO')) {
            findings.push({
              file: path.split('\\').join('/'),
              line: i + 1,
              severity: 'major',
              message: 'Resolve or remove the TODO comment.',
            });
          }
        });
      }
    };
    walk('src');
    if (findings.length === 0) emit({ status: 'pass', summary: 'no TODO found', findings: [] }, 0);
    else emit({ status: 'fail', summary: `${findings.length} TODO(s) found`, findings }, 1);
  }
} catch (e) {
  emit({ status: 'error', summary: `gate crashed: ${e instanceof Error ? e.message : String(e)}`, findings: [] }, 2);
}
```

Khai báo trong `gates.yaml`:

```yaml
gates:
  quick:
    - { name: forbid-todo, run: "node scripts/gate-forbid-todo.mjs", timeout: 30 }
```

Nhớ **commit** cả `scripts/gate-forbid-todo.mjs` lẫn `.aidev/gates.yaml`.

### Gate có sẵn

| Gate | Khi nào | Kiểm tra gì |
|---|---|---|
| **G0** | trong lúc Claude chạy (hook `PreToolUse`) | Chặn lệnh nguy hiểm, ghi ngoài worktree, sửa file được bảo vệ. Xem mục 11 |
| **integrity** | G1, luôn chạy | Xem bên dưới |
| **verdict** (G3) | sau review | Đếm finding `critical` và `major` của review, fail nếu vượt `verdict.max_critical` / `verdict.max_major`. `minor` không bị giới hạn. Review trả `fail` mà không có finding thì aidev tự thêm một finding `major`, nên không lọt qua G3 (D-36) |
| **diff-size** (G4) | trước PR | Tổng dòng thêm + xóa so với commit gốc không vượt `pre_pr.max_diff_lines` |

**`integrity`** so sánh worktree hiện tại với baseline chụp lúc bắt đầu task. Fail khi:

1. Số test giảm: tổng, hoặc trong bất kỳ file test nào của baseline (file bị xóa/đổi tên tính là mất test).
2. Số marker skip/only/disabled tăng trong file test (`skip`, `only`, `xit`, `fit`, `@Disabled`, `@Ignore`, `#[ignore]`, `t.Skip`, `pytest.mark.skip`...).
3. File cấu hình lint/test bị sửa, thêm hoặc xóa (ESLint, Prettier, Vitest/Jest/Playwright config, `pytest.ini`, `tox.ini`, `.golangci.yml`, ...). `conftest.py`, `vite.config.*`, `setup.cfg`, `jest.setup.*` chỉ được bảo vệ ở gốc repo.
4. Phần test/lint của `package.json` (`scripts`, `jest`, `vitest`, `mocha`, `eslintConfig`, ...) hoặc `pyproject.toml` (`[tool.pytest]`, `[tool.ruff]`, ...) bị đổi. Thêm/bớt dependency thì được phép.
5. File script mà lệnh gate tham chiếu (phần mở rộng `.js .mjs .ts .py .sh .ps1 .bat ...`) bị đổi.
6. Checksum của `.aidev/**` khác lúc bắt đầu task.

**Giới hạn (heuristic).** Đếm test là đếm tĩnh bằng regex sau khi bỏ comment (hỗ trợ JS/TS, Python, Go, Java/Kotlin/Scala, C#, Rust, Ruby, PHP, Swift); không chạy test, không hiểu test sinh động (vòng lặp tạo test, `test.each` với số dòng dữ liệu thay đổi), và có thể nhận nhầm hoặc bỏ sót với cú pháp lạ. File test được nhận theo tên/đường dẫn (`test/`, `__tests__/`, `*.test.*`, `*_test.go`...). Việc agent xóa hoặc làm yếu **assertion** bên trong một test mà không đổi số test thì `integrity` không bắt được; đó là việc của review và của bạn. Chi tiết: D-02, D-53.

---

## 9. Viết skill

Skill là mẫu prompt/tiêu chí review theo loại công việc. Mỗi skill là một thư mục `~/.aidev/skills/<name>/skill.yaml` (tên skill = tên thư mục). Server đọc lại thư mục mỗi lần cần, nên skill mới hoặc sửa có hiệu lực cho task kế tiếp mà không cần khởi động lại.

| Field | Bắt buộc | Dùng để |
|---|---|---|
| `description` | có | Mô tả ngắn, hiện ở New task và được dùng khi chọn skill Auto |
| `implementPrompt` | có | Đưa vào đầu prompt của Claude khi implement |
| `reviewCriteria` | có | Đưa vào prompt của Codex khi review |
| `extraGates` | không (mặc định `[]`) | Gate bổ sung, định dạng như `gates.quick` (`name`, `run`, `timeout`, `retry_on_flaky`); chạy như gate `quick` ở G1 (D-13) |
| `outputFormat` | không | Chỉ chèn vào prompt của Claude, mô tả cách báo cáo kết quả |

Ví dụ `~/.aidev/skills/refactor-safe/skill.yaml`:

```yaml
description: Refactor without changing behaviour.
implementPrompt: |
  You are refactoring. Do not change observable behaviour or public APIs.
  Make small, mechanical steps and keep the existing tests passing.
  Never delete, skip or weaken existing tests.
reviewCriteria: |
  Reject changes that alter behaviour or public API.
  Reject changes that delete, skip or weaken tests.
extraGates:
  - name: no-new-deps
    run: "node scripts/gate-no-new-deps.mjs"
    timeout: 60
outputFormat: |
  Finish with a list of the files you restructured and why behaviour is unchanged.
```

- Skill thiếu field bắt buộc hoặc sai kiểu bị **bỏ qua kèm cảnh báo** (cảnh báo hiện ở `GET /api/skills`, trường `warnings`). Key lạ vẫn nạp nhưng có cảnh báo (D-34).
- Script mà `extraGates` tham chiếu cũng nằm trong repo đích (chạy trong worktree), nên cũng được `integrity` bảo vệ; nhớ commit chúng.

### Skill có sẵn và seed

Hai skill mẫu `implement-feature` và `fix-bug` nằm ở `packages/core/skills/`. Khi server khởi động, chúng được **copy** vào `~/.aidev/skills/` nếu chưa có. Quy tắc seed (D-34):

- Không bao giờ ghi đè skill đã có: bạn sửa thoải mái.
- Danh sách đã seed lưu ở `~/.aidev/skills/.seeded.json`; skill mẫu bạn đã xóa sẽ **không** bị tạo lại.
- Muốn lấy lại bản gốc: xóa thư mục skill và xóa tên đó khỏi `.seeded.json` (hoặc xóa cả file), rồi khởi động lại server.

**Chọn skill Auto:** `FallbackDecider` chọn `fix-bug` nếu mô tả có từ khóa như `fix`, `bug`, `crash`, `regression`, `broken`, `exception`, `fail`; không thì `implement-feature`; nếu thiếu cả hai thì skill đầu tiên theo thứ tự tên. Không có skill nào thì task chạy không có skill (D-29, D-33). Nếu Jev được bật (mục 10), Jev chọn trước.

---

## 10. Jev (tùy chọn)

Jev (TypeSafe AI) là bộ ra quyết định phụ gọi qua HTTP. **Mặc định tắt**; app hoạt động đầy đủ với `FallbackDecider` (quy tắc đơn giản và mặc định an toàn).

**Khi nào bật:** chỉ khi **cả hai** biến `TYPESAFE_API_KEY` và `TYPESAFE_API_URL` được đặt, và URL là `https` (hoặc `http` tới `localhost`/`127.0.0.1`). Thiếu một trong hai, hoặc URL không hợp lệ: dùng fallback và key không được gửi đi đâu. Không có URL mặc định. Fake mode luôn tắt Jev.

**Hai điểm dùng Jev (không hơn):**

1. Chọn skill cho task khi chọn **Auto** (câu hỏi dạng chọn phương án).
2. Kiểm tra từng finding của review trước đó đã được xử lý chưa (yes/no) trước khi gọi lại Codex; còn finding chưa xử lý thì quay lại Claude (vẫn tính một vòng, D-05).

**Quy tắc:** câu hỏi viết bằng tiếng Anh, thứ tự phương án được xáo trộn, chỉ chấp nhận câu trả lời hợp lệ có `confidence` >= 0.8, timeout 15 giây. Hết giờ, lỗi, câu trả lời sai định dạng hoặc confidence thấp: dùng fallback (skill đầu tiên theo quy tắc; finding coi là đã xử lý) và ghi audit, không làm task fail (D-32, D-35, D-38). Jev không được dùng để so sánh số liệu và không phải lớp bảo mật.

> **Cảnh báo: schema request là giả định (D-31).** Không truy cập được tài liệu của TypeSafe khi viết phần này, nên định dạng gọi API là **giả định chưa được kiểm chứng với dịch vụ thật**: `POST $TYPESAFE_API_URL` với header `Authorization: Bearer <key>`; body choice `{ "type": "choice", "question": "...", "options": [{ "id": "...", "text": "..." }] }` hoặc yes/no `{ "type": "yes_no", "question": "..." }`; trả lời mong đợi `{ "answer": "...", "confidence": 0..1 }`. Nếu API thật khác, hãy chỉnh `buildJevRequest` và `parseJevResponse` trong [`packages/core/src/decider/jevAdapter.ts`](packages/core/src/decider/jevAdapter.ts); không phần nào khác phụ thuộc vào schema này. Khi API trả khác schema, kết quả là dùng fallback, không phải lỗi.

---

## 11. Mô hình an toàn và giới hạn

- **Worktree riêng cho mỗi task**, trên branch `aidev/<taskId>`, tại `~/.aidev/worktrees/<taskId>`. Repo gốc của bạn không bị sửa file; chỉ có thêm branch (và thông tin worktree trong `.git`). Commit theo từng vòng IMPLEMENTING, bỏ qua hook git (`--no-verify`) và tắt ký gpg; danh tính `aidev <aidev@localhost>` chỉ dùng khi repo chưa cấu hình (D-47).
- **Chỉ push `aidev/<taskId>`**, ưu tiên remote `origin`; không bao giờ push `main`/`develop` (code từ chối và G0 chặn mọi dạng `git push` của agent). Không có remote thì không push và không có PR: kết quả là "Branch ready" dạng `file://<repo>#aidev/<taskId>`. Link compare không chứa thông tin đăng nhập (D-48).
- **G0 (guard của Claude).** Hook `PreToolUse` fail-closed. Claude chạy không người trông (`permissionMode: dontAsk`), chỉ với các tool Read, Glob, Grep, Write, Edit, NotebookEdit, Bash, TodoWrite (+ PowerShell trên Windows); không có WebFetch, Agent hay MCP. G0 chặn: lệnh trong denylist (`rm -rf /`, `sudo`, `curl | sh`, `git push`, `git config` ghi, đổi branch của repo chính...), ghi ngoài worktree, sửa file được bảo vệ (`.aidev/**`, `.git/**`, `.env*`, cấu hình CI, `.claude/**`, `.mcp.json`...) và mọi truy cập vào dữ liệu của aidev (`~/.aidev`) ngoài worktree của task. Bạn có thể thêm regex vào denylist ở Settings (một regex mỗi dòng, không phân biệt hoa thường, áp dụng từ lượt agent kế tiếp). Các lần bị chặn được ghi vào audit (`tool_blocked`) (D-56, D-58, D-62 đến D-64, D-70).
- **G0 là best-effort với Bash (D-19).** Chặn ghi ngoài worktree là chắc chắn với tool Write/Edit; với Bash/PowerShell chỉ là best-effort (phân tích lệnh + denylist + dò đường dẫn) và có thể bị lách bằng các cách ngoài dự kiến. Lớp bắt lại phía sau là `integrity` và checksum `.aidev/**`. Đừng coi G0 là sandbox: không chạy aidev trên repo hoặc máy có dữ liệu mà agent không được phép đụng tới.
- **Codex review ở chế độ read-only** (`sandbox_mode` read-only, `approval_policy=never`, tắt mạng và web search), áp dụng cả khi resume (D-16, D-59, D-68).
- **Audit log** (`audit_events`): chỉ ghi thêm (trigger SQLite chặn UPDATE/DELETE), mỗi dòng có `hash_prev` và `hash` tạo thành chuỗi hash toàn cục. Ghi lại prompt, event của agent, tool call bị chặn, kết quả gate (kèm hash script), lần gọi Jev, quyết định duyệt, usage. **Verify chain** (màn Audit hoặc `GET /api/audit/verify`) kiểm tra chuỗi hash; **Export JSONL** (`GET /api/audit/export`) xuất theo bộ lọc hiện tại. Giới hạn: không phát hiện được việc xóa các dòng cuối cùng (D-27, D-44).
- **Server chỉ dành cho localhost.** Bind `127.0.0.1`; từ chối request có `Host` không phải localhost/127.0.0.1/[::1] (chống DNS rebinding) và request thay đổi trạng thái (POST/PUT/PATCH/DELETE) có `Origin` không phải localhost trên cổng của server hoặc `AIDEV_DEV_PORT` (D-15, D-73). API **không có xác thực**: bất kỳ tiến trình nào trên máy bạn gọi được; không đưa ra mạng (không dùng reverse proxy/port-forward).
- **Hết giờ agent:** mỗi lượt agent tối đa 30 phút, quá thì abort và task `FAILED` (`agent_timeout`) (D-18).

---

## 12. Xử lý sự cố

| Triệu chứng | Nguyên nhân và cách xử lý |
|---|---|
| Settings báo Claude hoặc Codex `missing` | Chưa đăng nhập. Xem mục 4. Sau khi đăng nhập, tải lại trang Settings |
| Settings báo `unknown` | aidev không kiểm tra được (xem bảng ở mục 4). Thử chạy một task nhỏ; nếu agent lỗi `auth:` thì đăng nhập lại |
| Task `FAILED`, `agent_error`, detail bắt đầu `auth:` | Phiên đăng nhập hết hạn hoặc key sai. Đăng nhập lại (`claude auth login`, `codex login`) hoặc sửa key, rồi tạo task mới |
| Task `FAILED`, `agent_error`, detail bắt đầu `quota:` | Hết hạn mức hoặc bị rate limit. Đợi hạn mức làm mới, rồi tạo task mới |
| Thêm project báo `path must be absolute` / `path is not a git repository` | Nhập đường dẫn tuyệt đối của thư mục có `.git` |
| `path must be the repository root (...)` | Bạn nhập thư mục con của repo. Dùng đường dẫn gốc được nêu trong thông báo |
| `repository has no commits yet` | Repo chưa có commit. Chạy `git add -A && git commit -m init` |
| `this repository is already registered` (409) | Repo đã có trong Projects |
| Task `FAILED` ngay lúc đầu, `internal_error`, detail bắt đầu `.aidev/gates.yaml: invalid config` hoặc `invalid YAML` | `gates.yaml` sai cú pháp/schema (schema strict: key lạ bị từ chối). Sửa theo dòng lỗi (ví dụ `at gates.quick[0].run`), **commit**, rồi tạo task mới |
| Task Detail có banner cảnh báo về `.aidev/`, hoặc gate của bạn không chạy mà chỉ thấy `integrity` | `.aidev/` có thay đổi chưa commit (hoặc `gates.yaml` chưa commit) nên worktree không có bản đó (mục 8, D-82). Commit rồi tạo task mới |
| Gate fail với `integrity`: "Protected .aidev/** files changed" | Agent (hoặc bạn, trong lúc task chạy trên worktree) đã đổi `.aidev/**` hoặc script của gate. Không sửa các file này trong lúc có task đang chạy |
| Gate báo `command not found` / thiếu module trong worktree | Worktree không có `node_modules`. Cho lệnh gate tự cài dependency (mục 8) |
| Task `FAILED`, `gate_env_error` | Gate trả exit code `2` hoặc không spawn được, sau 3 lần chạy (1 lần đầu + 2 lần lại). Kiểm tra lệnh `run`, môi trường, quyền chạy script |
| Task `FAILED`, `max_iterations` | Hết số vòng cho phép mà gate/review vẫn fail. Xem findings của vòng cuối trong Timeline; tăng `max_iterations`, chia nhỏ task, hoặc sửa mô tả |
| Task `FAILED`, `stuck` | Hai vòng liên tiếp cùng một tập findings. Agent không tiến triển; xem findings, làm rõ mô tả hoặc sửa gate cho đúng |
| Task `FAILED`, `review_parse_error` | Codex không trả JSON review hợp lệ, kể cả sau lần gọi lại (SPEC §4). Thử lại; kiểm tra đăng nhập Codex |
| Task `FAILED`, `plan_gate_failed` | Plan rỗng, hoặc PLANNING đã sửa file. Tạo task mới (D-22) |
| Task `FAILED`, `agent_timeout` | Một lượt agent quá 30 phút |
| Task `FAILED`, `interrupted` | Server bị tắt khi task đang chạy. Tạo task mới; worktree cũ vẫn còn ở `~/.aidev/worktrees/` |
| Task `FAILED`, `internal_error` | Lỗi ngoài dự kiến (ghi DB, `unknown skill`, `branch already exists`, `worktree HEAD is ... expected ...`...). Xem `endDetail` và audit |
| Task `STOPPED`: `user_stop` / `pr_rejected` | Bạn bấm Stop / Reject PR. Branch và worktree được giữ |
| Server không lên: `EADDRINUSE` | Cổng `PORT` (mặc định 4317) đang bị chiếm. Đặt `PORT` khác |
| Vite báo cổng 5173 đang dùng | `AIDEV_DEV_PORT` bị chiếm (`strictPort`). Đặt `AIDEV_DEV_PORT` khác. Vite 8 cũng từ chối chạy hai dev server cho cùng một project: tắt `pnpm dev` đang chạy trước |
| UI hiện lỗi `forbidden origin` / `forbidden host` | Bạn truy cập bằng host khác localhost, hoặc chạy UI ở cổng không phải `PORT`/`AIDEV_DEV_PORT`. Dùng đúng URL ở mục 3 |
| `AIDEV_FAKE must be one of: pass, fix-then-pass` | Giá trị `AIDEV_FAKE` sai |
| `pnpm start` lỗi không tìm thấy module / `dist` | Chưa chạy `pnpm build` |
| `pnpm install` lỗi biên dịch `better-sqlite3` | Thiếu công cụ build (mục 2) hoặc Node không được hỗ trợ (ví dụ Node 21) |
| Mở UI ở `http://localhost:4317` thấy trang trắng/404 khi đang `pnpm dev` | Ở chế độ dev, mở cổng web (5173); cổng 4317 chỉ phục vụ UI khi đã `pnpm build` |

Mọi lý do kết thúc đều hiện ở đầu trang Task Detail và trong audit (`task_state`, `task_finished`).

---

## 13. Phát triển

### Cấu trúc repo

```
aidev/
├── apps/
│   ├── server/        Fastify: REST + SSE, tĩnh hóa apps/web/dist, wiring provider (src/app.ts, routes.ts, providers.ts)
│   └── web/           React + Vite: 5 màn hình (src/pages/*)
├── packages/
│   └── core/          orchestrator, providers (Claude/Codex/Fake, G0), gates, skills, decider, workspace, db, audit
│       ├── src/
│       ├── skills/    skill mẫu được seed vào ~/.aidev/skills
│       └── test/
├── scripts/
│   ├── dev.mjs        `pnpm dev`
│   └── smoke-real.mjs `pnpm smoke:real`
└── docs/              SPEC.md, DECISIONS.md, evidence/
```

### Lệnh thường dùng

```bash
pnpm install
pnpm -r build && pnpm -r test    # tiêu chí của mọi milestone (cũng là: pnpm build && pnpm test)
```

Test tự động chỉ dùng `FakeProvider` hoặc mock SDK; không gọi dịch vụ thật và không cần tài khoản. Server dev dùng `tsx watch` và import `@aidev/core` từ `packages/core/dist`; `pnpm dev` build core một lần khi khởi động, nên khi sửa code trong `packages/core/src` hãy chạy lại `pnpm --filter @aidev/core build` (hoặc khởi động lại `pnpm dev`).

### Tài liệu

- [docs/SPEC.md](docs/SPEC.md): đặc tả và milestone M1 đến M7.
- [docs/DECISIONS.md](docs/DECISIONS.md): mọi quyết định diễn giải, giảm/tăng so với spec (`D-01` đến `D-79`). Khi spec chưa rõ, chọn phương án đơn giản nhất rồi ghi vào đây.
- [docs/evidence/](docs/evidence/) ([README](docs/evidence/README.md)): bằng chứng nghiệm thu M5 (D-14), gồm ảnh chụp từng bước của app thật chạy với FakeProvider trên Linux. Chỉ dùng FakeProvider: không kiểm tra Claude/Codex thật, `gh`, Jev hay hook G0.

---

## 14. Giới hạn đã biết / chưa kiểm chứng

- **Chạy thật với Claude/Codex chưa được kiểm thử tự động.** Phiên phát triển không có tài khoản thật; test dùng FakeProvider và mock SDK. Phần chạy thật chỉ có qua `pnpm smoke:real` do bạn tự chạy; hành vi thực của SDK (sự kiện, thông báo lỗi `auth:`/`quota:`, kiểm tra đăng nhập) có thể khác với giả định trong mock.
- **Windows và macOS chưa được kiểm tra** trong bản build này (chỉ Linux). Code có xử lý riêng cho hai hệ này (kill cây tiến trình bằng `taskkill`, đường dẫn Windows, Keychain của macOS) nhưng chưa được chạy.
- **Schema Jev là giả định** (mục 10, D-31).
- **Dependency của repo đích không được cài tự động** trong worktree (mục 8).
- **`integrity` và G0 là heuristic** (mục 8 và 11).
- Một task chạy tại một thời điểm; API không có xác thực (chỉ localhost).
- Worktree và branch không tự dọn sau khi task kết thúc; xóa thủ công bằng `git worktree remove` và `git branch -D aidev/<taskId>` khi không cần nữa.
- **Ngoài phạm vi MVP** (SPEC §11): đóng gói desktop (Tauri/Electron), nhiều người dùng, chạy song song nhiều task, Jev ở các điểm ngoài 2 điểm nêu trên, chạy gate trong Docker.
