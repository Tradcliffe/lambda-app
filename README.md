# lambda-app

Serverless sample on **AWS**: an HTTP API accepts a **simulated payment confirmation**, enqueues work on **SQS**, and a **worker Lambda** writes a **confirmed** record to **DynamoDB**. Both functions use the **Splunk OpenTelemetry Lambda layer** (Node.js) for APM. **W3C `traceparent` / `tracestate`** are copied into **SQS message attributes** on publish and restored in the worker so traces can stay linked across the queue.

Infrastructure is defined with **AWS SAM** (`template.yaml`).

## Architecture

1. **HTTP API** (API Gateway HTTP API) → **`ApiFunction`** (Node.js 20, arm64)
2. **`ApiFunction`** → **`SendMessage`** to **`PaymentQueue`**
3. **`PaymentQueue`** → triggers **`PaymentWorkerFunction`**
4. **`PaymentWorkerFunction`** → **`PutItem`** on **`PaymentsTable`** (partition key `paymentId`)

Failed receives (after retries) go to **`PaymentQueueDLQ`**.

## API

Base URL is stack output **`ApiUrl`** (e.g. `https://{api-id}.execute-api.{region}.amazonaws.com/`).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Liveness |
| `POST` | `/payments/confirm` | Body: `{ "orderId": string, "amount"?: number, "currency"?: string }`. Returns **202** and `paymentId`; message is queued for the worker. |
| `GET` | `/payments/{paymentId}` | Reads the item from DynamoDB after the worker has processed the message (async). |

## Project layout

| Path | Purpose |
|------|---------|
| `template.yaml` | SAM / CloudFormation template |
| `samconfig.toml` | Local SAM defaults (**gitignored**—do not commit tokens) |
| `samconfig.toml.example` | Safe template; copy to `samconfig.toml` and customize locally |
| `src/handler.mjs` | API Lambda handler |
| `src/worker.mjs` | SQS consumer; trace context from `messageAttributes.traceparent` |
| `src/package.json` | Lambda dependencies (installed during `sam build`) |
| `package.json` | Root scripts and deps for local **unit tests** |
| `test/` | `node --test` suites |
| `events/` | Sample payloads for `sam local invoke` |
| `scripts/minute-smoke-test.sh` | Repeated smoke checks (default interval 15 minutes) |
| `scripts/run-once-smoke-test.sh` | Single smoke cycle, then exit |

## Prerequisites

- **Node.js 20+**
- **AWS SAM CLI**
- AWS credentials with permission to deploy the stack (Lambda, IAM, API Gateway v2, SQS, DynamoDB, CloudFormation, S3 for artifacts)

## Configuration

Template parameters include:

- **`SplunkApmLayerArn`** — must match the **same Region** as the stack. Published ARNs are listed in [signalfx/lambda-layer-versions](https://github.com/signalfx/lambda-layer-versions) (e.g. `splunk-apm-arm` for arm64).
- **`SplunkAccessToken`** — **NoEcho**; pass at deploy time (do **not** commit real tokens to git).
- **`SplunkRealm`**, **`OTEL_SERVICE_NAME`** (API vs worker), **`OTEL_RESOURCE_ATTRIBUTES`**

Both functions set **`AWS_LAMBDA_EXEC_WRAPPER=/opt/nodejs-otel-handler`** (Node.js; not the Java `otel-proxy-handler`).

Region for SAM is usually set under **`[default.global.parameters]`** in `samconfig.toml` as `region = "..."`.

### Secrets and git

- **Never commit** Splunk Observability access tokens, AWS access keys, or session tokens.
- **`samconfig.toml`** is listed in **`.gitignore`**. Prefer **`sam deploy --parameter-overrides SplunkAccessToken='…'`** instead of storing the token in a file.
- Do not add **`.env`** files with secrets (also ignored). Use **IAM roles** in AWS for runtime; use **SSO / `aws configure`** locally—keep **`~/.aws/`** outside this repo.

## Deploy

```bash
cd lambda-app
sam build
sam deploy --guided   # first time
# later:
sam deploy --no-confirm-changeset
```

Pass the Splunk token (example):

```bash
sam deploy --no-confirm-changeset --parameter-overrides SplunkAccessToken='YOUR_TOKEN'
```

Stack outputs: **`ApiUrl`**, **`PaymentQueueUrl`**, **`PaymentsTableName`**.

### Remove the stack

```bash
sam delete --stack-name sam-app --region YOUR_REGION --no-prompts
```

## Local development

```bash
npm install
npm test
sam local invoke ApiFunction --event events/api-gateway-v2.json
sam local invoke ApiFunction --event events/payment-confirm.json
sam local invoke PaymentWorkerFunction --event events/sqs-batch.json
```

Unit tests use **`AWS_MOCK_SQS`** / **`AWS_MOCK_DDB`** so handlers do not call AWS.

## Smoke tests (deployed stack)

Scripts require **`API_ID`** (from **`ApiUrl`**). Optionally set **`QUEUE_URL`** and **`PAYMENTS_TABLE_NAME`** for SQS/DynamoDB checks (from stack outputs). No account-specific defaults are stored in the repo.

```bash
export API_ID=your_execute_api_host_label
export QUEUE_URL='https://sqs.REGION.amazonaws.com/ACCOUNT/queue-name'
export PAYMENTS_TABLE_NAME=your-table-name

./scripts/run-once-smoke-test.sh
./scripts/minute-smoke-test.sh          # loop; override INTERVAL in seconds if needed
```

## Trace context over SQS

On **`POST /payments/confirm`**, the API injects the active OpenTelemetry context into **`MessageAttributes`** (`traceparent`, optional `tracestate`) using **`@opentelemetry/api`**. The worker reads **`record.messageAttributes.traceparent.stringValue`**, runs **`propagation.extract`**, and wraps the DynamoDB call in **`context.with(...)`** so child spans can attach to the same trace when the OTel SDK is active.
