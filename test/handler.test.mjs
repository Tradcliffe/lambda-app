import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

describe("handler", () => {
  let handler;

  beforeEach(async () => {
    process.env.AWS_MOCK_SQS = "1";
    process.env.PAYMENT_QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123/queue";
    process.env.PAYMENTS_TABLE_NAME = "Payments";
    process.env.AWS_MOCK_DDB = "1";
    ({ handler } = await import("../src/handler.mjs"));
  });

  it("returns ok for GET /health", async () => {
    const res = await handler({
      version: "2.0",
      rawPath: "/health",
      requestContext: { http: { method: "GET", path: "/health" } },
      isBase64Encoded: false,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.body).status, "ok");
  });

  it("accepts POST /payments/confirm and returns 202 with paymentId", async () => {
    const res = await handler({
      version: "2.0",
      rawPath: "/payments/confirm",
      requestContext: { http: { method: "POST", path: "/payments/confirm" } },
      body: JSON.stringify({ orderId: "ord_42", amount: 12.5, currency: "eur" }),
      isBase64Encoded: false,
    });
    assert.equal(res.statusCode, 202);
    const body = JSON.parse(res.body);
    assert.match(body.paymentId, /^pay_[0-9a-f-]{36}$/i);
    assert.equal(body.status, "queued");
  });

  it("rejects confirm without orderId", async () => {
    const res = await handler({
      version: "2.0",
      rawPath: "/payments/confirm",
      requestContext: { http: { method: "POST", path: "/payments/confirm" } },
      body: JSON.stringify({ amount: 1 }),
      isBase64Encoded: false,
    });
    assert.equal(res.statusCode, 400);
  });

  it("returns 404 for GET /payments/:id when mocked store empty", async () => {
    const res = await handler({
      version: "2.0",
      rawPath: "/payments/pay_unknown",
      requestContext: { http: { method: "GET", path: "/payments/pay_unknown" } },
      isBase64Encoded: false,
    });
    assert.equal(res.statusCode, 404);
  });
});
