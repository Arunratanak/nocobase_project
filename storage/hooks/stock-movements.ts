import { Plugin } from '@nocobase/server';

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// "Same value" check that treats 50 and "50.00" as equal
const same = (a: any, b: any) => {
  if (a === b) return true;
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (String(a) === String(b)) return true;
  return a !== '' && b !== '' && Number(a) === Number(b);
};

export default class StockMovements extends Plugin {
  async load() {
    const db = this.db;
    const sequelize = db.sequelize;

    // Small helper: run raw SQL, return the rows
    const query = async (sql: string, replacements: any, transaction?: any) => {
      const result: any = await sequelize.query(sql, { replacements, transaction });
      return result[0] as any[];
    };

    // ------------------------------------------------------------------
    // 1. The ledger itself: validate every new stock movement
    // ------------------------------------------------------------------

    // 1a. Before saving: a movement must actually change something
    db.on('stock_movement.beforeCreate', async (model: any) => {
      const change = Number(model.get('quantityChange'));
      if (!change) throw new Error('Quantity change cannot be 0');
    });

    // 1b. After saving: the item link is in place by now, so check that stock
    //     did not go below zero. Throwing here rolls the whole request back,
    //     including the invoice that was being fulfilled.
    db.on('stock_movement.afterSaveWithAssociations', async (model: any, options: any) => {
      const transaction = options?.transaction;

      // Read the saved row back so we do not depend on how the item was linked
      const saved = await query(
        `SELECT "itemId", "quantityChange" FROM "stock_movement" WHERE "id" = :id`,
        { id: model.get('id') },
        transaction,
      );
      const itemId = saved[0]?.itemId;
      if (!itemId) throw new Error('Item is required');

      // Lock the item row so two simultaneous changes cannot both pass the check
      await query(`SELECT "id" FROM "item" WHERE "id" = :itemId FOR UPDATE`, { itemId }, transaction);

      const totals = await query(
        `SELECT COALESCE(SUM("quantityChange"), 0) AS stock
         FROM "stock_movement" WHERE "itemId" = :itemId`,
        { itemId },
        transaction,
      );
      const stockAfter = round2(Number(totals[0].stock));

      if (stockAfter < 0) {
        const change = Number(saved[0].quantityChange);
        const items = await query(`SELECT "name" FROM "item" WHERE "id" = :itemId`, { itemId }, transaction);
        throw new Error(
          `Not enough stock for ${items[0]?.name ?? 'this item'}: have ${round2(stockAfter - change)}, need ${-change}`,
        );
      }
    });

    // History is append-only: no editing, no deleting. Corrections are new rows.
    //
    // NocoBase itself "updates" a brand-new row right after creating it, to link
    // the item / invoice relations. That step is allowed: a link may be filled in
    // when it was empty, or re-saved with the same value. Anything else is blocked.
    db.on('stock_movement.beforeUpdate', async (model: any) => {
      const metadata = ['updatedAt', 'updatedById'];
      const links = ['itemId', 'invoiceId', 'createdById'];
      const illegal = (model.changed() || []).filter((field: string) => {
        if (metadata.includes(field)) return false;
        const previous = model.previous(field);
        const current = model.get(field);
        if (links.includes(field)) return previous != null && !same(previous, current);
        return !same(previous, current);
      });
      if (illegal.length) {
        throw new Error('Stock history is read-only. Record a correcting adjustment instead.');
      }
    });

    for (const event of ['beforeDestroy', 'beforeBulkUpdate', 'beforeBulkDestroy']) {
      db.on(`stock_movement.${event}`, async () => {
        throw new Error('Stock history is read-only. Record a correcting adjustment instead.');
      });
    }

    // ------------------------------------------------------------------
    // 2. Invoices: lock once fulfilled
    // ------------------------------------------------------------------

    // Invoices that were created with "fulfilled" selected. The invoice row is
    // always inserted as pending (its lines do not exist yet and must be allowed
    // in), and is switched to fulfilled once the lines are saved. See section 4.
    const wantsFulfilled = new WeakSet<object>();

    db.on('invoice.beforeCreate', async (model: any) => {
      if (model.get('fulfillmentStatus') === 'fulfilled') {
        wantsFulfilled.add(model);
      }
      model.set('fulfillmentStatus', 'pending');
    });

    db.on('invoice.beforeDestroy', async (model: any) => {
      if (model.get('fulfillmentStatus') === 'fulfilled') {
        throw new Error('A fulfilled invoice cannot be deleted');
      }
    });

    // Lines of a fulfilled invoice cannot change either
    const assertInvoiceOpen = async (invoiceId: any, transaction: any) => {
      if (!invoiceId) return;
      const rows = await query(
        `SELECT "fulfillmentStatus" FROM "invoice" WHERE "id" = :invoiceId`,
        { invoiceId },
        transaction,
      );
      if (rows[0]?.fulfillmentStatus === 'fulfilled') {
        throw new Error('A fulfilled invoice is locked, its lines cannot change');
      }
    };
    db.on('invoice_item.beforeSave', async (model: any, options: any) => {
      // The invoice edit form sends every line back, even when nothing changed
      // (for example when only the payment status is being updated).
      // A line that is merely re-saved with the same values is not an edit.
      if (!model.isNewRecord) {
        const ignored = ['updatedAt', 'updatedById', 'subtotal'];
        const realChanges = (model.changed() || []).filter(
          (field: string) => !ignored.includes(field) && !same(model.previous(field), model.get(field)),
        );
        if (!realChanges.length) return;
      }
      await assertInvoiceOpen(model.get('invoiceId'), options?.transaction);
    });
    db.on('invoice_item.beforeDestroy', async (model: any, options: any) => {
      await assertInvoiceOpen(model.get('invoiceId'), options?.transaction);
    });

    // ------------------------------------------------------------------
    // 3. Fulfilling an invoice creates the stock movements
    // ------------------------------------------------------------------
    const recordStockMovements = async (invoice: any, options: any) => {
      const transaction = options?.transaction;
      const invoiceId = invoice.get('id');

      const already = await query(
        `SELECT 1 FROM "stock_movement" WHERE "invoiceId" = :invoiceId LIMIT 1`,
        { invoiceId },
        transaction,
      );
      if (already.length) throw new Error('Stock was already recorded for this invoice');

      // One movement per item (lines for the same item are added together)
      const lines = await query(
        `SELECT "itemId", SUM("quantity") AS quantity
         FROM "invoice_item" WHERE "invoiceId" = :invoiceId
         GROUP BY "itemId"`,
        { invoiceId },
        transaction,
      );
      if (!lines.length) throw new Error('Cannot fulfil an invoice with no lines');

      // expense = we buy = stock in, income = we sell = stock out
      const isIncome = invoice.get('invoiceType') === 'income';
      const user = options?.context?.state?.currentUser;
      const repo = db.getRepository('stock_movement');

      for (const line of lines) {
        const quantity = Number(line.quantity);
        await repo.create({
          values: {
            // The "item" relation is Required, and that check looks at the
            // relation itself, so it is passed as well as the plain itemId.
            itemId: line.itemId,
            item: { id: line.itemId },
            quantityChange: round2(isIncome ? -quantity : quantity),
            reason: isIncome ? 'sale' : 'purchase',
            note: `Invoice ${invoice.get('number')}`,
            invoiceId,
            ...(user ? { createdById: user.id } : {}),
          },
          transaction,
          context: options?.context,
        });
      }
    };

    // 3a. An existing invoice is switched to fulfilled (or is already locked)
    db.on('invoice.beforeUpdate', async (model: any, options: any) => {
      const before = model.previous('fulfillmentStatus');
      const after = model.get('fulfillmentStatus');

      // Already fulfilled: locked, except for the payment status
      if (before === 'fulfilled') {
        const allowed = ['paymentStatus', 'updatedAt', 'updatedById'];
        const illegal = (model.changed() || []).filter(
          (field: string) => !allowed.includes(field) && !same(model.previous(field), model.get(field)),
        );
        if (illegal.length) {
          throw new Error('A fulfilled invoice is locked. Only the payment status can change.');
        }
        return;
      }

      // Not becoming fulfilled: nothing to do
      if (after !== 'fulfilled') return;

      await recordStockMovements(model, options);
    });

    // ------------------------------------------------------------------
    // 4. A new invoice created as "fulfilled" (for example a walk-in sale)
    // ------------------------------------------------------------------
    // By now the invoice AND its lines are saved. Record the stock movements,
    // then switch the invoice to fulfilled. If anything fails (no lines, not
    // enough stock) the whole creation is rolled back.
    db.on('invoice.afterSaveWithAssociations', async (model: any, options: any) => {
      if (!wantsFulfilled.has(model)) return;
      wantsFulfilled.delete(model);

      await recordStockMovements(model, options);

      // Raw UPDATE on purpose: it does not trigger the update hooks again
      await query(
        `UPDATE "invoice" SET "fulfillmentStatus" = 'fulfilled' WHERE "id" = :invoiceId`,
        { invoiceId: model.get('id') },
        options?.transaction,
      );
    });
  }
}