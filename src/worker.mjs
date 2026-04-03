import { context, propagation, ROOT_CONTEXT } from "@opentelemetry/api";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";

const textMapGetter = {
  get(carrier, key) {
    if (!carrier || typeof carrier !== "object") return undefined;
    const v = carrier[key];
    return typeof v === "string" ? v : undefined;
  },
  keys(carrier) {
    return carrier && typeof carrier === "object" ? Object.keys(carrier) : [];
  },
};

/**
 * W3C trace context from SQS message attributes (set by API when sending).
 * Lambda event shape: messageAttributes.traceparent.stringValue
 */
function traceCarrierFromRecord(record) {
  const attrs = record.messageAttributes;
  if (!attrs) return null;
  const tpAttr = attrs.traceparent;
  const tp =
    tpAttr?.stringValue ??
    (typeof tpAttr === "string" ? tpAttr : undefined);
  if (typeof tp !== "string" || tp === "") return null;
  const carrier = { traceparent: tp };
  const tsRaw = attrs.tracestate;
  const ts =
    tsRaw?.stringValue ??
    (typeof tsRaw === "string" ? tsRaw : undefined);
  if (typeof ts === "string" && ts !== "") carrier.tracestate = ts;
  return carrier;
}

let docClient;
function getDocClient() {
  if (!docClient) {
    const ddb = new DynamoDBClient({});
    docClient = DynamoDBDocumentClient.from(ddb);
  }
  return docClient;
}

function parseRecordBody(record) {
  try {
    return JSON.parse(record.body);
  } catch {
    return null;
  }
}

async function processPaymentRecord(record, table) {
  const msg = parseRecordBody(record);
  if (
    !msg ||
    msg.type !== "payment_confirmation" ||
    typeof msg.paymentId !== "string"
  ) {
    return { ok: false, messageId: record.messageId };
  }

  const carrier = traceCarrierFromRecord(record);
  const parentContext = carrier
    ? propagation.extract(ROOT_CONTEXT, carrier, textMapGetter)
    : context.active();

  const item = {
    paymentId: msg.paymentId,
    orderId: msg.orderId,
    amount: msg.amount,
    currency: msg.currency,
    status: "CONFIRMED",
    simulated: true,
    provider: "sandbox",
    requestedAt: msg.requestedAt,
    confirmedAt: new Date().toISOString(),
    sqsMessageId: record.messageId,
  };

  if (process.env.AWS_MOCK_DDB === "1") {
    return { ok: true, messageId: record.messageId };
  }

  try {
    await context.with(parentContext, async () => {
      await getDocClient().send(
        new PutCommand({
          TableName: table,
          Item: item,
          ConditionExpression: "attribute_not_exists(paymentId)",
        }),
      );
    });
    return { ok: true, messageId: record.messageId };
  } catch (e) {
    if (e?.name === "ConditionalCheckFailedException") {
      return { ok: true, messageId: record.messageId };
    }
    return { ok: false, messageId: record.messageId };
  }
}

/**
 * Simulates payment provider confirmation and writes the result to DynamoDB.
 */
export async function handler(event) {
  const table = process.env.PAYMENTS_TABLE_NAME;
  if (!table) {
    throw new Error("PAYMENTS_TABLE_NAME is not set");
  }

  const batchItemFailures = [];

  for (const record of event.Records ?? []) {
    const result = await processPaymentRecord(record, table);
    if (!result.ok) {
      batchItemFailures.push({ itemIdentifier: result.messageId });
    }
  }

  return { batchItemFailures };
}
