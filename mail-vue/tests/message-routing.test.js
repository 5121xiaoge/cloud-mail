import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, babelParse } from 'vue/compiler-sfc';
import { createRouter, createMemoryHistory } from 'vue-router';

const routerSource = readFileSync(new URL('../src/router/index.js', import.meta.url), 'utf8');
const routesNode = babelParse(routerSource, { sourceType: 'module' }).program.body
    .find(node => node.type === 'VariableDeclaration' && node.declarations[0].id.name === 'routes')
    .declarations[0].init;
const routes = new Function(`return (${routerSource.slice(routesNode.start, routesNode.end)});`)();
const router = createRouter({ history: createMemoryHistory(), routes });

for (const [view, mailbox] of [
    ['email', 'inbox'],
    ['send', 'sent'],
    ['star', 'starred'],
    ['all-email', 'all-mail'],
]) {
    test(`${view} opens the registered detail route in its own mailbox`, () => {
        const { descriptor } = parse(readFileSync(new URL(`../src/views/${view}/index.vue`, import.meta.url), 'utf8'));
        const script = descriptor.scriptSetup.content;
        const handler = babelParse(script, { sourceType: 'module' }).program.body
            .find(node => node.type === 'FunctionDeclaration' && node.id.name === 'jumpContent');
        const message = { emailId: 1, subject: 'Fixture message' };
        let resolved;
        const jumpContent = new Function('router',
            `${script.slice(handler.start, handler.end)}; return jumpContent;`)(
            { push: target => { resolved = router.resolve(target); } },
        );
        jumpContent(message);
        assert.equal(resolved.name, 'content');
        assert.equal(resolved.path, `/${mailbox}/messages/1`);
        assert.equal(resolved.params.mailbox, mailbox);
        assert.equal(router.resolve(resolved.path).params.emailId, '1');
    });
}

test('legacy message URLs redirect to the inbox detail without hiding other missing routes', () => {
    for (const path of ['/message', '/messages']) {
        const resolved = router.resolve(path);
        const redirect = resolved.matched.at(-1).redirect;
        assert.equal(redirect, '/inbox/messages');
        assert.equal(router.resolve(redirect).name, 'content');
    }
    assert.equal(router.resolve('/missing-page').name, '404');
});
