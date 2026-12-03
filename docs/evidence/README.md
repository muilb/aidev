# Bằng chứng UI (fake mode)

> **Phạm vi:** chỉ FakeProvider (`AIDEV_FAKE`). Agent là kịch bản cố định; gate, git worktree, DB, audit, SSE, scheduler, board và UI là thật.
> **Không** kiểm tra Claude/Codex/Copilot thật, `gh`, Jev (fake mode luôn dùng FallbackDecider), hook G0 (FakeProvider không chạy tool), và chỉ chạy trên Linux + Chromium.
> Theo D-14 đây không phải code test tự động: app thật được điều khiển bằng Playwright (script tạm nằm ngoài repo), mỗi ảnh đã được mở ra xem. Không có script nào trong repo.

## Thông tin chụp

| Mục | Giá trị |
|---|---|
| Ngày chụp | 2026-12-02 (UTC; vì chạy qua nửa đêm UTC nên một số timestamp trong ảnh là "Dec 3, 2026") |
| Commit được chụp | `da5f8fc` ("Merge remote-tracking branch 'origin/main' into claude/beautiful-brown-birasu", gồm M1–M9 `759e75e`) |
| Trình duyệt | Chromium của Playwright, viewport 1280×800 (một số ảnh 1280×900) hoặc 390×844 (mobile), `deviceScaleFactor: 2` |
| Ảnh | PNG, đã giảm xuống 256 màu (`convert -colors 256 PNG8:`); tổng thư mục khoảng 13 MB |
| Build | `pnpm install && pnpm -r build`; chạy `node apps/server/dist/index.js` (server phục vụ luôn `apps/web/dist`) |

Hai lượt chạy server (cùng commit, `AIDEV_HOME` riêng trong thư mục tạm, không dùng `~/.aidev`):

| Server | Lệnh | Dùng cho |
|---|---|---|
| 1 | `AIDEV_FAKE=fix-then-pass PORT=4801`, `maxParallel=1` (đặt ở Settings) | A, C, D, E, F, G1, H, I (cần review fail và hàng đợi) |
| 2 | `AIDEV_FAKE=pass AIDEV_FAKE_DELAY_MS=500 AIDEV_FAKE_UNAVAILABLE=claude-fable-5 AIDEV_COORDINATOR_DEBOUNCE_MS=1500 PORT=4801`, Settings: `maxParallel=3`, `maxPerProject=2`, `coordinatorEnabled=true` | B, G2, J–U |

Các biến `TYPESAFE_*`, `GH_TOKEN`, `GITHUB_TOKEN` được bỏ khỏi môi trường server. Không chạy `smoke:real`.

Repo đích (tạo tạm, mỗi repo 1 commit, không có remote nên kết quả là "Branch ready", `file://…#aidev/<id>`): `demo-app`, `second-app` (gate lint/test luôn pass), `gate-fix-app` (lint fail tới khi `src/hello.txt` = `hello`), `always-fail-app` (lint luôn fail cùng một finding), `dirty-app` (`.aidev/gates.yaml` có thay đổi chưa commit), `no-loop-app`. Với N: `demo-app` và `second-app` có thêm fixture `.aidev/gates/fixtures/lint/{pass,fail}`; lint của `second-app` fail khi có `bad.txt`, lint của `demo-app` luôn pass (nên fixture `fail` bị báo sai, có chủ đích).

Cách điều khiển: tạo project/session bằng API khi chỉ cần chuẩn bị dữ liệu, còn mọi thao tác được chụp (Approve, Reject, Stop, Resume, Fork, form, chọn flow, tick reviewer, Approve đề xuất coordinator…) đều bấm trên UI.

## Kịch bản và ảnh

### A. Luồng chính (`fix-then-pass`, duyệt Plan và PR)

