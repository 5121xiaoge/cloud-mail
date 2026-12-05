import { test } from 'node:test';
import assert from 'node:assert/strict';
import BizError from '../../mail-worker/src/error/biz-error.js';
import { database, readWorker, workerObject } from './worker-harness.js';

const translate = key => key;
const serviceFor = (ctx, overrides = {}) => workerObject('service/email-service.js', 'emailService', {
    ...ctx.services, BizError, t: translate, ...overrides,
});

function requestRunner() {
    const source = readWorker('service/send-request-service.js')
        .replace(/^import .*$/gm, '').replace('export async function', 'async function');
    return new Function('BizError', 't', `${source}\nreturn runSendRequest;`)(BizError, translate);
}

test('batch deletion treats SQL pattern characters as literal and honors the date boundaries', async t => {
    const ctx = database(t);
    const service = serviceFor(ctx);
    const insert = ctx.sqlite.prepare('INSERT INTO email (subject, create_time) VALUES (?, ?)');
    insert.run('Ops_!%', '2026-12-05 00:00:00');
    insert.run('OpsA!B', '2026-12-05 12:00:00');
    insert.run('Event Ops_!%', '2026-12-05 23:59:59');
    insert.run('Event Ops_!%', '2026-12-06 00:00:00');
    const matches = [];
    service.deleteByIds = async (_, ids) => matches.push(ids.toSorted((a, b) => a - b));
    await service.batchDelete(ctx.c, { subject: 'ops_!%', type: 'eq' });
    await service.batchDelete(ctx.c, {
        subject: 'Ops_!%', type: 'include',
        startTime: '2026-12-05 00:00:00', endTime: '2026-12-06 00:00:00',
    });
    assert.deepEqual(matches, [[1], [1, 3]]);
    await assert.rejects(service.batchDelete(ctx.c, { subject: 'Ops', startTime: '2026-12-05 00:00:00' }), { code: 400 });
    assert.equal(matches.length, 2);
});

test('all mail picks up an earlier-created email when it finishes after the list cursor', async t => {
    const ctx = database(t);
    const service = serviceFor(ctx);
    const { status } = ctx.services.emailConst;
    ctx.sqlite.exec(`INSERT INTO email (subject, content, list_text, type, status) VALUES
        ('First created', '<p>Full body</p>', 'Summary', 0, ${status.SAVING}),
        ('First completed', '', 'Summary', 0, ${status.SAVING})`);
    await ctx.delivery.complete(ctx.c, 2, status.RECEIVE);
    const initial = await service.allList(ctx.c, { full: '0', deliveryCursor: '1' });
    assert.deepEqual(initial.list.map(row => row.emailId), [2]);
    assert.deepEqual([initial.latestEmail.emailId, initial.latestEmail.deliveryId], [2, 1]);
    await ctx.delivery.complete(ctx.c, 1, status.RECEIVE);
    const updates = await service.allEmailLatest(ctx.c, { deliveryId: initial.latestEmail.deliveryId });
    assert.deepEqual(updates.map(row => [row.emailId, row.deliveryId]), [[1, 2]]);
    assert.equal(updates[0].listText, 'Summary');
    assert.equal(Object.hasOwn(updates[0], 'content'), false);
    assert.deepEqual(await service.allEmailLatest(ctx.c, { deliveryId: updates[0].deliveryId }), []);
    service.emailAddAtt = async (_, rows) => rows.forEach(row => { row.attList = []; });
    const legacy = await service.allEmailLatest(ctx.c, { emailId: '0' });
    assert.equal(legacy[0].content, '<p>Full body</p>');
    assert.deepEqual(legacy[0].attList, []);
    assert.equal(Object.hasOwn(legacy[0], 'deliveryId'), false);
    const [legacyList, deliveryList] = await Promise.all([
        service.allList(ctx.c, { full: '0' }),
        service.allList(ctx.c, { full: '0', deliveryCursor: '1' }),
    ]);
    assert.equal(legacyList.latestEmail.emailId, 2);
    assert.equal(Object.hasOwn(legacyList.latestEmail, 'deliveryId'), false);
    assert.deepEqual([deliveryList.latestEmail.emailId, deliveryList.latestEmail.deliveryId], [1, 2]);
    assert.deepEqual(await service.allEmailLatest(ctx.c, { emailId: legacyList.latestEmail.emailId }), []);
});

