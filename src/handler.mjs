import { randomUUID } from "node:crypto";
import { context, propagation } from "@opentelemetry/api";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";

const textMapSetter = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

/** W3C trace context for SQS MessageAttributes (worker reads traceparent / tracestate). */
function buildTraceMessageAttributes() {
  const carrier = {};
  try {
    propagation.inject(context.active(), carrier, textMapSetter);
  } catch {
    return undefined;
  }
  const attrs = {};
  if (carrier.traceparent) {
    attrs.traceparent = {
      DataType: "String",
      StringValue: carrier.traceparent,
    };
  }
  if (carrier.tracestate) {
    attrs.tracestate = {
      DataType: "String",
      StringValue: carrier.tracestate,
    };
  }
  return Object.keys(attrs).length > 0 ? attrs : undefined;
}

const json = (statusCode, body) => ({
  statusCode,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  },
  body: JSON.stringify(body),
});

function parseBody(event) {
  const raw = event.body;
  if (raw == null || raw === "") return undefined;
  const isB64 = event.isBase64Encoded === true;
  const text = isB64 ? Buffer.from(raw, "base64").toString("utf8") : raw;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

let sqsClient;
function getSqs() {
  if (!sqsClient) sqsClient = new SQSClient({});
  return sqsClient;
}

let docClient;
function getDocClient() {
  if (!docClient) {
    const ddb = new DynamoDBClient({});
    docClient = DynamoDBDocumentClient.from(ddb);
  }
  return docClient;
}

async function sendToQueue(queueUrl, body) {
  if (process.env.AWS_MOCK_SQS === "1") {
    return { MessageId: "mock-" + randomUUID() };
  }
  const messageAttributes = buildTraceMessageAttributes();
  return getSqs().send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(body),
      ...(messageAttributes && { MessageAttributes: messageAttributes }),
    }),
  );
}

function paymentIdFromPath(path) {
  const prefix = "/payments/";
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  if (!rest || rest.includes("/")) return null;
  return decodeURIComponent(rest);
}

export async function handler(event) {
  const method = (event.requestContext?.http?.method ?? "GET").toUpperCase();
  const path = event.rawPath ?? "/";

  if (method === "GET" && path === "/health") {
    return json(200, { status: "ok" });
  }

  const queueUrl = process.env.PAYMENT_QUEUE_URL;
  if (!queueUrl && process.env.AWS_MOCK_SQS !== "1") {
    return json(503, { error: "PAYMENT_QUEUE_URL is not configured" });
  }

  if (method === "POST" && path === "/payments/confirm") {
    const body = parseBody(event);
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return json(400, { error: "JSON object body required" });
    }
    const orderId = body.orderId;
    if (typeof orderId !== "string" || orderId.trim() === "") {
      return json(400, { error: "orderId is required (non-empty string)" });
    }
    const amount =
      typeof body.amount === "number" && Number.isFinite(body.amount)
        ? body.amount
        : 0;
    const currency =
      typeof body.currency === "string" && body.currency.trim() !== ""
        ? body.currency.trim().toUpperCase()
        : "USD";

    const paymentId = `pay_${randomUUID()}`;
    const payload = {
      type: "payment_confirmation",
      paymentId,
      orderId: orderId.trim(),
      amount,
      currency,
      requestedAt: new Date().toISOString(),
    };

    const effectiveQueue = queueUrl ?? "https://mock-queue.local/test";
    await sendToQueue(effectiveQueue, payload);

    return json(202, {
      paymentId,
      status: "queued",
      message: "Payment confirmation queued; worker will persist to DynamoDB",
    });
  }

  if (method === "GET" && path.startsWith("/payments/")) {
    const id = paymentIdFromPath(path);
    if (!id) {
      return json(400, { error: "Invalid payment id in path" });
    }
    const table = process.env.PAYMENTS_TABLE_NAME;
    if (!table) {
      return json(503, { error: "PAYMENTS_TABLE_NAME is not configured" });
    }
    if (process.env.AWS_MOCK_DDB === "1") {
      return json(404, { error: "Payment not found" });
    }
    const out = await getDocClient().send(
      new GetCommand({ TableName: table, Key: { paymentId: id } }),
    );
    if (!out.Item) {
      return json(404, { error: "Payment not found" });
    }
    return json(200, out.Item);
  }

  return json(404, { error: "Not found" });
}
