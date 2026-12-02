# Kế hoạch thực hiện BACKLOG

Nguồn: [BACKLOG.md](BACKLOG.md). File này chỉ nói **ai làm, model nào, chạy song song thế nào**. Nội dung từng item vẫn theo BACKLOG.

## 1. Cách điều phối

- **Phiên chính (điều phối):** chia wave, giao item cho subagent, merge, chạy lại `pnpm -r build && pnpm -r test`, đổi Status, push lên `claude/beautiful-brown-birasu`.
- **Subagent:** mỗi lane là một subagent chạy trong **git worktree riêng** (`isolation: worktree`), tách nhánh từ đầu nhánh tích hợp lúc bắt đầu wave. Nó làm tuần tự các item của lane, mỗi item một commit, tự chạy build + test + fake mode (khi item có đường chạy end-to-end).
- **Tối đa 3 lane cùng lúc.** Các lane trong cùng wave được chọn để **không cùng sửa file "nóng"**: `orchestrator.ts`/`taskRunner.ts`, `db/schema.ts` (migration), `server/routes.ts`, `web/lib/types.ts`. Đụng nhẹ (`styles.css`, `index.ts`, export) thì phiên chính tự gỡ khi merge.
- **Migration luôn tuần tự** (R4): số migration do phiên chính cấp khi giao việc, không có hai item có migration trong cùng wave.
- **Subagent không sửa** `docs/DECISIONS.md` và cột Status của BACKLOG. Nó trả về đoạn đề xuất `D-nn` trong báo cáo; phiên chính đánh số (bắt đầu D-96) và ghi vào khi merge, để không xung đột số D.
- **Merge:** theo thứ tự lane A → B → C; sau mỗi lần merge chạy lại build + test. Fail thì giao lại đúng subagent đó (SendMessage) thay vì tự sửa lớn.
- **Review độc lập:** item model Opus/Fable được một subagent Sonnet đọc diff (không kèm kết luận của người viết) trước khi merge. Item Sonnet/Haiku chỉ cần build + test + phiên chính đọc diff.

## 2. Chọn model

| Model | Dùng cho | Số item |
|---|---|---|
| **Haiku** | Item S, cơ học, spec đã chi tiết, ít rủi ro | 4: B-009, B-034, B-061, B-073 |
| **Sonnet** (mặc định) | Endpoint server, UI web (logic ở `lib/`), gate có sẵn, migration đơn giản, test tích hợp | 48 |
| **Opus** | Core có trạng thái/đồng thời/bảo mật: resume, scheduler, lock, G0, contract gate, flow schema, cross-session, coordinator, multi-review, spike Copilot | 19 |
| **Fable** | Chỉ 2 refactor rủi ro cao nhất của backlog (R1, Q12d): phải giữ **nguyên hành vi** trên orchestrator 869 dòng | 2: **B-024**, **B-051** |

Opus: B-006, B-018, B-019, B-025, B-026, B-027, B-035, B-038, B-044, B-048, B-049, B-050, B-057, B-058, B-059, B-064, B-066, B-067, B-069 (+ review B-024/B-051).

## 3. Các wave

Ký hiệu: `→` = tuần tự trong lane. Model ghi sau item. ⚑ = cần chốt câu hỏi mở (mục 4) trước khi giao.

### Giai đoạn M1 + M2 (model, lỗi có hành động, session gọn, resume)

| Wave | Lane A | Lane B | Lane C |
|---|---|---|---|
| **1** | B-001 ⚑ (Sonnet) → B-003 ⚑ (Sonnet) · core/providers | B-013 → B-014 (Sonnet) · web timeline | B-015 (Sonnet) → B-046 (Sonnet) · server summary, gate stats |
| **2** | B-005 (Sonnet) · migration 3 | B-002 (Sonnet) → B-004 (Sonnet) · settings + thẻ lỗi | B-039 (Sonnet) → B-038 (Opus) · gates core |
| **3** | B-006 ⚑ (Opus) → B-009 (Haiku) | B-016 → B-017 (Sonnet) · stepper + inspector | B-018 ⚑ (Opus) · migration 4 |
| **4** | B-007 → B-008 (Sonnet) · server routes | B-019 (Opus) → B-020 (Sonnet) · resume core | B-045 ⚑ (Sonnet) · gate self-test |
| **5** | B-010 ⚑ (Sonnet) → B-011 (Sonnet) | B-021 → B-022 (Sonnet) · resume API + UI | B-023 (Sonnet) · fork, migration 5 |
| 5b | B-012 (Sonnet) | — | — |

Hết wave 5b: **xong M1, M2** (và một phần M5). Điểm dừng tự nhiên để người dùng thử thật.

### Giai đoạn M3 + M4 + M5 (song song, skill, harness gate)

| Wave | Lane A | Lane B | Lane C |
|---|---|---|---|
| **6** | **B-024 (Fable)** · lane duy nhất đụng orchestrator | B-049 ⚑ (Opus) · flow schema, file mới | B-040 → B-041 ⚑ (Sonnet) · gate Python/builtin |
| **7** | B-025 ⚑ → B-026 ⚑ (Opus) · scheduler | B-027 (Opus) · lock gate full | B-042 → B-043 (Sonnet) · gate có sẵn |
| **8** | B-028 (Sonnet) · test song song + D thay D-06 | B-029 → B-030 (Sonnet) · web sidebar, Needs you | B-031 ⚑ → B-032 ⚑ (Sonnet) · skill |
| **9** | B-050 (Opus) · tách runTask thành bước | B-033 (Sonnet) → B-034 (Haiku) → B-036 (Sonnet) | B-044 (Opus) · lock/parallel/cache gate |
| **10** | **B-051 ⚑ (Fable)** · flow interpreter, migration | B-037 (Sonnet) | B-047 (Sonnet) · màn hình Harness |
| **11** | B-035 (Opus) → B-048 ⚑ (Opus) | B-052 → B-053 (Sonnet) · flow quick/docs/bugfix | B-054 (Sonnet) · API flow |

