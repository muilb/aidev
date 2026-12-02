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

## Bổ sung khi làm M6 (Decider, skill)

- **D-31 — Schema Jev là giả định.** Không truy cập được tài liệu TypeSafe (proxy 403). Schema giả định (`{answer, confidence∈[0,1]}`, Bearer auth) gói trong `decider/jevAdapter.ts`. Không có URL mặc định: `JevDecider` chỉ bật khi có cả `TYPESAFE_API_KEY` và `TYPESAFE_API_URL` (https, hoặc http trên localhost); ngược lại dùng fallback và key không bị gửi đi đâu.
- **D-32 — Gọi Jev.** Timeout 15s (race với fetch), abort/timeout/lỗi → fallback. Khi kiểm tra finding: đưa hunk của file có finding lên đầu rồi cắt 8000 ký tự; file của finding không có trong diff → bỏ qua Jev.
- **D-33 — Quy tắc fallback chọn skill.** Từ khóa dạng fix*, *bug*, crash, regression, broken, exception, fail* → `fix-bug`; còn lại `implement-feature`; rồi tới skill đầu tiên.
- **D-34 — Skill.** Tên skill = tên thư mục. Key lạ vẫn nạp nhưng có cảnh báo; skill sai schema bị bỏ qua kèm cảnh báo. Seed skill mẫu ghi dấu vào `<skills>/.seeded.json`, không ghi đè và không tạo lại skill người dùng đã xóa.
- **D-35 — Chấp nhận câu trả lời Jev.** Chỉ khi hợp lệ, confidence trong [0,1] và ≥ 0.8. API key giữ trong field `#private`.

## Bổ sung khi làm M3 (Workspace)

- **D-46 — Worktree.** Nằm ở `<AIDEV_HOME>/worktrees/<taskId>`; `baseRef` lưu dạng sha; `repoPath` phải là thư mục gốc của repo. File chưa commit (kể cả `.aidev/`) không được mang sang worktree → `.aidev/gates.yaml` phải được commit.
- **D-47 — Commit và diff.** Commit theo vòng dùng `--no-verify` và tắt gpgsign (gate mới là lớp kiểm tra); chỉ dùng danh tính `aidev <aidev@localhost>` khi repo chưa cấu hình. `diff` chạy `git add -A` trong worktree; rename tính là xóa + thêm. HEAD của worktree không phải `aidev/<taskId>` → commit/PR báo lỗi.
- **D-48 — PR.** Chỉ push `aidev/<taskId>`, ưu tiên remote `origin`. `gh` lỗi sau khi push → trả link compare kèm `note`. Link compare không bao giờ chứa thông tin đăng nhập; remote không phân tích được → `<remote>#<branch>`. Không có remote → không push, trả `file://<repo>#aidev/<taskId>`.
- **D-49 — Chạy git.** Môi trường sạch (bỏ các biến `GIT_*` chuyển hướng repo), không hỏi tương tác, ssh BatchMode, timeout 120s (local) / 300s (mạng), hỗ trợ abort.

## Bổ sung khi làm M2 (Gate)

