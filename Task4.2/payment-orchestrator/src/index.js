const express = require('express');
const { ZBClient } = require('zeebe-node');

const zeebeAddress = process.env.ZEEBE_ADDRESS || 'localhost:26500';
const autoStartScenarios = (process.env.AUTO_START_SCENARIOS || '')
  .split(',')
  .map((scenario) => scenario.trim())
  .filter(Boolean);
const manualReviewTimeout = process.env.MANUAL_REVIEW_TIMEOUT || 'PT20M';
const fraudCheckTimeout = process.env.FRAUD_CHECK_TIMEOUT || 'PT2M';
const tasklistUrl = process.env.TASKLIST_URL || 'http://localhost:8082';
const tasklistUsername = process.env.TASKLIST_USERNAME || 'demo';
const tasklistPassword = process.env.TASKLIST_PASSWORD || 'demo';
const manualReviewAutocompleteDelayMs = Number(process.env.MANUAL_REVIEW_AUTOCOMPLETE_DELAY_MS || 3000);
const tasklistPollAttempts = Number(process.env.TASKLIST_POLL_ATTEMPTS || 20);
const tasklistPollIntervalMs = Number(process.env.TASKLIST_POLL_INTERVAL_MS || 1000);

const app = express();
app.use(express.json());

const zbc = new ZBClient(zeebeAddress, {
  retry: true,
  maxRetries: -1,
  onReady: () => log('Connected to Zeebe'),
  onConnectionError: () => log('Waiting for Zeebe connection')
});

const startedInstances = [];

function log(message, details) {
  const suffix = details ? ` ${JSON.stringify(details)}` : '';
  console.log(`${new Date().toISOString()} ${message}${suffix}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scenarioDecision(scenario) {
  if (scenario === 'deny') {
    return 'DENY';
  }

  if (['manual-review', 'manual-review-allow', 'manual-review-deny'].includes(scenario)) {
    return 'MANUAL_REVIEW';
  }

  return 'ALLOW';
}

function manualDecisionForScenario(scenario) {
  if (scenario === 'manual-review-allow') {
    return 'ALLOW';
  }

  if (scenario === 'manual-review-deny') {
    return 'DENY';
  }

  return null;
}

function paymentIdFor(scenario) {
  const suffix = Date.now().toString(36);
  return `payment-${scenario}-${suffix}`;
}

function parseTasklistSession(setCookieHeader) {
  const match = /TASKLIST-SESSION=([^;]+)/.exec(setCookieHeader || '');
  if (!match) {
    throw new Error('Tasklist login did not return TASKLIST-SESSION cookie');
  }

  return `TASKLIST-SESSION=${match[1]}`;
}

async function tasklistRequest(path, options = {}, sessionCookie) {
  const headers = {
    ...(options.headers || {})
  };

  if (sessionCookie) {
    headers.Cookie = sessionCookie;
  }

  const response = await fetch(`${tasklistUrl}${path}`, {
    ...options,
    headers
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Tasklist request failed: ${response.status} ${body}`);
  }

  return response;
}

async function loginToTasklist() {
  const response = await tasklistRequest('/api/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({
      username: tasklistUsername,
      password: tasklistPassword
    }).toString()
  });

  return parseTasklistSession(response.headers.get('set-cookie'));
}

async function findManualReviewTask(sessionCookie, processInstanceKey) {
  const response = await tasklistRequest('/v1/tasks/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      state: 'CREATED',
      processInstanceKey: String(processInstanceKey),
      includeVariables: [
        { name: 'paymentId', alwaysReturnFullValue: true },
        { name: 'scenario', alwaysReturnFullValue: true }
      ]
    })
  }, sessionCookie);

  const tasks = await response.json();
  return tasks.find((task) => task.taskDefinitionId === 'Activity_ManualReview');
}

async function completeManualReviewTask(instance, decision) {
  await sleep(manualReviewAutocompleteDelayMs);
  const sessionCookie = await loginToTasklist();

  for (let attempt = 1; attempt <= tasklistPollAttempts; attempt += 1) {
    const task = await findManualReviewTask(sessionCookie, instance.processInstanceKey);

    if (task) {
      log('Completing manual review via Tasklist API', {
        paymentId: instance.paymentId,
        processInstanceKey: instance.processInstanceKey,
        taskId: task.id,
        decision
      });

      await tasklistRequest(`/v1/tasks/${task.id}/assign`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          assignee: tasklistUsername,
          allowOverrideAssignment: true
        })
      }, sessionCookie);

      await tasklistRequest(`/v1/tasks/${task.id}/complete`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          variables: [
            {
              name: 'manualReviewDecision',
              value: JSON.stringify(decision)
            }
          ]
        })
      }, sessionCookie);

      log('Manual review completed via Tasklist API', {
        paymentId: instance.paymentId,
        processInstanceKey: instance.processInstanceKey,
        taskId: task.id,
        decision
      });
      return;
    }

    await sleep(tasklistPollIntervalMs);
  }

  throw new Error(`Manual review task was not found for processInstanceKey=${instance.processInstanceKey}`);
}