| Ảnh | Mô tả |
|---|---|
| [A1-projects](A1-projects.png), [A1b](A1b-projects-duplicate-409.png) | Danh sách project; đăng ký trùng đường dẫn báo "already registered" (409, lỗi console 409 là có chủ đích) |
| [A2-new-task](A2-new-task.png) | Form New session đầy đủ (skill, flow, agents, token budget, approvals) |
| [A3-plan-approval](A3-plan-approval.png) | Chờ duyệt Plan: stepper, khối "Approve the plan?", tab inspector |
| [A4-iteration1-gates](A4-iteration1-gates.png) | Vòng 1: diff `+helo`, G1 pass, review đang chạy |
| [A5-review-fail-iteration2](A5-review-fail-iteration2.png) | Review ❌ fail, G3 verdict fail, vòng 2 bắt đầu |
| [A6-pr-approval](A6-pr-approval.png), [A6b](A6b-pr-approval-diff.png) | Chờ duyệt PR (cuối timeline, rồi đầu trang với inspector Diff) |
| [A7-pr-created](A7-pr-created.png), [A7b](A7b-pr-created-timeline-end.png) | Kết thúc "Branch ready", cuối timeline |
| [A8-after-reload-full](A8-after-reload-full.png) | Sau reload (full page) timeline dựng lại |

### B–I. Các kịch bản cũ

| Ảnh | Mô tả |
|---|---|
| [B1](B1-auto-approve-pr-created.png) | Server 2 (`pass`), không bật duyệt: tự chạy tới "Branch ready", Approvals = automatic |
| [C1](C1-reject-plan-comment.png), [C2](C2-replanned-after-reject.png), [C3](C3-reject-pr-stopped.png) | Reject Plan kèm comment, lập plan lại ("Plan rejected" + comment), Reject PR → Stopped (nay có thêm nút Resume from review / implement) |
| [D1](D1-second-task-queued.png), [D2](D2-tasks-list-running-and-queued.png), [D3](D3-stop-busy.png), [D4](D4-stopped-timeline-end.png), [D5](D5-tasks-list-after.png) | `maxParallel=1`: session thứ hai "Queued"; Stop ở trạng thái "Stopping…" (request `/stop` bị làm chậm 2 s bằng route Playwright); Stopped; session chờ tự chạy tiếp |
| [E1](E1-quick-gate-fail-findings.png) | gate-fix-app: ❌ G1 lint, vòng 2 (ảnh chụp lúc vòng 2 đang chạy) |
| [E2](E2-failed-stuck.png), [E2b](E2b-failed-timeline-end.png) | always-fail-app: Failed "Stuck…" với thẻ lỗi có Resume from implement |
| [E3](E3-failed-max-iterations.png) | `maxIterations=1` → Failed "Reached the maximum number of iterations" |
| [F1](F1-audit-filtered-by-task.png), [F2](F2-audit-verify-ok.png) | Audit lọc theo session; "Hash chain verified: 474 events" |
| [G1](G1-settings-initial.png) | Settings (full page): đăng nhập Claude/Codex/Copilot, API key, Models, Coordinator, defaults |
| [G2](G2-settings-saved-after-reload.png) | max iterations = 3 và denylist 2 dòng còn nguyên sau reload (sau đó đã trả về mặc định) |
| [H1](H1-mobile-tasks.png)–[H4](H4-mobile-projects.png), [H5](H5-dark-task-detail.png) | Mobile 390 px (Sessions + "Needs you", Session detail, Audit, Projects) và dark mode; `scrollWidth = clientWidth = 390` ở cả 4 trang mobile |
| [I1](I1-aidev-uncommitted-warning.png) | `.aidev/` có thay đổi chưa commit → banner hổ phách (nay `.aidev/` hiện dạng code) |

`audit-export-task1.jsonl`: export JSONL của session B1 (35 dòng) từ `/api/audit/export?taskId=…`.

### Màn hình mới (M1–M9)

