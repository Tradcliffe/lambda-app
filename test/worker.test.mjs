import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

describe("worker", () => {
  let handler;

  beforeEach(async () => {
    process.env.PAYMENTS_TABLE_NAME = "Payments";
    process.env.AWS_MOCK_DDB = "1";
    ({ handler } = await import("../src/worker.mjs"));
  });

  it("processes valid payment_confirmation messages", async () => {
    const out = await handler({
      Records: [
        {
          messageId: "m1",
          body: JSON.stringify({
            type: "payment_confirmation",
            paymentId: "pay_1",
            orderId: "o1",
            amount: 5,
            currency: "USD",
            requestedAt: "2026-03-27T00:00:00.000Z",
          }),
        },
      ],
    });
    assert.deepEqual(out.batchItemFailures, []);
  });

  it("processes messages with traceparent message attribute", async () => {
    const out = await handler({
      Records: [
        {
          messageId: "m-trace",
          body: JSON.stringify({
            type: "payment_confirmation",
            paymentId: "pay_trace",
            orderId: "o2",
            amount: 1,
            currency: "USD",
            requestedAt: "2026-03-27T00:00:00.000Z",
          }),
          messageAttributes: {
            traceparent: {
              stringValue:
                "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
              dataType: "String",
            },
          },
        },
      ],
    });
    assert.deepEqual(out.batchItemFailures, []);
  });

  it("reports batch failures for invalid payloads", async () => {
    const out = await handler({
      Records: [
        {
          messageId: "bad",
          body: "not-json",
        },
      ],
    });
    assert.equal(out.batchItemFailures.length, 1);
    assert.equal(out.batchItemFailures[0].itemIdentifier, "bad");
  });
});
