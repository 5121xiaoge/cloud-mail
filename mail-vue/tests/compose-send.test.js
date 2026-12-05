import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { babelParse, parse } from 'vue/compiler-sfc';

const { descriptor } = parse(readFileSync(new URL('../src/layout/write/index.vue', import.meta.url), 'utf8'));
const script = descriptor.scriptSetup.content;
const names = ['sendEmail', 'openDraft', 'isComposeLocked', 'restoreComposeBody'];
const methods = babelParse(script, { sourceType: 'module' }).program.body
    .filter(node => node.type === 'FunctionDeclaration' && names.includes(node.id.name))
    .map(node => script.slice(node.start, node.end)).join('\n');

function setup() {
    const sent = Promise.withResolvers();
    const network = Promise.withResolvers();
    const draftId = 14;
    const form = { draftId, subject: 'Original', content: '<p>Original text</p>', receiveEmail: ['person@example.test'], ccEmail: [], bccEmail: [] };
    const draftStore = { refreshList: 0 };
    const drafts = new Map([[draftId, form.subject], [27, 'Another draft']]);
    const attachments = new Set(drafts.keys());
    const editor = { content: '', setContent(content) { this.content = content; } };
    let completed = false;
    let resets = 0;
    const deps = {
        form, draftStore, show: { value: true }, percent: { value: 0 }, t: key => key,
        defValue: {value: ''}, editor: {value: editor},
        hideEmptyCcBcc() {}, ElMessage: () => ({ close() {} }), ElNotification() {},
        h() {}, toRaw: value => value, sendPercent: {}, addRecipientRecord() {}, emailStore: {},
        resetForm() { resets++; },
        db: { value: {
            transaction: async (_, __, ___, change) => change(),
            draft: { delete: id => drafts.delete(id) },
            att: { delete: id => attachments.delete(id) },
        } },
        userStore: { user: { userId: 10 }, refreshUserInfo() {} },
        prepareSendRequest: async current => ({ payload: { ...current }, complete() { completed = true; } }),
        emailSend(payload) { sent.resolve(payload); return network.promise; },
    };
    const { sendEmail, openDraft } = new Function(...Object.keys(deps),
        `let sending = false, percentMessage;\n${methods}\nreturn { sendEmail, openDraft };`)(...Object.values(deps));
    return { sendEmail, openDraft, sent, network, draftId, form, draftStore, drafts, attachments, editor,
        show: deps.show, completed: () => completed, resets: () => resets };
}

test('a slow send locks draft switching and cleans only the submitted draft and its attachments', async () => {
    const ctx = setup();
    const send = ctx.sendEmail();
    assert.equal((await ctx.sent.promise).draftId, ctx.draftId);
    ctx.openDraft({ draftId: 27, subject: 'Another draft' });
    assert.equal(ctx.form.draftId, ctx.draftId);
    ctx.network.resolve({ emails: [], acceptedCount: 1, failedRecipients: [], uncertainRecipients: [] });
    await send;
    assert.deepEqual([...ctx.drafts.keys()], [27]);
    assert.deepEqual([...ctx.attachments], [27]);
    assert.equal(ctx.draftStore.refreshList, 1);
    assert.equal(ctx.show.value, false);
    assert.equal(ctx.completed(), true);
});

test('an uncertain send reopens the complete draft and keeps its request available to retry', async () => {
    const ctx = setup();
    const send = ctx.sendEmail();
    const payload = await ctx.sent.promise;
    ctx.network.resolve({
        emails: [], acceptedCount: 0,
        failedRecipients: ['not-submitted@example.test'], uncertainRecipients: payload.receiveEmail,
    });
    await send;
    assert.equal(ctx.show.value, true);
    assert.equal(ctx.form.content, payload.content);
    assert.equal(ctx.editor.content, payload.content);
    assert.deepEqual(ctx.draftStore.setDraft.receiveEmail, payload.receiveEmail);
    assert.deepEqual([...ctx.drafts.keys()], [ctx.draftId, 27]);
    assert.equal(ctx.completed(), false);
    assert.equal(ctx.resets(), 0);
});
