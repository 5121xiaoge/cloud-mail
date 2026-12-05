import BizError from '../error/biz-error';
import { t } from '../i18n/i18n';

const initialized = new WeakMap();
const reservationMs = 2 * 60 * 1000;

export async function runSendRequest(c, userId, requestId, send, now = Date.now) {
	if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
		throw new BizError(t('paramError'), 400);
	}
	requestId = requestId.toLowerCase();
	const db = c.env.db;
	if (!initialized.has(db)) {
		const ready = db.prepare(`CREATE TABLE IF NOT EXISTS send_request (
			user_id INTEGER NOT NULL, request_id TEXT NOT NULL, outcome TEXT,
			PRIMARY KEY (user_id, request_id)
		)`).run();
		initialized.set(db, ready);
		ready.catch(() => initialized.delete(db));
	}
	await initialized.get(db);

	const attempt = crypto.randomUUID();
	const reserved = JSON.stringify({ phase: 'reserved', attempt, expiresAt: now() + reservationMs });
	const dispatching = JSON.stringify({ phase: 'dispatching', attempt });
	const pending = () => new BizError(t('sendOutcomePending'), 409);
	const replace = (oldValue, newValue) => db.prepare(`UPDATE send_request SET outcome = ?
		WHERE user_id = ? AND request_id = ? AND outcome = ? RETURNING request_id`)
		.bind(newValue, userId, requestId, oldValue).first();
	const remove = value => db.prepare('DELETE FROM send_request WHERE user_id = ? AND request_id = ? AND outcome = ?')
		.bind(userId, requestId, value).run();

	const inserted = await db.prepare(`INSERT INTO send_request (user_id, request_id, outcome) VALUES (?, ?, ?)
		ON CONFLICT (user_id, request_id) DO NOTHING RETURNING request_id`).bind(userId, requestId, reserved).first();
	if (!inserted) {
		const existing = await db.prepare('SELECT outcome FROM send_request WHERE user_id = ? AND request_id = ?')
			.bind(userId, requestId).first();
		// An older null record has no dispatch marker and must be treated as unknown.
		if (!existing?.outcome) throw pending();
		const previous = JSON.parse(existing.outcome);
		if (!previous.phase) return { ...previous, emails: [], replay: true };
		if (previous.phase !== 'reserved' || previous.expiresAt > now() ||
			!await replace(existing.outcome, reserved)) throw pending();
	}

	let dispatchStarted = false;
	let released = false;
	try {
		const outcome = await send({
			async begin() {
				// A replaced attempt must never reach the provider or reserve quota.
				if (!await replace(reserved, dispatching)) throw pending();
				dispatchStarted = true;
			},
			async cancelBeforeSending() {
				await remove(dispatching);
				released = true;
			},
		});
		// Persist only delivery results, not email bodies, attachments or signed links.
		const { emails, ...summary } = outcome;
		if (!dispatchStarted || released || !await replace(dispatching, JSON.stringify(summary))) throw pending();
		return outcome;
	} catch (error) {
		if (released) throw error;
		if (dispatchStarted) {
			// A timeout/storage failure after dispatch cannot prove that nothing was sent.
			console.error('Could not record send outcome');
			throw pending();
		}
		await remove(reserved);
		throw error;
	}
}
