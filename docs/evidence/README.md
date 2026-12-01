# Bằng chứng nghiệm thu M5 (E2E với FakeProvider)

> **Phạm vi:** chỉ FakeProvider (`AIDEV_FAKE`). Agent là kịch bản cố định; gate, git worktree, DB, audit, SSE và UI là thật.
> **Không** kiểm tra Claude/Codex thật, `gh`, Jev, hook G0 (FakeProvider không chạy tool nên denylist không được thực thi), và chỉ chạy trên Linux.
> Theo D-14 đây không phải code test tự động: app thật được điều khiển bằng Playwright (script tạm, không nằm trong repo), mỗi ảnh đã được mở ra xem và mô tả lại ở cột "Quan sát".

## Thông tin chạy

| Mục | Giá trị |
|---|---|
| Ngày | 2026-12-01 (UTC, khoảng 04:05–04:20) |
| Commit của code được test | `8128c2d` (build lúc bắt đầu). Trong lúc chạy, HEAD đổi thành `25c11aa` — commit này chỉ thêm `README.md` gốc, không đổi code app. |
| Node | v22 (Linux) |
| Trình duyệt | Chromium của Playwright cài sẵn (`chromium.launch()` mặc định), viewport 1280×800 và 390×844, `deviceScaleFactor: 2` |
| Ảnh | PNG, đã giảm xuống 256 màu (`convert -colors 256 PNG8:`) để nhẹ hơn |

### Lệnh và biến môi trường

```bash
pnpm build

# Server 1 (kịch bản A, C, D, E)
env -u TYPESAFE_API_KEY -u TYPESAFE_API_URL -u GH_TOKEN -u GITHUB_TOKEN \
  AIDEV_FAKE=fix-then-pass AIDEV_HOME=<tmp>/home PORT=4791 \
  node apps/server/dist/index.js        # = nội dung của `pnpm start` (apps/server: node dist/index.js)

# Server 2 (kịch bản B, F, G, H) — cùng AIDEV_HOME, đổi mode
env -u TYPESAFE_API_KEY -u TYPESAFE_API_URL -u GH_TOKEN -u GITHUB_TOKEN \
  AIDEV_FAKE=pass AIDEV_HOME=<tmp>/home PORT=4791 node apps/server/dist/index.js
```

- `AIDEV_FAKE_DELAY_MS` để mặc định (300 ms/event). Không bao giờ chạy server thiếu `AIDEV_FAKE`, không chạy `scripts/smoke-real.mjs`. Mọi tiến trình đã được tắt sau khi chạy.
- Lần đầu dùng `nohup pnpm start &` trong shell của công cụ: shell kết thúc gửi SIGTERM làm server chết giữa task. Khởi động lại thì task đó thành `FAILED / interrupted` ("server restarted while the task was running") — đúng D-76/D-07. Sau đó đã xoá `AIDEV_HOME` và chạy lại từ đầu; mọi bằng chứng bên dưới thuộc lần chạy sạch.

### Repo đích (tạo tạm, mỗi repo có 1 commit và remote `origin` là bare repo local)

| Repo | Gate quick (`lint`) | Gate full (`test`) |
|---|---|---|
| `demo-app` | `node scripts/lint.mjs` — mọi file trong `src/` phải kết thúc bằng newline; pass | `node scripts/test.mjs` — ngủ 1.5 s rồi kiểm tra `add(2,3)===5`; pass |
| `gate-fix-app` | fail (exit 1, JSON findings) cho tới khi `src/hello.txt` chứa đúng `hello` | như trên |
| `always-fail-app` | luôn exit 1 với cùng một finding `major` | như trên |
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

### Task đã tạo