- **D-50 — Exit code.** Chỉ exit 2 là `env_error`; mọi exit khác 0 (kể cả 127, bị kill) là `fail`; không spawn được là `env_error`. Exit code quyết định trạng thái, `status` trong JSON bị bỏ qua. JSON đọc từ toàn bộ stdout hoặc dòng không rỗng cuối cùng.
- **D-51 — Timeout và retry.** Timeout tính là `fail` (mặc định 600s). `retry_on_flaky` chỉ chạy lại khi `fail`.
- **D-52 — Mặc định khi thiếu gates.yaml.** G3: max_critical 0, max_major 0. G4: không giới hạn. gates.yaml sai schema (schema strict) → task FAILED. Cấu hình đọc một lần lúc bắt đầu task.
- **D-53 — Chi tiết integrity (heuristic).** Đếm test và marker skip theo ngôn ngữ, sau khi bỏ comment. Fail khi: một file test baseline mất test (file bị xóa/đổi tên tính là mất), tổng giảm, hoặc marker skip/only/disabled tăng. File cấu hình lint/test nhận theo tên (một số tên như `conftest.py`, `vite.config.*` chỉ bảo vệ ở gốc repo). Trong `package.json`/`pyproject.toml` chỉ bảo vệ phần test/lint (`scripts`, `jest`, `vitest`…, `[tool.pytest]`…), dependency được đổi. File script mà lệnh gate tham chiếu được băm lúc bắt đầu task và không được đổi. `.aidev/**` băm trực tiếp theo thư mục.
- **D-53b — Tiến trình gate.** Gate chạy trong process group riêng; tiến trình nền còn sót sau khi gate thoát bị kill sau 1.5s và giữ exit code thật. Stop/abort kill cả cây tiến trình; gate chưa chạy báo `env_error` "aborted". Giới hạn: 200 finding, 20 KB mỗi message.

## Bổ sung khi làm M4 (ClaudeProvider, CodexProvider, G0)