### Giai đoạn M6 (UI) + M7 + M8 + M9

| Wave | Lane A | Lane B | Lane C |
|---|---|---|---|
| **12** | B-057 (Opus) · trùng file, migration | B-055 → B-056 (Sonnet) · web flow | B-065 (Sonnet) · agents.yaml |
| **13** | B-058 (Opus) · task_deps, migration | B-061 (Haiku) → B-062 (Sonnet) · board | B-069 ⚑ (Opus) · spike Copilot |
| **14** | B-059 ⚑ (Opus) → B-060 (Sonnet) | B-063 (Sonnet) · migration → B-064 ⚑ (Opus) | B-066 (Opus) |
| **15** | B-067 (Opus) → B-068 (Sonnet) | B-070 (Sonnet) | B-071 (Sonnet) |
| **16** | B-072 ⚑ (Sonnet) | B-073 (Haiku) | Chụp lại `docs/evidence/` (Sonnet, Playwright) |

Lưu ý thứ tự migration: B-005 (3) → B-018 (4) → B-023 (5) → B-051 → B-057 → B-058 → B-063 (+ B-031 nếu Q9c chọn migration).

## 4. Câu hỏi cần chốt (theo thời điểm chặn)

Mặc định = đề xuất trong BACKLOG mục 6. Người dùng chỉ cần trả lời khi **không** đồng ý.

| Chặn ở | Câu hỏi | Mặc định đề xuất |
|---|---|---|
| Wave 1 | Q3 SPEC §3 interface | Cho phép mở rộng `AgentRunInput` (D-96) |
| Wave 1 | Q5 danh sách model, effort Claude | Đọc `sdk.d.ts`; không có API liệt kê thì dùng hằng số gợi ý ở server; effort Claude chỉ thêm nếu SDK có |
| Wave 1 | Q4 `end_reason` cho quota/auth | Chỉ thêm `model_unavailable` bây giờ; quota/auth để B-030 |
| Wave 1 | Chuỗi lỗi nguyên văn task #2 | Cần người dùng dán `end_detail` (DB ở máy người dùng, không có trong container) |
| Wave 3 | Q15 implementer khác Claude | Từ chối Codex làm implementer (400) |
| Wave 3 | Q1 resume (D-07) | Cho resume; lưu baseline integrity vào DB; phiên SDK mới kèm plan + diff; không resume khi vòng cuối fail `integrity` |
| Wave 4 | Q11 CLI `aidev gate test` | Chỉ API + `pnpm gate:test`, không thêm `bin` |
| Wave 5 | Q6 kiểm tra model | Chỉ khi bấm, tuần tự, check được từng model |
| Wave 6 | Q10 Python cho gate | Gate có sẵn bằng **TypeScript in-process**; Python chỉ cho gate người dùng, `PYTHONPATH` trỏ vào package |
| Wave 6/10 | Q12a–f flow | Cần chốt trước B-049; `review-only` để sau; flow bỏ review chỉ khi người dùng bật rõ |
| Wave 7 | Q2, Q8 song song | Thay D-06; `maxParallel=2`, `maxPerProject=1` |
| Wave 8 | Q9a/b/c skill | Giữ D-34; UI chỉ ghi global, project chỉ đọc; form gửi giá trị đã gộp (không migration) |
| Wave 11 | Q23 PostToolUse | Đọc type SDK 0.3.333 trước; không có thì tách B-048 |
| Wave 13–14 | Q19 Copilot, Q13 rebase, Q24 coordinator | Spike trước; rebase bằng nút bấm tay; coordinator mặc định tắt |
| Wave 16 | Q7 chi phí | Tính bằng token |

## 5. Mẫu prompt giao cho subagent

```
Bạn làm các item <B-xxx → B-yyy> của docs/BACKLOG.md trong repo này (worktree riêng).
- Đọc: mục 1 BACKLOG (Definition of done, quy ước test UI), chi tiết từng item, các file ở dòng "File", các D-nn được nhắc trong docs/DECISIONS.md. Không đọc cả repo.
- Quyết định đã chốt cho các item này: <...>. Migration được cấp số: <n | không có>.
- Mỗi item một commit. Chạy `pnpm install` (lần đầu) rồi `pnpm -r build && pnpm -r test` phải pass trước khi commit. Item có đường chạy end-to-end: thử `AIDEV_FAKE=pass pnpm dev` và ghi kết quả.
- Không sửa docs/DECISIONS.md và cột Status trong BACKLOG. Không sửa test cũ để cho pass.
- Item vượt cỡ: dừng, đề xuất tách a/b, làm phần a.
- Báo cáo cuối: commit hash từng item, file đã đổi, kết quả test/fake mode, đề xuất D mới (nội dung, thay D nào), chỗ lệch spec.
```

## 6. Ước lượng

16 wave (+5b). Mỗi wave ≈ 1–3 item/lane. M1+M2 (wave 1–5b) là ~25 item, xong trước thì dừng cho người dùng thử thật rồi mới sang wave 6.