| Nhóm | Ảnh | Mô tả |
|---|---|---|
| **J. Sidebar song song + Needs you** (M3) | [J1](J1-sessions-needs-you.png), [J2](J2-sidebar-parallel-slots.png), [J3](J3-sessions-table-filtered.png) | Trang Sessions với khối "Needs you" (nút Open to resume / Approve / Reject ngay trong thẻ); thanh bên: Parallel slots 3/3, Recent sessions, tick "Notify me", gợi ý phím; bảng Sessions đã lọc "Needs you" (cột pipeline, models, rounds) |
| **K. Model** (M1) | [K1](K1-settings-models-check.png), [K2](K2-new-session-model-blocked.png), [K3](K3-default-implementer-set.png), [K4](K4-model-unavailable-error-card.png) | Settings → Models: bật model, Check access (`claude-sonnet-5` Available, `claude-fable-5` Unavailable nhờ `AIDEV_FAKE_UNAVAILABLE`); New session: nhập model không dùng được → thẻ đỏ gợi ý model thay thế và nút Create bị khoá; đặt default implementer; session đã tạo trước khi model được kiểm tra thì Failed `model_unavailable` với nút Open Settings / New session with same settings |
| **L. Resume / Fork** (M2) | [L1](L1-failed-resume-card.png)–[L4](L4-after-resume.png), [L5](L5-fork-dialog.png) | Thẻ lỗi có Resume from review (bị khoá kèm lý do) / Resume from implement; form resume (cảnh báo reset worktree, ô hướng dẫn 4000 ký tự, max iterations, budget, override reviewer); đang chạy lại; kết thúc; menu Fork (từ commit cuối / từ base, mô tả) |
| **M. Skills** (M4) | [M1](M1-skills-list.png)–[M6](M6-skill-saved.png) | Danh sách (built-in/custom, thống kê PR%, rounds, tokens); form skill; chế độ YAML; Dry-run dựng prompt; tạo skill mới `docs-polish` (model, vòng, ngân sách, write allow list) và trạng thái Saved |
| **N. Harness / gate** (M5) | [N1](N1-harness-gate-library.png), [N2](N2-harness-self-test-ok.png), [N3](N3-harness-self-test-fail.png) | Lớp L0–L5, thư viện gate theo project (runs, fail, avg time, stage, source, history); Test gate: "OK: 2 fixtures behaved" và "Failed: 1 of 2 fixtures wrong" |
| **O. Chọn flow** (M6) | [O1](O1-flow-quick.png), [O2](O2-flow-docs.png), [O3](O3-flow-bugfix.png), [O4](O4-flow-standard.png), [O5](O5-flow-editor.png) | New session: thẻ flow (quick/docs/bugfix/standard/Auto) và chuỗi bước của từng flow (bugfix có `@tester`/`@builder`); Customize mở trình sửa flow (kind, id, on failure, thêm/xoá/đổi thứ tự bước) |
| **P. Chạy flow, stepper, inspector** (M2/M6) | [P1](P1-quick-session.png), [P2](P2-quick-flow-tab.png), [P3](P3-docs-failed-scope.png), [P4](P4-bugfix-failed-repro.png), [P5](P5-bugfix-flow-tab.png), [P6](P6-standard-running.png), [P7](P7-standard-awaiting-pr.png) | quick: không plan/full gate, kết thúc Branch ready; docs: fail gate `scope` (fake luôn ghi `src/hello.txt` ngoài docs) → stuck; bugfix: fail `repro-scope`; tab Flow = swimlane theo agent (tester/builder/reviewer/orchestrator/jev); standard: stepper Plan → Approval → Implement → Gates → Review → PR, khối "Approve the pull request?" |
| **Q. Board cross-session** (M7) | [Q1](Q1-board-file-overlap.png)–[Q6](Q6-stacked-session-failed.png) | Hai session cùng repo cùng sửa `src/hello.txt` → sự kiện "Overlap" (Sequence / Stack / Ignore, chọn session chạy trước); thêm C (stack trên A) và D (after B) → nhãn "waiting on #…"; trang C ở trạng thái chờ phụ thuộc; sau khi chọn Sequence B thành "paused / waiting on #16"; sau khi duyệt PR; Gate locks và Harness log |
| **R. Review nhiều agent** (M8) | [R1](R1-flow-editor-two-reviewers.png)–[R5](R5-flow-tab-swimlane.png) | Trong trình sửa flow chọn 2 reviewer (`implementer`, `reviewer`) và merge `any-critical-blocks`; tóm tắt agent của bước review ở New session; session kết thúc với "MERGED REVIEW (ANY-CRITICAL-BLOCKS)" cùng bản của từng reviewer; tab Flow |
| **S. Coordinator** (M7) | [S1](S1-new-coordinator-session.png)–[S5](S5-board-coordinator-children.png) | Tick "Coordinator (epic)" ở New session; phiên coordinator (kết quả là JSON đề xuất); dải Coordinators trên Live board với 2 đề xuất `split` (kèm lý do) và Approve / Reject; sau Approve: session con #21, #22 (`after #21`), rồi chạy |
| **T. Token budget** (M9) | [T1](T1-budget-cap-reached.png), [T2](T2-new-session-budget-field.png) | Ô Token budget ở New session; session `budgetCap=400` dừng "Stopped: token budget used up: 610 of 400 tokens", thanh Budget 610 / 400, nút Resume (nâng ngân sách) |
| **U. Mobile / dark mới** (M9) | [U1](U1-mobile-live-board.png)–[U4](U4-mobile-harness.png), [U5](U5-dark-live-board.png) | Live board, New session, Skills, Harness ở 390 px (`scrollWidth = clientWidth = 390`); Live board ở dark mode |