function registerWorker(taskType, handler) {
  zbc.createWorker({
    taskType,
    taskHandler: async (job) => {
      const context = {
        taskType,
        jobKey: job.key,
        paymentId: job.variables.paymentId,
        scenario: job.variables.scenario
      };

      log('Started job', context);
      const variables = await handler(job.variables);
      log('Completed job', { ...context, variables });

      return job.complete(variables);
    },
    onReady: () => log(`Worker is ready: ${taskType}`),
    onConnectionError: () => log(`Worker connection lost: ${taskType}`)
  });
}

registerWorker('create-payment', async (variables) => ({
  paymentCreated: variables.scenario !== 'create-fail',
  paymentStatus: 'CREATED'
}));

registerWorker('cancel-payment', async () => ({
  paymentStatus: 'CANCELED'
}));

registerWorker('debit-customer-account', async (variables) => ({
  debitSucceeded: variables.scenario !== 'debit-fail',
  paymentStatus: variables.scenario === 'debit-fail' ? 'DEBIT_FAILED' : 'DEBITED'
}));

registerWorker('request-fraud-check', async (variables) => {
  if (variables.scenario === 'fraud-timeout') {
    log('Simulating unavailable FraudCheck Service; waiting for BPMN boundary timer', {
      paymentId: variables.paymentId,
      fraudCheckTimeout: variables.fraudCheckTimeout
    });

    return new Promise(() => {});
  }

  return {
    fraudDecision: scenarioDecision(variables.scenario),
    paymentStatus: 'FRAUD_CHECKED'
  };
});

registerWorker('apply-fraud-allow', async () => ({
  finalFraudDecision: 'ALLOW',
  paymentStatus: 'APPROVED_BY_FRAUD'
}));

registerWorker('apply-fraud-deny', async () => ({
  finalFraudDecision: 'DENY',
  paymentStatus: 'DENIED_BY_FRAUD'
}));

registerWorker('apply-fraud-cutoff', async () => ({
  finalFraudDecision: 'ALLOW_BY_CUTOFF',
  paymentStatus: 'APPROVED_BY_CUTOFF'
}));

registerWorker('block-payment', async () => ({
  paymentBlocked: true,
  paymentStatus: 'BLOCKED'
}));

registerWorker('refund-customer', async () => ({
  refunded: true,
  paymentStatus: 'REFUNDED'
}));

registerWorker('transfer-to-counterparty', async (variables) => ({
  transferSucceeded: variables.scenario !== 'transfer-fail',
  paymentStatus: variables.scenario === 'transfer-fail' ? 'TRANSFER_FAILED' : 'TRANSFERRED'
}));

registerWorker('complete-payment', async () => ({
  paymentStatus: 'COMPLETED'
}));

registerWorker('notify-payment-failed', async () => ({
  lastNotification: 'payment_failed'
}));

registerWorker('notify-customer-blocked', async () => ({
  lastNotification: 'blocked_and_refunded'
}));

registerWorker('notify-security', async () => ({
  securityNotified: true
}));

registerWorker('notify-customer-success', async () => ({
  lastNotification: 'success'
}));

registerWorker('notify-customer-refund', async () => ({
  lastNotification: 'refund'
}));

async function startScenario(scenario) {
  const paymentId = paymentIdFor(scenario);
  const variables = {
    scenario,
    paymentId,
    amount: 1500,
    currency: 'RUB',
    idempotencyKey: paymentId,
    manualReviewTimeout,
    fraudCheckTimeout
  };

  const result = await zbc.createProcessInstance({
    bpmnProcessId: 'payment-process',
    variables
  });

  const instance = {
    scenario,
    paymentId,
    processInstanceKey: result.processInstanceKey
  };
  startedInstances.push(instance);
  log('Started process instance', instance);

  const manualReviewDecision = manualDecisionForScenario(scenario);
  if (manualReviewDecision) {
    completeManualReviewTask(instance, manualReviewDecision).catch((error) => {
      log('Failed to complete manual review via Tasklist API', {
        ...instance,
        decision: manualReviewDecision,
        message: error.message
      });
    });
  }

  return instance;
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', zeebeAddress, tasklistUrl, manualReviewTimeout, fraudCheckTimeout, startedInstances });
});

app.post('/payments/:scenario', async (req, res, next) => {
  try {
    const instance = await startScenario(req.params.scenario);
    res.status(201).json(instance);
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  log('HTTP handler failed', { message: error.message });
  res.status(500).json({ error: error.message });
});

async function autoStart() {
  if (autoStartScenarios.length === 0) {
    log('AUTO_START_SCENARIOS is empty; waiting for HTTP requests');
    return;
  }

  await sleep(5000);

  for (const scenario of autoStartScenarios) {
    try {
      await startScenario(scenario);
      await sleep(1000);
    } catch (error) {
      log('Failed to start scenario', { scenario, message: error.message });
    }
  }
}

const server = app.listen(3000, () => {
  log('Payment Orchestrator service is listening', { port: 3000, zeebeAddress });
});

process.on('SIGTERM', async () => {
  log('SIGTERM received, closing service');
  server.close();
  await zbc.close();
  process.exit(0);
});

autoStart();
