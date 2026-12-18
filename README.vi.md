<p align="center"><img src="assets/mergecraft-banner.png" alt="Mergecraft: Claude lập kế hoạch, Codex viết mã, bạn duyệt đúng commit sẽ phát hành. Lead lập kế hoạch, Builder viết mã, Review kiểm HEAD, Ship mở PR." /></p>

# Mergecraft

Bản tiếng Anh: [README.md](README.md).

**Claude lập kế hoạch, Codex viết mã, bạn duyệt đúng commit đã được review.** Mergecraft đặt hai agent trong cùng một tab [Orca](https://github.com/stablyai/orca). Mỗi task có một Git worktree riêng.

[![Orca với Claude làm Lead bên trái, Codex làm Builder ở giữa và Tracker hiển thị hai worktree đang triển khai bên phải](docs/orca-mergecraft.png)](docs/orca-mergecraft.png)

*Từ trái sang phải — Lead, Builder và [bảng Tracker](README.md#optional-orca-tracker) tùy chọn. Bấm **Plan** để xem kế hoạch của worktree đang chọn. Bấm vào ảnh để xem kích thước đầy đủ.*

## Từ kế hoạch đến pull request

```mermaid
flowchart LR
    L[Lead] -->|Kế hoạch| B[Builder]
    B -->|Cần chạy app| T[Tester]
    T -->|Kết quả| R[Reviewer hoặc Lead]
    B -->|Commit và kiểm tra| R
    R -->|Lead giao sửa| B
    R -->|PASS đúng HEAD| A{Bạn duyệt}
    A -->|Push và mở| P[PR]
```

Với thay đổi cần Reviewer độc lập, Builder soát kế hoạch một lượt trước khi viết mã. Lead hỏi bạn trước mỗi lần mở phiên Reviewer mới. Với thay đổi nhỏ, ít rủi ro, Lead có thể tự review.

## Khi nào nên chọn Mergecraft, Superpowers hay gstack?

| Công cụ | Phù hợp khi bạn muốn |
| --- | --- |
| [Superpowers](https://github.com/obra/superpowers) | Hướng dẫn agent làm việc theo quy trình từ thảo luận ý tưởng, lập kế hoạch đến viết test trước khi triển khai. |
| [gstack](https://github.com/garrytan/gstack) | Dùng các quy trình chuyên biệt để lên kế hoạch sản phẩm, kiểm thử trên trình duyệt, review và phát hành. |
| **Mergecraft** | Phối hợp Claude và Codex ngay trong Orca và kiểm tra commit đã review có còn là HEAD của worktree hay không. |

- **Phân vai giữa các model.** Mặc định Claude lập kế hoạch và review, Codex viết mã và kiểm thử. Bạn có thể đổi model riêng cho từng vai trò.
- **Giữ diff sạch.** Kế hoạch, yêu cầu và báo cáo nằm trong `.flow/` của từng worktree. Khi cần, Mergecraft thêm `/.flow/` vào `info/exclude` cục bộ của Git và giữ nguyên `.gitignore` của dự án.
- **PASS gắn với SHA.** Nếu bạn commit thêm sau review, PASS cũ hết hiệu lực. Ngay cả khi SHA khớp, lệnh `review-pass` vẫn từ chối nếu còn thay đổi chưa commit hoặc lỗi chặn trong báo cáo.
- **Tích hợp với Orca.** Mở worktree, giao sửa ngay trong pane Builder cũ và theo dõi nhiều task trên Tracker. Khi chưa bật plugin, tracker chạy dưới pane Lead.

## Cài đặt

Để mở layout, thêm repo Git vào Orca và bảo đảm có thể gọi Git, zsh, Python 3 và CLI `orca` qua PATH (`mergecraft ui` và plugin Tracker tùy chọn cần thêm Node.js 18 trở lên). Cấu hình và đăng nhập các CLI được chọn cho từng vai trò (mặc định là Claude và Codex, hoặc Antigravity `agy` nếu cấu hình). Thêm `~/.local/bin` vào PATH để gọi lệnh `mergecraft`. Chạy trình cài đặt từ thư mục gốc của repo. Nếu cài bằng link, hãy giữ lại bản checkout đó. Tracker là plugin tùy chọn, cần Orca từ 1.4.311 trở lên và quyền nạp plugin. [Hướng dẫn bật Tracker](README.md#optional-orca-tracker)

```sh
./install.sh                         # tạo liên kết tới bản checkout này
./install.sh --copy                  # chép các tệp của Mergecraft
./install.sh --replace-instructions   # sao lưu và thay thế chỉ dẫn cá nhân (dùng được cùng --copy)
./install.sh --status                # kiểm tra các mục đã cài hoặc được giữ lại
./install.sh --uninstall             # gỡ các mục do trình cài đặt quản lý và chưa bị sửa
./install.sh --restore <backup-id>    # khôi phục các bản gốc đã lưu trong lần cài này
```

Cả hai chế độ cài đều giữ chỉ dẫn cá nhân có sẵn tại `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md` và `~/.codex/AGENTS.md`, kể cả liên kết. Khi tệp dùng chung là tệp cá nhân, trình cài đặt bỏ qua các liên kết còn thiếu và in từng đường dẫn đã bỏ qua. Các mục khác bị thay thế được sao lưu trong `~/.mergecraft-backups/<backup-id>/` theo đường dẫn tương đối từ thư mục cá nhân. Dùng đúng ID được in khi cài.

## Lệnh

Lệnh ngắn `mergecraft` (cài ở `~/.local/bin/mergecraft`), dùng cho mọi repo đã thêm vào Orca. Repo lấy từ `-r <tên|đường dẫn>` hoặc thư mục đang đứng:

```sh
mergecraft new FNX-60-prevent-duplicate-invitations [-b base] [-r repo]  # tạo worktree và mở Mergecraft
mergecraft open [worktree]                           # mở Mergecraft trong worktree của task; worktree = tên trong `mergecraft ls` hoặc đường dẫn, mặc định thư mục hiện tại
mergecraft track [worktree]                          # tracker ngay trong terminal này
mergecraft ui [--port <port>] [--no-open]            # mở giao diện Web cục bộ cho repo hiện tại (127.0.0.1, mặc định cổng 4173)
mergecraft start [--keep-open] <role> <request.md> [worktree]   # mở worker mới cho một vai trò; Reviewer chỉ sau khi bạn đồng ý; --keep-open giữ worker mở sau khi báo kết quả (Builder thứ hai)
mergecraft ls [-r repo]                              # liệt kê worktree
mergecraft set-status <status> [worktree]            # đổi dòng Status trong plan; từ chối bước chuyển không hợp lệ (không có status: in bảng)
mergecraft model <role> [--for cli|worker-start]     # in lệnh agent hoặc cờ worker-start của một vai trò: MERGECRAFT_<ROLE>, git config, rồi models.conf (xem phần Model)
mergecraft status                                    # kiểm tra link cài đặt
mergecraft doctor                                     # kiểm tra công cụ và thiết bị E2E
```

`mergecraft set-status review-pass` yêu cầu worktree sạch và kết quả PASS cho mã SHA đầy đủ của HEAD hiện tại, không còn vấn đề cản trở. Mỗi vòng lưu một báo cáo mới ở `.flow/review-r<n>.md`. Lệnh này và cả hai Tracker đọc báo cáo có số vòng lớn nhất, chỉ dùng `.flow/review.md` khi chưa có báo cáo đánh số.

Với task không có ticket, dùng tên như `mergecraft new explain-model-selection`. Hãy truyền tên đầy đủ. Mergecraft chuyển tên này cho Orca, còn Orca áp dụng tiền tố nhánh Git đã cấu hình. Xem ví dụ về commit và tiêu đề PR trong [quy tắc đặt tên](agents/mergecraft/commit-policy.md#naming).

`mergecraft open` từ chối bản checkout chính của repo: mỗi task chạy trong worktree liên kết riêng (`mergecraft new <tên>`), nên `.flow/` của task biến mất khi xoá worktree.

`mergecraft ui` mở Mergecraft Console, không phụ thuộc thư viện ngoài (cài trong `~/.orca/mergecraft/ui`), chỉ lắng nghe trên `127.0.0.1` (mặc định cổng `4173`; dùng `--port 0` để hệ điều hành cấp cổng tự động hoặc `--no-open` nếu không muốn tự mở trình duyệt). Giao diện liệt kê mọi worktree của repo Git hiện tại, tự làm mới trực tiếp qua SSE và hiển thị `.flow/plan.md`, các vòng review đánh số (`.flow/review-r<n>.md`), báo cáo kiểm thử cùng ảnh chụp màn hình trong `.flow/test/`, và cấu hình vai trò hiệu lực (`MERGECRAFT_<ROLE>`, `git config`, `models.conf`). Trong **Models & Roles**, bạn có thể xem trước và lưu thay đổi ở cấp worktree, repo, máy hoặc tệp mặc định. **Guides & Rules** hiển thị hướng dẫn và mẫu đi kèm Mergecraft. **Doctor & Hygiene** kiểm tra bản cài đặt và cho phép xóa nhánh cục bộ đã hợp nhất vào `main` sau khi xác nhận, nếu không có worktree nào đang dùng nhánh đó.

Các script gốc bên dưới vẫn dùng được trực tiếp.

Mở Mergecraft cho một worktree bất kỳ đã có trong Orca:

```sh
~/.orca/mergecraft/layout.sh /đường/dẫn/worktree
~/.orca/mergecraft/layout.sh /đường/dẫn/worktree "Tên riêng"
```

Mặc định mở **một tab: Lead bên trái, Builder (mặc định là Codex) bên phải**, tên `Mergecraft · <tên thư mục>`. Agent, model và effort của từng vai trò xem ở phần Model. Lead dùng luật trong `~/.agents/mergecraft/lead.md`. Hai CLI khởi động sẵn, chưa có task thì chờ bạn giao việc. Mở Mergecraft cũng thêm `/.flow/` vào file `info/exclude` dùng chung của repo (nếu `.flow/` chưa bị bỏ qua) để ghi chú riêng trong `.flow/` không lọt vào git; `.gitignore` của repo không bị sửa. Mở Mergecraft không tự chuyển focus; các terminal cũ không bị đóng hoặc đổi cấu hình.

Nếu bật [Mergecraft Tracker](README.md#optional-orca-tracker), bấm **Mergecraft** trên thanh trạng thái để mở bảng tiến độ bên phải. Khi Orca báo plugin ở trạng thái running hoặc idle, `mergecraft new` và `mergecraft open` chỉ mở hai pane Lead và Builder. Khi plugin chưa chạy, Mergecraft tự mở pane tracker như cũ. Bạn vẫn có thể chạy `mergecraft track` trong terminal.

Tracker hiển thị trạng thái trực tiếp của từng agent trong worktree, cùng thanh **Agents** có thể thu gọn và mở rộng để xem các agent đang hoạt động trong khi nút **Next** luôn hiện. Bấm vào tên worktree để mở worktree đó, bấm vào chip agent để chuyển đến pane tương ứng, hoặc bấm **Next** để lần lượt đến các agent đang cần bạn.

Bạn giao việc → Lead lập plan → giao việc vào pane Builder có sẵn trong cùng tab → nhận kết quả/kiểm tra → **hỏi bạn trước khi tạo Reviewer** (hoặc Lead tự review nếu thay đổi nhỏ, ít rủi ro). Không push/merge nếu bạn chưa giao. Tài khoản Claude, Codex và Antigravity do bạn tự chọn/chuyển trong Orca; Mergecraft không chọn tài khoản.

Quy tắc của từng vai trò chỉ nằm trong các file tiếng Anh, file này không chép lại:

- Lead: `~/.agents/mergecraft/lead.md` (cách chọn Lead review hay Reviewer riêng, file lessons, hồ sơ repo trong `~/.agents/mergecraft-repos/`, `.flow/pr.md`).
- Builder: `~/.agents/mergecraft/builder.md`.
- Tester (khi cần) chạy các ca kiểm thử đầu cuối hoặc tái hiện lỗi đã báo cáo. [Quy tắc của Tester](agents/mergecraft/tester.md) Xem [hướng dẫn bộ công cụ E2E](agents/mergecraft/e2e/README.md) để cài đặt Playwright CLI và Maestro.
- Reviewer: `~/.agents/mergecraft/reviewer.md` (dùng lại bằng chứng của Builder, khi nào chạy lại Verify).
- Quy tắc đặt tên và commit (tên worktree và nhánh, tiêu đề PR, amend/fixup, viết lại lịch sử): `~/.agents/mergecraft/commit-policy.md`.

Sau khi bạn đồng ý review, Lead mở Reviewer bằng `mergecraft start reviewer .flow/review-request-r2.md`. File request viết từ `~/.agents/mergecraft/reviewer-request.template.md`; dòng đầu của nó phải là `Read ~/.agents/mergecraft/reviewer.md before anything else.`, nếu không lệnh sẽ từ chối. Lệnh không tự hỏi hay kiểm tra sự đồng ý của bạn; việc hỏi trước là luật của Lead. Builder thứ hai được mở bằng `mergecraft start --keep-open builder <request>` để vẫn mở cho các lượt sửa; Reviewer không có cờ này nên tự đóng sau khi báo kết quả.

Khi cần Tester, Lead mở phiên bằng `mergecraft start tester <request-path>` với file request viết từ `~/.agents/mergecraft/tester-request.template.md`.

## Kiểm tra

Từ thư mục gốc của repo:

```sh
for f in install.sh bin/mergecraft mergecraft/*.sh agents/mergecraft/e2e/pw; do zsh -n "$f" || exit 1; done
python3 tests/verify_mergecraft.py
node --test tests/tracker.test.mjs
node --test tests/agents.test.mjs
node --test tests/ui.test.mjs
node --test tests/e2e-harness.test.mjs
orca plugin validate plugins/mergecraft-tracker
orca plugin check plugins/mergecraft-tracker
orca plugin test plugins/mergecraft-tracker
```

Bộ kiểm tra Python dùng Git và zsh trong repo tạm, với lệnh giả lập Orca và các agent. Các bài kiểm tra worker, trạng thái agent của Tracker và giao diện Web (`mergecraft ui`) dùng bộ chạy test tích hợp của Node (riêng bài kiểm tra worker và Web UI tạo thêm repo Git tạm). Các bước kiểm tra manifest, nạp thử giao diện và kiểm thử panel cần CLI Orca cùng mô-đun `orca/testing` đi kèm. Chúng chạy độc lập với host giả lập, không cần mở ứng dụng Orca, đăng nhập agent hay kích hoạt plugin. Để kiểm tra tích hợp IDE, tài khoản và điều phối agent, cần chạy riêng một vòng build và review thực tế.

[Workflow cho PR](.github/workflows/verify.yml) tự hủy các lượt chạy cũ khi cùng PR có commit mới và chạy song song hai job với Node 24.22.2: `Verify (Linux)` trên `ubuntu-latest` kiểm tra cú pháp zsh, bộ kiểm tra Python và các bài test Node; `Verify (macOS · Orca plugin)` trên `macos-15` tải gói Orca 1.4.312 arm64 có mã SHA-256 cố định để chạy `orca plugin validate`, `orca plugin check` và `orca plugin test`. Xem kết quả cả hai job của đúng commit trên PR để xác nhận toàn bộ tám bước kiểm tra đã qua.

## Mở rộng

- Thêm skill: tạo thư mục `skills/<tên>/` có `SKILL.md` (frontmatter `name` trùng tên thư mục, có `description`) và `agents/openai.yaml` khai báo `allow_implicit_invocation` cho Codex.
- Thêm vai trò: tạo `agents/mergecraft/<role>.md` mở đầu bằng `# Mergecraft — <Role>`; vai trò nào được mở từ một request (mọi vai trò trừ Lead) cần thêm `agents/mergecraft/<role>-request.template.md` có dòng đầu là `Read ~/.agents/mergecraft/<role>.md before anything else.`; thêm ba dòng `<ROLE>_AGENT/_MODEL/_EFFORT` vào `models.conf`, rồi viết vào `lead.md` khi nào Lead gọi nó bằng `mergecraft start <role> <request>`.
- Thêm CLI agent: thêm nhánh trong `agent_bin` và `agent_flags` của `bin/mergecraft` để ánh xạ tên adapter sang tệp thực thi CLI cùng cờ model/effort, và thêm nhánh khởi động Lead trong `mergecraft/layout.sh` nếu CLI đó dùng cho Lead.

`tests/verify_mergecraft.py` báo lỗi nếu thiếu một trong các phần trên.

## Model

`~/.orca/mergecraft/models.conf` giữ agent, model và effort mặc định của từng vai trò. Các adapter `<agent>` được hỗ trợ gồm `claude`, `codex` và `antigravity` (`agy` cũng được chấp nhận làm bí danh và chuẩn hóa về `antigravity`). Trong các pane terminal (`mergecraft model <role>` / `--for cli`), `antigravity` chạy `agy --model <model> --effort <effort>`; khi mở worker qua `mergecraft start` (`--for worker-start`), lệnh truyền `--agent antigravity --model <model> --effort <effort>` cho Orca. Khi ghép `<model>` với `<effort>`, hãy dùng mã model gốc từ `orca agent models --agent antigravity` (không dùng bí danh CLI đã gắn sẵn hậu tố effort).

Muốn ghi đè riêng một vai trò mà không sửa `models.conf`, đặt biến môi trường `MERGECRAFT_<ROLE>` hoặc `mergecraft.<role>` trong `git config` thành `<agent>/<model>/<effort>` theo thứ tự ưu tiên từ cao xuống thấp:

| Mức | Lệnh |
|---|---|
| Biến môi trường (lệnh/shell hiện tại) | `MERGECRAFT_BUILDER=<agent>/<model>/<effort> mergecraft ...` (chưa đặt hoặc `""` sẽ chuyển xuống mức sau; giá trị khác rỗng nhưng sai định dạng bị từ chối ngay) |
| Task (worktree này) | `git config --worktree mergecraft.builder <agent>/<model>/<effort>`; cần bật `git config extensions.worktreeConfig true` một lần cho mỗi repo |
| Repo (mọi worktree của nó) | `git config --local mergecraft.builder <agent>/<model>/<effort>` |
| Máy (mọi repo) | `git config --global mergecraft.builder <agent>/<model>/<effort>` |
| Mặc định (`models.conf`) | `<ROLE>_AGENT`, `<ROLE>_MODEL` và `<ROLE>_EFFORT` trong `~/.orca/mergecraft/models.conf` |

Để bỏ ghi đè biến môi trường, dùng `unset` (hoặc `MERGECRAFT_<ROLE>=""`); với `git config`, chạy `git config --unset` kèm cùng cờ mức để quay về mức sau. Chạy `mergecraft model <role>` trong một worktree để xem vai trò đó đang dùng gì; giá trị không đủ ba phần hoặc agent chưa có adapter sẽ bị từ chối. Lead và pane Builder nhận lệnh lúc mở layout (Lead nhận pane đó bằng `worker-start --terminal`, lệnh này không đi kèm được `--model` hay `--effort`), nên thay đổi chỉ tới hai pane này sau khi chạy lại `mergecraft open`; vai trò mở bằng `mergecraft start` dùng giá trị mới ngay. Lead chạy Claude nạp `lead.md` làm system prompt; Lead chạy Codex nhận lời nhắc đầu tiên bảo đọc file đó, còn Lead chạy Antigravity nhận cùng lời nhắc đầu tiên qua `--prompt-interactive`.

Để dùng profile Codex `mergecraft-builder` đã có cho pane Builder, tạo liên kết `${XDG_CONFIG_HOME:-$HOME/.config}/mergecraft/builder-bin/node` trỏ tới tệp thực thi Node tương thích. Chỉ dùng thư mục này cho Node. Từ lần chạy `mergecraft open` hoặc `mergecraft new` tiếp theo, Builder chạy Codex sẽ dùng Node đó và `-p mergecraft-builder` nếu tài khoản Orca của pane có tệp `mergecraft-builder.config.toml`. Xóa liên kết Node để khôi phục cách chạy mặc định.

## Khôi phục

Để trở về cấu hình cá nhân, chạy `./install.sh --uninstall`, sau đó chạy `./install.sh --restore <backup-id>`. Bạn cũng có thể khôi phục trực tiếp nếu mục do lần cài đã chọn tạo ra vẫn nguyên vẹn. Lệnh chỉ khôi phục các mục bị thay thế trong lần cài đó và giữ lại bản sao lưu. Với bản sao lưu cũ, lệnh chỉ khôi phục mục nhận diện được vào đường dẫn còn trống.

Lệnh gỡ giữ lại các bản chép đã sửa, các mục từ bản cài cũ chưa xác định được quyền quản lý và các chỉ dẫn mà liên kết cá nhân đang trỏ tới. Khi có xung đột, lệnh in đường dẫn và trả mã thoát khác 0. Nếu bản checkout đã bị di chuyển hoặc xóa, dùng một bản checkout tương thích và giữ thư mục `~/.mergecraft-install/` để xác định các mục đã cài và phục hồi khi cần. Nếu thao tác bị gián đoạn, chạy lại cùng lệnh. Nếu lệnh báo một mục đã thay đổi, hãy kiểm tra các đường dẫn hiện tại, bản tạm và bản sao lưu được nêu trước khi di chuyển tệp.

Nếu đã nạp Tracker, gỡ plugin bằng `orca plugin dev unload local.mergecraft-tracker --json`.

Với cách cài mặc định bằng link, các vị trí cài trỏ thẳng vào repo, nên quay lại phiên bản trước chỉ cần `git checkout` hoặc `git revert` trong repo. Cài bằng `--copy` thì chạy lại `./install.sh --copy` sau khi quay lại.

Terminal đang chạy giữ nguyên những gì đã nạp; thay đổi chỉ có hiệu lực ở phiên mở mới.
