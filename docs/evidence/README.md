# Bằng chứng nghiệm thu M5 (E2E với FakeProvider)

> **Phạm vi:** chỉ FakeProvider (`AIDEV_FAKE`). Agent là kịch bản cố định; gate, git worktree, DB, audit, SSE và UI là thật.
> **Không** kiểm tra Claude/Codex thật, `gh`, Jev, hook G0 (FakeProvider không chạy tool nên denylist không được thực thi), và chỉ chạy trên Linux + Chromium.
> Theo D-14 đây không phải code test tự động: app thật được điều khiển bằng Playwright (script tạm, không nằm trong repo), mỗi ảnh đã được mở ra xem và mô tả lại ở cột "Quan sát".
> **Lưu ý:** sau lượt chạy thứ hai, các điểm nhỏ N1–N6 ở mục "Vấn đề phát hiện" đã được sửa trong code (chỉ đổi hiển thị ở `apps/web`), nhưng ảnh trong thư mục này **chưa** được chụp lại sau lần sửa đó. Ảnh phản ánh bản `f277092`.

## Thông tin chạy

Có hai lượt chạy:

| Lượt | Ngày giờ (UTC) | Code được test | Ghi chú |
|---|---|---|---|
| 1 | 2026-12-01 04:05–04:20 | `8128c2d` | Lượt nghiệm thu đầu tiên, phát hiện 6 lỗi UI (xem "Lỗi của lượt 1"). |
| 2 (hiện tại) | 2026-12-01 04:24–04:30 | `f277092` ("Fix acceptance-run UI defects; warn on uncommitted .aidev…") | Build lại (`pnpm build`), xoá sạch `AIDEV_HOME` và các branch `aidev/*`, chạy lại **toàn bộ** kịch bản A–H và kiểm tra mới (I). Trong lúc chạy HEAD đổi thành `e213034`, commit này chỉ sửa `README.md` gốc, không đổi code app. |

**Mọi ảnh và file JSONL trong thư mục này là của lượt 2** (thay thế tại chỗ, giữ tên file). Bảng bên dưới mô tả lượt 2; ID task là của lượt 2.

| Mục | Giá trị |
|---|---|
| Node | v22 (Linux) |
| Trình duyệt | Chromium của Playwright cài sẵn (`chromium.launch()` mặc định), viewport 1280×800 và 390×844, `deviceScaleFactor: 2` |
| Ảnh | PNG, đã giảm xuống 256 màu (`convert -colors 256 PNG8:`) để nhẹ hơn |

### Lệnh và biến môi trường

```bash
pnpm build

# Server 1 (kịch bản A, C, D, E, I)
env -u TYPESAFE_API_KEY -u TYPESAFE_API_URL -u GH_TOKEN -u GITHUB_TOKEN \
  AIDEV_FAKE=fix-then-pass AIDEV_HOME=<tmp>/home PORT=4791 \
  node apps/server/dist/index.js        # = nội dung của `pnpm start` (apps/server: node dist/index.js)

# Server 2 (kịch bản B, F, G, H) — cùng AIDEV_HOME, đổi mode
env -u TYPESAFE_API_KEY -u TYPESAFE_API_URL -u GH_TOKEN -u GITHUB_TOKEN \
  AIDEV_FAKE=pass AIDEV_HOME=<tmp>/home PORT=4791 node apps/server/dist/index.js
```

- `AIDEV_FAKE_DELAY_MS` để mặc định (300 ms/event). Không bao giờ chạy server thiếu `AIDEV_FAKE`, không chạy `scripts/smoke-real.mjs`. Mọi tiến trình đã được tắt sau khi chạy.
- Lượt 1: lần đầu dùng `nohup pnpm start &` trong shell của công cụ, shell kết thúc gửi SIGTERM làm server chết giữa task; khởi động lại thì task đó thành `FAILED / interrupted` ("server restarted while the task was running") — đúng D-76/D-07. Sau đó server luôn chạy ở chế độ nền của công cụ.

### Repo đích (tạo tạm, mỗi repo có 1 commit; 3 repo đầu có remote `origin` là bare repo local)

