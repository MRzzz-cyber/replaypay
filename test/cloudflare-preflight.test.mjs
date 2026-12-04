import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNT_ID, checkContainers, main } from '../scripts/cloudflare-preflight.mjs';

const token = 'only-for-tests-secret';
const quiet = () => {};

test('preflight uses exact build account and token, without disclosing account response', async () => {
  const logs = [];
  await checkContainers({ token, log: msg => logs.push(msg), request: async (url, init) => {
    assert.equal(url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/containers/me`);
    assert.equal(init.headers.authorization, `Bearer ${token}`);
    assert.equal(init.redirect, 'error');
    return Response.json({ success: true, result: { external_account_id: 'registry-account', private: token } });
  } });
  assert.match(logs[0], /access OK/);
  assert.ok(!logs.join('').includes(token));
});

test('preflight reports actual permission status, code and ray, redacting echoed secrets', async () => {
  await assert.rejects(checkContainers({ token, log: quiet, request: async () => Response.json({
    success: false, errors: [{ code: 10000, message: `Authentication failed ${token}` }],
  }, { status: 403, headers: { 'cf-ray': 'test-ray' } }) }), error => {
    assert.match(error.message, /HTTP 403/);
    assert.match(error.message, /10000/);
    assert.match(error.message, /test-ray/);
    assert.ok(!error.message.includes(token));
    return true;
  });
});

test('preflight preserves explicit plan error rather than assuming permissions', async () => {
  await assert.rejects(checkContainers({ token, log: quiet, request: async () => Response.json({
    error: 'Containers requires a paid plan',
  }, { status: 400 }) }), /HTTP 400; Containers requires a paid plan/);
});

test('real HTTP 401 paid-plan failure is not misdiagnosed as token permissions', async () => {
  await assert.rejects(checkContainers({ token, log: quiet, request: async () => Response.json({
    success: false,
    errors: [{ code: 1000, message: JSON.stringify({ error: 'Unauthorized: You do not have access to Cloudflare Containers. Deploying containers requires the Workers Paid plan. Upgrade your plan at https://dash.cloudflare.com/?to=/:account/workers/plans' }) }],
  }, { status: 401 }) }), error => {
    assert.match(error.message, /ROOT CAUSE: this account lacks Workers Paid/);
    assert.doesNotMatch(error.message, /Check the selected BUILD token/);
    return true;
  });
});

test('preflight only retries transient errors, not forbidden access', async () => {
  let calls = 0;
  await checkContainers({ token, log: quiet, wait: async () => {}, request: async () => {
    calls++;
    return calls === 1 ? Response.json({}, { status: 503 }) : Response.json({ success: true, result: {} });
  } });
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(checkContainers({ token, log: quiet, wait: async () => {}, request: async () => {
    calls++;
    return Response.json({}, { status: 403 });
  } }));
  assert.equal(calls, 1);
});

test('preflight handles non-JSON server responses without dumping bodies', async () => {
  await assert.rejects(checkContainers({ token, log: quiet, wait: async () => {}, request: async () => new Response(`<html>${token}</html>`, { status: 502 }) }), error => {
    assert.match(error.message, /HTTP 502/);
    assert.ok(!error.message.includes(token));
    return true;
  });
});

test('preflight rejects an HTTP 200 response Wrangler cannot accept', async () => {
  await assert.rejects(checkContainers({ token, log: quiet, request: async () => Response.json({ result: {}, error: { code: 123, message: 'Unexpected account state' } }) }), /HTTP 200; success flag missing\/invalid.*Unexpected account state/);
});

test('preflight rejects mismatched account and missing CI token before any API request', async () => {
  await assert.rejects(checkContainers({ token, accountId: 'different-account' }), /account mismatch/);
  await assert.rejects(main({ CI: 'true' }), /missing CLOUDFLARE_API_TOKEN/);
});
