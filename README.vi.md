# ASS3M

Bản tiếng Anh: [README.md](README.md).

**Chuyển việc từ Claude sang Codex trong [Orca](https://github.com/stablyai/orca) và biết chính xác commit nào đã qua review trước khi mở PR.**

Khi dùng nhiều phiên agent, bạn phải chuyển kế hoạch qua lại, tìm kết quả test và nhớ commit nào đã được review trước khi có bản sửa mới. ASS3M tạo một Git worktree riêng cho mỗi task và lưu kế hoạch, yêu cầu cùng kết quả kiểm tra để các phiên dùng chung.

## Vì sao đáng dùng?

- **Giao việc qua lại mà không phải chép lịch sử chat.** Mặc định Claude lập kế hoạch và review, Codex viết mã và kiểm thử. Hai bên đọc tệp trong cùng một worktree. Khi cần sửa, Tech Lead giao lại cho phiên Builder đã quen với thay đổi đó. [Cấu hình từng vai trò](README.md#models).
- **Biết khi nào kết quả review đã cũ.** PASS gắn với mã SHA của commit. Nếu có commit mới, PASS cũ hết hiệu lực. Lệnh cục bộ `ass3m set-status review-pass` còn kiểm tra worktree sạch và báo cáo không có lỗi chặn.
- **Biết task nào đang chờ bạn ở nhiều repo.** Plugin [Orca Tracker](README.md#optional-orca-tracker) tùy chọn liệt kê các task cần bạn xử lý. Bấm vào dòng task để xem bước tiếp theo và kết quả review. Dùng `ass3m ui` để chuyển giữa các repo Git cục bộ đã đăng ký trong Orca và xem kế hoạch, báo cáo cùng ảnh chụp trên trình duyệt. Các tệp này nằm trong thư mục `.flow/` mà Git bỏ qua ở từng worktree.

## Quy trình

1. **Intake** — Tech Lead làm rõ yêu cầu và ghi lại các quyết định.
2. **Plan** — Tech Lead xác định phạm vi, tiêu chí chấp nhận và các bước kiểm tra.
3. **Build** — Builder triển khai và commit thay đổi.
4. **Verify** — Builder ghi kết quả kiểm tra và QA Tester lưu bằng chứng từ ứng dụng đang chạy khi cần. Khi có nhiều ca hoặc nhiều vòng kiểm tra, [bảng Acceptance](docs/handoffs.md#acceptance-evidence) trong kế hoạch ghi kết quả, commit đã kiểm tra và liên kết đến bằng chứng cho từng tiêu chí.
5. **Review** — Code Reviewer hoặc Tech Lead ghi kết luận cho commit được review.
6. **Ship** — Tech Lead chuẩn bị PR và xin phép trước khi push hoặc mở PR.

Xem [Bàn giao và khôi phục phiên làm việc](docs/handoffs.md) để biết hồ sơ và điều kiện chuyển bước.

## Skills

[Trình cài đặt ASS3M](#cài-đặt) tạo liên kết cho từng thư mục skill đi kèm ở cả `~/.agents/skills/` và `~/.claude/skills/`. Dùng `./install.sh --copy` nếu muốn sao chép các thư mục. Không cần cài riêng từng skill đi kèm. [Claude Code](https://code.claude.com/docs/en/skills) tìm skill cá nhân trong `~/.claude/skills/`. [Codex](https://learn.chatgpt.com/docs/build-skills) và [Antigravity CLI](https://antigravity.google/docs/skills/#cli-skill-locations) tìm trong `~/.agents/skills/`. ASS3M cài các tệp, còn agent nạp skill khi phù hợp với quy tắc của vai trò và repo.

| Khi nào | Skill đi kèm |
| --- | --- |
| Build, trước khi đề xuất cách sửa bug, crash, bài kiểm thử thất bại hoặc vấn đề hiệu năng | [`diagnosing-bugs`](skills/diagnosing-bugs/SKILL.md) hướng dẫn tìm nguyên nhân. |
| Build, khi thêm tính năng hoặc đổi hành vi và repo đã có thiết lập kiểm thử | [`tdd`](skills/tdd/SKILL.md) hướng dẫn viết kiểm thử trước khi triển khai. |
| Verify và Review, khi chọn các bước kiểm tra theo diff | [`scoped-verify`](skills/scoped-verify/SKILL.md) giúp Builder thu hẹp phạm vi kiểm tra ở các lượt sửa. Tech Lead hoặc Code Reviewer dùng skill này để xác nhận bằng chứng và chọn bước kiểm tra khi review. Builder vẫn chạy toàn bộ các bước Verify trong plan trên HEAD cuối trước lượt review cuối. |
| Từ Verify đến Ship, trước khi báo thành công, commit hoặc mở PR | [`verification-before-completion`](skills/verification-before-completion/SKILL.md) yêu cầu chạy lại bước kiểm tra phù hợp và xác nhận kết quả thực tế. |

Intake và việc viết plan không cần thêm skill. Trước khi giao việc, [Tech Lead](agents/ass3m/lead.md) đọc skill [`orchestration`](https://github.com/stablyai/orca/blob/main/skills/orchestration/SKILL.md) của Orca để tiếp quản pane Builder và điều phối worker. Dùng [`orca-cli`](https://github.com/stablyai/orca/blob/main/skills/orca-cli/SKILL.md) khi cần thao tác với worktree hoặc terminal. Nếu thiếu một trong hai skill, xem [hướng dẫn cài skill của Orca](https://github.com/stablyai/orca/blob/main/docs/site/content/docs/cli/skills.mdx).

Khi cần QA, chỉ thiết lập công cụ cho nền tảng được kiểm thử. Web dùng Playwright CLI với Chrome, còn mobile dùng Maestro với thiết bị hoặc trình mô phỏng. Các ca web cần Puppeteer dùng bản có sẵn trong worktree của sản phẩm. Xem [thiết lập web](agents/ass3m/e2e/README.md#web-setup) và [thiết lập mobile](agents/ass3m/e2e/README.md#mobile-setup).

## Từ kế hoạch đến pull request

Ví dụ yêu cầu thanh toán hết thời gian chờ dù đơn hàng đã được tạo. Khi thử lại, app cần trả về đơn cũ, nhưng hiện tại lại tạo thêm một đơn.

1. **Tech Lead** ghi hành vi mong đợi và các bước kiểm tra vào `.flow/plan.md`. **Builder** sửa trên nhánh của task rồi chạy các bước kiểm tra đó.
2. **QA Tester**, nếu cần, tái hiện lỗi hoặc xác nhận bản sửa trên app thật và lưu bằng chứng. **Code Reviewer** kiểm tra commit và ghi kết quả. Tech Lead có thể tự review thay đổi nhỏ, ít rủi ro và hỏi bạn trước khi mở Code Reviewer độc lập.
3. **Bạn** đọc kết quả rồi quyết định có duyệt push và mở PR hay không. Nếu Builder tạo thêm commit trước đó, PASS cũ không còn áp dụng cho commit mới.

## Thử với một task

Cần có Git, zsh, Python 3, Orca với lệnh `orca` có trong PATH, các CLI agent đã đăng nhập qua Orca (mặc định là Claude và Codex), và Node.js 18 trở lên để chạy `ass3m ui`. Xem [Cài đặt](#cài-đặt) để biết các tùy chọn và cách nâng cấp.

1. **Cài ASS3M.** Giữ bản checkout này nếu cài bằng liên kết mặc định. Để sao chép các tệp, dùng `./install.sh --copy`.
   ```sh
   git clone https://github.com/andiez02dev/ass3m.git ~/ass3m
   cd ~/ass3m
   ./install.sh
   ```

2. **Thêm `ass3m` vào PATH và kiểm tra bản cài.**
   ```sh
   export PATH="$HOME/.local/bin:$PATH"
   ass3m --help
   ./install.sh --status
   ```
   Thêm dòng `export` vào `~/.zshrc` để dùng cho các phiên sau. Với cách cài bằng liên kết, `ass3m status` cho cùng kết quả. Nếu đã cài bằng `--copy`, hãy chạy `./install.sh --status` từ bản checkout ASS3M.

3. **Đăng ký repo của sản phẩm trong Orca.** Dùng một bản checkout Git riêng cho sản phẩm. Thay `~/code/my-app` bằng đường dẫn đến bản checkout đó.
   ```sh
   cd ~/code/my-app && git rev-parse --verify HEAD
   ```
   Chỉ tiếp tục nếu lệnh kiểm tra in ra mã commit của repo sản phẩm. Nếu `cd` báo lỗi, sửa đường dẫn rồi chạy lại bước kiểm tra. Nếu repo chưa có commit, tạo commit đầu tiên bằng `git commit --allow-empty -m "Initial commit"` rồi kiểm tra lại. Sau đó chạy các lệnh dưới đây trong cùng terminal.
   ```sh
   orca repo add --path "$PWD"
   orca repo show --repo "path:$PWD"
   ```
   Bỏ qua `orca repo add` nếu repo đã có trong danh sách của Orca. Nếu thêm repo trong ứng dụng Orca, dùng `orca repo show` để xác nhận.

4. **Tạo task từ repo của sản phẩm.**
   ```sh
   ass3m new fix-checkout-retry
   ```
   Orca tạo worktree liên kết và nhánh theo tiền tố đã cấu hình, từ nhánh gốc mặc định của repo (dùng `-b <base>` để chọn nhánh gốc khác). ASS3M in `worktree: <path>` và mở một tab `ASS3M · <folder>` với Tech Lead bên trái và Builder đang chờ bên phải. Khi Orca Tracker chưa hoạt động, bên dưới Tech Lead có thêm tracker trong terminal. Git bỏ qua `.flow/` theo `info/exclude` của repo. Cả hai pane chờ bạn giao việc cho Tech Lead. Nếu có ticket, đặt tên theo dạng `TICKET-slug` trong [quy tắc đặt tên](agents/ass3m/commit-policy.md#naming).

5. **Giao task cho Tech Lead.** Trong pane bên trái, mô tả lỗi đang xảy ra và kết quả bạn mong đợi. Ví dụ, “Thử thanh toán lại sau khi hết thời gian chờ thì app tạo thêm một đơn. Lần thử lại cần trả về đơn đã có. Task này không có ticket.” Tech Lead hỏi thêm những gì chưa xác định được từ mã nguồn, ghi `.flow/plan.md` với `Status: planned`, rồi giao kế hoạch cho Builder ở pane bên phải. Tech Lead hỏi bạn trước mỗi lần mở Code Reviewer, push hoặc mở PR.

6. **Xem task trên máy.**
   ```sh
   ass3m ui
   ```
   Trong Console tại `http://127.0.0.1:4173`, chọn repo của sản phẩm rồi mở `fix-checkout-retry` ở mục **Worktrees** để đọc `.flow/plan.md`. Nếu thấy “No flow plan yet”, Tech Lead vẫn chưa ghi kế hoạch. Nhấn Ctrl-C để dừng Console. Xem tùy chọn cổng và trình duyệt ở phần [Lệnh](#lệnh).

## Cài đặt

### Nâng cấp từ Mergecraft

Giữ nguyên checkout cũ và các liên kết của nó. Dùng một thư mục riêng chứa mã nguồn bản mới đã xác minh. Giữ cả hai phiên bản đến hết thời hạn quay lui. Hỗ trợ bản cài v3 hoàn tất từ v0.1.0, v0.6.0 và v0.7.0, kể cả bản sao do Setup tạo khi có. v0.2.0 đã được kiểm tra cơ bản.

**Đã gỡ v3?** Khi đã gỡ xong runtime, tài liệu hướng dẫn và các lệnh khởi chạy cũ, hãy chạy trực tiếp `./install.sh`, `./install.sh --copy` hoặc dùng Setup. Bỏ qua `--migrate`. Cách này cũng áp dụng sau khi quay lui. Giữ nguyên `~/.ass3m-install/migration.json`, các bản lưu, `~/.mergecraft-install/state.json` và ID sao lưu cũ. Trước khi cài, `--status` báo thiếu các tệp của bản mới. Hãy kiểm tra lại sau khi cài.

Khi gỡ bản sao cài từ terminal, Setup có thể giữ lại chỉ dẫn chung. Trình gỡ cũng có thể giữ lại skill đã chỉnh sửa. Các tệp này vẫn là tệp cá nhân dù còn tên trong biên nhận cũ. Bạn có thể sửa hoặc xóa các tệp này trước hoặc sau khi cài lại. Hãy kiểm tra đường dẫn vai trò cũ hoặc chạy `./install.sh --copy --replace-instructions` để sao lưu và thay thế chỉ dẫn. Nếu tệp chỉ dẫn cá nhân là liên kết trỏ vào đường dẫn mà trình cài đặt cần thay đổi, hãy chuyển liên kết đó sang đích khác trước. Nếu thư mục cha không an toàn, thiếu tệp cốt lõi hoặc biên nhận hỏng, hãy sao lưu riêng các tệp và biên nhận. Kiểm tra đường dẫn được báo và chạy `./install.sh --status` từ bản cũ. Hoàn tất thao tác đang dở bằng đúng nguồn và tham số ban đầu. Khôi phục trạng thái đã xác minh trước khi thử lại. Không xóa hay sửa biên nhận để ép cài đặt.

Giải nén **bản mới** với `umask 022`. Nếu các tệp của bản mới cho phép nhóm ghi, hãy giải nén lại vào thư mục mới trước khi chuyển. Giữ nguyên bản cài cũ.

Nếu các tệp của bản sao v3 cho phép nhóm ghi do `umask 002`, hãy sao lưu cấu hình và tệp cá nhân trước. Chạy `./install.sh --status` bằng trình cài đặt cũ. Chỉ khi bản sao còn nguyên vẹn, hãy giải nén đúng bản phát hành cũ đã xác minh vào thư mục mới với `umask 022`, chạy `./install.sh --copy` ở đó, lưu ID sao lưu và kiểm tra lại trạng thái trước khi chuyển. Với bản liên kết hoặc bản sao đã chỉnh sửa, hãy dừng và đối chiếu thủ công. Đổi quyền trực tiếp sẽ làm sai thông tin sở hữu.

1. Dừng các phiên Console, thao tác ghi cấu hình và mở layout. Kiểm tra worktree, tab, pane, yêu cầu còn dở, tài khoản và tác vụ tự động. Chỉ tạm dừng tác vụ đã thống nhất. Nếu có thao tác v3 chưa xong, hoàn tất bằng đúng nguồn, trình cài đặt và tham số ban đầu.
2. Sao lưu riêng từng tệp gốc. Trong từng worktree chạy `git config --show-origin --show-scope --includes --get-regexp '^(mergecraft|ass3m)\.'`. Chép khóa vai trò sang `ass3m.<role>` tại cùng nguồn và phạm vi, giữ thứ tự, include có điều kiện và khóa cũ. Thêm `ASS3M_<ROLE>` bên cạnh `MERGECRAFT_<ROLE>` tại nơi gọi. Xử lý xung đột trước khi chuyển. Không bật worktreeConfig để di chuyển. So sánh `ass3m model <role>` trước và sau. Console chỉ xóa giá trị trực tiếp, nên giá trị từ include vẫn có thể có hiệu lực.
3. Cập nhật plugin tại chỗ với cùng mã `andiez02dev.ass3m`. Xem lại quyền nếu Orca yêu cầu, giữ nguyên tab và thư mục cũ. Dừng nếu chưa chấp thuận hoặc có nhiều bản đang hoạt động. Setup hướng dẫn chạy trong terminal. Từ thư mục bản mới chạy `./install.sh --migrate`, lưu ID, sau đó chạy `rehash`, `./install.sh --status`, `ass3m model builder` và `ass3m doctor`.
4. Kiểm tra Console, Tracker, model, đường dẫn, ID, SHA và bằng chứng trước khi bật lại tác vụ. Giữ lịch, ID và lịch sử khi cập nhật lệnh. Tự đối chiếu chỉ dẫn, lệnh Verify, tên thư mục repo và yêu cầu chưa gửi. Giữ nguyên bằng chứng cũ. Cập nhật profile và liên kết Node ở đúng tài khoản của pane. Chỉ chuyển AVD đã dừng bằng SDK sau khi được duyệt riêng.

Trình cài đặt không chạy mã trong cấu hình cũ. Cần tệp UTF-8 thông thường, một liên kết, xuống dòng LF, chỉ gồm chú thích, dòng trống và phép gán giá trị trực tiếp. Với liên kết, metadata không hỗ trợ hoặc lệnh shell, giữ bản gốc, xác minh giá trị trong môi trường cách ly rồi chuẩn hóa thủ công. Bản sao có chỉnh model phải giữ đúng thư mục ban đầu và các tệp khác phải khớp gói. Gói không chứng minh được thời gian sửa từng tệp. Cần cùng hệ thống tệp cục bộ có khóa, đổi tên độc quyền và đồng bộ thư mục.

Nếu bị ngắt, xem `./install.sh --status` rồi chạy lại đúng lệnh từ cùng nguồn. Muốn quay lui, dừng các tác vụ như trước và chạy `./install.sh --rollback-migration "$migration_id"`. Nếu bị ngắt khi quay lui, chỉ chạy lại lệnh này với đúng ID. Khi dữ liệu thay đổi, giữ cả hai phía, xuất sang hai vị trí trống và đối chiếu. Không xóa khóa theo tuổi hay ghi đè dữ liệu mới. Xem [cách trích xuất bản sao lưu cũ](README.md#restore-a-previous-installation) kể cả ID đuôi sáu ký tự. Liên kết tương đối có thể chỉ hoạt động ở vị trí gốc. Khôi phục Git và biến môi trường theo từng nguồn, kiểm tra bản cũ, rồi hoàn tác plugin riêng bằng chức năng Orca hỗ trợ. Sao chép lựa chọn `ass3m-ui-theme` về `mergecraft-ui-theme` ở cùng origin, hoặc chọn lại nếu đổi cổng.

Để mở layout, thêm repo Git vào Orca và bảo đảm có thể gọi Git, zsh, Python 3 và CLI `orca` qua PATH (`ass3m ui` và plugin Tracker tùy chọn cần thêm Node.js 18 trở lên). Cấu hình và đăng nhập các CLI được chọn cho từng vai trò (mặc định là Claude và Codex, hoặc Antigravity `agy` nếu cấu hình). Thêm `~/.local/bin` vào PATH để gọi lệnh `ass3m`. Chạy trình cài đặt từ thư mục gốc của repo. Nếu cài bằng link, hãy giữ lại bản checkout đó. Tracker là plugin tùy chọn, cần Orca từ 1.4.312 trở lên và quyền nạp plugin. [Hướng dẫn bật Tracker](README.md#optional-orca-tracker).

```sh
./install.sh                         # tạo liên kết tới bản checkout này
./install.sh --copy                  # chép các tệp của ASS3M
./install.sh --replace-instructions   # sao lưu và thay thế chỉ dẫn cá nhân (dùng được cùng --copy)
./install.sh --status                # kiểm tra các mục đã cài hoặc được giữ lại
./install.sh --uninstall             # gỡ các mục do trình cài đặt quản lý và chưa bị sửa
./install.sh --restore <backup-id>    # khôi phục các bản gốc đã lưu trong lần cài này
```

Cả hai chế độ cài đều giữ chỉ dẫn cá nhân có sẵn tại `~/.agents/AGENTS.md`, `~/.claude/CLAUDE.md` và `~/.codex/AGENTS.md`, kể cả liên kết. Khi tệp dùng chung là tệp cá nhân, trình cài đặt bỏ qua các liên kết còn thiếu và in từng đường dẫn đã bỏ qua. Các mục khác bị thay thế được sao lưu trong `~/.ass3m-backups/<backup-id>/` theo đường dẫn tương đối từ thư mục cá nhân. Dùng đúng ID được in khi cài.

## Lệnh

Lệnh ngắn `ass3m` (cài ở `~/.local/bin/ass3m`), dùng cho mọi repo đã thêm vào Orca. Repo lấy từ `-r <tên|đường dẫn>` hoặc thư mục đang đứng:

```sh
ass3m new FNX-60-prevent-duplicate-invitations [-b base] [-r repo]  # tạo worktree và mở ASS3M
ass3m open [worktree]                           # mở ASS3M trong worktree của task; worktree = tên trong `ass3m ls` hoặc đường dẫn, mặc định thư mục hiện tại
ass3m track [worktree]                          # tracker ngay trong terminal này
ass3m ui [--port <port>] [--no-open]            # mở Console cục bộ với bộ chọn repo (127.0.0.1, mặc định cổng 4173)
ass3m start [--keep-open] <role> <request.md> [worktree]   # mở worker mới cho một vai trò; Code Reviewer chỉ sau khi bạn đồng ý; --keep-open giữ worker mở sau khi báo kết quả (Builder thứ hai)
ass3m ls [-r repo]                              # liệt kê worktree
ass3m set-status <status> [worktree]            # đổi dòng Status trong plan; từ chối bước chuyển không hợp lệ (không có status: in bảng)
ass3m model <role> [--for cli|worker-start]     # in lệnh agent hoặc cờ worker-start của một vai trò: ASS3M_<ROLE>, git config, rồi models.conf (xem phần Model)
ass3m status                                    # kiểm tra bản cài bằng liên kết (nếu cài bằng bản chép, chạy ./install.sh --status từ checkout)
ass3m doctor                                    # kiểm tra công cụ và thiết bị E2E, kể cả trình mô phỏng iOS đang chạy
```

Nếu plan cũ thiếu `Branch:`, `ass3m set-status` sẽ cảnh báo, còn nếu có `Branch:`, lệnh sẽ từ chối cập nhật khi HEAD ở trạng thái detached hoặc khi nhánh của worktree khác với `Branch:`, kể cả khi hai nhánh có cùng mã SHA.

`ass3m set-status review-pass` yêu cầu worktree sạch và kết quả PASS cho mã SHA đầy đủ của HEAD hiện tại, không còn vấn đề cản trở. Mỗi vòng lưu một báo cáo mới ở `.flow/review-r<n>.md`. Lệnh này và cả hai Tracker đọc báo cáo có số vòng lớn nhất, chỉ dùng `.flow/review.md` khi chưa có báo cáo đánh số.

Với task không có ticket, dùng tên như `ass3m new explain-model-selection`. Hãy truyền tên đầy đủ. ASS3M chuyển tên này cho Orca, còn Orca áp dụng tiền tố nhánh Git đã cấu hình. Xem ví dụ về commit và tiêu đề PR trong [quy tắc đặt tên](agents/ass3m/commit-policy.md#naming).

`ass3m open` từ chối bản checkout chính của repo: mỗi task chạy trong worktree liên kết riêng (`ass3m new <tên>`), nên `.flow/` của task biến mất khi xoá worktree.

`ass3m ui` mở ASS3M Console, không phụ thuộc thư viện ngoài (cài trong `~/.orca/ass3m/runtime/ui`), chỉ lắng nghe trên `127.0.0.1` (mặc định cổng `4173`; dùng `--port 0` để hệ điều hành cấp cổng tự động hoặc `--no-open` nếu không muốn tự mở trình duyệt). Dùng bộ chọn cạnh tên repo để chuyển giữa các repo Git cục bộ đã đăng ký trong Orca ngay trên cùng tab. Console mặc định chọn repo nơi chạy lệnh và vẫn dùng được repo đó khi không lấy được danh sách từ Orca. Giao diện liệt kê các worktree của repo đang chọn, tự làm mới trực tiếp và hiển thị `.flow/plan.md`, các vòng review đánh số (`.flow/review-r<n>.md`), báo cáo kiểm thử cùng ảnh chụp màn hình trong `.flow/test/`, và cấu hình vai trò hiệu lực (`ASS3M_<ROLE>`, `git config`, `models.conf`). Trong **Models & Roles**, bạn có thể xem trước và lưu thay đổi ở cấp worktree, repo, máy hoặc tệp mặc định. Nút lưu và xóa thiết lập hiển thị đích thay đổi. Cấu hình cấp máy và tệp `models.conf` được hiển thị là các thiết lập dùng chung cho mọi repo. **Guides & Rules** hiển thị hướng dẫn và mẫu đi kèm ASS3M. **Doctor & Hygiene** kiểm tra bản cài đặt và cho phép xóa nhánh cục bộ đã hợp nhất vào `main` sau khi xác nhận, nếu không có worktree nào đang dùng nhánh đó.

Các script gốc bên dưới vẫn dùng được trực tiếp.

Mở ASS3M cho một worktree bất kỳ đã có trong Orca:

```sh
~/.orca/ass3m/runtime/layout.sh /đường/dẫn/worktree
~/.orca/ass3m/runtime/layout.sh /đường/dẫn/worktree "Tên riêng"
```

Mặc định mở **một tab: Tech Lead bên trái, Builder (mặc định là Codex) bên phải**, tên `ASS3M · <tên thư mục>`. Agent, model và effort của từng vai trò xem ở phần Model. Tech Lead dùng luật trong `~/.agents/ass3m/lead.md`. Hai CLI khởi động sẵn, chưa có task thì chờ bạn giao việc. Mở ASS3M cũng thêm `/.flow/` vào file `info/exclude` dùng chung của repo (nếu `.flow/` chưa bị bỏ qua) để ghi chú riêng trong `.flow/` không lọt vào git; `.gitignore` của repo không bị sửa. Mở ASS3M không tự chuyển focus; các terminal cũ không bị đóng hoặc đổi cấu hình.

Chọn **ASS3M** ở thanh bên phải của Orca để xem task, giai đoạn, bước tiếp theo và những việc đang chờ bạn. Tab chỉ đọc này ghi rõ tên worktree mà Orca báo là đang hoạt động và hiển thị cùng thông tin ở mọi cửa sổ. **Full view** mở Tracker và giữ trang đang mở trong đó.

Bấm **ASS3M** trên thanh trạng thái hoặc chọn **Open ASS3M Tracker** trong bảng lệnh của Orca để mở tab **ASS3M Tracker** trong dự án thư mục **ASS3M**. Tracker mặc định hiển thị repo được chọn gần nhất và liệt kê các task đang cần bạn ở tất cả repo. Chọn **All worktrees** để xem task ở các repo khác, hoặc **New** để tạo task trong một repo Git cục bộ. [Hướng dẫn bật ASS3M Tracker](README.md#optional-orca-tracker).

**All worktrees** nhóm các task theo dự án Orca. Trong cùng dự án, các worktree được xếp chung dưới một ticket khi mỗi plan có đúng một dòng `Ticket:` với cùng mã hợp lệ và một dòng `Branch:` khớp tên nhánh đầy đủ của checkout, chẳng hạn `refs/heads/fix/login`. Mở task rồi chọn tab repo để xem sáu giai đoạn, vai trò, thông tin Git và hồ sơ riêng của từng worktree. **Shared Lead** hiển thị **Not verified** vì Orca không ghi nhận Lead phụ trách những worktree nào.

**Needs you** vẫn hiển thị khi bạn thu gọn dự án hoặc ticket. Yêu cầu Owner của plan thuộc nhánh khác hoặc có thông tin định danh mơ hồ chỉ hiển thị để đọc. Nếu không truy cập được checkout, Tracker giữ lại yêu cầu Owner gần nhất đang chờ cho đến khi checkout trở lại hoặc được xác nhận đã bị xóa hay thay thế. Thanh trạng thái chỉ đếm các task đọc được và đang cần bạn xử lý. Dòng **Nested path** chỉ hiển thị thông tin nhận diện workspace và các agent đang mở.

**Cài đặt ASS3M trực tiếp từ plugin Orca (macOS)**

ASS3M là dự án cộng đồng độc lập. Trong Orca, mở **Settings → Plugins**, tìm **ASS3M** trong mục **Community** rồi cài đặt. Để cài từ GitHub, chạy `orca plugin install andiez02dev/ass3m`. Orca liệt kê các quyền được yêu cầu rồi dừng. Hãy xem các quyền đó, rồi chạy lại đúng lệnh này kèm `--approve <fingerprint>` mà Orca in ra. Sau khi phê duyệt plugin, mở **ASS3M Tracker** từ thanh trạng thái hoặc bảng lệnh.

Trang **Setup** hiển thị phiên bản, danh sách đường dẫn sẽ sao chép vào thư mục người dùng, các skill cá nhân được giữ lại và công cụ còn thiếu; không có tệp nào được ghi trước khi bạn bấm **Set up ASS3M**. Chế độ Setup sao chép tệp (không liên kết vào thư mục plugin của Orca), không tạo hoặc sửa `AGENTS.md` / `CLAUDE.md` toàn cục, giữ nguyên skill trùng tên của bạn và giữ `models.conf` khi nâng cấp. Nếu Setup, Update hoặc Remove dừng khi đang xử lý một tệp, Tracker hiện **Resume setup** hoặc **Finish removing**. Nếu dừng giữa hai tệp, các lựa chọn phụ thuộc vào lệnh `ass3m`: Setup thêm lệnh này sau cùng, còn Remove xóa nó đầu tiên. Khi không có lệnh này mà vẫn còn tệp có thể xóa, Tracker hiện cả **Set up ASS3M** và **Finish removing**. Khi lệnh vẫn còn, bạn có thể bấm **Remove ASS3M** trong **Setup**. Nếu bản cập nhật còn dở, Tracker cũng hiện **Update ASS3M**. Hãy bấm **Setup** ở chân trang → **Remove ASS3M** **trước** khi gỡ plugin khỏi Orca (Orca không chạy dọn dẹp khi gỡ plugin; nếu đã gỡ rồi, hãy cài lại plugin rồi bấm **Remove ASS3M**). Các thiết lập `models.conf` đã chỉnh được sao lưu vào `~/.ass3m-backups` trước khi xóa; các tệp chỉ dẫn toàn cục từ lần cài bằng terminal trước đó vẫn được giữ (dùng `./install.sh --uninstall` nếu muốn xóa). Giới hạn: Setup trong plugin hiện hỗ trợ macOS và repo Git cục bộ; nếu đặt `CLAUDE_CONFIG_DIR` tùy chỉnh, hãy tự thêm skill vào thư mục đó. Bấm **Set up ASS3M**, sau đó bấm **New** để tạo task đầu tiên.

Giữ riêng quyền cũ của `local.mergecraft-tracker`. Dừng phiên phát triển cũ rồi chạy `orca plugin dev load . --json` từ thư mục gốc mới. Xác minh dấu vân tay riêng. Tránh chạy đồng thời với bản từ catalogue.

Khi bản checkout chính của repo có tệp `.flow/plan.md` an toàn trên một nhánh có tên, Tracker hiển thị nhãn **Primary checkout** cho bản đó và **Layout** vẫn chỉ dùng được với worktree liên kết.

Khi Orca báo plugin ở trạng thái running hoặc idle, `ass3m new` và `ass3m open` chỉ mở hai pane Tech Lead và Builder. Khi plugin chưa chạy, ASS3M mở thêm pane tracker trong terminal. Bạn vẫn có thể chạy `ass3m track` trong terminal.

Bấm vào một dòng task để mở trang Task. Đầu trang hiển thị nhánh, mã HEAD rút gọn và trạng thái thay đổi trong worktree. **Waiting for you** và **Next step** cho biết việc đang chờ bạn và bước tiếp theo. Dòng review cho biết báo cáo đánh giá commit nào. Mở **Git details** để xem SHA đầy đủ, nhánh gốc và các mã định danh.

Chọn một trong sáu bước để xem agent, bằng chứng và hoạt động gần đây của bước đó. Nhãn **Now** vẫn đánh dấu giai đoạn hiện tại khi bạn chọn bước khác. Bấm **Focus** để chuyển đến terminal, **Open worktree** để mở worktree của một phiên Orca Chat hoặc **Open** để đọc hồ sơ trong trình chỉnh sửa của worktree đó. Mở **All sessions** để xem các phiên khác và những vai trò chưa mở phiên. **Activity history** liệt kê từng sự kiện đã ghi nhận. Dùng **‹ Tracker** để quay về danh sách. Khi plugin còn chạy, chọn dự án thư mục **ASS3M** để trở lại trang đang xem. Ảnh đại diện các vai trò dùng [DiceBear Pixel Art theo giấy phép CC0 1.0](plugins/ass3m-tracker/assets/sidebar-avatars/LICENSE.md).

Bấm vào biểu tượng agent để chuyển đến terminal, hoặc mở worktree nếu agent đang dùng Orca Chat. Dùng **Next agent** trong Tracker hoặc lệnh **ASS3M: Jump to next agent that needs you** để lần lượt đến các agent đang cần bạn.

Bạn giao việc → Tech Lead lập plan → giao việc vào pane Builder có sẵn trong cùng tab → nhận kết quả/kiểm tra → **hỏi bạn trước khi tạo Code Reviewer** (hoặc Tech Lead tự review nếu thay đổi nhỏ, ít rủi ro). Không push/merge nếu bạn chưa giao. Tài khoản Claude, Codex và Antigravity do bạn tự chọn/chuyển trong Orca; ASS3M không chọn tài khoản.

Quy tắc của từng vai trò chỉ nằm trong các file tiếng Anh, file này không chép lại:

- **Tech Lead** (`lead`): `~/.agents/ass3m/lead.md` (cách chọn Tech Lead review hay Code Reviewer riêng, file lessons, hồ sơ repo trong `~/.agents/ass3m-repos/`, `.flow/pr.md`).
- **Builder** (`builder`): `~/.agents/ass3m/builder.md`.
- **QA Tester** (`tester`, khi cần) chạy các ca kiểm thử đầu cuối hoặc tái hiện lỗi đã báo cáo. [Quy tắc của QA Tester](agents/ass3m/tester.md). Xem [hướng dẫn bộ công cụ E2E](agents/ass3m/e2e/README.md) để cài đặt Playwright CLI và Maestro.
- **Code Reviewer** (`reviewer`, phiên mới): `~/.agents/ass3m/reviewer.md` (dùng lại bằng chứng của Builder, khi nào chạy lại Verify).
- Quy tắc đặt tên và commit (tên worktree và nhánh, tiêu đề PR, amend/fixup, viết lại lịch sử): `~/.agents/ass3m/commit-policy.md`.

Sau khi bạn đồng ý review, Tech Lead mở Code Reviewer bằng `ass3m start reviewer .flow/review-request-r2.md`. File request viết từ `~/.agents/ass3m/reviewer-request.template.md`; dòng đầu của nó phải là `Read ~/.agents/ass3m/reviewer.md before anything else.`, nếu không lệnh sẽ từ chối. Lệnh không tự hỏi hay kiểm tra sự đồng ý của bạn; việc hỏi trước là luật của Tech Lead. Builder thứ hai được mở bằng `ass3m start --keep-open builder <request>` để vẫn mở cho các lượt sửa; Code Reviewer không có cờ này nên tự đóng sau khi báo kết quả.

Khi cần QA Tester, Tech Lead mở phiên bằng `ass3m start tester <request-path>` với file request viết từ `~/.agents/ass3m/tester-request.template.md`.

## Kiểm tra

Từ thư mục gốc của repo:

```sh
for f in install.sh bin/ass3m ass3m/*.sh agents/ass3m/e2e/pw tests/orca-qa/*.zsh; do zsh -n "$f" || exit 1; done
python3 tests/verify_ass3m.py
node --test tests/tracker.test.mjs
node --test tests/agents.test.mjs
node --test tests/setup.test.mjs
node --test tests/ui.test.mjs
node --test tests/e2e-harness.test.mjs
node --test tests/orca-qa.test.mjs
orca plugin validate .
orca plugin check .
orca plugin inspect . --json
orca plugin test . --json
```

Dùng [trình chạy QA cho Orca](tests/orca-qa/README.md) để tái hiện bản nâng cấp ASS3M cục bộ trên ứng dụng riêng đã được phê duyệt.

Bộ kiểm tra Python dùng Git và zsh trong repo tạm, với lệnh giả lập Orca và các agent. Các bài kiểm tra worker, trạng thái agent của Tracker và giao diện Web (`ass3m ui`) dùng bộ chạy test tích hợp của Node (riêng bài kiểm tra worker và Web UI tạo thêm repo Git tạm). Các bước kiểm tra manifest và plugin dùng CLI Orca và có thể chạy mà không cần mở ứng dụng. Để kiểm tra tích hợp IDE, tài khoản và điều phối agent, cần chạy riêng một vòng build và review thực tế.

[Workflow cho PR](.github/workflows/verify.yml) tự hủy các lượt chạy cũ khi cùng PR có commit mới và chạy song song hai job với Node 24.22.2. `Verify (Linux)` trên `ubuntu-latest` kiểm tra cú pháp zsh, bộ kiểm tra Python và các bài test Node. `Verify (Linux · Orca plugin)` trên `ubuntu-24.04` kiểm tra mã SHA-256 của gói Orca 1.4.312 amd64 rồi chạy `orca-ide plugin validate`, `orca-ide plugin check`, `orca-ide plugin inspect` và `orca-ide plugin test`. Lệnh cuối dùng trình chạy test của Orca để chạy các bộ test Node và các bài kiểm tra tab ASS3M ở thanh bên. Xem kết quả cả hai job của đúng commit trên PR để xác nhận toàn bộ các bước kiểm tra đã qua.

## Mở rộng

- Thêm skill: tạo thư mục `skills/<tên>/` có `SKILL.md` (frontmatter `name` trùng tên thư mục, có `description`) và `agents/openai.yaml` khai báo `allow_implicit_invocation` cho Codex.
- Thêm vai trò: tạo `agents/ass3m/<role>.md` mở đầu bằng `# ASS3M — <Role>`, trong đó tiêu đề dùng khóa vai trò và có thể thêm một từ mô tả ở trước (ví dụ `# ASS3M — Code Reviewer` cho `reviewer`); vai trò nào được mở từ một request (mọi vai trò trừ Tech Lead) cần thêm `agents/ass3m/<role>-request.template.md` có dòng đầu là `Read ~/.agents/ass3m/<role>.md before anything else.`; thêm ba dòng `<ROLE>_AGENT/_MODEL/_EFFORT` vào `models.conf`, rồi viết vào `lead.md` khi nào Tech Lead gọi nó bằng `ass3m start <role> <request>`.
- Thêm CLI agent: thêm nhánh trong `agent_bin` và `agent_flags` của `bin/ass3m` để ánh xạ tên adapter sang tệp thực thi CLI cùng cờ model/effort, và thêm nhánh khởi động Tech Lead trong `ass3m/layout.sh` nếu CLI đó dùng cho Tech Lead.

`tests/verify_ass3m.py` báo lỗi nếu thiếu một trong các phần trên.

## Model

`~/.orca/ass3m/models.conf` giữ agent, model và effort mặc định của từng vai trò. Các adapter `<agent>` được hỗ trợ gồm `claude`, `codex` và `antigravity` (`agy` cũng được chấp nhận làm bí danh và chuẩn hóa về `antigravity`). Trong các pane terminal (`ass3m model <role>` / `--for cli`), `antigravity` chạy `agy --model <model> --effort <effort>`; khi mở worker qua `ass3m start` (`--for worker-start`), lệnh truyền `--agent antigravity --model <model> --effort <effort>` cho Orca. Khi ghép `<model>` với `<effort>`, hãy dùng mã model gốc từ `orca agent models --agent antigravity` (không dùng bí danh CLI đã gắn sẵn hậu tố effort).

Muốn ghi đè riêng một vai trò mà không sửa `models.conf`, đặt biến môi trường `ASS3M_<ROLE>` hoặc `ass3m.<role>` trong `git config` thành `<agent>/<model>/<effort>` theo thứ tự ưu tiên từ cao xuống thấp:

| Mức | Lệnh |
|---|---|
| Biến môi trường (lệnh/shell hiện tại) | `ASS3M_BUILDER=<agent>/<model>/<effort> ass3m ...` (chưa đặt hoặc `""` sẽ chuyển xuống mức sau; giá trị khác rỗng nhưng sai định dạng bị từ chối ngay) |
| Task (worktree này) | `git config --worktree ass3m.builder <agent>/<model>/<effort>`; cần bật `git config extensions.worktreeConfig true` một lần cho mỗi repo |
| Repo (mọi worktree của nó) | `git config --local ass3m.builder <agent>/<model>/<effort>` |
| Máy (mọi repo) | `git config --global ass3m.builder <agent>/<model>/<effort>` |
| Mặc định (`models.conf`) | `<ROLE>_AGENT`, `<ROLE>_MODEL` và `<ROLE>_EFFORT` trong `~/.orca/ass3m/models.conf` |

Để bỏ ghi đè biến môi trường, dùng `unset` (hoặc `ASS3M_<ROLE>=""`); với `git config`, chạy `git config --unset` kèm cùng cờ mức để quay về mức sau. Chạy `ass3m model <role>` trong một worktree để xem vai trò đó đang dùng gì; giá trị không đủ ba phần hoặc agent chưa có adapter sẽ bị từ chối. Tech Lead và pane Builder nhận lệnh lúc mở layout (Tech Lead nhận pane đó bằng `worker-start --terminal`, lệnh này không đi kèm được `--model` hay `--effort`), nên thay đổi chỉ tới hai pane này sau khi chạy lại `ass3m open`; vai trò mở bằng `ass3m start` dùng giá trị mới ngay. Tech Lead chạy Claude nạp `lead.md` làm system prompt; Tech Lead chạy Codex nhận lời nhắc đầu tiên bảo đọc file đó, còn Tech Lead chạy Antigravity nhận cùng lời nhắc đầu tiên qua `--prompt-interactive`.

Với Codex CLI 0.180.0, pane Codex do ASS3M mở sẽ hiện cảnh báo lúc khởi động vì `-c/--config` không còn được khuyến nghị cho `model_reasoning_effort`. Vai trò vẫn chạy đúng effort đã cấu hình. ASS3M giữ cờ này vì trong bản 0.180.0, `codex` ở chế độ tương tác, `codex resume` và `codex fork` chưa có tùy chọn `--effort`. Nếu bỏ cờ, Codex có thể dùng effort của tài khoản hoặc profile. Hãy giữ `-c` và giá trị của cờ khi thêm `resume` hoặc `fork` vào lệnh do `ass3m model <role>` in ra. `ass3m start` truyền `--effort` cho Orca để Orca dựng lệnh Codex, nên worker mở trong terminal cũng có thể hiện cảnh báo này.

Để dùng profile Codex `ass3m-builder` đã có cho pane Builder, tạo liên kết `${XDG_CONFIG_HOME:-$HOME/.config}/ass3m/builder-bin/node` trỏ tới tệp thực thi Node tương thích. Chỉ dùng thư mục này cho Node. Từ lần chạy `ass3m open` hoặc `ass3m new` tiếp theo, Builder chạy Codex sẽ dùng Node đó và `-p ass3m-builder` nếu tài khoản Orca của pane có tệp `ass3m-builder.config.toml`. Xóa liên kết Node để khôi phục cách chạy mặc định.

## Khôi phục

Để trở về cấu hình cá nhân, chạy `./install.sh --uninstall`, sau đó chạy `./install.sh --restore <backup-id>`. Bạn cũng có thể khôi phục trực tiếp nếu mục do lần cài đã chọn tạo ra vẫn nguyên vẹn. Lệnh chỉ khôi phục các mục bị thay thế trong lần cài đó và giữ lại bản sao lưu. Cấu hình cá nhân vẫn được giữ lại.

Lệnh gỡ giữ lại các bản chép đã sửa, các mục từ bản cài cũ chưa xác định được quyền quản lý và các chỉ dẫn mà liên kết cá nhân đang trỏ tới. Khi có xung đột, lệnh in đường dẫn và trả mã thoát khác 0. Nếu bản checkout đã bị di chuyển hoặc xóa, dùng một bản checkout tương thích và giữ thư mục `~/.ass3m-install/` để xác định các mục đã cài và phục hồi khi cần. Nếu thao tác bị gián đoạn, chạy lại cùng lệnh. Nếu lệnh báo một mục đã thay đổi, hãy kiểm tra các đường dẫn hiện tại, bản tạm và bản sao lưu được nêu trước khi di chuyển tệp.

Để gỡ Tracker, thực hiện các bước sau.

1. Gỡ bản plugin dev bằng `orca plugin dev unload local.ass3m --json` (hoặc gỡ bản đã cài trong Orca Settings → Plugins / `orca plugin uninstall <publisher>.ass3m --json`).
2. Nếu đã mở tab Tracker, xóa dự án thư mục **ASS3M** trong Orca.
3. Xóa thư mục `<state>/ass3m/ASS3M` do plugin tạo, gồm `.gitignore` và tệp rỗng `ASS3M Tracker`. Thư mục trạng thái là `$XDG_STATE_HOME` nếu biến này chứa đường dẫn tuyệt đối, hoặc `$HOME/.local/state` trong các trường hợp còn lại. Giữ thư mục cũ đến hết thời hạn quay lui.

Với cách cài mặc định bằng link, các vị trí cài trỏ thẳng vào repo, nên quay lại phiên bản trước chỉ cần `git checkout` hoặc `git revert` trong repo. Cài bằng `--copy` thì chạy lại `./install.sh --copy` sau khi quay lại.

Terminal đang chạy giữ nguyên những gì đã nạp; thay đổi chỉ có hiệu lực ở phiên mở mới.
