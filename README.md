# Nocobase Inventory managment system

Internal ERP for a small food manufacturer, built with NocoBase for the Hire-a-Thon.

- **Inventory:** current stock for ingredients and products, with a full history of every change (what, why, when, who).
- **Invoices:** income (sales) and expense (purchases), with automatic subtotal, discount and total, payment and fulfillment status, a picture and an attachment.

Demo logins (Admin and Staff) are provided separately.

## Pages

Dashboard (stock chart, unpaid invoices, invoices awaiting fulfillment), Items, Units, Invoices (with a detail popup and a **Mark fulfilled** button), Stock history, Stock overview.

## Stack

NocoBase 2.2, PostgreSQL 18, Docker Compose. Custom server code uses `@bunnarin/plugin-hooks` (TypeScript files in `storage/hooks/`).

## Run it

1. `cp .env.example .env` and set `DB_USER`, `DB_DATABASE`, `DB_PASSWORD`, `APP_KEY` (any long random string). Never commit `.env`.
2. `docker compose up -d postgres`
3. Restore the finished system. `result.sql` is a `pg_dump -Fc` made with PostgreSQL 18, so restore it with 18 or newer:
   ```
   docker cp result.sql postgres:/tmp/result.sql
   docker exec postgres pg_restore -U <DB_USER> -d <DB_DATABASE> --clean --if-exists --no-owner /tmp/result.sql
   ```
4. `docker compose up -d`, then open http://localhost:13000.

The hook code is **not in the dump**. It lives in `storage/hooks/` (mounted into the container by `docker-compose.yml`), and the hooks plugin must be installed. If the app reports it missing:

```
docker compose exec nocobase yarn pm add @bunnarin/plugin-hooks --registry=https://registry.npmjs.org/
docker compose exec nocobase yarn pm enable @bunnarin/plugin-hooks
docker compose restart nocobase
```

Uploaded files (`storage/uploads`) are not committed, so files attached to demo invoices will not open after a restore.

## Data model

```
unit <-- item <-- invoice_item --> invoice
           ^
           |
      stock_movement --> invoice (optional)
```

All relations are many-to-one with `ON DELETE RESTRICT`.

| Collection | Fields |
|---|---|
| `unit` | name (unique) |
| `item` | name (unique), type (ingredient/product), unit |
| `invoice` | number (unique), type (income/expense), discount, subtotal, total, payment status, fulfillment status, picture, attachment |
| `invoice_item` | invoice, item, quantity, unit price, subtotal |
| `stock_movement` | item, quantity change (+/-), reason, note, invoice (optional) |
| `stock_level` | read-only SQL view: stock per item, summed from the ledger |

"Created by" and "Created at" come from NocoBase on every collection.

## Business rules

- **Stock is a ledger.** Each change is a `stock_movement` row, and current stock is the sum of an item's rows. There is no editable stock number.
- **Fulfilling an invoice moves stock:** expense adds (reason `purchase`), income removes (reason `sale`), one row per item. Staff can also add manual adjustments (adjustment, waste, production).
- **Payment status tracks money, fulfillment status tracks goods.** Only fulfillment changes stock. Payment status can still change afterwards.
- An invoice can be created as pending or directly as fulfilled, or fulfilled later (button or edit form).
- Stock can never go below zero. An oversell is refused and the whole request is rolled back.
- Stock history is append-only. Mistakes are fixed with a correcting adjustment.
- A fulfilled invoice is locked (only payment status can change, lines cannot), cannot be fulfilled twice, and needs at least one line.

## Server-side logic (`storage/hooks/`)

Runs on the server, so it cannot be bypassed through the API.

| File | Does |
|---|---|
| `invoice-totals.ts` | Rejects quantity <= 0, negative price or discount. Computes line subtotals and the invoice subtotal and total from the database, overwriting anything sent by the browser. Rounds to 2 decimals |
| `stock-movements.ts` | Creates stock movements on fulfillment, blocks negative stock (with a row lock), locks fulfilled invoices and their lines, makes the ledger append-only |

## Roles and permissions

Enforced by the NocoBase server, not just hidden in the UI.

| Area | Admin | Staff |
|---|---|---|
| Settings, users, roles, plugins, UI editor | yes | no |
| Items, Units | view, add, edit | view |
| Invoices and lines | view, create, edit while pending, fulfil | same |
| Fulfilled invoice | payment status only | payment status only |
| Stock history | view, add adjustment | view, add adjustment |
| Stock overview, Dashboard | view | view |
| Other users | all | nickname only |
| Delete (invoice, item, unit, stock row) | not in the UI | not in the UI |
| Edit or delete a stock row | no one | no one |

Staff have no export, import or bulk-update permissions.

## Security notes

- Totals and stock are computed on the server, never trusted from the browser.
- The audit trail (ledger, fulfilled invoices) is protected by hooks, even for admin.
- The database prevents deleting anything still referenced.
- **Admin caveat:** the admin role has full server access, so an admin could still delete an unused item or unit through the API. Fulfilled invoices and the ledger stay protected for everyone.
- Local uploads may be served as static files [VERIFY: keep only if an uploaded file's URL opens without login]. Production should use private storage.

## Assumptions

1. Seasoned Tofu ("pack or pcs") is two separate items, to avoid unit conversion.
2. Payments are pending or paid only (no partial payments).
3. One discount amount per invoice.
4. Negative stock is blocked, not just warned.
5. Invoices, items and units cannot be deleted through the UI, so history stays intact. A "cancelled" status and an "active" flag are the planned alternatives.
6. Staff can record adjustments and see all invoices (small team).

## Tested

Totals and discount; fulfilling expense and income; creating an invoice directly as fulfilled; oversell refused; locked fulfilled invoices; manual adjustments (zero and oversize refused); image and PDF uploads; Staff user can do the daily workflow but not reach settings or delete; the dump restores into a fresh database.

## Limitations and next steps

- Collections, pages and roles live in the database (no dev/staging split), so `result.sql` reproduces them. Hook files and uploads are not in it.
- Not built: cancelled status, active flag for items, partial payments, low-stock alerts.

## Structure

```
docker-compose.yml   NocoBase + PostgreSQL
.env.example         settings template
storage/hooks/       custom server code
result.sql           database dump with demo data
README.md
```

Not committed: `.env`, `storage/db`, `storage/uploads`, `storage/logs`, `storage/plugins`, `node_modules`.