- **D-54 — Phiên bản SDK và xác thực.** `@anthropic-ai/claude-agent-sdk` 0.3.333 (engines `node >=18.14`, kèm binary Claude Code theo nền tảng qua optionalDependencies; peer `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`, `zod ^4` do pnpm tự cài) và `@openai/codex-sdk` 0.172.0 (engines `node >=18`, phụ thuộc `@openai/codex` chứa binary CLI). Cả hai giữ được Node 20+. App không đọc/lưu token: Claude dùng đúng cơ chế của Claude Code (đăng nhập sẵn có, hoặc `ANTHROPIC_API_KEY` trong env — env được kế thừa nguyên vẹn). Codex dùng đăng nhập Codex CLI; nếu có `OPENAI_API_KEY` trong env thì truyền vào option `apiKey` của SDK (SDK đặt thành `CODEX_API_KEY` cho tiến trình CLI) — key có trong env thì được ưu tiên hơn đăng nhập, giống Claude Code.
- **D-55 — Phân loại lỗi agent.** Union `AgentEvent` cố định nên loại lỗi nằm ở tiền tố của `error.message`: `quota:` (rate limit, hết usage, billing — nhận từ `SDKAssistantMessage.error`, `rate_limit_event` bị `rejected`, hoặc theo text), `auth:` (chưa đăng nhập / key sai). Orchestrator vẫn xử lý như D-30 (FAILED `agent_error`); UI/smoke script đọc tiền tố. Abort luôn cho `{type:'error', message:'aborted'}` giống FakeProvider.
- **D-56 — Báo cáo tool call bị G0 chặn.** Không đổi union: hook phát thêm một event `tool_call` cùng `name`, `input = { blocked: true, gate: 'G0', rule: 'denylist'|'outside_worktree'|'protected_path', ruleId?, path?, reason, toolUseId?, input: <input gốc> }`; helper `isBlockedToolCall()`. Tool call gốc (từ message assistant) vẫn được phát trước đó; `file_change` chỉ phát khi `tool_result` của Write/Edit/NotebookEdit thành công, nên call bị chặn không sinh `file_change`. Hook trả `permissionDecision: 'deny'` kèm lý do cho model; matcher không có `matcher` (mọi tool) và `onFailure: 'block'` (hook lỗi → chặn).
- **D-57 — Option chạy không người trông của Claude.** `permissionMode: 'dontAsk'` + `tools` = `allowedTools` = Read, Glob, Grep, Write, Edit, NotebookEdit, Bash, TodoWrite (+ PowerShell trên Windows) + `permissionPrompts: 'none'`: không bao giờ chờ duyệt, ngoài danh sách thì bị từ chối (không có Agent/WebFetch/MCP). Không dùng `bypassPermissions` (tắt cả kiểm tra của Claude Code, bị từ chối khi chạy root). Phase `plan` (D-26) thêm `disallowedTools` = các tool ghi file. `settingSources` để mặc định (như CLI). Abort: `abortController` của SDK + `Query.close()` ngay khi signal abort, và `close()` trong `finally`. Usage = tổng `modelUsage` của result (input tính cả cache read/creation), không có thì lấy `result.usage`.
- **D-58 — Chi tiết G0.** Denylist là regex (chuỗi từ Settings = regex không phân biệt hoa thường), có danh sách mặc định (`rm -rf /`/`~`, `--no-preserve-root`, `git push` tới main/master/develop, force push, `git config --global`, curl|sh và biến thể, PowerShell iwr|iex, sudo/doas/su/runas, mkfs/format, dd ra thiết bị, fork bomb, shutdown, xoá ổ đĩa Windows). Đường dẫn được bảo vệ (glob, so với worktree): `.aidev/**`, `.git/**`, `**/.env*`, cấu hình CI (`.github/**`, `.gitlab-ci.yml`, `.gitlab/**`, `.circleci/**`, `Jenkinsfile`, `.travis.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.buildkite/**`, `.drone.yml`, `.woodpecker*`, `appveyor.yml`) và `.claude/settings*.json`. Tool ghi file: đường dẫn được giải từng đoạn qua realpath (symlink rồi mới tới `..`, như OS), so với realpath của worktree; phân biệt hoa thường trên Linux, không phân biệt trên macOS/Windows (đổi được). Bash/PowerShell (best-effort, D-19): tách lệnh theo `;`/`&&`/`||`/`|`, theo dõi `cd`, xét đích redirect và đối số của các lệnh ghi file (rm, mv, cp, tee, touch, sed -i, git rm/checkout/restore…, cmdlet PowerShell); `~`/`$HOME` được mở rộng, biến khác thì bỏ qua; `/dev/null` (và `NUL`/`$null`) được phép; xoá chính thư mục gốc worktree bị chặn. Đọc file không bị chặn.
- **D-59 — CodexProvider.** `sandboxMode: 'read-only'` (mặc định, D-16), `approvalPolicy: 'never'`, `networkAccessEnabled: false`, `webSearchMode: 'disabled'`, `workingDirectory` = worktree. Prompt có marker phase `review` → `outputSchema` = schema JSON của SPEC §4 (strict: mọi field required, `additionalProperties: false`); orchestrator vẫn parse như cũ. Event `error` cấp stream của Codex không kết thúc lượt (CLI báo "Reconnecting… n/5" ở đây; `run()` của SDK cũng bỏ qua) — chỉ `turn.failed`, CLI thoát lỗi, hoặc thiếu `turn.completed` mới thành `error`. `command_execution`/`mcp_tool_call`/`web_search` → một `tool_call` mỗi item; `file_change` hoàn tất → `file_change`; reasoning/todo bị bỏ.
- **D-60 — Trạng thái đăng nhập (Settings).** Không tốn token: env key (chỉ báo tên biến, không bao giờ trả giá trị); Claude: `$CLAUDE_CONFIG_DIR|~/.claude/.credentials.json` → `ok`; chỉ có `oauthAccount` trong `.claude.json` → `ok` trên macOS (Keychain) / `unknown` nơi khác; Bedrock/Vertex/Foundry → `unknown`. Codex: `$CODEX_HOME|~/.codex/auth.json` → `ok`, không thì chạy `codex login status` (CLI cài kèm SDK, timeout 10s, output không được chuyển tiếp vì có thể chứa key đã che). `ok` chỉ có nghĩa "có vẻ đã đăng nhập", không kiểm tra token còn hạn.
- **D-61 — `pnpm smoke:real`.** `scripts/smoke-real.mjs` dùng `packages/core/dist` (cần `pnpm build`), kiểm tra đăng nhập trước (thiếu → exit 2 kèm hướng dẫn; `--skip-auth-check` để thử vẫn chạy), tạo repo git tạm có `.aidev/gates.yaml` với một gate Node nhỏ, chạy Orchestrator thật (ClaudeProvider, CodexProvider, ScriptGateRunner, GitWorkspace, FallbackDecider), in event và trạng thái cuối, exit 0 khi PR_CREATED (không có remote → link `file://`, không push). Không nằm trong `pnpm -r test`.

