import test from "node:test";
import assert from "node:assert/strict";
import FinancialLedgerEntry from "../models/FinancialLedgerEntry.js";
import { getDriverFinancialLedgerSummary } from "../controllers/financialLedgerController.js";

const driver = "507f191e810c19729de860ea";

async function readSummary(t, ledgerRows, payableRow) {
  let aggregateCalls = 0;
  t.mock.method(FinancialLedgerEntry, "aggregate", async (pipeline) => {
    aggregateCalls++;
    assert.equal(String(pipeline[0].$match.driver), driver);
    if (pipeline[0].$match.entryType === "driver_earning_payable") {
      return payableRow ? [payableRow] : [];
    }
    return ledgerRows;
  });
  const response = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await getDriverFinancialLedgerSummary({ user: { userId: driver } }, response);
  assert.equal(aggregateCalls, 2);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.success, true);
  return response.body.summary;
}

test("verified COD-only delivery appears in total earned but not online eligibility", async (t) => {
  const summary = await readSummary(t, [
    { _id: "driver_earning_retained_cod", amountPaise: 42401, count: 1 },
    { _id: "platform_commission_earned", amountPaise: 4711, count: 1 },
    { _id: "cod_cash_collected_by_driver", amountPaise: 47112, count: 1 },
    { _id: "cod_commission_receivable", amountPaise: 4711, count: 1 },
  ]);
  assert.equal(summary.driverEarningsAccruedRupees, 424.01);
  assert.equal(summary.driverEarningsRetainedCodRupees, 424.01);
  assert.equal(summary.driverEarningsEligibleForSettlementPaise, 0);
  assert.equal(summary.driverEarningsAwaitingCustomerPaymentPaise, 0);
  assert.equal(summary.codCashCollectedByDriversRupees, 471.12);
  assert.equal(summary.codCommissionReceivableRupees, 47.11);
});

test("mixed online and COD totals count both once without making cash earnings payout eligible", async (t) => {
  const summary = await readSummary(t, [
    { _id: "driver_earning_retained_cod", amountPaise: 42401, count: 1 },
    { _id: "driver_earning_payable", amountPaise: 90000, count: 2 },
  ], { accruedPaise: 90000, eligiblePaise: 50000 });
  assert.equal(summary.driverEarningsAccruedPaise, 132401);
  assert.equal(summary.driverEarningsEligibleForSettlementPaise, 50000);
  assert.equal(summary.driverEarningsAwaitingCustomerPaymentPaise, 40000);
});

test("unpaid online delivery remains earned but not payment eligible", async (t) => {
  const summary = await readSummary(t, [
    { _id: "driver_earning_payable", amountPaise: 90000, count: 1 },
  ], { accruedPaise: 90000, eligiblePaise: 0 });
  assert.equal(summary.driverEarningsAccruedPaise, 90000);
  assert.equal(summary.driverEarningsEligibleForSettlementPaise, 0);
  assert.equal(summary.driverEarningsAwaitingCustomerPaymentPaise, 90000);
});

test("empty ledger does not invent earnings from previous bookings", async (t) => {
  const summary = await readSummary(t, []);
  assert.equal(summary.driverEarningsAccruedPaise, 0);
  assert.equal(summary.driverEarningsRetainedCodPaise, 0);
  assert.equal(summary.driverEarningsEligibleForSettlementPaise, 0);
  assert.equal(summary.driverEarningsAwaitingCustomerPaymentPaise, 0);
});
