import { sql } from 'drizzle-orm';
import { emailConst } from '../const/entity-const';

const initialized = new WeakMap();
const retentionSeconds = 24 * 60 * 60;

const resendEvents = {
	async ensure(db) {
		let ready = initialized.get(db);
		if (!ready) {
			ready = db.batch([
				db.prepare(`CREATE TABLE IF NOT EXISTS resend_early_event (
					resend_email_id TEXT PRIMARY KEY NOT NULL,
					status INTEGER NOT NULL,
					message TEXT,
					expires_at INTEGER NOT NULL
				)`),
				db.prepare(`CREATE INDEX IF NOT EXISTS idx_resend_early_event_expiry ON resend_early_event(expires_at)`),
			]);
			initialized.set(db, ready);
			ready.catch(() => initialized.delete(db));
		}
		await ready;
	},

	async sentFields(c, providerId) {
		await this.ensure(c.env.db);
		// Read an early state inside the email INSERT, not in a separate query.
		const match = sql`resend_email_id = ${providerId} AND expires_at > unixepoch()`;
		return {
			status: sql`COALESCE((SELECT status FROM resend_early_event WHERE ${match}), ${emailConst.status.SENT})`,
			message: sql`(SELECT message FROM resend_early_event WHERE ${match})`,
		};
	},

	async record(c, { resendEmailId, status, message, from }, verified) {
		const db = c.env.db;
		const slots = from.map(() => '?').join(',');
		const sent = emailConst.type.SEND;
		message = typeof message === 'string' ? message : null;
		const target = 'type = ? AND resend_email_id = ?';
		const update = `UPDATE email SET status = ?, message = ? WHERE ${target} AND status IN (${slots})`;
		const updateArgs = [status, message, sent, resendEmailId, ...from];

		if (!verified) {
			// Legacy unsigned callbacks can update a known row, but cannot create pending records.
			if (await db.prepare(`${update} RETURNING email_id`).bind(...updateArgs).first()) return true;
			const existing = await db.prepare(`SELECT 1 FROM email WHERE ${target} LIMIT 1`).bind(sent, resendEmailId).first();
			if (!existing) return false;
			// The row may have been inserted after the first UPDATE; the guarded transition is safe to repeat.
			await db.prepare(update).bind(...updateArgs).run();
			return true;
		}

		await this.ensure(db);
		// The D1 batch and email INSERT serialize against each other: either the callback
		// supplies the initial state to the INSERT or directly updates the existing email.
		await db.batch([
			db.prepare(`INSERT INTO resend_early_event (resend_email_id, status, message, expires_at)
				SELECT ?, ?, ?, unixepoch() + ? WHERE NOT EXISTS (SELECT 1 FROM email WHERE ${target})
				ON CONFLICT (resend_email_id) DO UPDATE SET
					status = excluded.status, message = excluded.message, expires_at = excluded.expires_at
				WHERE resend_early_event.expires_at <= unixepoch() OR resend_early_event.status IN (${slots})`)
				.bind(resendEmailId, status, message, retentionSeconds, sent, resendEmailId, ...from),
			db.prepare(update).bind(...updateArgs),
			db.prepare(`DELETE FROM resend_early_event WHERE expires_at <= unixepoch()
				OR (resend_email_id = ? AND EXISTS (SELECT 1 FROM email WHERE ${target}))`)
				.bind(resendEmailId, sent, resendEmailId),
		]);
		return true;
	},
};

export default resendEvents;
