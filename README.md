# Arcade Tier Crawler

Tự động crawl dữ liệu milestone từ **Google Cloud Skills Boost Arcade** và publish lên **Firebase Remote Config** mỗi 6 giờ.

---

## Lần chạy gần nhất

<!-- LAST_RUN_START -->
18/12/2026 17:52:04 (GMT+7)
<!-- LAST_RUN_END -->

---

## Yêu cầu

- Node.js 24+
- Playwright (Chromium)
- Firebase project với Remote Config

Dữ liệu crawl được lưu tại:

- [`data/arcade_milestones.json`](data/arcade_milestones.json) — số slot còn lại của các prize tier.
- [`data/arcade_milestones_history/latest.json`](data/arcade_milestones_history/latest.json) — feed nhỏ cho UI (31 ngày gần đây và một mẫu trước mốc 31 ngày, nếu có).
- `data/arcade_milestones_history/YYYY/MM.json` — lịch sử đầy đủ theo tháng UTC, ghi nhận tại lần crawl thành công đầu tiên mỗi ngày UTC và khi số suất hoặc sức chứa thay đổi.
- Dữ liệu cũ trước khi có lịch sử hằng ngày có thể khôi phục từ các commit của `data/arcade_milestones.json` bằng `node scripts/backfill-milestone-history.mjs` sau `npm run build`. Các mốc này được đánh dấu **git-commit** vì ngày commit không chắc là ngày/giờ crawl chính xác.
- [`data/arcade_monthly_games.json`](data/arcade_monthly_games.json) — snapshot danh sách game/lab Arcade đang hoạt động ở lần crawl mới nhất.
- `data/arcade_monthly_games_history/YYYY/MM.json` — archive theo năm/tháng. Ví dụ tháng 09/2026 nằm tại `data/arcade_monthly_games_history/2026/09.json`. File archive được **merge** chứ không replace toàn bộ, nên game đã từng crawl được trong tháng sẽ không bị mất nếu sau đó card biến mất khỏi trang active.

Month archive được xác định theo `deadlineTimeZone` của Arcade (`Asia/Kolkata`), không theo timezone của GitHub runner. Ví dụ deadline `2026-09-30T17:29:28Z` vẫn thuộc **2026-09** của Arcade dù ở Việt Nam lúc đó đã sang ngày 01/10.

---

## Cài đặt & chạy local

### 1. Cấu hình môi trường

```bash
cp .env.example .env
```

Chỉnh `.env`:

```dotenv
PUBLISH_REMOTE_CONFIG=false
FIREBASE_REMOTE_CONFIG_KEY=arcade_milestones
FIREBASE_PROJECT_ID=your-project-id
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}
```

> Mặc định `PUBLISH_REMOTE_CONFIG=false` — crawler chỉ lưu file local, không push lên Firebase.

### 2. Chạy crawler

```bash
npm install
npm start
```

---

## Cấu hình Firebase

### Lấy Service Account

1. Mở [Firebase Console](https://console.firebase.google.com/) → chọn project.
2. **Project settings** → tab **Service accounts**.
3. **Generate new private key** → tải file JSON.
4. Sao chép toàn bộ nội dung vào `FIREBASE_SERVICE_ACCOUNT_JSON` trên **một dòng**:

```dotenv
FIREBASE_SERVICE_ACCOUNT_JSON={"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n","client_email":"..."}
```

> Giữ nguyên `\n` bên trong `private_key`. Không chuyển thành dòng mới thực.

Service account cần role **Firebase Remote Config Admin**.

---

## GitHub Actions

Workflow [`update-arcade-milestones.yml`](.github/workflows/update-arcade-milestones.yml) tự chạy mỗi **6 tiếng** (00:00 / 06:00 / 12:00 / 18:00 giờ Việt Nam) và hỗ trợ chạy thủ công qua `workflow_dispatch`.

Sau mỗi lần chạy, workflow tự commit:

- `data/arcade_milestones.json` nếu dữ liệu milestone thay đổi.
- `data/arcade_milestones_history/latest.json` cùng archive theo tháng tại mốc đầu ngày UTC hoặc khi có biến động suất; bỏ qua các lần crawl không đổi trong cùng ngày.
- `data/arcade_monthly_games.json` nếu snapshot game/lab active thay đổi.
- `data/arcade_monthly_games_history/YYYY/MM.json` nếu có dữ liệu mới/cập nhật của tháng tương ứng.
- `README.md` với thời gian chạy mới nhất.

Nếu không lấy được dữ liệu game/lab tháng trong một lần chạy, crawler vẫn cập nhật milestone/Firebase và giữ nguyên cả snapshot monthly lẫn archive lịch sử trước đó.

### Secrets & Variables

Vào **Settings → Secrets and variables → Actions**:

- **Secret** `FIREBASE_SERVICE_ACCOUNT_JSON` — toàn bộ nội dung file service account JSON.
- **Variable** `FIREBASE_PROJECT_ID` — Firebase project ID.

> `FIREBASE_PROJECT_ID` không bắt buộc nếu service account JSON đã có `project_id`.

### Season transition safety

The legacy milestone array, Firebase `arcade_milestones` parameter, and version-1 history are owned by season `2026`. By default tier updates stop after 25 December 2026 (end of day UTC+05:30, matching the Hub's explicit 2026 season timezone). Set `ARCADE_2026_TIER_COLLECTION_END` to an explicit ISO 8601 timestamp only if continued 2026 prize-counter observation has been confirmed. The crawler does not infer future tiers from the calendar. A new ruleset and a separate seasonal feed are required before publishing future tier data.

Monthly current/history extraction continues when tier selection is closed or unavailable. `data/arcade_tier_feed_status.json` identifies the legacy feed and reports whether it was updated, unavailable, or closed; legacy snapshots remain unchanged if no valid tier data exists. Repeated game titles do not merge distinct IDs or unrelated months.