Đường dẫn của các repo dài khoảng 100 ký tự (`/tmp/claude-0/-home-user-aidev/<uuid>/scratchpad/m5/<repo>`), đủ để kiểm tra bố cục với đường dẫn dài.

| Repo | Gate quick (`lint`) | Gate full (`test`) |
|---|---|---|
| `demo-app` | `node scripts/lint.mjs` — mọi file trong `src/` phải kết thúc bằng newline; pass | `node scripts/test.mjs` — ngủ 1.5 s rồi kiểm tra `add(2,3)===5`; pass |
| `gate-fix-app` | fail (exit 1, JSON findings) cho tới khi `src/hello.txt` chứa đúng `hello` | như trên |
| `always-fail-app` | luôn exit 1 với cùng một finding `major` | như trên |
| `dirty-app` (I) | bản sao `demo-app`, không có remote, `.aidev/gates.yaml` đã commit **và** có thay đổi chưa commit (thêm 1 dòng comment) | như trên |
| `no-loop-app` (G) | như `demo-app`, `gates.yaml` **không** có `loop.max_iterations`, không có remote | như trên |

`.aidev/gates.yaml` (đã commit) của 3 repo đầu:

```yaml
gates:
  quick: [{ name: lint, run: "node scripts/lint.mjs", timeout: 60 }]
  full:  [{ name: test, run: "node scripts/test.mjs", timeout: 120, retry_on_flaky: 1 }]
  verdict: { max_critical: 0, max_major: 0 }
  pre_pr: { max_diff_lines: 800 }
loop: { max_iterations: 5 }
```

Script gate in ra stdout đúng contract SPEC §5: `{"gate","status","summary","findings":[{file,line,severity,message}]}` và exit 0/1.

### Task đã tạo (lượt 2)

| # | Task id | Repo | Kịch bản | Kết thúc |
|---|---|---|---|---|
| 1 | `mx471b5x08773d` | demo-app | A | PR_CREATED (2 vòng), badge "Branch ready" |
| 2 | `mx472b2u888fa0` | demo-app | C | STOPPED `pr_rejected` |
| 3 | `mx472nsha9a45e` | demo-app | D (bị Stop) | STOPPED `user_stop` |
| 4 | `mx472nybd27771` | demo-app | D (xếp hàng) | PR_CREATED |
| 5 | `mx472ygk9b438d` | gate-fix-app | E1 | PR_CREATED (3 vòng) |
| 6 | `mx4737yp9e388b` | always-fail-app | E2 | FAILED `stuck` |
| 7 | `mx473dcaac2547` | always-fail-app | E3 (max 1) | FAILED `max_iterations` |
| 8 | `mx47407n7c754c` | dirty-app | I | PR_CREATED, link `file://…#aidev/…`, có cảnh báo `.aidev/` |
| 9 | `mx474k5g0f0f3b` | demo-app | B (`pass`) | PR_CREATED |
| 10 | `mx474v5lcb8cfa` | no-loop-app | G | PR_CREATED, link `file://…#aidev/…` (không có remote, đúng D-48) |

---

## A. Luồng chính — `fix-then-pass`, bật duyệt Plan và PR

