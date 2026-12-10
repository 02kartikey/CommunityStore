# Community Store

Mobile-first online store for selling fruits and daily items inside a residential building.
Two separate panels, cash on delivery, every order recorded.

| Panel | URL | Who |
|---|---|---|
| Customer store | `https://<your-app>.onrender.com/` | Residents. No sign-up, no app install. |
| Vendor panel | `https://<your-app>.onrender.com/vendor` | You only. Password protected. |

**Customer side:** browse items with photos/prices → cart → delivery details (name, phone, building,
floor, flat, landmark, note) → bill on screen with live tracker (Placed → Confirmed → On the way → Delivered)
and payment state. Personalised: greets the customer by name, remembers their address on that phone,
one-tap checkout next time, "Riya's orders" history.

**Vendor side:** every order with full customer details, line items and unit prices; one-tap status
updates; **Mark as paid / Mark unpaid** (with paid time); filters (New, To deliver, Unpaid, Paid, Delivered,
Cancelled); search by name/phone/flat/order no.; today's orders, today's value, cash collected, still to
collect; new-order alerts every 20 s; add/edit/hide/delete items with photos; store settings; CSV export.

---

## Deploy on Render: A to Z

You need three free accounts: **GitHub**, **Neon** (database), **Render** (hosting).
Total time: about 15 minutes.

> Why Neon and not SQLite or Render's own Postgres? Render free web services have an ephemeral
> disk: a SQLite file is wiped on every redeploy, restart or spin-down. Render's free Postgres expires.
> Neon's free plan has no time limit and needs no credit card.

### A. Unzip and test locally (optional, 2 min)

```bash
unzip community-store.zip
cd fruitstore
npm install
VENDOR_PASSWORD=test1234 npm start
```
Windows PowerShell: `$env:VENDOR_PASSWORD="test1234"; npm start`

Open http://localhost:3000 (store) and http://localhost:3000/vendor (vendor). `Ctrl+C` to stop.

### B. Generate a session secret

```bash
openssl rand -hex 32
```
Windows PowerShell:
```powershell
-join ((1..32) | % { '{0:x2}' -f (Get-Random -Max 256) })
```
Copy the output. This is `SESSION_SECRET`.

### C. Pick a vendor password

Something only you know, 10+ characters. This is `VENDOR_PASSWORD`.

### D. Create the database on Neon

1. Go to https://neon.com → **Sign up** (GitHub login is fine).
2. **Create project** → name `community-store` → Postgres version: default →
   region: **AWS Asia Pacific (Singapore)** (closest to India, same region as the Render service below).
3. On the project dashboard click **Connect** → copy the connection string. It looks like:
   ```
   postgresql://neondb_owner:xxxx@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require
   ```
   This is `DATABASE_URL`. Tables are created automatically on first start.

### E. Push the code to GitHub