## Không chụp được hoặc chưa chụp

| Mục | Lý do |
|---|---|
| Claude/Codex/Copilot thật: đăng nhập, Check access trên API thật, danh mục model thật | Fake mode không gọi mạng. Chỉ thấy thẻ "Not logged in"/"Cannot verify" (G1) và kết quả fake của `AIDEV_FAKE_UNAVAILABLE` |
| Copilot chạy review (B-069) | Cần CLI `copilot` thật (`AIDEV_COPILOT_BIN`); fake mode chỉ cho thấy thẻ đăng nhập "Not found" |
| G0 (denylist, `tools.writeAllow` của skill được ép lúc chạy), phản hồi nhanh `on: edit` (PostToolUse) | Là hook của Claude Code thật; FakeProvider không chạy tool |
| Jev / `isSameFinding` / `chooseFlow` do Jev quyết | Fake mode luôn dùng FallbackDecider; swimlane chỉ cho thấy "1 call, 1 fallback" |
| PR thật (`gh`), link PR http(s) | `gh` bị tắt; kết quả luôn là "Branch ready" |
| Gộp finding trùng giữa nhiều reviewer (B-068) | Hai reviewer fake trả cùng một review `pass`, không có finding để gộp |
| Base bị dịch / rebase (B-059a), handoff finding giữa session (B-060), sync-base | Không thực hiện trong lượt này (cần đẩy `main` của repo đích đi trước rồi gọi `sync-base`, hoặc dựng finding giữa hai session); có thể dựng ở fake mode, để lượt sau |
| Thông báo trình duyệt "Notify me" | Cần quyền Notification của trình duyệt; chỉ tick được ô (J2) |
| Phím tắt `N`, `j/k`, `a` | Không chụp (không có gì để thấy ngoài hành vi) |
| Windows/macOS, Firefox/Safari | Chỉ Linux + Chromium |
| Session stack (Q6) ở fake mode | Session C (stack trên A) bị `stuck` vì fake agent ghi lại đúng nội dung đã có trong base (`No changes were made in this round`); đó là hạn chế của fake agent, không phải lỗi app |

## Vấn đề phát hiện khi chụp (không sửa code)

Console không có lỗi nào ngoài `409` có chủ đích ở A1b; server không trả 5xx.