## Sửa sau review chéo M4

- **D-62 — G0 dựa trên token.** Lệnh shell được lex (`providers/shellLex.ts`: quote, escape, `;`/`&&`/`||`/`|`, redirect kể cả `>&file`, heredoc bị bỏ qua, comment, `$(…)`/backtick/`<(…)`). Rule mặc định là hàm xét từ ở vị trí lệnh (sau khi bỏ gán biến, từ khoá, wrapper như `env`/`nohup`/`timeout`/`xargs`), không xét text thô → chuỗi trong quote, commit message, pattern grep, thân heredoc không kích hoạt. Chuỗi `sh|bash|zsh -c`, `eval`, `pwsh -Command`, `cmd /c` và nội dung substitution được kiểm tra đệ quy (tối đa 4 tầng). Pipe vào shell chặn khi shell đọc stdin; `python|node|… ` chỉ khi không đối số hoặc `-`. Chạy output của substitution (`$(curl …)`, `bash <(…)`) bị chặn. Lệnh dài hơn 20 000 ký tự bị chặn. Thay đổi so với D-58: không còn regex mặc định (hết rủi ro ReDoS); mọi dạng `git push` đều bị chặn.
- **D-63 — Chi tiết đích ghi của shell.** cp/rsync/ln/install chỉ xét đích (toán hạng cuối hoặc `-t`/`--target-directory`); mv xét cả nguồn (bị xoá). Thêm `curl -o`, `wget -O/-P`, `tar -C` (và `-f` khi tạo), `unzip -d`, `sort -o`, `dd of=` (`of=/dev/null` được phép). `find … -delete`/`-exec rm|mv|…` bị chặn khi gốc tìm kiếm là gốc worktree, chứa đường dẫn được bảo vệ, hoặc nằm ngoài (thu hẹp gốc thì được). `xargs rm|mv|…` luôn bị chặn. Glob có thể khớp tên được bảo vệ *đang tồn tại* (`.a*`, `.??*`, `.*`) bị chặn (`*` không khớp tên bắt đầu bằng dấu chấm). Regex người dùng (Settings) chạy trên text của từng lệnh (đã lex), cắt 2 000 ký tự; pattern có quantifier lồng nhau hoặc backreference, hoặc không hợp lệ, được so khớp nguyên văn.
- **D-64 — Git, MCP, settings.** Chặn thay đổi trạng thái dùng chung với repo chính: `git config` ghi (đọc `--get`/`-l`/`key` một mình thì được), `-c core.*|alias.*|credential.*|…`, `--git-dir`/`--work-tree`, `update-ref`, `symbolic-ref`, `worktree`, `branch -f/-D/-m/-M/-c/-u`, `remote add/set-url/remove/rename`, `switch`, `checkout` sang branch/commit (`checkout -- <paths>` hoặc chỉ đường dẫn tồn tại thì được), `reflog expire/delete`, `gc --prune`, `prune`, `tag -d/-f`, `push`. Tool `mcp__*` bị G0 từ chối; Claude chạy với `mcpServers: {}` + `strictMcpConfig: true`. `settingSources: ['user','project']` (bỏ `local`): giữ được đăng nhập dạng `apiKeyHelper`/`env` trong settings và CLAUDE.md; settings không mở rộng được quyền vì `tools` giới hạn tập tool, MCP bị bỏ qua và G0 vẫn chạy.
- **D-65 — Lọc env của tiến trình agent.** Claude không nhận `OPENAI_API_KEY`, `CODEX_API_KEY`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN`. Codex (option `env` của SDK) không nhận `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `TYPESAFE_*`, `GH_TOKEN`, `GITHUB_TOKEN`.
- **D-66 — Usage theo lượt.** `modelUsage` của result là cộng dồn cả session (kể cả khi resume) nên không dùng; usage = tổng `message.usage` của các message assistant trong lượt, mỗi `message.id` tính một lần (message stream lặp id); không có thì dùng `result.usage`. Input gồm cả cache read/creation.
- **D-67 — Lỗi.** Mã 429/401 chỉ tính khi đi cùng `status`/`http`/`error`/`code` hoặc "Too Many Requests"/"Unauthorized"; bỏ từ "billing" đơn lẻ. Gợi ý quota từ `rate_limit_event` bị xoá khi có event `allowed` sau đó; gợi ý chỉ sống trong một lượt. Thông điệp lỗi và stderr được che key/token (`sk-…`, `ghp_…`, JWT, `Bearer …`, `token=…`…).
- **D-68 — Codex read-only hai lớp.** Ngoài `sandboxMode` của thread, `config` của `Codex` đặt `sandbox_mode` và `approval_policy="never"` (→ `--config`), áp dụng cả khi `resumeThread`.
- **D-69 — Audit tool bị chặn.** `file_change` không bao giờ phát cho `tool_use_id` mà hook G0 đã từ chối (không dựa vào `is_error`). Orchestrator ghi thêm event `tool_blocked` (`name`, `blocked` = input có marker) bên cạnh `agent_event` để lọc được.
- **D-70 — Bảo vệ dữ liệu app và Windows.** Mọi tool/lệnh chạm vào `aidevHome()` (DB, worktree khác) ngoài worktree của task bị chặn, kể cả đọc. Thêm vào danh sách bảo vệ: `.claude/**`, `.mcp.json`, `.husky/**`, `.gitmodules`; ngoại lệ `.env.example|.env.sample|.env.template`. Đường dẫn file tool được trim và mở rộng `~`. Symlink (kể cả treo) được theo qua `lstat`/`readlink`. Windows: bỏ dấu chấm/khoảng trắng cuối và hậu tố `:stream` mỗi đoạn; `C:x` (tương đối theo ổ) bị chặn; `\\?\C:\` được chuẩn hoá; `/c/...` (Git Bash) hiểu là `C:\...`; Bash dùng escape backslash, PowerShell thì không.
- **D-71 — authStatus và smoke.** Tìm CLI Codex bằng `require.resolve.paths` + `createRequire` (không dùng `import.meta.resolve`, chạy trên mọi Node 20). `apiKeyHelper` hoặc key/token trong `env` của settings Claude → `unknown`. `smoke:real` bỏ `--skip-auth-check`, kiểm tra `--timeout-min` (0–120), in cảnh báo dùng tài khoản thật và chỉ chạy khi có `--yes` hoặc `AIDEV_SMOKE_CONFIRM=1`.

## Bổ sung khi làm M5 (server, UI) và sửa gate

- **D-72 — Output của gate ghi ra file tạm.** stdout/stderr của gate ghi vào file tạm thay vì pipe: script Node in rồi gọi `process.exit()` không còn mất output, tiến trình nền không giữ được luồng đọc. `output` = stdout rồi stderr, mỗi phần giữ tối đa 10 MB cuối.
- **D-73 — Chặn Host/Origin.** Ngoài D-15: từ chối `Host` không phải localhost (chống DNS rebinding). `Origin` chỉ chấp nhận localhost/127.0.0.1/[::1] trên cổng của server hoặc cổng Vite dev (`AIDEV_DEV_PORT`, mặc định 5173). Thiếu `Origin` thì cho qua (curl, test).
- **D-74 — Project.** Đăng ký cần đường dẫn tuyệt đối là gốc repo và có ít nhất 1 commit; trùng → 409. Không xóa được project đã có task (giữ lịch sử).
- **D-75 — Settings.** Lưu trong bảng `settings` (key/value) do server quản lý. Denylist là danh sách regex (tối đa 100 mục, mỗi mục ≤ 200 ký tự) cộng thêm vào denylist mặc định của G0. `defaultMaxIterations` 1–50, áp dụng từ task kế tiếp.
- **D-76 — SSE.** `/api/tasks/:id/events` phát lại từ audit log rồi nối live, id của event là audit id (`Last-Event-ID`/`?since=`); server tự đóng stream sau `task_finished`. Tắt server khi task đang chạy: không gọi stop, lần khởi động sau `recover()` đánh dấu FAILED `interrupted` (D-07).
- **D-77 — Fake mode (`AIDEV_FAKE=pass|fix-then-pass`).** Agent là FakeProvider (mới cho từng task); gate, git, DB, audit là thật. Luôn dùng `FallbackDecider`, tắt `gh`, chỉ push khi remote là đường dẫn local; remote mạng thì không push.
- **D-78 — Audit export.** Dựng trong bộ nhớ (không stream) để không khóa kết nối SQLite của orchestrator.
- **D-79 — Link PR trong UI.** Chỉ hiển thị thành link khi bắt đầu bằng http(s); kết quả dạng `origin#branch` / `file://…` hiển thị dạng chữ.