Create an **empty private** repo at https://github.com/new named `community-store`
(no README, no .gitignore, it's already in the folder). Then:

```bash
cd fruitstore
git init
git add .
git commit -m "Community store: customer + vendor panels"
git branch -M main
git remote add origin https://github.com/<your-username>/community-store.git
git push -u origin main
```

Or with the GitHub CLI:
```bash
cd fruitstore
git init && git add . && git commit -m "Community store: customer + vendor panels"
gh repo create community-store --private --source=. --push
```

`.gitignore` already keeps `node_modules/`, `data/` and `.env` out of the repo.

### F. Create the web service on Render

1. https://dashboard.render.com → **New +** → **Web Service**.
2. **Connect GitHub** → authorise → pick `community-store`.
3. Fill in:

   | Field | Value |
   |---|---|
   | Name | `community-store` (becomes `community-store.onrender.com`; pick another if taken) |
   | Region | **Singapore** |
   | Branch | `main` |
   | Runtime | **Node** |
   | Build Command | `npm ci` |
   | Start Command | `npm start` |
   | Instance Type | **Free** |

4. **Advanced** → **Health Check Path**: `/healthz`
5. **Environment Variables** → add:

   | Key | Value |
   |---|---|
   | `DATABASE_URL` | Neon string from step D |
   | `VENDOR_PASSWORD` | your password from step C |
   | `SESSION_SECRET` | output of step B |
   | `NODE_ENV` | `production` |
   | `STORE_TIMEZONE` | `Asia/Kolkata` |

6. **Create Web Service**. First build takes 2–4 minutes. Logs should end with:
   ```
   Store running on http://localhost:10000
   Database:        Postgres (DATABASE_URL)
   ```
   If it says `local SQLite file`, `DATABASE_URL` is missing: fix it in **Environment** and redeploy.

**Alternative to step F:** Render → **New +** → **Blueprint** → pick the repo. It reads `render.yaml`
(Singapore, free, health check, auto-generated `SESSION_SECRET`) and only asks you for
`VENDOR_PASSWORD` and `DATABASE_URL`.

### G. Verify it's live

```bash
curl https://community-store.onrender.com/healthz
# {"ok":true}
```
Open `https://community-store.onrender.com/` on your phone: you should see the store.

### H. Set up your store

1. Open `https://community-store.onrender.com/vendor` → sign in with `VENDOR_PASSWORD`.
2. **Settings** → store name, tagline, delivery fee (0 = free), minimum order, your phone number,
   bill note → **Save**.
3. **Items** → add each item: photo, name, description, price, unit, category → **Add item**.
4. **Settings → Copy store link** → post it in the building's WhatsApp group.
   Share only the store link `/`, never `/vendor`.

### I. Daily use

- **New order** → yellow card + badge + alert. Tap **Confirm order** → **Out for delivery** → **Mark delivered**.
- **Cash received** → tap **Mark as paid** (paid time is stored). Undo needs two taps.
- **Unpaid** filter = everyone who still owes you. "Still to collect" = total outstanding.
- Customers see status and payment updates on their bill.
- Run out of something → **Items → Hide** (it disappears from the store and can't be ordered).
- Going away → **Settings → Accepting orders: Closed**.

### J. Updating the app later

```bash
git add .
git commit -m "describe the change"
git push
```
Render redeploys automatically. Data lives in Neon, so nothing is lost.

### K. Backups

- **Orders → Download all orders (CSV)**: every order, customer details, items, paid/unpaid, paid time.
- Neon keeps restore history for the project (see **Backup & Restore** in Neon).

### L. Changing the vendor password

Render → service → **Environment** → edit `VENDOR_PASSWORD` → **Save, rebuild and deploy**.

---

## Free-tier behaviour to know

- **Render free sleeps after 15 minutes with no visitors.** The next visit takes about a minute to wake
  (Render shows a loading page). Fine for a building store. To remove it, switch the service to
  Render's paid Starter instance.
- **Neon free:** 1 GB storage per project, 100 compute-hours/month, sleeps after 5 min idle and wakes
  in about a second. Product photos are compressed to ~100 KB each, so hundreds of items and tens of
  thousands of orders fit.

---

## Security built in

- Vendor panel and every vendor API need the password; session is a signed, HttpOnly, SameSite,
  Secure (in production) cookie; forged cookies rejected; 10 wrong passwords → 10-minute lockout.
- Bills open only with a per-order secret token: customers can't see each other's orders.
- Prices are always taken from the server: a customer can't change what they pay.
- Hidden items can't be ordered; orders refused when the store is closed.
- All user text rendered as plain text (no XSS); non-image "photos" rejected.
- CSV export neutralises spreadsheet formulas (CSV injection).
- Security headers: CSP, X-Frame-Options DENY, nosniff, Referrer-Policy; vendor page `noindex`.
- Request size limits (100 KB public, 3 MB for vendor photos); 15 orders/hour per device.

---

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes (production) | Postgres connection string. Empty = local SQLite (dev only). |
| `VENDOR_PASSWORD` | yes | Vendor panel password. Defaults to `admin1234` with a warning if unset. |
| `SESSION_SECRET` | yes | Keeps vendor signed in across restarts. |
| `NODE_ENV` | yes (production) | `production` turns on Secure cookies. |
| `STORE_TIMEZONE` | no | For "today" in stats. Default `Asia/Kolkata`. |
| `PORT` | no | Render sets this itself. |
| `DATA_DIR` | no | SQLite folder for local dev. |

## Troubleshooting

| Symptom | Fix |
|---|---|
| Logs say `local SQLite file` on Render | `DATABASE_URL` not set → add it, redeploy |
| `Failed to start: ... password authentication failed` | Re-copy the Neon connection string |
| Vendor panel keeps logging me out | Set `SESSION_SECRET` |
| Yellow "default password" warning in vendor panel | Set `VENDOR_PASSWORD` |
| Store slow on first open | Free tier waking up (about 1 minute) |

## Project layout

```
src/server.js       API, auth, security headers, rate limits
src/db.js           Postgres / SQLite adapter, schema, migrations
public/index.html   customer store
public/vendor.html  vendor panel
render.yaml         Render Blueprint
.node-version       Node 22 for Render
```
Three dependencies: `express`, `pg`, `better-sqlite3`. No build step.