| Checkpoint | Mong đợi (spec) | Quan sát (lượt 2) | Ảnh | Kết quả |
|---|---|---|---|---|
| A1 Projects | Đăng ký repo theo đường dẫn local (§8.1) | 4 repo trong danh sách với tên, đường dẫn dài, số task; nút "New task"/"Remove" nằm trên một dòng. Đăng ký trùng → thông báo đỏ "this repository is already registered" (409, D-74). | [A1](A1-projects.png), [A1b](A1b-projects-duplicate-409.png) | PASS |
| A2 New Task | Chọn repo, skill/Auto, bật/tắt duyệt Plan và PR, mô tả (§8.2) | Form có Repository, Skill = "Auto (let aidev choose)", Max iterations (trống = default), Description 2 dòng, 2 checkbox duyệt đã bật. | [A2](A2-new-task.png) | PASS |
| A3 Chờ duyệt Plan | `G_PLAN` → chờ duyệt Plan, hiện plan | Badge `AWAITING_PLAN_APPROVAL`; ô "Approve the plan?" hiện plan `1. Add src/hello.txt / 2. Done`, nút Approve / Reject…; timeline: Task created → Planning → Worktree ready → Skill implement-feature (auto) → Claude planning (usage 120/40) → ✅ G_PLAN. | [A3](A3-plan-approval.png) | PASS |
| A4 Sau Approve plan | Timeline stream, vòng 1 có kết quả gate | "ITERATION 1": ✅ G1 (integrity + lint "lint ok (2 files)"), ✅ G2 (test "1 test passed" 1.5 s), Diff "1 file · 1 line" với file mở sẵn (dấu ▼) `+helo`, thẻ "Codex reviewing ●" đang chạy. | [A4](A4-iteration1-gates.png) | PASS |
| A5 Review ❌ rồi vòng 2 | Review fail kèm findings → IMPLEMENTING (§4) | "Review ❌ fail" với `MAJOR Typo: "helo" src/hello.txt:1`; ❌ G3 mở sẵn (▼) và hiện cùng finding; "ITERATION 2" bắt đầu, Claude implementing round 2, commit, G1 chạy lại. Nút "Jump to latest ↓" ở giữa đáy màn hình. | [A5](A5-review-fail-iteration2.png) | PASS |
| A6 Chờ duyệt PR | Diff hiển thị, nút Approve/Reject | Badge "Awaiting PR approval", Iteration 2/5, Branch `aidev/mx471b5x08773d`; ô duyệt PR; diff mới nhất mở sẵn `+hello`, "✅ Finding addressed", "Review ✅ pass". Không có banner cảnh báo (repo sạch). | [A6](A6-pr-approval.png), [A6b](A6b-pr-approval-diff.png) | PASS |
| A7 Sau Approve PR | PR_CREATED, kết quả PR/compare; branch có trên remote, `main` không bị push | `data-state="PR_CREATED"`, badge ghi "Branch ready"; hộp xanh "Branch ready (no pull request was opened): `origin#aidev/mx471b5x08773d`"; cuối timeline: Pull request approved → Branch pushed (compare link) → PR created → "Task finished: Branch ready" (2 iterations). Kiểm tra git ở dưới: đúng. | [A7](A7-pr-created.png), [A7b](A7b-pr-created-timeline-end.png) | PASS |
| A8 Reload | Timeline giống hệt sau reload | Sau khi kết thúc: trước reload 3 section / 46 item / 10 gate-result / 2 finding / 17 entry agent, thứ tự `kind` giống hệt sau reload (`true`). Reload khi đang dừng ở điểm duyệt Plan (task #2): 9 = 9, giống hệt. Reload khi đang stream: trang dựng lại timeline (20 → 25 item vì event mới vẫn đến) và tiếp tục nhận event; không so khớp tuyệt đối được. | [A8](A8-after-reload-full.png) | PASS |

### Kiểm tra git cho A7 (ngoài UI, lượt 2)

```text
$ git -C demo-app-origin.git for-each-ref --format="%(objectname:short) %(refname)"
a8e4851 refs/heads/aidev/mx471b5x08773d
b5153cb refs/heads/main
$ git -C demo-app-origin.git log --oneline main
b5153cb initial commit
$ git -C demo-app-origin.git log --format='%h %s' --name-status aidev/mx471b5x08773d
a8e4851 aidev(mx471b5x08773d): iteration 2
M	src/hello.txt
bd0efd6 aidev(mx471b5x08773d): iteration 1
A	src/hello.txt
b5153cb initial commit
A	.aidev/gates.yaml
A	README.md
A	package.json
$ git -C demo-app-origin.git show aidev/mx471b5x08773d:src/hello.txt
hello
$ git -C demo-app log --oneline -1 main
b5153cb initial commit
$ git -C demo-app status --short   # (rỗng = sạch)
```

→ Branch `aidev/<taskId>` có trên bare remote với 2 commit theo vòng chứa file do fake ghi (`src/hello.txt` = `hello`); `main` trên remote và local vẫn là `b5153cb`, working tree của repo đích không bị đụng.

## B. Tự duyệt — `AIDEV_FAKE=pass`, tắt duyệt

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| B1 | Mặc định tự duyệt toàn bộ → PR_CREATED không cần bấm (§4) | `/api/meta` = `fakeMode: pass`. Sau khi tạo task không có request nào khác GET; không có ô duyệt, không có "Waiting for your approval"; kết thúc sau 1 vòng, Approvals = "automatic", badge "Branch ready", link `origin#aidev/mx474k5g0f0f3b`. | [B1](B1-auto-approve-pr-created.png) | PASS |

## C. Reject Plan có comment → lập lại plan → approve; Reject PR → STOPPED

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| C1 Reject plan | Nhập comment rồi reject | Bấm Reject… hiện ô "What should change in the plan?"; Confirm reject bị khoá khi comment trống (đã kiểm tra). | [C1](C1-reject-plan-comment.png) | PASS |
| C2 Lập plan lại | Quay lại PLANNING, không tính vòng (D-24) | "Plan rejected" kèm comment → Planning → Claude planning lần 2 → ✅ G_PLAN → chờ duyệt lại. Prompt plan lần 2 chứa comment (`true`). | [C2](C2-replanned-after-reject.png) | PASS |
| C3 Reject PR | STOPPED, giữ branch | Badge "Stopped", hộp vàng "Stopped: The PR was rejected (Not now — keep the branch for later.)". Git: branch `aidev/mx472b2u888fa0` còn ở repo đích, không có trên remote. | [C3](C3-reject-pr-stopped.png) | PASS |

## D. Stop task đang chạy; task thứ hai xếp hàng

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| D1 Task 2 xếp hàng | Mỗi lúc chỉ 1 task (§11) | Badge "Queued" (state CREATED, `queued: true`), hộp "Queued: another task is running. Tasks run one at a time." | [D1](D1-second-task-queued.png) | PASS |
| D2 Danh sách task | Thấy task chạy và task chờ | #4 "Queued", #3 "● Implementing", #1 "Branch ready". | [D2](D2-tasks-list-running-and-queued.png) | PASS |
| D3 Nút Stop bận | Nút Stop có trạng thái bận | "Stopping…" và bị khoá. **Lưu ý:** request stop thật xong trong vài ms; script Playwright làm chậm `/stop` 2 s để chụp được trạng thái này. | [D3](D3-stop-busy.png) | PASS |
| D4 STOPPED | Bất kỳ state nào → STOPPED | Do trễ 2 s, stop rơi vào G2: `test` ⚠️ "aborted 1.3 s", "Gate G2 → Stopped · Stopped by the user", "Task finished: Stopped". | [D4](D4-stopped-timeline-end.png) | PASS |
| D5 Task 2 chạy tiếp | Task chờ tự chạy | #4 sang IMPLEMENTING ngay sau khi #3 dừng và kết thúc PR_CREATED. | [D5](D5-tasks-list-after.png) | PASS |

## E. Gate fail và task FAILED

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| E1 Gate quick fail | ❌ gate kèm findings trong timeline | Vòng 1: ❌ G1 — integrity ✅, lint ❌ "spelling check failed · 1 finding" **mở sẵn** với dấu ▼ và hiện `MAJOR expected the word "hello" src/hello.txt:1` → ITERATION 2. Kết thúc PR_CREATED sau 3 vòng. (`details.open = true`, `summary::before = "▼"`.) | [E1](E1-quick-gate-fail-findings.png), [E1b](E1b-gate-findings-expanded.png) | PASS |
| E2 FAILED – kẹt | 2 vòng liên tiếp cùng findings → FAILED, hiện lý do | "Failed: Stuck: the same findings came back twice in a row (same findings in iterations 1 and 2)"; cuối timeline 2 lần ❌ G1 (finding R1 mở sẵn) rồi "Task finished: Failed". | [E2](E2-failed-stuck.png), [E2b](E2b-failed-timeline-end.png) | PASS |
| E3 FAILED – max_iterations | Vượt max_iterations → FAILED | "Iteration 1 / 1", "Failed: Reached the maximum number of iterations (max_iterations=1 reached)". | [E3](E3-failed-max-iterations.png) | PASS |

## F. Audit

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| F1 Lọc theo task | Lọc theo task, repo, thời gian (§8.4) | Chọn task #1: 63 event (tổng 430); link export thành `/api/audit/export?taskId=…`. (Lượt 1 đã kiểm tra thêm lọc repo và lọc thời gian: đúng.) | [F1](F1-audit-filtered-by-task.png) | PASS |
| F2 Export JSONL | Mỗi dòng là JSON; có prompt, event agent, kết quả gate kèm hash script, quyết định duyệt, usage (§9) | 63 dòng (task #1) và 430 dòng (toàn bộ), 0 dòng lỗi. Có `agent_prompt`, `agent_event` (message/tool_call/file_change/usage), `gate_results` với `scriptHash`, `approval` plan + pr, `review`, `diff`, `commit`, `pr_created`, `task_finished`, và **`task_warning`** của task #8. Lượt 1 đã tính lại `scriptHash` của lint theo `hashGateCommand`: khớp. Mẫu: [audit-export-task1.jsonl](audit-export-task1.jsonl). | — | PASS |
| F3 Verify chain | OK | "Hash chain verified: 430 events, no tampering detected." Tính lại ngoài app theo D-44 trên file export toàn bộ: 430/430 hash khớp, 429/429 liên kết `hashPrev` đúng. | [F2](F2-audit-verify-ok.png) | PASS |

## G. Settings

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| G1 Trạng thái đăng nhập, API key | (§8.5) | Claude: "Cannot verify" (Linux, không có `.credentials.json` → `unknown`, đúng D-60). Codex: "Not logged in" kèm hướng dẫn. 3 API key "Not set" (chỉ báo có/không). | [G1](G1-settings-initial.png) | PASS |
| G2 Đổi max_iterations + denylist, còn sau reload | Lưu được | Đặt 3 và 2 regex → saved; reload vẫn đúng; 99 bị chặn "≤ 50". Task mới trên `no-loop-app` hiện "Iteration 1 / 3" (mặc định mới áp dụng không cần restart). Hiệu lực của denylist với G0 không kiểm tra được ở fake mode. | [G2](G2-settings-saved-after-reload.png) | PASS |

## H. Mobile 390 px và dark mode

`document.documentElement.scrollWidth` = `clientWidth` = 390 ở Tasks, Task Detail, Audit, Projects, New task, Settings → không có cuộn ngang cấp trang. Vùng cuộn ngang bên trong còn lại: bảng Tasks (`.scroll-x`, 402/356 px) và khối diff (`pre.diff-body`) — có chủ đích.

| Checkpoint | Quan sát | Ảnh | Kết quả |
|---|---|---|---|
| H1 Tasks (mobile) + nav | Header xuống 2 hàng: "aidev" + FAKE MODE ở trên, 5 mục Tasks / New task / Projects / Audit / Settings ở hàng dưới, đều nằm trong 16–374 px. Chữ "Settings" bị một lớp mờ dần ở mép phải che nhẹ (xem Lỗi mới N2). Bảng Tasks: cột CREATED vẫn bị cắt và cuộn ngang trong bảng. | [H1](H1-mobile-tasks.png) | PASS |
| H2 Task Detail (mobile) | Tiêu đề xuống dòng, badge "Branch ready", meta 2 cột, hộp "Branch ready (no pull request was opened)", timeline đọc được. | [H2](H2-mobile-task-detail.png) | PASS |
| H3 Audit (mobile) | Mỗi event là một khối xếp dọc: dòng 1 `#` + thời gian + task, dòng 2 actor + type, dòng 3 payload; không còn vùng cuộn ngang bên trong; cao 95–177 px tuỳ payload. | [H3](H3-mobile-audit.png) | PASS |
| H4 Projects (mobile) | Đường dẫn dài xuống dòng, nút "New task"/"Remove" nằm dưới, một dòng, cao 41 px (đo DOM). | [H4](H4-mobile-projects.png) | PASS |
| H5 Dark mode Task Detail | Nền tối, chữ sáng, badge "Branch ready", alert/thẻ đổi màu phù hợp. | [H5](H5-dark-task-detail.png) | PASS |

## I. (Mới) Cảnh báo `.aidev/` chưa commit

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| I1 Repo có `.aidev/` chưa commit | Banner cảnh báo màu hổ phách trên Task Detail + audit event `task_warning` | `git status` của `dirty-app`: ` M .aidev/gates.yaml`. Task #8: banner `alert alert-wait` (nền `rgb(255,243,214)`, chữ `rgb(154,103,0)`): "⚠️ \`.aidev/\` has uncommitted changes — the task uses the committed version; uncommitted gates are ignored"; timeline có dòng "Warning: …". Audit: event #339 `system / task_warning` ngay sau `task_created` (#338), trước `task_state` đầu tiên. Task vẫn chạy bình thường tới PR_CREATED. | [I1](I1-aidev-uncommitted-warning.png) | PASS |
| I2 Repo sạch | Không có banner | Task #1 (demo-app sạch): 0 banner `task-warnings`, 0 event `task_warning`. Các task khác cũng không có. | [A6](A6-pr-approval.png) | PASS |

---

## Tổng kết (lượt 2)

| Kịch bản | Kết quả |
|---|---|
| A. Luồng chính, duyệt Plan + PR (gồm kiểm tra git) | PASS |
| B. Tự duyệt | PASS |
| C. Reject plan / Reject PR | PASS |
| D. Stop + xếp hàng | PASS |
| E. Gate fail, FAILED (stuck, max_iterations) | PASS |
| F. Audit lọc / export / verify | PASS |
| G. Settings | PASS |
| H. Mobile + dark | PASS |
| I. Cảnh báo `.aidev/` chưa commit | PASS |

Không có lỗi console/pageerror nào trong mọi phiên trình duyệt; server không trả 5xx.

## Lỗi của lượt 1 — trạng thái sau khi sửa (`f277092`)

| # | Lỗi (lượt 1) | Mức | Trạng thái | Bằng chứng mới |
|---|---|---|---|---|
| 1 | Finding của gate fail bị thu gọn, không có dấu mở rộng | thấp/UX | **Đã sửa** — gate fail mở sẵn, mọi `<details>` có dấu ▶/▼ (gate, file diff, Final output, Prompt, payload audit). | [E1](E1-quick-gate-fail-findings.png), [E1b](E1b-gate-findings-expanded.png), [A5](A5-review-fail-iteration2.png) |
| 2 | Nút trên trang Projects vỡ chữ khi đường dẫn dài | trung bình (mobile) | **Đã sửa** — 1280 px và 390 px đều một dòng, cao 41 px. | [A1](A1-projects.png), [A1b](A1b-projects-duplicate-409.png), [H4](H4-mobile-projects.png) |
| 3 | Bảng Audit trên mobile khó đọc, phải cuộn ngang | thấp | **Đã sửa** — khối xếp dọc gọn, không cuộn ngang bên trong. | [H3](H3-mobile-audit.png) |
| 4 | Nav mobile ẩn Audit/Settings | thấp | **Đã sửa** — 5 mục đều thấy được (hàng thứ hai của header). Còn chi tiết nhỏ N2. | [H1](H1-mobile-tasks.png) |
| 5 | "Jump to latest" đè lên timestamp | thẩm mỹ | **Đã sửa (phần timestamp)** — nút chuyển xuống giữa đáy màn hình, không còn che timestamp (đo DOM: không giao với `time`/`.tl-meta`/nút/link khi chụp A6). Nhưng nó vẫn là nút nổi nên **đè lên phần giữa** của thẻ timeline đang nằm dưới nó (ví dụ giữa thẻ "Claude planning" ở A6, giữa dòng tiêu đề G1 ở A5); nếu có chữ ở giữa thì sẽ bị che. Xem N3. | [A5](A5-review-fail-iteration2.png), [A6](A6-pr-approval.png) |
| 6 | "1 lines" | thẩm mỹ | **Đã sửa** — "1 file · 1 line"; "1 iteration"/"2 iterations", "1 task"/"5 tasks". | [A4](A4-iteration1-gates.png) |
| 7 | (Ghi nhận) badge "PR created" khi không có PR | — | **Đã đổi** — khi kết quả không phải link http(s): badge, danh sách task và thẻ "Task finished" ghi "Branch ready", hộp kết quả ghi "Branch ready (no pull request was opened)"; `data-state` vẫn là `PR_CREATED`. Xem N1 về chỗ còn chưa đồng bộ. | [A7](A7-pr-created.png), [A7b](A7b-pr-created-timeline-end.png), [D2](D2-tasks-list-running-and-queued.png) |

## Vấn đề phát hiện (còn lại / mới ở lượt 2)

N1. **Cách gọi kết quả chưa đồng bộ trong cùng một trang** — mức: thẩm mỹ.
   Tái hiện: chạy A tới cuối → badge và thẻ cuối ghi "Branch ready", nhưng thẻ PR trong timeline vẫn ghi "Branch pushed (compare link)" và dòng chuyển state ghi "Awaiting PR approval → **PR created**" ([A7b](A7b-pr-created-timeline-end.png)). Ngoài ra với remote là đường dẫn local, branch **thật sự đã được push** (xem kiểm tra git), nên "Branch ready (no pull request was opened)" đúng nhưng kém chính xác hơn "Branch pushed"; với repo không có remote (`file://…`, task #8, #10) thì "Branch ready" là đúng.
N2. **Lớp mờ ở mép phải nav mobile che nhẹ chữ "Settings"** — mức: thẩm mỹ.
   Tái hiện: mở bất kỳ trang nào ở 390 px → "Settings" bị làm mờ dần ở 2–3 chữ cuối dù nav không còn tràn (mục cuối kết thúc ở 374 px < 390 px, nav không có vùng cuộn) ([H1](H1-mobile-tasks.png)).
N3. **"Jump to latest" vẫn đè nội dung ở giữa đáy màn hình** — mức: thẩm mỹ (xem lỗi 5).
N4. **Dấu backtick hiện nguyên văn trong cảnh báo** — mức: thẩm mỹ. Banner I1 và dòng "Warning:" hiện "\`.aidev/\`" kèm dấu ` thay vì định dạng code ([I1](I1-aidev-uncommitted-warning.png)).
N5. **Bảng Tasks trên mobile vẫn cắt cột CREATED** (cuộn ngang trong bảng) — mức: thấp; không nằm trong danh sách sửa, không gây cuộn ngang trang ([H1](H1-mobile-tasks.png)).
N6. **Ghi nhận môi trường (không phải lỗi code):** font `system-ui` của máy Linux này hiển thị chuỗi chữ số–x–chữ số trong ID thành dấu nhân, ví dụ "aidev/mx471b5**×**08773d" ở dòng "Worktree ready" và payload audit (font không mono). DOM chứa đúng chữ `x` (đã kiểm tra `textContent`, không có U+00D7), copy ra vẫn đúng; chỉ ảnh hưởng hiển thị. Có thể cân nhắc hiển thị ID bằng font mono hoặc `font-feature-settings: "calt" 0`.

## Những gì không kiểm tra được

- Claude/Codex thật, `gh pr create` (badge "PR created"/"Branch pushed" với link http(s) chỉ được kiểm bằng unit test của repo, không thấy trong UI ở fake mode), Jev (fake mode luôn dùng FallbackDecider, tắt `gh`).
- Hook G0 và denylist trong Settings (FakeProvider không thực thi tool).
- Phần "scrub secrets from gate env" của commit `f277092` không kiểm tra trong lượt này.
- Windows/macOS, Firefox/Safari.
- Trạng thái bận của nút Stop chỉ chụp được khi làm chậm request nhân tạo (D3).
- So sánh timeline "giữa lúc stream" tuyệt đối giống hệt: chỉ so được ở điểm dừng (chờ duyệt) và sau khi kết thúc.