## Bổ sung sau lượt nghiệm thu

- **D-80 — Phiên bản Node thực tế.** `engines` là `^20.19.0 || >=22.12.0` (Vite 8 yêu cầu; `better-sqlite3` 12 không hỗ trợ Node 21).
- **D-81 — Môi trường của gate.** Tiến trình gate không nhận các biến chứa bí mật (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `TYPESAFE_API_KEY`, `TYPESAFE_API_URL`, `GH_TOKEN`, `GITHUB_TOKEN`).
- **D-82 — Cảnh báo `.aidev/` chưa commit.** Khi tạo task, nếu `.aidev/` của repo có thay đổi chưa commit thì API trả `warnings` và UI hiển thị; task vẫn dùng bản đã commit (D-46).
- **D-83 — Worktree không có dependency.** Worktree mới không có `node_modules`; lệnh gate phải tự cài dependency nếu cần (ví dụ `npm ci && npm test`).

## Sửa sau review tích hợp

- **D-84 — Vòng không thay đổi gì.** Sau IMPLEMENTING, nếu diff đã commit so với `baseRef` rỗng → vòng fail với finding "no changes were made" (bỏ qua gate/review), theo luật vòng/kẹt thông thường. Không bao giờ review hay tạo PR với diff rỗng.
- **D-85 — File do gate tạo ra.** `diff()` chỉ tính thay đổi đã commit (`baseRef..HEAD`). `Workspace.restore?()` (`git reset --hard HEAD` + `git clean -fd`, không `-x` nên giữ file bị ignore) được gọi sau mỗi lần chạy G1/G2 và trước khi tạo PR; audit `workspace_restored` liệt kê file bị bỏ khi khác rỗng. `createPullRequest` không tự commit nữa (cây bẩn thì restore trước).
- **D-86 — Tắt orchestrator.** `shutdown()` abort task đang chạy, dispose gate session (giết cây tiến trình gate), không ghi trạng thái cuối và không chạy task mới; lần khởi động sau `recover()` đánh dấu `interrupted`.
- **D-87 — Lý do kết thúc.** Thêm `config_error` (gates.yaml/skill không hợp lệ), `workspace_error` (lỗi git: tạo worktree, commit, restore, HEAD lệch, baseRef không còn là tổ tiên), `pr_error` (push/tạo PR). `internal_error` chỉ cho lỗi ngoài dự kiến. Danh sách xuất ra ở `END_REASONS`.
- **D-88 — Lịch sử git.** G0 chặn `git stash` (trừ `list`/`show`), `git reset` tới thứ khác HEAD (cho phép `git reset`, `--hard`, `-- <paths>`, `HEAD <paths>`), `git commit --amend`, `rebase`, `cherry-pick`, `merge`. Trước mỗi commit của vòng, kiểm tra `baseRef` vẫn là tổ tiên của HEAD, nếu không → `workspace_error`.
- **D-89 — Tool khi lập plan.** Pha plan của Claude chỉ có `Read`, `Glob`, `Grep`, `TodoWrite` (`tools`/`allowedTools`); `Bash`, `PowerShell` và tool ghi nằm trong `disallowedTools`.
- **D-90 — Nhánh base của PR.** `WorkspaceHandle.baseBranch` = nhánh đang checkout ở repo khi tạo worktree (hoặc `baseRef` nếu là tên nhánh; không có khi detached). Dùng cho `gh pr create --base` và link `compare/<base>...<branch>?expand=1`.
- **D-91 — Thời điểm restore (sửa D-85).** Không restore giữa G1 và G2 khi G1 pass (gate `full` có thể cần output của gate `quick`, ví dụ `build/`). Restore một lần khi chuỗi gate của vòng kết thúc: sau G2 (pass hoặc fail), hoặc sau G1 nếu G1 fail; luôn trước lượt agent kế tiếp / review / PR.
- **D-92 — Shutdown khi đang tạo PR.** Nếu bước PR đã bắt đầu (cùng điều kiện với D-41), `shutdown()` không abort mà chờ tối đa `shutdownPrWaitMs` (mặc định 30 s); xong thì task kết thúc bình thường (PR_CREATED), quá hạn thì abort như thường.
- **D-93 — Nhánh base không có trên remote.** Trước khi dùng `baseBranch` cho `--base` / link compare, kiểm tra bằng `git ls-remote --heads <remote> <base>`; không có thì bỏ base (gh tự chọn mặc định, link compare không có base).
- **D-94 — G0 chặn `git pull`.** Mọi dạng `git pull` bị chặn (merge/rebase lịch sử remote); `git fetch` vẫn được phép.