test('a brief inbox page contains no full body in either its rows or its first-page cursor', async t => {
    const ctx = database(t);
    ctx.sqlite.exec(`INSERT INTO account (account_id, user_id, email) VALUES (1, 10, 'inbox@example.test');
        INSERT INTO email (account_id, user_id, type, status, content, text, list_text)
        VALUES (1, 10, 0, 0, 'Full body', 'Full body', 'Summary');`);
    const result = await serviceFor(ctx).list(ctx.c, { type: 0, size: 20, full: 0, accountId: 1, allReceive: 0 }, 10);
    assert.equal(result.list[0].listText, 'Summary');
    assert.equal(Object.hasOwn(result.list[0], 'content'), false);
    assert.deepEqual({ ...result.latestEmail }, { emailId: 1, deliveryId: 1, accountId: 1, userId: 10 });
});

test('mail details return the complete message for its owner and omit mail still being saved', async t => {
    const ctx = database(t);
    const service = serviceFor(ctx);
    service.emailAddAtt = async () => {};
    const { status } = ctx.services.emailConst;
    ctx.sqlite.exec(`INSERT INTO email (user_id, content, status, is_del) VALUES
        (10, '<p>Complete body</p>', ${status.RECEIVE}, 0),
        (10, '', ${status.SAVING}, 0),
        (10, 'Deleted body', ${status.RECEIVE}, ${ctx.services.isDel.DELETE})`);
    assert.equal((await service.detail(ctx.c, { emailId: '1' }, 10)).content, '<p>Complete body</p>');
    await assert.rejects(service.detail(ctx.c, { emailId: '1' }, 11), { code: 404 });
    await assert.rejects(service.detail(ctx.c, { emailId: '2' }), { code: 404 });
    await assert.rejects(service.detail(ctx.c, { emailId: '3' }, 10), { code: 404 });
});

test('concurrent send retry and a failed sent-record write cannot duplicate provider acceptance', async t => {
    const ctx = database(t);
    const runSendRequest = requestRunner();
    const counts = [];
    const accepted = Promise.withResolvers();
    const save = Promise.withResolvers();
    let sends = 0;
    ctx.c.env.email = {};
    const service = serviceFor(ctx, {
        runSendRequest,
        verifyUtils: { isEmail: value => value.endsWith('.test') },
        settingService: { query: async () => ({ resendTokens: {}, domainList: ['@example.test'] }) },
        proxyService: { restoreHtml: html => html },
        attService: { toImageUrlHtml: async (_, html) => ({ imageDataList: [], html }) },
        accountService: { selectById: async () => ({ userId: 10, email: 'regular@example.test' }) },
        userService: {
            selectById: async () => ({ email: 'regular@example.test', sendCount: 0 }),
            reserveSendCount: async (_, id, count) => { counts.push(count); return true; },
            incrUserSendCount: async (_, count) => counts.push(count),
        },
        roleService: { selectById: async () => ({ sendType: 'count', sendCount: 10 }), hasAvailDomainPerm: () => true },
    });
    service.sendByCloudflareEmail = async () => { sends++; return { data: { id: 'fixture-message' } }; };
    service.saveSentEmail = async () => { accepted.resolve(); await save.promise; throw new Error('Simulated storage failure'); };
    service.recordSendStatistics = async () => {};
    const payload = { requestId: crypto.randomUUID(), accountId: 1, receiveEmail: ['fixture@external.test'], content: '<p>Fixture body</p>' };
    const first = service.send(ctx.c, payload, 10);
    await Promise.race([first, accepted.promise]);
    try {
        await assert.rejects(service.send(ctx.c, payload, 10), { code: 409 });
    } finally {
        save.resolve();
    }
    const result = await first;
    assert.equal(result.acceptedCount, 1);
    assert.equal(result.recordWarning, true);
    assert.deepEqual(result.failedRecipients, []);
    assert.equal((await service.send(ctx.c, payload, 10)).replay, true);
    assert.equal(sends, 1);
    assert.deepEqual(counts, [1]);
    assert.doesNotMatch(ctx.sqlite.prepare('SELECT outcome FROM send_request').get().outcome, /Fixture body/);

    service.sendByCloudflareEmail = async () => { sends++; throw new Error('Simulated timeout'); };
    const ambiguous = { ...payload, requestId: crypto.randomUUID() };
    const unknown = await service.send(ctx.c, ambiguous, 10);
    assert.deepEqual(unknown.uncertainRecipients, ambiguous.receiveEmail);
    assert.deepEqual(unknown.failedRecipients, []);
    assert.equal((await service.send(ctx.c, ambiguous, 10)).replay, true);
    assert.equal(sends, 2);
    assert.deepEqual(counts, [1, 1]);
});