~~1. **Thanh bên: danh sách "Recent sessions" đè lên dòng gợi ý "Keys: …"** khi có nhiều session ở viewport 1280×800 (dòng cuối của danh sách chồng lên chữ "Keys"). Tái hiện: tạo ≥ 8 session rồi mở bất kỳ trang nào. Ảnh: [E2](E2-failed-stuck.png), [F2](F2-audit-verify-ok.png), [I1](I1-aidev-uncommitted-warning.png). Mức: thẩm mỹ.~~ **Đã sửa ở B-075** (danh sách Recent sessions cuộn trong vùng riêng; ảnh chưa chụp lại).
~~2. **Mobile: nav ngang bị cắt, không có dấu hiệu cuộn.** Nav nay có 8 mục; ở 390 px chỉ thấy tới "Audit" và chữ "Sk" bị cắt, Skills/Harness/Settings phải cuộn ngang mới thấy. Ảnh: [H1](H1-mobile-tasks.png), [U1](U1-mobile-live-board.png)–[U4](U4-mobile-harness.png). Mức: trung bình (mobile).~~ **Đã sửa ở B-076** (nav cuộn ngang mượt, mờ dần mép phải; ảnh chưa chụp lại).
~~3. **Harness: cột tên gate bị bẻ từng ký tự** ở 1280 px ("lin / t", "dif / f- / siz / e", "integr / ity"). Tái hiện: mở `/harness` khi có ≥ 1 project. Ảnh: [N1](N1-harness-gate-library.png), [N2](N2-harness-self-test-ok.png), [N3](N3-harness-self-test-fail.png). Mức: thẩm mỹ.~~ **Đã sửa ở B-077** (tên gate không xuống dòng giữa chữ; ảnh chưa chụp lại).
4. **Session chờ phụ thuộc hiện cả hai hộp "waiting on #16" và "Queued: all parallel slots are busy"** trong khi Parallel slots mới 2/3 (còn trống một slot); hộp thứ hai sai về nguyên nhân. Tái hiện: tạo session C với `dependsOn: [{taskId: A, kind: 'stack'}]` khi `maxParallel=3` đang dùng 2. Ảnh: [Q3](Q3-session-waiting-on-dependency.png). Mức: thấp.
5. **Thẻ lỗi cho session fail ngay lúc Planning (model unavailable, 0 vòng) vẫn mời "Resume from implement"** (còn "Resume from review" bị khoá) dù chưa có plan/implement nào. Ảnh: [K4](K4-model-unavailable-error-card.png). Chữ lỗi của fake mang tên "codex: Project `proj_FAKE`…" cho model Claude chỉ là câu chữ của fake. Mức: thấp, cần xác nhận hành vi mong muốn.
6. **Sau Resume, số vòng vượt giới hạn hiển thị:** session `maxIterations=2` sau Resume from implement kết thúc "Round 3 / 2" và "Reached the maximum number of iterations (max_iterations=3 reached)" (giới hạn hiển thị 2 nhưng lý do ghi 3). Ảnh: [L4](L4-after-resume.png). Mức: thấp, có thể là cố ý (resume cộng thêm vòng) nhưng chữ không nhất quán.
7. **Phiên coordinator hiện badge "Awaiting plan approval" và nút Stop, không có ô Approve**; nội dung là JSON thô của đề xuất; việc duyệt chỉ làm được ở Live board. Ảnh: [S2](S2-coordinator-session.png). Mức: thấp (có thể chủ ý, nhưng badge dễ gây hiểu nhầm).
~~8. **Nhãn tiếng Việt lẫn trong UI tiếng Anh:** thẻ flow "Auto — để Decider chọn" ([O1](O1-flow-quick.png), [A2](A2-new-task.png)). Mức: thẩm mỹ.~~ **Đã sửa ở B-078** (nay là "Auto — the Decider picks"; ảnh chưa chụp lại).
9. **Nhãn tab "Review 0" dù đã có review** (tab Review hiển thị 2–3 bản review nhưng số đếm là 0; có vẻ đếm số finding chứ không phải số review). Ảnh: [R4](R4-review-tab-merged.png), [A6](A6-pr-approval.png). Mức: thấp, cần xác nhận ý nghĩa của số đếm.
10. **Ảnh chụp "full page" có thanh bên cụt** (thanh bên cố định cao bằng viewport nên chỉ phủ phần đầu trang): [A2](A2-new-task.png), [A8](A8-after-reload-full.png), [G1](G1-settings-initial.png). Đây là đặc điểm của ảnh full-page, không phải lỗi hiển thị thật.

Các lỗi N1–N6 của lượt cũ: backtick trong cảnh báo `.aidev/` (N4) nay đã hiện dạng code ([I1](I1-aidev-uncommitted-warning.png)); N1 (cách gọi "PR created" / "Branch ready" trong timeline) không kiểm tra lại có hệ thống; nav mobile (N2) đã đổi hoàn toàn (xem mục 2 ở trên); các mục còn lại không được kiểm tra lại trong lượt này.