- **D-95 — Reviewer là Claude (opt-in).** `AIDEV_REVIEWER=claude` (mặc định `codex`; giá trị khác → server không khởi động; fake mode bỏ qua) cho Claude làm reviewer, cho người chỉ có Claude Code. Lệch khỏi "GPT review" của SPEC, chỉ khi người dùng bật; yếu hơn vì cùng vendor tự review. Prompt phase `review` của `ClaudeProvider`: chỉ tool đọc (như phase plan), write tool + Bash/PowerShell trong `disallowedTools`, G0 vẫn gắn, `outputFormat: {type:'json_schema', schema}` với schema SPEC §4 (`finalText` = `JSON.stringify(result.structured_output)` khi có). Phiên reviewer độc lập: lần review đầu không resume, lần thử lại khi parse lỗi resume phiên của chính reviewer. Audit: `actor` = vendor thực chạy (`claude`/`codex`, lấy từ `provider.id`); FakeProvider giữ ánh xạ theo vai trò của D-27; payload có `role` + `providerId` (event `review` cũng có). Định dạng hash không đổi. `/api/meta` trả `reviewer`; UI hiện tên reviewer thật.

- **D-96 — `AgentRunInput.model`/`effort` (B-001, mở rộng SPEC §3).** `AgentRunInput` thêm `model?` và `effort?` (chuỗi tự do); phần còn lại của interface không đổi. Provider dùng `input.model ?? options.model`. Effort Claude chỉ truyền khi thuộc `EffortLevel` của SDK đã cài (`low|medium|high|xhigh|max`); Codex map sang `modelReasoningEffort` khi thuộc `ModelReasoningEffort` của SDK. Giá trị lạ bị bỏ qua (không lỗi), khi đó dùng giá trị của constructor như cũ.
- **D-97 — Lỗi model không dùng được (B-003, mở rộng D-30, D-55).** Thêm loại lỗi tiền tố `model:` (phân loại sau `quota`/`auth`, regex không neo đầu chuỗi vì message có tiền tố vendor, ví dụ ``codex: Project `…` does not have access to model `gpt-5.4` ``). Thêm `end_reason` `model_unavailable`: lỗi agent có tiền tố `model:` → FAILED/`model_unavailable`; quota/auth vẫn là `agent_error`. `end_detail` là message nguyên văn đã redact (chứa tên model; `extractModelName` trích được).
