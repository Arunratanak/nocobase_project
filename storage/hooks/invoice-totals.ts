import { Plugin } from '@nocobase/server';

// Round money to 2 decimals to avoid floating point noise (0.1 + 0.2)
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export default class InvoiceTotals extends Plugin {
  async load() {
    // 1. Each line: validate quantity / price, and compute its own subtotal.
    //    Whatever the browser sends for "subtotal" is overwritten.
    this.db.on('invoice_item.beforeSave', async (model: any) => {
      const qty = Number(model.get('quantity'));
      const price = Number(model.get('unitPrice'));
      if (!(qty > 0)) {
        throw new Error('Quantity must be greater than 0');
      }
      if (!(price >= 0)) {
        throw new Error('Unit price cannot be negative');
      }
      model.set('subtotal', round2(qty * price));
    });

    // 2. Invoice: reject a negative discount.
    this.db.on('invoice.beforeSave', async (model: any) => {
      const discount = Number(model.get('discount') ?? 0);
      if (discount < 0) {
        throw new Error('Discount cannot be negative');
      }
    });

    // 3. Invoice: after the invoice AND its lines are saved,
    //    recompute subtotal and total from the database, not from the browser.
    this.db.on(
      'invoice.afterSaveWithAssociations',
      async (model: any, options: any) => {
        const transaction = options?.transaction;
        const sequelize = this.db.sequelize;
        const invoiceId = model.get('id');

        const result: any = await sequelize.query(
          `SELECT COALESCE(SUM("subtotal"), 0) AS sum
           FROM "invoice_item"
           WHERE "invoiceId" = :invoiceId`,
          { replacements: { invoiceId }, transaction },
        );
        const subtotal = round2(Number(result[0][0].sum));
        const discount = Number(model.get('discount') ?? 0);
        const total = round2(Math.max(0, subtotal - discount));

        // Raw UPDATE on purpose: it does not trigger the hooks again.
        await sequelize.query(
          `UPDATE "invoice"
           SET "subtotal" = :subtotal, "total" = :total
           WHERE "id" = :invoiceId`,
          { replacements: { subtotal, total, invoiceId }, transaction },
        );
      },
    );
  }
}