test('an expired preparation can be reclaimed without letting the old worker send', async t => {
    const ctx = database(t);
    const run = requestRunner();
    const id = crypto.randomUUID();
    const preparing = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const outcome = { acceptedCount: 1, emails: [] };
    let now = 100;
    let sent = 0;
    const old = run(ctx.c, 10, id, async attempt => {
        preparing.resolve();
        await resume.promise;
        await attempt.begin();
        sent++;
        return outcome;
    }, () => now);
    try {
        await Promise.race([preparing.promise, old]);
        await assert.rejects(run(ctx.c, 10, id, async () => assert.fail('An active lease must not be reclaimed'), () => now), { code: 409 });
        now += 121_000;
        const retry = await run(ctx.c, 10, id, async attempt => {
            await attempt.begin();
            sent++;
            return outcome;
        }, () => now);
        assert.deepEqual(retry, outcome);
    } finally {
        resume.resolve();
    }
    await assert.rejects(old, { code: 409 });
    assert.equal(sent, 1);
    assert.equal((await run(ctx.c, 10, id, async () => assert.fail('Must replay the result'), () => now)).acceptedCount, 1);
});

test('a stale dispatch does not release its claim and is never sent twice', async t => {
    const ctx = database(t);
    const run = requestRunner();
    const id = crypto.randomUUID();
    await assert.rejects(run(ctx.c, 10, id, async attempt => {
        await attempt.begin();
        throw new Error('Simulated interruption during submission');
    }, () => 1), { code: 409 });
    await assert.rejects(run(ctx.c, 10, id, async () => assert.fail('An unknown dispatch must not be repeated'), () => 86_400_000), { code: 409 });
});

test('Resend stores an early delivery and never rolls it back when late callbacks arrive', async t => {
    const ctx = database(t);
    const { emailConst, sql } = ctx.services;
    const { status } = ctx.services.emailConst;
    const resendEvents = workerObject('service/resend-event-service.js', 'resendEvents', {
        initialized: new WeakMap(), retentionSeconds: 86_400, emailConst, sql,
    });
    const resendService = workerObject('service/resend-service.js', 'resendService', {
        resendEvents, emailConst,
    });
    const callback = (type, verified = true) => resendService.webhooks(ctx.c, { type, data: { email_id: 'fixture-id' } }, verified);
    const read = () => ctx.sqlite.prepare('SELECT status FROM email').get().status;
    assert.equal(await callback('email.delivered', false), false);
    assert.equal(await callback('email.delivered'), true);
    await callback('email.delivery_delayed');
    const service = serviceFor(ctx, {
        resendEvents, attService: { selectByEmailIds: async () => [] },
    });
    service.imgReplace = html => html;
    const row = await service.saveSentEmail(ctx.c, {
        accountId: 1, userId: 10, name: 'Fixture', subject: 'Fixture sent message',
        text: 'Body', html: '<p>Body</p>', sendEmail: 'local@example.test', receiveEmail: ['elsewhere@example.test'],
        providerId: 'fixture-id', imageDataList: [], attachments: [], roleRow: {}, resend: true,
    });
    assert.equal(row.status, status.DELIVERED);
    assert.equal(read(), status.DELIVERED);
    await callback('email.delivered');
    assert.equal(read(), status.DELIVERED);
    for (const type of ['email.sent', 'email.delivery_delayed', 'email.opened', 'email.clicked']) await callback(type);
    assert.equal(read(), status.DELIVERED);
    await callback('email.complained');
    await callback('email.delivered');
    assert.equal(read(), status.COMPLAINED);
    assert.equal(await callback('email.delivered', false), true);
});

test('embedded attachment lookup is scoped to the sender’s available messages', async t => {
    const ctx = database(t);
    const service = workerObject('service/att-service.js', 'attService', {
        ...ctx.services, getTableColumns: value => value,
    });
    ctx.sqlite.exec(`INSERT INTO email (user_id, is_del, status) VALUES
        (10, 0, 0), (20, 0, 0), (10, ${ctx.services.isDel.DELETE}, 0), (10, 0, ${ctx.services.emailConst.status.SAVING});
        INSERT INTO attachments (email_id, user_id, key, filename) VALUES
        (1,10,'attachments/shared.png','owned.png'), (2,20,'attachments/shared.png','another.png'),
        (3,10,'attachments/deleted.png','deleted.png'), (4,10,'attachments/preparing.png','preparing.png');`);
    const rows = await service.selectOwnedByKeys(ctx.c, ['attachments/shared.png', 'attachments/deleted.png', 'attachments/preparing.png'], 10);
    assert.deepEqual(rows.map(row => row.filename), ['owned.png']);
});