| # | Task id | Repo | Kịch bản | Kết thúc |
|---|---|---|---|---|
| 1 | `mx46g61t1b0ab8` | demo-app | A | PR_CREATED (2 vòng) |
| 2 | `mx46j0lr399c9e` | demo-app | C | STOPPED `pr_rejected` |
| 3, 4 | `mx46khlp6ed2a7`, `mx46l4v3002bb3` | demo-app | lần thử D đầu tiên (lỗi script của người test: chọn repo chậm 30 s nên task 1 chạy xong trước khi bấm Stop) | PR_CREATED, không cần bấm gì |
| 5 | `mx46mf9gf7f26c` | demo-app | D (bị Stop) | STOPPED `user_stop` |
| 6 | `mx46mfefaf54c6` | demo-app | D (xếp hàng) | PR_CREATED |
| 7 | `mx46n5x36d501f` | gate-fix-app | E1 | PR_CREATED (3 vòng) |
| 8 | `mx46nffn532fb4` | always-fail-app | E2 | FAILED `stuck` |
| 9 | `mx46nkoh50844d` | always-fail-app | E3 (max 1) | FAILED `max_iterations` |
| 10 | `mx46oo4h776284` | demo-app | B (`pass`) | PR_CREATED |
| 11 | `mx46q8q96521ba` | no-loop-app | G | PR_CREATED, link `file://…#aidev/…` (không có remote, đúng D-48) |

---

## A. Luồng chính — `fix-then-pass`, bật duyệt Plan và PR

