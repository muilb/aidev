# aidev

Ứng dụng web chạy local giúp tự động hóa vòng phát triển phần mềm trên một git repo:

**Claude implement → gate bằng script → ChatGPT (Codex) review → Claude sửa → lặp đến khi đạt → tạo PR.**

Mỗi người tự cài trên máy mình và dùng phiên đăng nhập (gói subscription) hoặc API key của chính mình. Không có server trung tâm; server của aidev chỉ lắng nghe trên `127.0.0.1`.

> **Trạng thái kiểm chứng.** Toàn bộ luồng đã được chạy thật trên Linux với **agent giả (fake mode)**. Chạy với Claude/Codex thật, `gh`, Jev, guard G0 trong Claude Code thật, Windows và macOS **chưa được kiểm chứng** (mục 14).
>
> Đặc tả: [docs/SPEC.md](docs/SPEC.md). Quyết định diễn giải: [docs/DECISIONS.md](docs/DECISIONS.md) (trích dẫn ở đây dạng `D-nn`). Ảnh nghiệm thu (chỉ fake mode): [docs/evidence/](docs/evidence/).

## Mục lục

1. [Bắt đầu nhanh (5 phút, không cần tài khoản)](#1-bắt-đầu-nhanh-5-phút-không-cần-tài-khoản)
2. [Tổng quan](#2-tổng-quan)
3. [Yêu cầu](#3-yêu-cầu)
4. [Cài đặt và chạy](#4-cài-đặt-và-chạy)
5. [Đăng nhập Claude Code và Codex](#5-đăng-nhập-claude-code-và-codex)
6. [Fake mode](#6-fake-mode)
7. [`pnpm smoke:real`](#7-pnpm-smokereal)
8. [Dùng giao diện](#8-dùng-giao-diện)
9. [Viết gate](#9-viết-gate)
10. [Viết skill](#10-viết-skill)
11. [Jev (tùy chọn)](#11-jev-tùy-chọn)
12. [Mô hình an toàn](#12-mô-hình-an-toàn)
13. [Xử lý sự cố](#13-xử-lý-sự-cố)
14. [Giới hạn đã biết / chưa kiểm chứng](#14-giới-hạn-đã-biết--chưa-kiểm-chứng)
15. [Phát triển](#15-phát-triển)

---

## 1. Bắt đầu nhanh (5 phút, không cần tài khoản)

Cần Node 22 (hoặc 20.19+), pnpm 10 và git (mục 3).

```bash
git clone <url-của-repo-này> aidev
cd aidev
pnpm install
AIDEV_FAKE=pass pnpm dev          # PowerShell: $env:AIDEV_FAKE="pass"; pnpm dev
```

Đợi tới khi thấy cả dòng `VITE ... ready` và `aidev listening on http://127.0.0.1:4317`, rồi mở **http://localhost:5173**. Thanh trên cùng có nhãn **FAKE MODE**: agent là kịch bản giả, không gọi mạng, không tốn token.

Thử một task: tạo một repo git có ít nhất một commit, vào **Projects** nhập đường dẫn tuyệt đối của nó, rồi **New task** → nhập mô tả → **Create task**. Sau vài giây task kết thúc ở `PR_CREATED`; với repo không có remote, trang task ghi **Branch ready: file://…#aidev/<taskId>** (mục 8).

Dùng với Claude/Codex thật: đăng nhập (mục 5) rồi chạy `pnpm dev` **không** có `AIDEV_FAKE`.

---

## 2. Tổng quan

### Vòng lặp

1. Bạn đăng ký một git repo local (**Projects**) và tạo task (**New task**) kèm mô tả.
2. aidev tạo một `git worktree` riêng cho task, trên branch `aidev/<taskId>`.
3. **Claude** lập plan (chỉ đọc: có `Read`, `Glob`, `Grep`, `TodoWrite`, không có `Bash` và không ghi được file, D-89), rồi implement trong worktree.
4. **Gate** (script do bạn viết + gate có sẵn) chạy sau mỗi lần implement. Gate fail thì findings được đưa lại cho Claude.
5. **Codex (GPT)** review diff ở chế độ read-only, trả JSON gồm `verdict` và `findings`. Findings vượt ngưỡng thì quay lại Claude.
6. Khi mọi gate và review đạt, aidev push branch `aidev/<taskId>` và tạo PR bằng `gh` nếu được; không thì trả link compare, hoặc chỉ giữ branch nếu không có remote. PR / link compare dùng **nhánh base là nhánh đang checkout trong repo lúc task bắt đầu** (không cố định `main`; repo ở trạng thái detached HEAD thì để `gh` chọn base mặc định) (D-90). Cả ba trường hợp đều kết thúc ở state `PR_CREATED`; UI ghi rõ kết quả nào (mục 8).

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

### State machine (rút gọn)

```
CREATED → PLANNING → G_PLAN → [chờ duyệt Plan] → IMPLEMENTING → G1 → G2
        → [VERIFYING_FINDINGS] → REVIEWING → G3 → G4 → [chờ duyệt PR] → PR_CREATED

G1, G2, G3, G4 fail ──> quay lại IMPLEMENTING (findings làm prompt cho lần sau)
Bất kỳ state nào ─────> STOPPED (Stop, hoặc Reject PR)
                   └──> FAILED  (hết max_iterations, loop kẹt, lỗi agent, ...)
```

| Gate | Chạy ở | Nội dung |
|---|---|---|
| G_PLAN | sau PLANNING | plan không rỗng và PLANNING không sửa file nào |
| G1 | sau mỗi IMPLEMENTING | `integrity` + các gate `quick` trong `gates.yaml` (+ `extraGates` của skill) |
| G2 | sau G1 | các gate `full` |
| G3 | sau review | đếm findings theo severity so với `verdict.max_critical` / `verdict.max_major` |
| G4 | trước PR | số dòng thay đổi so với `pre_pr.max_diff_lines` |

- Một vòng = một lần IMPLEMENTING. Số vòng tối đa: giá trị của task, nếu không có thì `loop.max_iterations` trong `gates.yaml`, nếu không có thì mặc định trong Settings (ban đầu 5) (D-23, D-24).
- **Vòng không thay đổi gì** (diff đã commit so với điểm bắt đầu rỗng) được tính là một vòng fail với finding `no changes were made`; gate và review bị bỏ qua, và aidev không bao giờ review hay tạo PR với diff rỗng (D-84).
- Loop bị coi là kẹt (`stuck`) khi hai vòng fail liên tiếp có cùng tập findings (D-09).
- Nhiều session chạy song song (D-124): tối đa `maxParallel` (mặc định 2) cùng lúc và tối đa `maxPerProject` (mặc định 1) mỗi project, đổi trong Settings; `providerConcurrency` giới hạn số lượt agent đồng thời theo vendor. Slot trống đi tới session đầu tiên trong hàng đợi có project còn chỗ. Gate `full` của cùng một project không chạy chồng nhau (D-122).
- Mặc định chạy tự động hoàn toàn. Duyệt Plan và duyệt PR là tùy chọn theo từng task.

---

## 3. Yêu cầu

| Thành phần | Yêu cầu |
|---|---|
| Node.js | `^20.19.0 \|\| >=22.12.0` (`engines` ở root; do Vite 8). Không dùng Node 21 (`better-sqlite3` 12 không hỗ trợ). Khuyến nghị Node 22 LTS; đã kiểm tra với 22.23.5 |
| pnpm | 10.x (`packageManager`: `pnpm@10.28.0`). Cài bằng `corepack enable` (có thể cần quyền admin) hoặc `npm install -g pnpm@10` |
| git | Bắt buộc |
| `gh` (GitHub CLI) | Tùy chọn. Có `gh` đã đăng nhập thì aidev tạo PR thật; không thì trả link compare |
| Claude Code CLI / Codex CLI | Chỉ cần để **đăng nhập** bằng subscription (mục 5). Lúc chạy, aidev dùng binary đi kèm SDK trong `node_modules`. Không cần nếu dùng API key hoặc fake mode |

**Hệ điều hành.** Code nhắm tới Windows, macOS, Linux (script của repo viết bằng Node, không dùng cú pháp shell riêng), nhưng **chỉ được chạy thử trên Linux** (mục 14).

**`better-sqlite3`** là native addon. `pnpm install` thường tải binary dựng sẵn; nếu không có cho nền tảng/phiên bản Node của bạn, nó biên dịch từ mã nguồn và cần công cụ build:

- Linux: `sudo apt install build-essential python3` (hoặc tương đương).
- macOS: `xcode-select --install`.
- Windows: Visual Studio Build Tools (workload "Desktop development with C++") và Python.

`pnpm-workspace.yaml` đã cho phép script cài đặt của `better-sqlite3` và `esbuild` (`onlyBuiltDependencies`), nên không cần `pnpm approve-builds`.

---

## 4. Cài đặt và chạy

```bash
git clone <url-của-repo-này> aidev
cd aidev
pnpm install
```

### Chế độ phát triển: `pnpm dev`

```bash
pnpm dev
```

`scripts/dev.mjs` build `@aidev/core` một lần, rồi chạy song song API server (`tsx watch`) và Vite dev server (proxy `/api` sang API server). Ngay sau khi khởi chạy nó in:

```
[dev] API on http://127.0.0.1:4317, web UI on http://localhost:5173 (open this one)
```

Dòng này in ra **trước** khi hai server sẵn sàng; đợi thêm dòng `VITE vX ready` và `aidev listening on http://127.0.0.1:4317` (log JSON), rồi mở **http://localhost:5173**. Kiểm tra nhanh API: `http://127.0.0.1:4317/api/meta` trả `{"name":"aidev","fake":false,"fakeMode":null}` (fake mode: `"fake":true,"fakeMode":"pass"`).

`Ctrl+C` dừng cả hai tiến trình (cả cây tiến trình con). Nếu đang có task chạy, server abort agent và kill cây tiến trình của gate đang chạy, **không** ghi trạng thái cuối cho task; lần khởi động sau task đó thành `FAILED` (`interrupted`) (D-86, D-07). pnpm in thêm `ELIFECYCLE` / `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL ... SIGTERM` lúc dừng; đó là bình thường.

### Chế độ chạy thường: `pnpm build` + `pnpm start`

```bash
pnpm build     # = pnpm -r build (core, server, web)
pnpm start     # node scripts/start.mjs (kiểm tra đã build rồi chạy server)
```

Server phục vụ luôn giao diện đã build (`apps/web/dist`): mở **http://localhost:4317** (hoặc cổng `PORT`). Chưa build thì `pnpm start` báo `aidev is not built yet. Run `pnpm build` first` kèm danh sách file còn thiếu.

### Biến môi trường

| Biến | Dùng ở | Mặc định | Ý nghĩa |
|---|---|---|---|
| `PORT` | server, `pnpm dev` | `4317` | Cổng API (luôn bind `127.0.0.1`). Proxy của Vite dev cũng đọc biến này |
| `AIDEV_DEV_PORT` | `pnpm dev` | `5173` | Cổng Vite dev server (`strictPort`: bị chiếm thì báo lỗi, không tự đổi cổng). Server chấp nhận `Origin` từ cổng này |
| `AIDEV_HOME` | server | `~/.aidev` | Thư mục dữ liệu (DB, worktree, skill) |
| `AIDEV_FAKE` | server | tắt | `pass` hoặc `fix-then-pass`: bật fake mode (mục 6). Giá trị khác làm server không khởi động |
| `AIDEV_FAKE_DELAY_MS` | server | `300` | Độ trễ giữa các event của agent giả (ms) |
| `AIDEV_REVIEWER` | server, smoke:real | `codex` | `codex` hoặc `claude`: ai review. `claude` = chỉ cần Claude Code (mục 5, D-95). Giá trị khác làm server không khởi động; bị bỏ qua ở fake mode |
| `ANTHROPIC_API_KEY` | Claude | – | Dùng API key thay vì đăng nhập (mục 5) |
| `OPENAI_API_KEY` | Codex | – | Như trên cho Codex; truyền vào option `apiKey` của Codex SDK |
| `TYPESAFE_API_KEY`, `TYPESAFE_API_URL` | Jev | – | Jev chỉ bật khi có **cả hai** (mục 11) |
| `AIDEV_SMOKE_CONFIRM` | smoke:real | – | `1` thay cho cờ `--yes` (mục 7) |

aidev cũng nhận biết (để báo trạng thái đăng nhập, hoặc để CLI tương ứng tự dùng): `CLAUDE_CONFIG_DIR` (thay `~/.claude`), `CODEX_HOME` (thay `~/.codex`), `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CODEX_API_KEY`, `CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY`.

Ví dụ đổi cổng: `PORT=4500 AIDEV_DEV_PORT=5600 pnpm dev` (PowerShell: `$env:PORT=4500; $env:AIDEV_DEV_PORT=5600; pnpm dev`).

### Dữ liệu nằm ở đâu

```
~/.aidev/                  (hoặc $AIDEV_HOME)
├── aidev.db               SQLite: projects, tasks, audit_events, settings (+ -wal, -shm)
├── worktrees/<taskId>/    worktree của từng task (không tự xóa)
└── skills/<name>/skill.yaml
    └── .seeded.json       danh sách skill mẫu đã seed (mục 10)
```

API key **không** bao giờ được lưu vào DB; Settings chỉ hiển thị biến môi trường có/không (D-11).

---

## 5. Đăng nhập Claude Code và Codex

aidev **không tự làm OAuth, không đọc, không lưu token**. Nó chạy Claude Code (qua Claude Agent SDK) và Codex CLI (qua Codex SDK); hai công cụ này tự dùng phiên đăng nhập của chúng. Bạn đăng nhập **một lần, ngoài aidev**.

> **Lưu ý điều khoản.** Dùng subscription cho agent chạy tự động có thể bị giới hạn hoặc không được phép theo điều khoản gói Claude / ChatGPT của bạn. aidev không kiểm tra giúp; hãy tự đọc điều khoản, và dùng API key nếu cần.

Các lệnh dưới đây đã được đối chiếu bằng `--help` của CLI đi kèm SDK (Claude Code 2.1.333 trong `@anthropic-ai/claude-agent-sdk` 0.3.333; `codex-cli` 0.172.0). Việc đăng nhập thật **chưa được chạy thử** trong quá trình phát triển.

### Claude Code

1. Cài Claude Code theo tài liệu chính thức (https://code.claude.com/docs) để có lệnh `claude` trên `PATH`. (Binary đi kèm SDK nằm sâu trong `node_modules`, không có trên `PATH`.)
2. Đăng nhập, một trong hai cách:
   - `claude`, rồi gõ `/login` trong phiên tương tác; hoặc
   - `claude auth login` (mặc định dùng gói Claude; `--console` để dùng tài khoản Anthropic Console tính phí API).
3. Kiểm tra: `claude auth status`.

Phiên đăng nhập nằm ở `~/.claude/.credentials.json` (Linux/Windows; hoặc dưới `$CLAUDE_CONFIG_DIR`), hoặc trong Keychain trên macOS. `claude setup-token` tạo token dài hạn (cần gói Claude); nếu dùng cách này, đặt token vào `CLAUDE_CODE_OAUTH_TOKEN` trước khi chạy aidev.

### Codex CLI

1. Cài Codex CLI theo README của `@openai/codex`: `npm install -g @openai/codex`, `brew install --cask codex`, hoặc script cài đặt chính thức. (Gói `@openai/codex` cũng có trong `node_modules` nhưng không nằm trên `PATH`.)
2. Đăng nhập: chạy `codex` rồi chọn **Sign in with ChatGPT** (README của Codex khuyến nghị cách này cho gói Plus/Pro/Business/Edu/Enterprise), hoặc `codex login`. Máy không có trình duyệt: `codex login --device-auth`.
3. Kiểm tra: `codex login status`.

Phiên đăng nhập nằm ở `~/.codex/auth.json` (hoặc `$CODEX_HOME`), hoặc trong keyring của hệ điều hành.

### Chỉ có Claude Code (không có Codex)

Đặt `AIDEV_REVIEWER=claude` trước khi khởi động (`AIDEV_REVIEWER=claude pnpm dev`; PowerShell: `$env:AIDEV_REVIEWER="claude"; pnpm dev`). Khi đó Claude vừa implement vừa review, không cần đăng nhập Codex:

- Reviewer là một phiên Claude **riêng** (không resume phiên của implementer), chỉ có tool đọc (`Read`, `Glob`, `Grep`, `TodoWrite`; không ghi file, không shell), G0 vẫn bật, và trả JSON review theo schema SPEC §4 qua structured output (`outputFormat`).
- Settings hiện "Reviewer: Claude", ô Codex ghi "Not needed"; timeline và audit ghi đúng là Claude (actor `claude`, `role: reviewer` trong payload).
- **Hạn chế:** cùng một model tự review việc của mình là kiểm tra yếu hơn review bởi vendor khác (dễ bỏ sót cùng loại lỗi). Đây là lựa chọn opt-in, lệch khỏi "GPT review" của spec; mặc định vẫn là Codex.

### Thay thế bằng API key

```bash
export ANTHROPIC_API_KEY=sk-ant-...    # Claude
export OPENAI_API_KEY=sk-...           # Codex
pnpm dev
```

Đặt biến **trước khi khởi động** aidev. Key trong môi trường được ưu tiên hơn phiên đăng nhập. Với Codex có thể lưu key vào CLI: `printenv OPENAI_API_KEY | codex login --with-api-key`.

Mỗi tiến trình agent chỉ nhận key của vendor mình (D-65): Claude không nhận `OPENAI_API_KEY`, `CODEX_API_KEY`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN`; Codex không nhận `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN`.

### Settings → Sign-in status

Màn **Settings** gọi `GET /api/auth-status`, chỉ kiểm tra những thứ **không tốn token** (biến môi trường, file đăng nhập, `codex login status`):

| UI hiện | Giá trị API | Nghĩa |
|---|---|---|
| **Logged in** | `ok` | Có vẻ đã đăng nhập: có biến key/token (chỉ hiện tên biến), có file đăng nhập (`.credentials.json`, `auth.json`), trên macOS có tài khoản Claude (Keychain), hoặc `codex login status` báo đã đăng nhập |
| **Not logged in** | `missing` | Không thấy đăng nhập nào. UI gợi ý chạy `claude` / `codex login` |
| **Cannot verify** | `unknown` | Không kiểm tra được: Bedrock/Vertex/Foundry, `apiKeyHelper` hoặc key trong settings của Claude Code, trên Linux/Windows chỉ thấy thông tin tài khoản mà không thấy file credentials, hoặc `codex login status` trả lời lạ |

"Logged in" không đảm bảo token còn hạn. Lỗi xác thực thật chỉ lộ ra khi agent chạy: task `FAILED` với lý do `agent_error` và chi tiết bắt đầu bằng `auth:` (chưa đăng nhập/key sai) hoặc `quota:` (hết hạn mức/rate limit) (D-55).

---

## 6. Fake mode

```bash
AIDEV_FAKE=pass pnpm dev
AIDEV_FAKE=fix-then-pass AIDEV_FAKE_DELAY_MS=500 pnpm dev
# cũng dùng được với: AIDEV_FAKE=pass pnpm start
```

| Kịch bản | Hành vi |
|---|---|
| `pass` | plan → implement (ghi `src/hello.txt`) → review `pass` |
| `fix-then-pass` | vòng 1 ghi `helo`, review trả finding `major` (`Typo: "helo"`); vòng 2 sửa thành `hello`, review `pass` |

**Thật:** gate (kể cả `.aidev/gates.yaml` của repo bạn, `integrity`, G3, G4), git worktree, commit theo vòng, diff, SQLite, audit log, SSE, UI, duyệt Plan/PR.

**Giả hoặc tắt:** Claude và Codex (kịch bản cố định, không gọi mạng, luôn ghi `src/hello.txt`); guard G0 (là hook của Claude Code nên không chạy); Jev (luôn dùng `FallbackDecider`); `gh`. Branch chỉ được push khi remote là đường dẫn local; remote mạng thì không push (D-77).

Gate của repo vẫn chạy thật: nếu gate kiểm tra thứ mà agent giả không tạo ra, task sẽ fail như thật.

---

## 7. `pnpm smoke:real`

Chạy **một task nhỏ end-to-end với Claude và Codex thật** trong một repo git tạm (thư mục tạm của hệ điều hành, có `.aidev/gates.yaml` với một gate Node nhỏ), với worktree, gate và orchestrator thật. Agent được yêu cầu tạo `greeting.txt` chứa đúng một dòng `hello`.

**Lệnh này tốn hạn mức/token thật** (hoặc tín dụng API nếu đặt `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`), không nằm trong `pnpm test` và không chạy trong CI, nên cần xác nhận:

```bash
pnpm build
pnpm smoke:real --yes                      # hoặc: AIDEV_SMOKE_CONFIRM=1 pnpm smoke:real
pnpm smoke:real --yes --keep --timeout-min=15
```

| Tham số | Ý nghĩa |
|---|---|
| `--yes` | Xác nhận dùng tài khoản thật (hoặc `AIDEV_SMOKE_CONFIRM=1`). Thiếu thì thoát với exit code 2 |
| `--keep` | Giữ thư mục tạm (repo + data dir tạm) cả khi thành công |
| `--timeout-min=N` | Timeout mỗi lượt agent, 0 < N ≤ 120, mặc định 10 |

Trình tự: in cảnh báo → kiểm tra đăng nhập (không tốn token; Claude hoặc Codex ở trạng thái `missing` thì thoát với exit code 2 kèm hướng dẫn, `unknown` thì vẫn chạy) → tạo repo tạm và chạy Orchestrator thật tối đa 2 vòng → in từng event (`[state]`, `[claude]`, `[codex]`, `[gate]`, `[review]`, `[git]`, `[pr]`), trạng thái cuối và kết quả kiểm tra audit chain.

Exit code 0 khi task đạt `PR_CREATED` (repo tạm không có remote nên không push; kết quả dạng `file://...#aidev/<taskId>`), 1 trong mọi trường hợp khác (kể cả tham số sai). Thư mục tạm bị xóa khi thành công, được giữ lại (và in đường dẫn) khi thất bại. `Ctrl+C` dừng task. Script dùng data dir tạm riêng, không đụng `~/.aidev`.

> Script này **chưa từng được chạy** trong quá trình phát triển (không có tài khoản thật). Đây là cách đầu tiên để bạn kiểm chứng phần chạy thật.

---

## 8. Dùng giao diện

| Màn hình | Chức năng |
|---|---|
| **Tasks** (`/`) | Danh sách task và trạng thái, cập nhật realtime |
| **New task** (`/new`) | Chọn repo, skill (hoặc **Auto**), số vòng tối đa, mô tả, bật duyệt Plan / duyệt PR |
| **Projects** (`/projects`) | Đăng ký repo theo đường dẫn tuyệt đối; xóa project chưa có task |
| **Audit** (`/audit`) | Lọc theo task, repo, khoảng thời gian; **Export JSONL**; **Verify chain** |
| **Settings** (`/settings`) | Sign-in status của Claude/Codex, API keys (chỉ Set/Not set), Default max iterations (1–50, áp dụng từ task kế tiếp), Extra command denylist cho G0 |

Trang chi tiết task ở `/tasks/<id>`.

### Task đầu tiên

1. **Chuẩn bị repo đích:** thư mục gốc của một repo git có ít nhất một commit. Nếu dùng gate, tạo `.aidev/gates.yaml` (mục 9) và **commit nó**.
2. **Projects** → nhập đường dẫn tuyệt đối (ví dụ `/home/me/code/my-repo`) → thêm. Thư mục con của repo, đường dẫn tương đối, repo chưa có commit, repo đã đăng ký đều bị từ chối kèm lý do (mục 13).
3. **Settings** → Claude và Codex nên ở **Logged in** (fake mode thì bỏ qua bước này).
4. **New task** → chọn repo, viết mô tả, chọn skill hoặc để **Auto** → **Create task**. (Skill Auto không dùng Jev thì chọn theo từ khóa tiếng Anh trong mô tả, mục 10.)
5. Trang task mở ra với **Timeline** theo từng vòng: output của agent, kết quả từng gate (kèm findings), review của Codex, diff. Trạng thái và số vòng (`n / max`) ở đầu trang. Nếu `.aidev/` có thay đổi chưa commit, banner cảnh báo hiện ở đây.

   ![Timeline: vòng 2 sau khi review fail (fake mode)](docs/evidence/A5-review-fail-iteration2.png)
6. Khi task đạt `PR_CREATED`, đầu trang ghi kết quả thực tế:

   | UI hiện | Khi nào |
   |---|---|
   | **PR created** (link) | `gh` tạo được PR |
   | **Branch pushed** | Đã push, không có PR (không có `gh`, `gh` chưa đăng nhập hoặc lỗi). Remote là host web: link compare `https://<host>/<owner>/<repo>/compare/aidev/<taskId>?expand=1`. Remote không đổi được thành URL web (ví dụ bare repo local): chữ `<remote>#aidev/<taskId>`, ví dụ `origin#aidev/...` |
   | **Branch ready** | Không push: repo không có remote, hoặc fake mode với remote mạng. Chữ `file://<repo>#aidev/<taskId>` |

   Chỉ URL bắt đầu bằng `http(s)` mới thành link bấm được (D-79). Branch `aidev/<taskId>` nằm trong repo của bạn; worktree ở `~/.aidev/worktrees/<taskId>`.

   ![Task đạt PR_CREATED trong fake mode](docs/evidence/A7-pr-created.png)

### Duyệt, Stop, khởi động lại

- **Duyệt Plan** (bật ở New task): task dừng ở `AWAITING_PLAN_APPROVAL`. **Approve** để implement; **Reject…** (bắt buộc nhận xét) để Claude lập plan lại theo nhận xét, không tính vào số vòng (D-04).
- **Duyệt PR** (bật ở New task): task dừng ở `AWAITING_PR_APPROVAL` khi mọi gate và review đạt, trước khi push. **Approve** để push/tạo PR; **Reject…** đưa task sang `STOPPED` (`pr_rejected`), giữ branch và worktree.
- **Stop** dừng task (`STOPPED`, `user_stop`) và kill các tiến trình gate đang chạy; dừng task đang xếp hàng cũng cho `STOPPED`. Từ lúc bắt đầu tạo PR, Stop không còn tác dụng (server trả 409) và task đi tiếp tới `PR_CREATED` (D-41). Worktree không bị xóa.
- **Tắt server khi task đang chạy** (`Ctrl+C`/SIGTERM, kể cả đang chờ duyệt): agent bị abort, tiến trình gate bị kill, task không được ghi trạng thái cuối; lần khởi động sau task đó thành `FAILED` (`interrupted`), không tự resume (D-86, D-07). Task còn đang xếp hàng (`CREATED`) được xếp hàng lại và tự chạy.

---

## 9. Viết gate

Gate là các lệnh khai báo trong **`.aidev/gates.yaml`** ở gốc repo đích. Không có file này thì chỉ chạy gate có sẵn: `integrity`, G3 với ngưỡng 0/0, G4 không giới hạn dòng (D-52).

### Quy tắc quan trọng

1. **`.aidev/` phải được commit.** Worktree được tạo từ `HEAD`; file chưa commit (kể cả `gates.yaml`) **không** có trong worktree, task chạy với bản đã commit. Khi tạo task mà `.aidev/` có thay đổi chưa commit (hoặc `gates.yaml` chưa có trong `HEAD`), API trả `warnings`, audit ghi `task_warning` và trang task hiện banner (D-82). Cảnh báo không chặn task.
2. **Agent không được sửa `.aidev/**` và script của gate.** G0 chặn ghi vào `.aidev/**`; gate `integrity` còn so checksum `.aidev/**` và hash các file script mà lệnh gate tham chiếu với lúc bắt đầu task.
3. **`gates.yaml` được đọc một lần lúc bắt đầu task**; sửa giữa chừng không ảnh hưởng task đó.
4. **Schema strict:** key lạ, sai kiểu, hoặc key để trống giá trị (ví dụ `max_diff_lines:` hay `quick:` không có gì phía sau) làm task `FAILED` ngay đầu task (mục 13). Muốn bỏ một mục thì xóa hẳn key đó.
5. Lệnh `run` chạy qua shell của hệ điều hành (`cmd.exe` trên Windows), thư mục làm việc là **worktree**. Để chạy mọi nơi, hãy gọi script Node: `node scripts/check.mjs`.
6. Worktree là checkout mới: **không có `node_modules`** hay thư mục build; aidev không tự cài dependency (D-83). Lệnh gate phải tự cài nếu cần, ví dụ `npm ci && npm test`.
7. **File gate tạo ra bị bỏ sau khi gate chạy.** Sau khi chuỗi gate của một vòng kết thúc — sau G2, hoặc sau G1 nếu G1 fail — (và trước khi tạo PR), aidev chạy `git reset --hard HEAD` + `git clean -fd` trong worktree: mọi thay đổi chưa commit và file chưa theo dõi (báo cáo, file tạm, cache không bị gitignore) bị xóa, và audit ghi `workspace_restored` kèm danh sách. Vì vậy gate được ghi file thoải mái nhưng **không được trông chờ file đó còn lại** cho gate sau hay cho lần chạy sau; file bị gitignore (như `node_modules`) được giữ. Artifact không bao giờ vào commit hay PR (D-85). File do gate `quick` tạo ra vẫn còn khi gate `full` chạy trong cùng vòng (D-91).
8. Gate **không** nhận các biến bí mật `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN` (`SCRUBBED_ENV_VARS` trong `packages/core/src/gates/scriptGate.ts`). Mọi biến khác của tiến trình aidev vẫn được truyền. Gate cần token thì cấp bằng cách khác (file cấu hình của công cụ ngoài `.aidev`, hoặc biến tên khác). Đừng chạy gate không đáng tin.

### Định dạng `.aidev/gates.yaml`

```yaml
gates:
  quick:                                  # G1: sau mỗi lần implement (sau integrity)
    - name: lint
      run: "npm run lint"
      timeout: 60                         # giây; mặc định 600
    - name: typecheck
      run: "node scripts/gate-typecheck.mjs"
      timeout: 120
  full:                                   # G2: sau khi G1 đạt
    - name: test
      run: "npm test"
      timeout: 900
      retry_on_flaky: 1                   # chạy lại tối đa 1 lần nếu fail
  verdict:                                # G3: ngưỡng cho findings của review
    max_critical: 0                       # mặc định 0
    max_major: 0                          # mặc định 0 (minor không giới hạn)
  pre_pr:                                 # G4
    max_diff_lines: 800                   # dòng thêm + xóa; bỏ key = không giới hạn
loop:
  max_iterations: 5                       # số vòng IMPLEMENTING tối đa
```

| Key | Kiểu | Ghi chú |
|---|---|---|
| `gates.quick[]`, `gates.full[]` | danh sách gate | `name` (bắt buộc), `run` (bắt buộc), `timeout` (giây, > 0), `retry_on_flaky` (nguyên ≥ 0) |
| `gates.verdict.max_critical`, `max_major` | nguyên ≥ 0 | Mặc định 0 |
| `gates.pre_pr.max_diff_lines` | nguyên ≥ 0 | Không có key = không giới hạn |
| `loop.max_iterations` | nguyên > 0 | Giá trị của task ghi đè (D-23) |

Mỗi gate còn nhận (B-044): `lock: <tên>` (khóa theo project giữa các session; gate `full` mặc định `project`, gate `quick` không khóa), `parallel: true` (các gate `parallel` liền nhau chạy đồng thời, kết quả giữ thứ tự khai báo) và `cache_inputs: [glob]`. Khóa cache = nội dung các file khớp glob + định nghĩa gate + `scriptHash` + `base_ref` và `changed_files` của ngữ cảnh; chỉ kết quả `pass` được cache (kết quả lấy lại có `cached: true`). `plan` và `review` **không** nằm trong khóa: gate đọc hai trường này từ `AIDEV_CONTEXT` không được khai `cache_inputs`.

### Hợp đồng của gate

**Exit code** quyết định kết quả (trường `status` trong JSON bị bỏ qua, D-50):

| Kết quả lệnh | Ý nghĩa | Xử lý |
|---|---|---|
| exit `0` | pass | |
| exit `2`, hoặc không spawn được lệnh | lỗi môi trường (`env_error`) | Không tính vòng. aidev chạy lại **cả stage** tối đa 2 lần; vẫn lỗi thì task `FAILED` (`gate_env_error`) (D-03, D-21) |
| exit khác (kể cả `127`), bị kill bởi signal, quá `timeout` | fail | Findings đưa lại cho Claude, tính một vòng. `retry_on_flaky` chạy lại khi fail |

**stdout**: một object JSON (toàn bộ stdout, hoặc dòng không rỗng cuối cùng nếu có banner phía trước, ví dụ của `npm run`):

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

- `severity`: `critical` | `major` | `minor`; thiếu hoặc sai thì coi là `major`. `file` thiếu = `""`, `line` thiếu = `0`. Tối đa 200 finding; mỗi message tối đa 20 000 ký tự.
- Gate không pass mà không có finding nào (stdout không phải JSON, hoặc `findings` rỗng): **200 dòng cuối** của output (stdout rồi stderr) trở thành một finding `major`. Output được ghi ra file tạm, nên script gọi `process.exit()` ngay sau khi in không bị mất output (D-72).

**Biến môi trường thêm cho gate:** `AIDEV_TASK_ID`, `AIDEV_ITERATION` (số vòng), `AIDEV_STAGE` (`g1` hoặc `g2`), `AIDEV_GATE` (`name`), `AIDEV_GATE_ATTEMPT` (1, 2, ... khi có `retry_on_flaky`).

### Ví dụ: gate bằng Node

`scripts/gate-forbid-todo.mjs` (không phụ thuộc gói nào): fail nếu file trong `src/` còn chữ `TODO`.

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

Khai báo trong `.aidev/gates.yaml`, rồi **commit** cả script lẫn `gates.yaml`:

```yaml
gates:
  quick:
    - { name: forbid-todo, run: "node scripts/gate-forbid-todo.mjs", timeout: 30 }
```

Ví dụ này đã được chạy qua loader và gate runner thật: có `TODO` → fail với finding `src/...:<dòng>`; sạch → pass; không có `src/` → `env_error` (task sẽ `FAILED` `gate_env_error` sau 3 lần chạy, nên chỉ dùng cho repo có `src/`).

### Viết gate bằng Python

Python là tùy chọn và chỉ dành cho gate bạn tự viết. Với `runtime: python`, aidev tự thêm thư mục `packages/core/gates-py` vào `PYTHONPATH` (đứng trước giá trị sẵn có), nên gate chỉ cần `from aidev_gate import ...`; không có gì được copy vào repo của bạn. Helper chỉ dùng thư viện chuẩn, Python >= 3.8.

```python
# .aidev/gates/no_debug_print.py
from aidev_gate import run, Finding

def check(ctx):
    for f in ctx.changed_files(suffix=".py"):
        for n, line in ctx.added_lines(f):          # chỉ dòng mới thêm
            if "print(" in line and "# noqa" not in line:
                yield Finding(f, n, "minor", "print() còn sót lại")

run("no-debug-print", check)
```

```yaml
gates:
  quick:
    - { name: no-debug-print, run: .aidev/gates/no_debug_print.py, runtime: python }
```

- `ctx` đọc file JSON ở `AIDEV_CONTEXT`: `changed_files(suffix=)`, `added_lines(file)` (dùng `git diff <base_ref>`; khi `base_ref` là null, như trong self-test, mọi dòng của file hiện tại đều tính là mới), cùng `ctx.task`, `ctx.plan`, `ctx.base_ref`, `ctx.worktree`.
- `run` in JSON đúng contract và thoát với 0 (pass), 1 (có finding) hoặc 2 (exception trong `check` hoặc không đọc được ngữ cảnh: `env_error`). Có thêm `fail(name, summary, findings)` và `env_error(name, summary)` để thoát chủ động.

### Gate có sẵn

| Gate | Khi nào | Kiểm tra gì |
|---|---|---|
| **G0** | trong lúc Claude chạy (hook `PreToolUse`) | Chặn lệnh nguy hiểm, ghi ngoài worktree, sửa file được bảo vệ (mục 12) |
| **integrity** | G1, luôn chạy | Xem bên dưới |
| **verdict** (G3) | sau review | Số finding `critical` / `major` của review không vượt ngưỡng; `minor` không giới hạn. Review trả `fail` mà không có finding thì aidev tự thêm một finding `major` (D-36) |
| **diff-size** (G4) | trước PR | Tổng dòng thêm + xóa so với commit gốc không vượt `pre_pr.max_diff_lines` |

**`integrity`** so worktree hiện tại với baseline chụp lúc bắt đầu task. Fail khi:

1. Số test giảm: tổng, hoặc trong bất kỳ file test nào của baseline (file bị xóa/đổi tên tính là mất test).
2. Số marker skip/only/disabled tăng trong file test (`skip`, `only`, `xit`, `fit`, `@Disabled`, `@Ignore`, `#[ignore]`, `t.Skip`, `pytest.mark.skip`...).
3. File cấu hình lint/test bị sửa, thêm hoặc xóa (ESLint, Prettier, Vitest/Jest/Playwright config, `pytest.ini`, `tox.ini`, `.golangci.yml`, ...). `conftest.py`, `vite.config.*`, `setup.cfg`, `jest.setup.*` chỉ được bảo vệ ở gốc repo.
4. Phần test/lint của `package.json` (`scripts`, `jest`, `vitest`, `mocha`, `eslintConfig`, ...) hoặc `pyproject.toml` (`[tool.pytest]`, `[tool.ruff]`, ...) bị đổi. Thêm/bớt dependency thì được.
5. File script mà lệnh gate tham chiếu (`.js .mjs .ts .py .sh .ps1 .bat ...`) bị đổi.
6. Checksum của `.aidev/**` khác lúc bắt đầu task.

**Đây là heuristic.** Đếm test là đếm tĩnh bằng regex sau khi bỏ comment (JS/TS, Python, Go, Java/Kotlin/Scala, C#, Rust, Ruby, PHP, Swift); không chạy test, không hiểu test sinh động (`test.each`, vòng lặp tạo test) và có thể nhận nhầm với cú pháp lạ. File test được nhận theo tên/đường dẫn (`test/`, `__tests__/`, `*.test.*`, `*_test.go`...). Xóa hoặc làm yếu **assertion** mà không đổi số test thì `integrity` không bắt được; đó là việc của review và của bạn (D-02, D-53).

---

## 10. Viết skill

Skill là mẫu prompt/tiêu chí review theo loại công việc: một file `~/.aidev/skills/<name>/skill.yaml` (tên skill = tên thư mục). Server đọc lại thư mục mỗi lần cần, nên skill mới/sửa có hiệu lực cho task kế tiếp mà không cần khởi động lại.

| Field | Bắt buộc | Dùng để |
|---|---|---|
| `description` | có | Hiện ở New task; Jev dùng khi chọn skill Auto |
| `implementPrompt` | có | Đặt ở đầu prompt implement của Claude |
| `reviewCriteria` | có | Đưa vào prompt review của Codex |
| `extraGates` | không (mặc định `[]`) | Gate bổ sung, cùng định dạng `gates.quick`; chạy ở G1 sau các gate `quick` (D-13) |
| `outputFormat` | không | Chèn vào prompt implement của Claude, mô tả cách báo cáo kết quả |

Ví dụ `~/.aidev/skills/refactor-safe/skill.yaml` (đã kiểm tra nạp được bằng loader thật):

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

- `scripts/gate-no-new-deps.mjs` chỉ là tên minh họa: bạn phải tự viết và **commit** nó trong repo đích (gate chạy trong worktree). Nếu file không tồn tại, gate fail ở mọi vòng.
- Skill thiếu field bắt buộc hoặc sai kiểu bị **bỏ qua**, kèm cảnh báo ở `GET /api/skills` (trường `warnings`). Key lạ vẫn nạp nhưng có cảnh báo (D-34).

### Skill có sẵn và seed

`implement-feature` và `fix-bug` nằm ở `packages/core/skills/`. Khi server khởi động, chúng được **copy** vào `~/.aidev/skills/` nếu chưa có (D-34):

- Không bao giờ ghi đè skill đã có: bạn sửa thoải mái.
- Danh sách đã seed lưu ở `~/.aidev/skills/.seeded.json`; skill mẫu bạn đã xóa sẽ **không** bị tạo lại.
- Muốn lấy lại bản gốc: xóa thư mục skill và tên đó trong `.seeded.json` (hoặc xóa cả file), rồi khởi động lại server.

**Skill Auto (không có Jev):** `FallbackDecider` chọn `fix-bug` nếu mô tả chứa từ khóa tiếng Anh như `fix`, `bug`, `crash`, `regression`, `broken`, `exception`, `fail` (kể cả trong từ dài hơn như `debug`); không thì `implement-feature`; thiếu cả hai thì skill đầu tiên theo tên. Không có skill nào thì task chạy không có skill (D-29, D-33). Khi Jev bật (mục 11), Jev chọn trước.

---

## 11. Jev (tùy chọn)

Jev (TypeSafe AI) là bộ ra quyết định phụ gọi qua HTTP. **Mặc định tắt**; app hoạt động đầy đủ với `FallbackDecider`.

**Bật khi:** có **cả** `TYPESAFE_API_KEY` và `TYPESAFE_API_URL`, và URL là `https` (hoặc `http` tới `localhost`/`127.0.0.1`). Thiếu một trong hai hoặc URL không hợp lệ: dùng fallback và key không được gửi đi đâu. Không có URL mặc định. Fake mode luôn tắt Jev.

**Chỉ dùng ở hai chỗ:**

1. Chọn skill khi task để **Auto**.
2. Trước khi gọi lại Codex: kiểm tra từng finding của review trước đã được xử lý chưa (yes/no); còn finding chưa xử lý thì quay lại Claude (vẫn tính một vòng, D-05). Không có Jev thì mọi finding được coi là đã xử lý và Codex review lại.

**Quy tắc:** câu hỏi bằng tiếng Anh, thứ tự phương án xáo trộn, chỉ chấp nhận câu trả lời hợp lệ có `confidence` ≥ 0.8, timeout 15 giây. Hết giờ, lỗi, sai định dạng hoặc confidence thấp: dùng fallback và ghi audit, không làm task fail (D-32, D-35, D-38). Jev không phải lớp bảo mật.

> **Schema request là giả định, chưa kiểm chứng với dịch vụ thật (D-31).** Không truy cập được tài liệu TypeSafe khi viết. Định dạng đang dùng: `POST $TYPESAFE_API_URL`, header `Authorization: Bearer <key>`; body `{ "type": "choice", "question": "...", "options": [{ "id": "...", "text": "..." }] }` hoặc `{ "type": "yes_no", "question": "..." }`; trả lời mong đợi `{ "answer": "...", "confidence": 0..1 }`. Nếu API thật khác, sửa `buildJevRequest` / `parseJevResponse` trong [`packages/core/src/decider/jevAdapter.ts`](packages/core/src/decider/jevAdapter.ts). Khi API trả khác schema, aidev dùng fallback chứ không báo lỗi, nên **Jev sai cấu hình sẽ âm thầm không có tác dụng**; xem trường `source` (`jev` hay `fallback`) của event `skill_selected` / `finding_check` trong Audit.

---

## 12. Mô hình an toàn

- **Worktree riêng cho mỗi task** (`~/.aidev/worktrees/<taskId>`, branch `aidev/<taskId>`). File trong repo gốc không bị sửa; chỉ thêm branch (và thông tin worktree trong `.git`). Commit mỗi vòng với `--no-verify` và tắt ký gpg; danh tính `aidev <aidev@localhost>` chỉ dùng khi repo chưa cấu hình (D-47).
- **Chỉ push `aidev/<taskId>`**, ưu tiên remote `origin`; không bao giờ push `main`/`develop`. Agent không được `git push` (G0 chặn). Link compare không chứa thông tin đăng nhập (D-48).
- **G0 (guard của Claude):** hook `PreToolUse` fail-closed. Claude chạy không người trông (`permissionMode: dontAsk`) chỉ với Read, Glob, Grep, Write, Edit, NotebookEdit, Bash, TodoWrite (+ PowerShell trên Windows); không có WebFetch, Agent, MCP. G0 chặn: lệnh trong denylist (`rm -rf /`, `sudo`, `curl | sh`, `git push`, `git config` ghi, đổi branch...), ghi ngoài worktree, sửa file được bảo vệ (`.aidev/**`, `.git/**`, `.env*`, cấu hình CI, `.claude/**`, `.mcp.json`...), và mọi truy cập vào `~/.aidev` ngoài worktree của task. Settings → **Extra command denylist** thêm regex (một dòng một regex, không phân biệt hoa thường, áp dụng từ lượt agent kế tiếp; regex không hợp lệ hoặc có nguy cơ chạy rất chậm được so khớp như chuỗi thường). Lần chặn được ghi audit (`tool_blocked`) (D-56, D-58, D-62–D-64, D-70).
- **G0 chỉ là best-effort với Bash (D-19).** Chặn ghi ngoài worktree là chắc chắn với Write/Edit; với Bash/PowerShell chỉ là phân tích lệnh + denylist và có thể bị lách. Lớp bắt lại phía sau là `integrity` và checksum `.aidev/**`. **G0 không phải sandbox**: đừng chạy aidev trên máy hoặc repo có dữ liệu mà agent không được phép đụng tới.
- **Codex review read-only:** `sandbox_mode` read-only, `approval_policy=never`, tắt mạng và web search, áp dụng cả khi resume (D-16, D-59, D-68).
- **Audit log** (`audit_events`): chỉ ghi thêm (trigger SQLite chặn UPDATE/DELETE), mỗi dòng có `hash_prev` và `hash` tạo chuỗi hash toàn cục. Ghi prompt, event của agent, tool call bị chặn, kết quả gate (kèm hash script), lần gọi Jev, quyết định duyệt, usage. **Verify chain** (`GET /api/audit/verify`) kiểm tra chuỗi; **Export JSONL** (`GET /api/audit/export`) xuất theo bộ lọc. Không phát hiện được việc xóa các dòng cuối cùng (D-27, D-44).
- **Server chỉ cho localhost.** Bind `127.0.0.1`; từ chối `Host` không phải localhost/127.0.0.1/[::1] (chống DNS rebinding) và request POST/PUT/PATCH/DELETE có `Origin` không phải localhost trên cổng của server hoặc `AIDEV_DEV_PORT` (D-15, D-73). API **không có xác thực**: mọi tiến trình trên máy bạn đều gọi được; đừng đưa ra mạng (reverse proxy, port-forward).
- **Pha plan chỉ đọc (D-89).** Ở pha plan, Claude chỉ có `Read`, `Glob`, `Grep`, `TodoWrite`; `Bash`, `PowerShell` và mọi tool ghi bị tắt. G0 còn chặn các lệnh viết lại lịch sử git (`git stash`, `git commit --amend`, `rebase`, `cherry-pick`, `merge`, `git reset` tới ref khác HEAD) (D-88).
- **Timeout agent:** mỗi lượt agent tối đa 30 phút, quá thì task `FAILED` (`agent_timeout`) (D-18).

---

## 13. Xử lý sự cố

Trang task hiện lý do kết thúc bằng chữ; mã lý do (cột đầu) nằm trong API (`endReason`) và audit (`task_state`, `task_finished`).

| Triệu chứng (UI hiện) | Nguyên nhân và cách xử lý |
|---|---|
| Settings: **Not logged in** | Chưa đăng nhập (mục 5). Đăng nhập rồi tải lại trang |
| Settings: **Cannot verify** | aidev không kiểm tra được (bảng ở mục 5). Thử một task nhỏ; lỗi `auth:` thì đăng nhập lại |
| `agent_error` (*The agent reported an error*), chi tiết bắt đầu `auth:` | Phiên đăng nhập hết hạn hoặc key sai. `claude auth login` / `codex login` hoặc sửa key, rồi tạo task mới |
| `agent_error`, chi tiết bắt đầu `quota:` | Hết hạn mức hoặc bị rate limit. Đợi rồi tạo task mới |
| Projects: `path must be absolute` / `path does not exist` / `path is not a git repository` | Nhập đường dẫn tuyệt đối của thư mục gốc repo |
| Projects: `path must be the repository root (...)` | Bạn nhập thư mục con; dùng đường dẫn trong ngoặc |
| Projects: `repository has no commits yet ...` | `git add -A && git commit -m init` |
| Projects: `this repository is already registered` (409) | Repo đã có trong Projects |
| `config_error` (*Invalid .aidev/gates.yaml or skill file*), chi tiết `.aidev/gates.yaml: invalid config` hoặc `invalid YAML` | `gates.yaml` sai schema (key lạ, sai kiểu, key để trống). Sửa theo dòng `→ at gates.quick[0]...`, **commit**, tạo task mới |
| Banner cảnh báo `.aidev/` ở trang task, hoặc chỉ thấy gate `integrity` | `.aidev/` có thay đổi chưa commit (mục 9). Commit rồi tạo task mới |
| `integrity` fail: `Protected .aidev/** files changed` / `Gate script ... was modified` | Agent (hoặc bạn, trong worktree khi task đang chạy) đã đổi `.aidev/**` hoặc script gate |
| Gate báo `command not found` / thiếu module | Worktree không có `node_modules`; cho lệnh gate tự cài dependency (mục 9) |
| `gate_env_error` (*A gate failed because of the environment*) | Gate trả exit `2` hoặc không spawn được, sau 3 lần chạy. Kiểm tra lệnh `run`, môi trường, quyền chạy script |
| `max_iterations` (*Reached the maximum number of iterations*) | Hết số vòng mà gate/review vẫn fail. Xem findings vòng cuối; tăng số vòng, chia nhỏ task, hoặc sửa mô tả |
| `stuck` (*Stuck: the same findings came back twice in a row*) | Hai vòng liên tiếp cùng tập findings. Làm rõ mô tả hoặc sửa gate |
| `review_parse_error` | Codex không trả JSON review hợp lệ, kể cả sau một lần hỏi lại. Thử lại; kiểm tra đăng nhập Codex |
| `plan_gate_failed` | Plan rỗng, hoặc PLANNING đã sửa file. Tạo task mới (D-22) |
| `agent_timeout` | Một lượt agent quá 30 phút |
| `workspace_error` | Một thao tác git trong worktree lỗi: tạo worktree, commit, restore, HEAD/branch bị đổi, hoặc điểm bắt đầu không còn là tổ tiên của HEAD (D-87, D-88). Xem chi tiết và audit; tạo task mới |
| `pr_error` | Push hoặc tạo PR lỗi (remote từ chối, không có quyền...). Branch `aidev/<taskId>` vẫn nằm ở worktree; sửa remote/quyền rồi tạo task mới hoặc push tay (D-87) |
| Vòng fail với finding `no changes were made` | Agent không sửa file nào. Hai vòng liên tiếp như vậy thành `stuck`. Làm rõ mô tả |
| `interrupted` | Server bị tắt khi task đang chạy. Tạo task mới; worktree cũ vẫn ở `~/.aidev/worktrees/` |
| `internal_error` (khác) | Lỗi thật sự ngoài dự kiến (ví dụ ghi DB). Xem chi tiết và audit; lỗi cấu hình, git và PR có mã riêng ở trên |
| `user_stop` / `pr_rejected` | Bạn bấm Stop / Reject PR. Branch và worktree được giữ |
| Server không lên: `EADDRINUSE` | Cổng `PORT` (mặc định 4317) bị chiếm. Đặt `PORT` khác |
| Vite: `Port 5173 is already in use` | Đặt `AIDEV_DEV_PORT` khác |
| Vite: `Found another Vite dev process for this project` | Đã có một `pnpm dev` khác chạy từ cùng thư mục (dù khác cổng). Tắt nó trước |
| UI báo `forbidden origin` / `forbidden host` | Bạn mở UI bằng host khác localhost hoặc ở cổng không phải `PORT`/`AIDEV_DEV_PORT`. Dùng URL ở mục 4 |
| `AIDEV_FAKE must be one of: pass, fix-then-pass` | Giá trị `AIDEV_FAKE` sai |
| `pnpm start`: `aidev is not built yet` | Chưa chạy `pnpm build` |
| `pnpm install` lỗi biên dịch `better-sqlite3` | Thiếu công cụ build (mục 3) hoặc Node không được hỗ trợ (ví dụ Node 21) |
| Đang `pnpm dev` mà mở `http://localhost:4317` thấy 404 hoặc giao diện cũ | Ở chế độ dev hãy mở cổng Vite (5173). Cổng API chỉ phục vụ bản build trong `apps/web/dist` (nếu có, có thể đã cũ) |

---

## 14. Giới hạn đã biết / chưa kiểm chứng

**Chưa kiểm chứng** (phiên phát triển không có tài khoản thật, chỉ chạy trên Linux):

- **Chạy với Claude và Codex thật.** Chưa từng chạy, kể cả `pnpm smoke:real`. Test tự động chỉ dùng FakeProvider và SDK giả lập; hành vi thực của SDK (event, thông báo lỗi `auth:`/`quota:`, kiểm tra đăng nhập, ưu tiên API key so với đăng nhập) có thể khác giả định. Hướng dẫn đăng nhập ở mục 5 chỉ được đối chiếu với `--help`.
- **Guard G0 trong Claude Code thật.** Logic G0 có unit test, nhưng chưa được chạy như hook của một phiên Claude Code thật (fake mode không chạy G0).
- **`gh` / tạo PR thật và push lên remote mạng.** Chỉ kiểm tra với remote là đường dẫn local và repo không có remote.
- **Jev.** Schema request là giả định (mục 11, D-31); chưa từng gọi dịch vụ thật.
- **Windows và macOS.** Code có xử lý riêng (kill cây tiến trình bằng `taskkill`, đường dẫn Windows, `cmd.exe`, Keychain của macOS) nhưng chưa được chạy.

**Giới hạn theo thiết kế:**

- `integrity` và G0 là heuristic (mục 9, 12); G0 không phải sandbox.
- `AIDEV_REVIEWER=claude`: Claude tự review việc của chính Claude — kiểm tra yếu hơn một vendor khác (D-95).
- Dependency của repo đích không được cài tự động trong worktree (mục 9).
- Một task tại một thời điểm; API không có xác thực (chỉ localhost).
- Worktree và branch không tự dọn. Xóa thủ công khi không cần: `git worktree remove ~/.aidev/worktrees/<taskId>` rồi `git branch -D aidev/<taskId>` (chạy trong repo của bạn).
- Ngoài phạm vi MVP (SPEC §11): đóng gói desktop, nhiều người dùng, chạy song song nhiều task, Jev ngoài 2 điểm nêu trên, chạy gate trong Docker.

---

## 15. Phát triển

```
aidev/
├── apps/
│   ├── server/        Fastify: REST + SSE, phục vụ apps/web/dist, wiring provider (src/app.ts, routes.ts, providers.ts)
│   └── web/           React + Vite (src/pages/*)
├── packages/
│   └── core/          orchestrator, providers (Claude/Codex/Fake, G0), gates, skills, decider, workspace, db, audit
│       ├── src/
│       ├── skills/    skill mẫu được seed vào ~/.aidev/skills
│       └── test/
├── scripts/
│   ├── dev.mjs        pnpm dev
│   └── smoke-real.mjs pnpm smoke:real
└── docs/              SPEC.md, DECISIONS.md, evidence/
```

```bash
pnpm build && pnpm test     # = pnpm -r build && pnpm -r test; tiêu chí của mọi milestone
```

- Test tự động chỉ dùng `FakeProvider` hoặc SDK giả lập; không gọi dịch vụ thật, không cần tài khoản.
- Server dev (`tsx watch`) import `@aidev/core` từ `packages/core/dist`, và `pnpm dev` chỉ build core lúc khởi động. Sửa `packages/core/src` thì chạy `pnpm --filter @aidev/core build` (hoặc khởi động lại `pnpm dev`).
- [docs/DECISIONS.md](docs/DECISIONS.md): mọi quyết định diễn giải và sai khác so với spec (`D-01` đến `D-83`). Khi spec chưa rõ, chọn phương án đơn giản nhất rồi ghi vào đây.
- [docs/evidence/](docs/evidence/) ([README](docs/evidence/README.md)): bằng chứng nghiệm thu M5 (D-14), ảnh chụp app thật chạy với FakeProvider trên Linux; không bao gồm Claude/Codex thật, `gh`, Jev hay G0.