| Checkpoint | Mong đợi (spec) | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| A1 Projects | Đăng ký repo theo đường dẫn local (§8.1) | 3 repo hiện trong danh sách với tên, đường dẫn, số task. Đăng ký trùng đường dẫn → thông báo đỏ "this repository is already registered" (409, D-74). | [A1](A1-projects.png), [A1b](A1b-projects-duplicate-409.png) | PASS |
| A2 New Task | Chọn repo, skill/Auto, bật/tắt duyệt Plan và PR, mô tả (§8.2) | Form có Repository, Skill = "Auto (let aidev choose)", Max iterations (trống = default), Description 2 dòng, 2 checkbox duyệt đã bật. | [A2](A2-new-task.png) | PASS |
| A3 Chờ duyệt Plan | `G_PLAN` → chờ duyệt Plan, hiện plan | Badge `AWAITING_PLAN_APPROVAL`; ô "Approve the plan?" hiện plan `1. Add src/hello.txt / 2. Done`, nút Approve / Reject…; timeline: Task created → Planning → Worktree ready trên `aidev/<id>` → Skill implement-feature (auto) → Claude planning (stream, usage 120/40) → ✅ G_PLAN. | [A3](A3-plan-approval.png) | PASS |
| A4 Sau Approve plan | Timeline stream, vòng 1 có kết quả gate | Mục "ITERATION 1": ✅ G1 (integrity + lint "lint ok (2 files)"), ✅ G2 (test "1 test passed" 1.5 s), Diff `+helo`, thẻ "Codex reviewing" có chấm đang chạy (stream live). | [A4](A4-iteration1-gates.png) | PASS |
| A5 Review ❌ rồi vòng 2 | Review fail kèm findings → IMPLEMENTING (§4) | "Review ❌ fail" với finding `MAJOR Typo: "helo" src/hello.txt:1`; ❌ G3 `major=1/0`; mục "ITERATION 2" bắt đầu, Claude implementing round 2, commit, G1 chạy lại. | [A5](A5-review-fail-iteration2.png) | PASS |
| A6 Chờ duyệt PR | Diff hiển thị, nút Approve/Reject | Badge "Awaiting PR approval", Iteration 2/5, Branch `aidev/mx46g61t1b0ab8`; ô duyệt PR; diff mới nhất mở sẵn `+hello`, "✅ Finding addressed: Typo", "Review ✅ pass". | [A6](A6-pr-approval.png), [A6b](A6b-pr-approval-diff.png) | PASS |
| A7 Sau Approve PR | PR_CREATED, kết quả PR/compare; branch có trên remote, `main` không bị push | Badge "PR created", hộp xanh "Branch pushed. Compare link: `origin#aidev/mx46g61t1b0ab8`" (remote là đường dẫn local nên dạng chữ, D-48/D-79); cuối timeline: Pull request approved → Branch pushed → PR created → Task finished (2 iterations). Kiểm tra git ở dưới: đúng. | [A7](A7-pr-created.png), [A7b](A7b-pr-created-timeline-end.png) | PASS |
| A8 Reload | Timeline giống hệt sau reload | Sau khi kết thúc: trước reload 3 section / 46 item / 10 gate-result / 2 finding / 17 entry agent, thứ tự `kind` giống hệt sau reload (so sánh chuỗi → `true`). Reload khi đang dừng ở điểm duyệt Plan (task #2): 9 item trước = 9 item sau, giống hệt. Reload khi đang stream (giữa vòng 1) trang dựng lại được timeline (25 item) và tiếp tục nhận event; không so khớp tuyệt đối được vì event mới vẫn đến. | [A8](A8-after-reload-full.png) | PASS |

### Kiểm tra git cho A7 (ngoài UI)

```text
$ git -C demo-app-origin.git for-each-ref --format="%(objectname:short) %(refname)"
97722e9 refs/heads/aidev/mx46g61t1b0ab8
b5153cb refs/heads/main
$ git -C demo-app-origin.git log --oneline main
b5153cb initial commit
$ git -C demo-app-origin.git log --stat --format='%h %an <%ae> %s' aidev/mx46g61t1b0ab8
97722e9 tester <t@example.com> aidev(mx46g61t1b0ab8): iteration 2
 src/hello.txt | 2 +-
d410b5d tester <t@example.com> aidev(mx46g61t1b0ab8): iteration 1
 src/hello.txt | 1 +
b5153cb tester <t@example.com> initial commit
 (6 file ban đầu)
$ git -C demo-app-origin.git show aidev/mx46g61t1b0ab8:src/hello.txt
hello
$ git -C demo-app log --oneline -1 main        # main của repo đích
b5153cb initial commit
$ git -C demo-app status --short               # rỗng = sạch
```

→ Branch `aidev/<taskId>` có trên bare remote với 2 commit theo vòng chứa file do fake ghi (`src/hello.txt` = `hello`); `main` trên remote và local vẫn là `b5153cb`, working tree của repo đích không bị đụng.

## B. Tự duyệt — `AIDEV_FAKE=pass`, tắt duyệt

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| B1 | Mặc định tự duyệt toàn bộ → PR_CREATED không cần bấm (§4) | `/api/meta` = `fakeMode: pass`. Sau khi tạo task không có request nào khác GET; không có ô duyệt và không có mục "Waiting for your approval"; kết thúc PR_CREATED sau 1 vòng, Approvals = "automatic", link `origin#aidev/mx46oo4h776284`. (Task #3, #4 ở chế độ fix-then-pass, tắt duyệt, cũng tự tới PR_CREATED.) | [B1](B1-auto-approve-pr-created.png) | PASS |

## C. Reject Plan có comment → lập lại plan → approve; Reject PR → STOPPED

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| C1 Reject plan | Nhập comment rồi reject | Bấm Reject… hiện ô "What should change in the plan?"; nút Confirm reject bị khoá khi comment trống (đã kiểm tra), nhập comment rồi xác nhận. | [C1](C1-reject-plan-comment.png) | PASS |
| C2 Lập plan lại | Quay lại PLANNING, không tính vòng (D-24) | Timeline: "Plan rejected" kèm câu trích comment → Awaiting plan approval → Planning → Claude planning lần 2 → ✅ G_PLAN → chờ duyệt lại. Audit: prompt plan lần 2 có chứa comment (`includes('mention the README') = true`). Vòng vẫn là 0 trước khi approve. | [C2](C2-replanned-after-reject.png) | PASS |
| C3 Reject PR | STOPPED, giữ branch | Badge "Stopped", hộp vàng "Stopped: The PR was rejected (Not now — keep the branch for later.)". Git: branch `aidev/mx46j0lr399c9e` và worktree vẫn còn ở repo đích, **không** được push lên remote. | [C3](C3-reject-pr-stopped.png) | PASS |

```text
$ git -C demo-app branch --list 'aidev/*' -v
+ aidev/mx46g61t1b0ab8 97722e9 aidev(mx46g61t1b0ab8): iteration 2
+ aidev/mx46j0lr399c9e b9b25e8 aidev(mx46j0lr399c9e): iteration 2
$ git -C demo-app worktree list
demo-app                       b5153cb [main]
home/worktrees/mx46g61t1b0ab8  97722e9 [aidev/mx46g61t1b0ab8]
home/worktrees/mx46j0lr399c9e  b9b25e8 [aidev/mx46j0lr399c9e]
$ git -C demo-app-origin.git for-each-ref --format='%(refname)'
refs/heads/aidev/mx46g61t1b0ab8
refs/heads/main
```

## D. Stop task đang chạy; task thứ hai xếp hàng

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| D1 Task 2 xếp hàng | Mỗi lúc chỉ 1 task (§11) | Task #6: badge "Queued" (state CREATED, `queued: true`), hộp "Queued: another task is running. Tasks run one at a time.", timeline chỉ có "Task created". | [D1](D1-second-task-queued.png) | PASS |
| D2 Danh sách task | Thấy task chạy và task chờ | #6 "Queued", #5 "● Implementing". | [D2](D2-tasks-list-running-and-queued.png) | PASS |
| D3 Nút Stop bận | Nút Stop có trạng thái bận | Nút đổi thành "Stopping…" và bị khoá. **Lưu ý:** request stop thật trả về trong vài ms, nên để chụp được trạng thái này, script Playwright đã làm chậm request `/stop` 2 s (route interception). | [D3](D3-stop-busy.png) | PASS |
| D4 STOPPED | Bất kỳ state nào → STOPPED | Bấm khi đang IMPLEMENTING; do trễ 2 s, stop rơi vào G2: gate `test` hiện ⚠️ "aborted 1.3 s", "Gate G2 → Stopped · Stopped by the user", "Task finished: Stopped". | [D4](D4-stopped-timeline-end.png) | PASS |
| D5 Task 2 chạy tiếp | Task chờ tự chạy sau khi task trước dừng | Ngay sau khi #5 dừng, #6 sang IMPLEMENTING (`queued: false`) và kết thúc PR_CREATED. | [D5](D5-tasks-list-after.png) | PASS |

## E. Gate fail và task FAILED

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| E1 Gate quick fail | ❌ gate kèm findings trong timeline, findings làm prompt cho vòng sau | Vòng 1: ❌ G1 (integrity ✅, lint ❌ "spelling check failed · 1 finding") → ITERATION 2. Task kết thúc PR_CREATED sau 3 vòng (gate fail → sửa → review fail → sửa → pass). **Finding mặc định bị thu gọn**, chỉ hiện "1 finding"; phải bấm vào dòng mới thấy `MAJOR expected the word "hello" src/hello.txt:1` (xem Vấn đề #1). | [E1](E1-quick-gate-fail-findings.png), [E1b](E1b-gate-findings-expanded.png) | PASS (có lỗi nhỏ #1) |
| E2 FAILED – kẹt | 2 vòng liên tiếp cùng findings → FAILED, hiện lý do | Badge "Failed", hộp đỏ "Failed: Stuck: the same findings came back twice in a row (same findings in iterations 1 and 2)"; cuối timeline 2 lần ❌ G1 "style rule R1 violated" rồi "Task finished: Failed". | [E2](E2-failed-stuck.png), [E2b](E2b-failed-timeline-end.png) | PASS |
| E3 FAILED – max_iterations | Vượt max_iterations → FAILED | Max iterations = 1 trên form: "Iteration 1 / 1", "Failed: Reached the maximum number of iterations (max_iterations=1 reached)". | [E3](E3-failed-max-iterations.png) | PASS |

## F. Audit

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| F1 Lọc theo task | Lọc theo task, repo, thời gian (§8.4) | Chọn task #1: 63 event (tổng 486), mọi dòng thuộc `mx46g61t`; link export đổi thành `/api/audit/export?taskId=…`. Thêm (không chụp): lọc repo `gate-fix-app` → 67 event, chỉ 1 task; lọc From 04:15 → 70 event, thời gian trên trang nằm trong khoảng 04:15:23–04:16:38. | [F1](F1-audit-filtered-by-task.png) | PASS |
| F2 Export JSONL | Mỗi dòng là JSON; có prompt, event agent, kết quả gate kèm hash script, quyết định duyệt, usage (§9) | File tải về `aidev-audit.jsonl`: 63 dòng (lọc task) và 486 dòng (toàn bộ), **0 dòng lỗi parse**. Có `agent_prompt` (claude ×3, codex ×2), `agent_event` (message, tool_call, file_change, usage 120/40, 300/150, 500/60…), `gate_results` với `scriptHash` (builtin:* và sha256 cho `lint`/`test`), `approval` plan + pr, `review`, `diff`, `commit`, `pr_created`, `task_finished` (tổng usage implementer/reviewer). `scriptHash` của lint = `9e70746b…` khớp với tính lại theo `hashGateCommand` (lệnh + nội dung file script). Mẫu: [audit-export-task1.jsonl](audit-export-task1.jsonl). | — | PASS |
| F3 Verify chain | OK | "Hash chain verified: 486 events, no tampering detected." Tính lại ngoài app theo D-44 trên file export toàn bộ: 486/486 hash khớp, 485/485 liên kết `hashPrev` đúng, dòng đầu `hashPrev` = 64 số 0. | [F2](F2-audit-verify-ok.png) | PASS |

## G. Settings

| Checkpoint | Mong đợi | Quan sát | Ảnh | Kết quả |
|---|---|---|---|---|
| G1 Trạng thái đăng nhập, API key | Claude/Codex: kiểm tra được hay không; key tùy chọn (§8.5) | Claude: "Cannot verify" — "Claude Code account info found, but no stored credentials could be checked" (Linux, không có `.credentials.json` → `unknown`, đúng D-60). Codex: "Not logged in" kèm hướng dẫn `codex login`. API key: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY` đều "Not set" (chỉ báo có/không, không lộ giá trị). | [G1](G1-settings-initial.png) | PASS |
| G2 Đổi max_iterations + denylist, còn sau reload | Lưu được | Đặt 3 và 2 regex `terraform\s+destroy`, `kubectl\s+delete` → "saved"; reload trang vẫn là 3 và 2 dòng đó; `/api/settings` trả đúng. Nhập 99 → trình duyệt chặn "Value must be less than or equal to 50". Task mới trên `no-loop-app` (gates.yaml không có `loop`) hiện "Iteration 1 / 3" → mặc định mới được áp dụng mà không cần restart (D-23, D-75). Hiệu lực của denylist với G0 **không kiểm tra được** ở fake mode. | [G2](G2-settings-saved-after-reload.png) | PASS |

## H. Mobile 390 px và dark mode

Đo `document.documentElement.scrollWidth` = `clientWidth` = 390 ở Tasks, Task Detail, Audit, Projects, New task, Settings → **không có cuộn ngang cấp trang**. Phần tràn chỉ nằm trong vùng cuộn riêng (`nav` có `overflow-x: auto`; bảng trong `.scroll-x`).

| Checkpoint | Quan sát | Ảnh | Kết quả |
|---|---|---|---|
| H1 Tasks (mobile) | Bảng xuống dòng tốt, cột CREATED bị cắt và cuộn ngang trong bảng. Thanh nav: chỉ thấy Tasks / New task / Projects (chữ "Projects" bị badge FAKE MODE che một phần); Audit, Settings nằm ngoài, phải vuốt ngang nav (xem Vấn đề #4). | [H1](H1-mobile-tasks.png) | PASS (có lỗi nhỏ #4) |
| H2 Task Detail (mobile) | Tiêu đề xuống dòng, badge dưới tiêu đề, meta 2 cột, hộp compare link, timeline đọc được; diff cuộn ngang trong khung riêng. | [H2](H2-mobile-task-detail.png) | PASS |
| H3 Audit (mobile) | Bộ lọc xếp dọc, nút xuống dòng gọn. Bảng: mỗi dòng rất cao, gần như trống (payload bị ép ở cột ngoài màn hình), phải cuộn ngang trong bảng để đọc payload (Vấn đề #3). | [H3](H3-mobile-audit.png) | PASS (có lỗi #3) |
| H4 Projects (mobile, thêm) | Nút "New task"/"Remove" bị ép còn 1–2 ký tự mỗi dòng ("N/e/w/ta/sk", "R/e/m/o/v/e") (Vấn đề #2). | [H4](H4-mobile-projects.png) | FAIL (bố cục) |
| H5 Dark mode Task Detail | Nền `rgb(15,18,24)`, chữ sáng, badge/alert/thẻ gate đổi màu phù hợp, tương phản tốt; không còn khối nền trắng. | [H5](H5-dark-task-detail.png) | PASS |

---

## Tổng kết

| Kịch bản | Kết quả |
|---|---|
| A. Luồng chính, duyệt Plan + PR | PASS |
| B. Tự duyệt | PASS |
| C. Reject plan / Reject PR | PASS |
| D. Stop + xếp hàng | PASS |
| E. Gate fail, FAILED (stuck, max_iterations) | PASS (lỗi nhỏ #1) |
| F. Audit lọc / export / verify | PASS |
| G. Settings | PASS |
| H. Mobile + dark | PASS cho Tasks, Task Detail, Audit (không cuộn ngang trang); trang Projects trên mobile có lỗi bố cục #2 |

Không có lỗi console/pageerror nào trong mọi phiên trình duyệt. Server không trả 5xx.

## Vấn đề phát hiện

1. **Finding của gate fail bị thu gọn, không có dấu mở rộng** — mức: thấp/UX (liên quan §8.3 "gate ✅/❌ kèm findings").
   Tái hiện: chạy repo có gate quick fail (E1) → mở Task Detail → thẻ ❌ G1 chỉ hiện "lint spelling check failed · 1 finding". Finding nằm trong `<details>` đóng sẵn; `summary` dùng `display:flex` nên không hiện mũi tên ▶. Người dùng phải đoán để bấm vào dòng. (Finding của *review* thì hiện sẵn.) Gợi ý: mở sẵn khi status=fail hoặc hiện dấu ▶.
2. **Nút trên trang Projects bị vỡ khi đường dẫn dài** — mức: trung bình trên mobile, thấp trên desktop.
   Tái hiện: đăng ký repo có đường dẫn dài → 1280 px: nút "Remove" của dòng `always-fail-app` xuống dòng thành "Remov / e", "New / task" ([A1b](A1b-projects-duplicate-409.png)); 390 px: hai nút bị ép còn 1–2 ký tự mỗi dòng ([H4](H4-mobile-projects.png)). Nút cần `white-space: nowrap`/`flex-shrink: 0` hoặc xếp xuống dưới trên màn hẹp.
3. **Bảng Audit trên mobile khó đọc** — mức: thấp.
   Tái hiện: mở `/audit` ở 390 px → mỗi dòng cao ~180 px gần như trống, cột Task/Payload nằm ngoài màn hình, phải cuộn ngang trong bảng ([H3](H3-mobile-audit.png)). Không gây cuộn ngang trang.
4. **Thanh nav mobile ẩn Audit/Settings** — mức: thấp/thẩm mỹ.
   Tái hiện: mở bất kỳ trang nào ở 390 px → chỉ thấy Tasks/New task/Projects, chữ "Projects" bị badge FAKE MODE cắt; Audit và Settings chỉ tới được bằng cách vuốt ngang nav, không có dấu hiệu cuộn ([H1](H1-mobile-tasks.png)). Chức năng vẫn dùng được.
5. **Nút "Jump to latest ↓" đè lên mốc thời gian** — mức: thẩm mỹ.
   Tái hiện: trong lúc task đang chạy, cuộn lên trên → nút nổi ở góc phải dưới che một phần timestamp của thẻ timeline ([A5](A5-review-fail-iteration2.png), [A6](A6-pr-approval.png)).
6. **Chữ số nhiều "1 lines"** — mức: thẩm mỹ. Header thẻ Diff ghi "1 file · 1 lines" ([A4](A4-iteration1-gates.png)).
7. **Ghi nhận (không chắc là lỗi):** badge "PR created" và state `PR_CREATED` vẫn được dùng khi kết quả chỉ là `origin#aidev/<id>` (remote là đường dẫn local, không có link). Hộp kết quả ghi đúng "Branch pushed. Compare link:", nên chỉ là cách gọi tên theo state của spec.

## Những gì không kiểm tra được

- Claude/Codex thật, `gh pr create`, Jev (fake mode luôn dùng FallbackDecider, tắt `gh`).
- Hook G0 và denylist trong Settings (FakeProvider không thực thi tool).
- Windows/macOS, Firefox/Safari.
- Trạng thái bận của nút Stop chỉ chụp được khi làm chậm request nhân tạo (D3).
- So sánh timeline "giữa lúc stream" tuyệt đối giống hệt: chỉ so được ở điểm dừng (chờ duyệt) và sau khi kết thúc.
